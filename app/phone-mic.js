// Built-in LAN iPhone / Phone Microphone server (HTTPS + WSS on one port).
//
// Lets an iPhone (or any phone) act as a persistent toggle microphone for
// Opensky using only Safari — no iOS app, no virtual audio driver, and no
// external runtime required.
//
// Design:
// - Single HTTPS + WSS server on 0.0.0.0:<port> (default 7339) with a cached
//   self-signed TLS certificate (SAN includes the LAN IPv4 address and
//   localhost) so iOS Safari allows getUserMedia after accepting the cert once.
// - On the iPhone, the microphone is a pure persistent toggle: tap once to
//   turn ON, and it stays ON continuously listening and streaming 24 kHz mono
//   PCM16LE to the PC until tapped again to mute. The PC never forces it OFF
//   between turns, avoiding the "stops hearing on the second turn" bug.
// - On the PC, incoming 24 kHz PCM16LE is resampled (if needed for 16 kHz
//   providers like Gemini Live) and framed into exact 20 ms blocks
//   (targetRate / 25 bytes) matching app/speech.js.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { WebSocketServer } = require("ws");
const { loudness } = require("./wave");

const DEFAULT_PORT = 7339;
const PHONE_SAMPLE_RATE = 24000;

function detectLanIpv4() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      // Deprioritize common virtual adapters (WSL, Hyper-V, Docker, VirtualBox).
      const virtual =
        /vEthernet|WSL|Docker|VMware|VirtualBox|Hyper-V|Loopback/i.test(name) ||
        entry.address.startsWith("169.254.");
      candidates.push({ address: entry.address, virtual });
    }
  }
  const preferred = candidates.find((c) => !c.virtual) || candidates[0] || null;
  return preferred ? preferred.address : "127.0.0.1";
}

function findOpenSsl() {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe",
          "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
          "C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe",
          "openssl.exe",
          "openssl",
        ]
      : ["openssl", "/usr/bin/openssl", "/opt/homebrew/bin/openssl"];
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) || candidate.includes("/")) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      try {
        execFileSync(candidate, ["version"], { stdio: "ignore" });
        return candidate;
      } catch {
        // Try next candidate.
      }
    }
  }
  return null;
}

function ensureSelfSignedCert(certDir, lanIp) {
  fs.mkdirSync(certDir, { recursive: true });
  const certPath = path.join(certDir, "cert.pem");
  const keyPath = path.join(certDir, "key.pem");
  const metaPath = path.join(certDir, "ip.txt");

  if (
    fs.existsSync(certPath) &&
    fs.existsSync(keyPath) &&
    fs.existsSync(metaPath) &&
    fs.readFileSync(metaPath, "utf8").trim() === lanIp
  ) {
    return { certPath, keyPath };
  }

  const openssl = findOpenSsl();
  if (!openssl) {
    throw Error(
      "Could not find openssl to create the local HTTPS certificate for Phone Mic.",
    );
  }
  const san =
    lanIp !== "127.0.0.1"
      ? `DNS:localhost,IP:127.0.0.1,IP:${lanIp}`
      : "DNS:localhost,IP:127.0.0.1";
  execFileSync(
    openssl,
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-sha256",
      "-days",
      "365",
      "-subj",
      "/CN=Opensky Phone Mic",
      "-addext",
      `subjectAltName=${san}`,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { stdio: "pipe" },
  );
  fs.writeFileSync(metaPath, lanIp, "utf8");
  return { certPath, keyPath };
}

// Linearly resample mono PCM16LE from inRate to outRate.
function resamplePcm16(buffer, inRate, outRate) {
  const usable = buffer.length - (buffer.length % 2);
  if (usable <= 0) return Buffer.alloc(0);
  if (inRate === outRate) {
    return usable === buffer.length ? buffer : buffer.subarray(0, usable);
  }
  const inSamples = usable / 2;
  const ratio = inRate / outRate;
  const outSamples = Math.floor(inSamples / ratio);
  if (outSamples <= 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(outSamples * 2);
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = buffer.readInt16LE(idx * 2);
    const b = buffer.readInt16LE(Math.min(idx + 1, inSamples - 1) * 2);
    const sample = Math.max(
      -32768,
      Math.min(32767, Math.round(a + (b - a) * frac)),
    );
    out.writeInt16LE(sample, i * 2);
  }
  return out;
}

// Accumulates PCM16LE chunks and emits exact 20 ms blocks (rate / 25 bytes).
class PcmFramer {
  constructor(targetRate = PHONE_SAMPLE_RATE, inputRate = PHONE_SAMPLE_RATE) {
    this.inputRate = inputRate;
    this.targetRate = targetRate;
    this.blockBytes = targetRate / 25;
    this.pending = Buffer.alloc(0);
  }

  setTargetRate(rate) {
    const next = rate || PHONE_SAMPLE_RATE;
    if (next !== this.targetRate) {
      this.targetRate = next;
      this.blockBytes = next / 25;
      this.pending = Buffer.alloc(0);
    }
  }

  reset() {
    this.pending = Buffer.alloc(0);
  }

  push(chunk) {
    const resampled = resamplePcm16(chunk, this.inputRate, this.targetRate);
    if (!resampled.length) return [];
    const combined = this.pending.length
      ? Buffer.concat([this.pending, resampled])
      : resampled;
    const blocks = [];
    let offset = 0;
    while (offset + this.blockBytes <= combined.length) {
      blocks.push(
        Buffer.from(combined.subarray(offset, offset + this.blockBytes)),
      );
      offset += this.blockBytes;
    }
    this.pending =
      offset < combined.length
        ? Buffer.from(combined.subarray(offset))
        : Buffer.alloc(0);
    return blocks;
  }
}

const MOBILE_HTML = Buffer.from(
  `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>Opensky Phone Mic</title>
<style>
  :root { --bg: #0f1115; --card: #181c24; --accent: #ff6b4a; --ok: #34d399; --muted: #8b95a5; --ink: #f3f5f8; }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body {
    margin: 0; min-height: 100dvh; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 22px; padding: 24px;
    background: var(--bg); color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", system-ui, sans-serif;
  }
  .badge {
    display: inline-flex; align-items: center; gap: 8px; padding: 8px 16px;
    border-radius: 999px; background: var(--card); font-size: 14px; color: var(--muted);
  }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--muted); }
  .dot.ok { background: var(--ok); }
  .dot.live { background: var(--accent); box-shadow: 0 0 12px var(--accent); }
  .ring {
    width: 214px; height: 214px; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    background: radial-gradient(circle, rgba(255,107,74,0.18) 0%, rgba(255,107,74,0) 70%);
    transition: transform 80ms ease-out;
  }
  button.mic {
    width: 160px; height: 160px; border-radius: 50%; border: 3px solid var(--accent);
    background: var(--card); color: var(--ink); font-size: 18px; font-weight: 600;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;
    cursor: pointer; transition: background 150ms, transform 120ms, box-shadow 150ms;
  }
  button.mic.on {
    background: var(--accent); color: #fff;
    box-shadow: 0 0 36px rgba(255,107,74,0.55);
  }
  button.mic:active { transform: scale(0.95); }
  svg { width: 42px; height: 42px; fill: currentColor; }
  .controls {
    width: 100%; max-width: 290px; background: var(--card); border-radius: 16px;
    padding: 12px 16px; display: flex; align-items: center; gap: 10px;
    font-size: 13px; color: var(--muted);
  }
  input[type="range"] { flex: 1; accent-color: var(--accent); }
  .hint { color: var(--muted); font-size: 14px; text-align: center; max-width: 310px; line-height: 1.45; }
  .err { color: #fca5a5; font-size: 13px; text-align: center; max-width: 320px; min-height: 18px; }
</style>
</head>
<body>
  <div class="badge"><span id="dot" class="dot"></span><span id="status">Connecting…</span></div>
  <div id="ring" class="ring">
    <button id="micBtn" class="mic" type="button" aria-label="Toggle microphone">
      <svg viewBox="0 0 24 24"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3zm5-3a1 1 0 1 0-2 0 3 3 0 0 1-6 0 1 1 0 1 0-2 0 5 5 0 0 0 4 4.9V19H8a1 1 0 1 0 0 2h8a1 1 0 1 0 0-2h-3v-3.1A5 5 0 0 0 17 11z"/></svg>
      <span id="btnLabel">Mic OFF</span>
    </button>
  </div>
  <div class="controls">
    <span>Gain</span>
    <input id="gainSlider" type="range" min="0.5" max="2.5" step="0.1" value="1.0">
    <span id="gainVal">1.0x</span>
  </div>
  <div class="hint">Tap once to toggle ON.<br>Stays live continuously until you tap again.</div>
  <div id="err" class="err"></div>
<script>
const TARGET_SR = ${PHONE_SAMPLE_RATE};
const CHUNK_SAMPLES = TARGET_SR / 50; // 20ms @ 24kHz = 480 samples
let ws = null;
let audioCtx = null;
let stream = null;
let processor = null;
let wakeLock = null;
let streaming = false;
let gain = 1.0;
let pending = [];

const dot = document.getElementById('dot');
const statusEl = document.getElementById('status');
const micBtn = document.getElementById('micBtn');
const btnLabel = document.getElementById('btnLabel');
const ring = document.getElementById('ring');
const errEl = document.getElementById('err');
const gainSlider = document.getElementById('gainSlider');
const gainVal = document.getElementById('gainVal');

gainSlider.addEventListener('input', () => {
  gain = parseFloat(gainSlider.value);
  gainVal.textContent = gain.toFixed(1) + 'x';
});

function setStatus(text, cls) {
  statusEl.textContent = text;
  dot.className = 'dot' + (cls ? ' ' + cls : '');
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch (_) {}
}

function releaseWakeLock() {
  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

function updateUI() {
  micBtn.classList.toggle('on', streaming);
  btnLabel.textContent = streaming ? 'Mic ON' : 'Mic OFF';
  const connected = ws && ws.readyState === WebSocket.OPEN;
  if (connected) {
    setStatus(streaming ? 'Live — streaming to PC' : 'Connected to Opensky', streaming ? 'live' : 'ok');
  } else {
    setStatus(streaming ? 'Reconnecting (Mic ON)…' : 'Reconnecting…', '');
  }
  if (!streaming) {
    ring.style.transform = 'scale(1)';
    releaseWakeLock();
  } else {
    requestWakeLock();
  }
}

function downsampleTo24k(input, inRate) {
  if (inRate === TARGET_SR) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i] * gain));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inRate / TARGET_SR;
  const outLen = Math.floor(input.length / ratio);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] || 0;
    const b = input[Math.min(idx + 1, input.length - 1)] || 0;
    const s = Math.max(-1, Math.min(1, (a + (b - a) * frac) * gain));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

async function ensureAudio() {
  const track = stream && stream.getAudioTracks()[0];
  if (audioCtx && track && track.readyState === 'live') {
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    return;
  }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  if (audioCtx) {
    try { await audioCtx.close(); } catch (_) {}
    audioCtx = null;
  }
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  });
  const AC = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AC();
  audioCtx.onstatechange = () => {
    if (streaming && audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
  };
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  const src = audioCtx.createMediaStreamSource(stream);
  processor = audioCtx.createScriptProcessor(2048, 1, 1);
  processor.onaudioprocess = (ev) => {
    if (!streaming || !ws || ws.readyState !== WebSocket.OPEN) return;
    const ch = ev.inputBuffer.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
    const rms = Math.sqrt(sum / ch.length);
    const scale = 1 + Math.min(0.28, rms * 2.4 * gain);
    ring.style.transform = \`scale(\${scale.toFixed(3)})\`;
    const pcm = downsampleTo24k(ch, audioCtx.sampleRate);
    for (let i = 0; i < pcm.length; i++) pending.push(pcm[i]);
    while (pending.length >= CHUNK_SAMPLES) {
      const slice = new Int16Array(pending.splice(0, CHUNK_SAMPLES));
      ws.send(slice.buffer);
    }
  };
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;
  src.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(audioCtx.destination);
}

function sendState() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ event: streaming ? 'toggle_on' : 'toggle_off' }));
  }
}

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(\`\${proto}//\${location.host}/ws\`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    errEl.textContent = '';
    updateUI();
    // Re-announce persistent toggle state after any reconnect.
    if (streaming) sendState();
  };
  ws.onclose = () => {
    // Keep streaming = true so audio resumes automatically after reconnect!
    updateUI();
    setTimeout(connectWs, 1500);
  };
  ws.onerror = () => { errEl.textContent = 'WebSocket reconnecting…'; };
}

micBtn.addEventListener('click', async () => {
  errEl.textContent = '';
  try {
    if (!streaming) {
      await ensureAudio();
      pending = [];
      streaming = true;
    } else {
      pending = [];
      streaming = false;
    }
    updateUI();
    sendState();
  } catch (e) {
    streaming = false;
    updateUI();
    errEl.textContent = 'Microphone permission denied or unavailable: ' + e.message;
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && streaming) {
    requestWakeLock();
    ensureAudio().catch(() => {});
  }
});

connectWs();
</script>
</body>
</html>`,
  "utf8",
);

class PhoneMic {
  constructor({
    certDir,
    port = DEFAULT_PORT,
    onAudio = () => {},
    onWave = () => {},
    onStatus = () => {},
    onToggle = () => {},
  } = {}) {
    this.certDir = certDir;
    this.port = port;
    this.onAudio = onAudio;
    this.onWave = onWave;
    this.onStatus = onStatus;
    this.onToggle = onToggle;
    this.server = null;
    this.wss = null;
    this.phoneWs = null;
    this.lanIp = "127.0.0.1";
    this.running = false;
    this.streaming = false;
    this.error = "";
    this.framer = new PcmFramer(PHONE_SAMPLE_RATE, PHONE_SAMPLE_RATE);
    this.lastWaveAt = 0;
  }

  url() {
    return this.running ? `https://${this.lanIp}:${this.port}` : "";
  }

  status() {
    return {
      running: this.running,
      url: this.url(),
      connected: !!this.phoneWs,
      streaming: this.streaming,
      error: this.error,
    };
  }

  setTargetRate(rate) {
    this.framer.setTargetRate(rate);
  }

  _notifyStatus() {
    this.onStatus(this.status());
  }

  async start() {
    if (this.running) return this.status();
    this.error = "";
    try {
      this.lanIp = detectLanIpv4();
      const { certPath, keyPath } = ensureSelfSignedCert(
        this.certDir,
        this.lanIp,
      );
      const server = https.createServer(
        {
          key: fs.readFileSync(keyPath),
          cert: fs.readFileSync(certPath),
        },
        (req, res) => {
          if (req.url === "/" || req.url === "/index.html") {
            res.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            });
            res.end(MOBILE_HTML);
            return;
          }
          if (req.url === "/health") {
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            });
            res.end(JSON.stringify({ ok: true, ...this.status() }));
            return;
          }
          res.writeHead(404);
          res.end();
        },
      );

      const wss = new WebSocketServer({ server, path: "/ws" });
      wss.on("connection", (ws) => {
        if (this.phoneWs && this.phoneWs !== ws) {
          try {
            this.phoneWs.close();
          } catch {
            // Ignore close errors on stale socket.
          }
        }
        this.phoneWs = ws;
        this.framer.reset();
        this._notifyStatus();

        ws.on("message", (data, isBinary) => {
          if (isBinary) {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
            if (!buf.length) return;
            if (!this.streaming) {
              this.streaming = true;
              this._notifyStatus();
            }
            const blocks = this.framer.push(buf);
            for (const block of blocks) {
              this.onAudio(block);
            }
            const now = Date.now();
            if (blocks.length && now - this.lastWaveAt >= 50) {
              this.lastWaveAt = now;
              this.onWave(loudness(blocks[blocks.length - 1]));
            }
            return;
          }
          try {
            const msg = JSON.parse(data.toString("utf8"));
            if (msg.event === "toggle_on") {
              this.streaming = true;
              this.framer.reset();
              this._notifyStatus();
              this.onToggle(true);
            } else if (msg.event === "toggle_off") {
              this.streaming = false;
              this.framer.reset();
              this._notifyStatus();
              this.onToggle(false);
            }
          } catch {
            // Ignore malformed JSON control messages.
          }
        });

        ws.on("close", () => {
          if (this.phoneWs === ws) {
            this.phoneWs = null;
            this.streaming = false;
            this.framer.reset();
            this._notifyStatus();
          }
        });

        ws.on("error", () => {
          // Close handler cleans up.
        });
      });

      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.port, "0.0.0.0", () => {
          server.off("error", reject);
          const addr = server.address();
          if (addr && typeof addr === "object") this.port = addr.port;
          resolve();
        });
      });

      this.server = server;
      this.wss = wss;
      this.running = true;
      this._notifyStatus();
      return this.status();
    } catch (err) {
      this.error = err?.message || String(err);
      this.running = false;
      this._notifyStatus();
      throw err;
    }
  }

  stop() {
    this.streaming = false;
    this.framer.reset();
    if (this.phoneWs) {
      try {
        this.phoneWs.close();
      } catch {
        // Ignore.
      }
      this.phoneWs = null;
    }
    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        // Ignore.
      }
      this.wss = null;
    }
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // Ignore.
      }
      this.server = null;
    }
    this.running = false;
    this._notifyStatus();
  }
}

module.exports = {
  PhoneMic,
  PcmFramer,
  resamplePcm16,
  detectLanIpv4,
  ensureSelfSignedCert,
  DEFAULT_PORT,
  PHONE_SAMPLE_RATE,
};
