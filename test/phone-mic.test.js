const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setOption } = require("../app/options");
const {
  PcmFramer,
  resamplePcm16,
  PHONE_SAMPLE_RATE,
} = require("../app/phone-mic");

test("setOption accepts boolean phoneMic", () => {
  const on = setOption({}, "phoneMic", true);
  assert.equal(on.phoneMic, true);
  const off = setOption(on, "phoneMic", false);
  assert.equal(off.phoneMic, false);
  assert.throws(() => setOption({}, "phoneMic", "yes"));
});

test("resamplePcm16 passes through identical rates and downsamples 24k -> 16k", () => {
  const pcm24 = Buffer.alloc(960); // 20 ms @ 24 kHz (480 samples)
  for (let i = 0; i < 480; i++) pcm24.writeInt16LE(1000, i * 2);

  const same = resamplePcm16(pcm24, 24000, 24000);
  assert.equal(same.length, 960);
  assert.equal(same.readInt16LE(0), 1000);

  const down16 = resamplePcm16(pcm24, 24000, 16000);
  assert.equal(down16.length, 640); // 20 ms @ 16 kHz (320 samples)
  assert.equal(down16.readInt16LE(0), 1000);
});

test("PcmFramer emits exact 20 ms blocks for both 24 kHz and 16 kHz sessions", () => {
  const framer = new PcmFramer(PHONE_SAMPLE_RATE, PHONE_SAMPLE_RATE);
  const half = Buffer.alloc(480); // 10 ms @ 24 kHz
  assert.equal(framer.push(half).length, 0);
  const blocks24 = framer.push(half);
  assert.equal(blocks24.length, 1);
  assert.equal(blocks24[0].length, 24000 / 25);

  framer.setTargetRate(16000);
  const chunk24 = Buffer.alloc(960); // 20 ms @ 24 kHz -> 20 ms @ 16 kHz
  const blocks16 = framer.push(chunk24);
  assert.equal(blocks16.length, 1);
  assert.equal(blocks16[0].length, 16000 / 25);
});
