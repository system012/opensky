// Builds a small server from pinned source for the installer. Git verifies
// the commit, and nothing is tuned for the machine that builds it.
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { availableParallelism, tmpdir } = require("node:os");
const { join } = require("node:path");

const project = join(__dirname, "..");
const recipe = join(project, "packaging", "servers");
const { platform, arch } = process;
// These match electron-builder's ${os} and ${arch}.
const os = { darwin: "mac", win32: "win" }[platform];
const digest = (data) => createHash("sha256").update(data).digest("hex");
function run(program, args, cwd) {
  const { status, error } = spawnSync(program, args, {
    cwd,
    stdio: "inherit",
  });
  if (error?.code === "ENOENT")
    throw Error(
      `${program} is required to build Opensky's servers. Install Git, CMake and a C++ toolchain (Xcode Command Line Tools or Visual Studio Build Tools).`,
    );
  if (error) throw error;
  if (status) throw Error(`${program} exited with ${status}.`);
}
const shared = [
  "-DCMAKE_BUILD_TYPE=Release",
  "-DBUILD_SHARED_LIBS=OFF",
  // Never tune for the build machine. The app runs on other people's.
  "-DGGML_NATIVE=OFF",
  "-DGGML_OPENMP=OFF",
  "-DGGML_CCACHE=OFF",
];
const mac = [
  "-DCMAKE_OSX_ARCHITECTURES=" + (arch === "x64" ? "x86_64" : arch),
  "-DCMAKE_OSX_DEPLOYMENT_TARGET=13.0",
  "-DGGML_METAL=ON",
  "-DGGML_METAL_EMBED_LIBRARY=ON",
];
// A clean Windows install has no Visual C++ runtime, so link it in.
const windows = [
  "-A",
  arch === "arm64" ? "ARM64" : "x64",
  "-DCMAKE_POLICY_DEFAULT_CMP0091=NEW",
  "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded",
];

// builds: what to call each program and the flags it needs.
function compile({ name, source, target, flags, builds, output }) {
  const options = [
    ...shared,
    ...(platform === "win32" ? windows : mac),
    "-DOPENSKY_TARGET=" + target,
    "-DCMAKE_PROJECT_INCLUDE=" + join(recipe, "parent.cmake"),
    ...flags,
  ];
  const stamp = join(output, ".build");
  const id = digest(
    JSON.stringify([source, options.slice(0, -1 - flags.length), flags]) +
      JSON.stringify(builds) +
      fs.readFileSync(join(recipe, "parent.cpp")) +
      fs.readFileSync(join(recipe, "parent.cmake")),
  );
  if (
    [...Object.keys(builds), "LICENSE"].every((file) =>
      fs.existsSync(join(output, file)),
    ) &&
    fs.existsSync(stamp) &&
    fs.readFileSync(stamp, "utf8") === id
  )
    return console.log(name + " is up to date in " + output);
  const work = fs.mkdtempSync(join(tmpdir(), "opensky-build-"));
  try {
    const checkout = join(work, "source");
    fs.mkdirSync(checkout);
    run("git", ["init", "-q"], checkout);
    for (let attempt = 1; ; attempt++) {
      try {
        run(
          "git",
          [
            "-c",
            "http.version=HTTP/1.1",
            "fetch",
            "-q",
            "--depth",
            "1",
            source.url,
            source.commit,
          ],
          checkout,
        );
        break;
      } catch (err) {
        if (attempt >= 3) throw err;
        console.warn(`git fetch failed (attempt ${attempt}/3), retrying...`);
      }
    }
    run("git", ["checkout", "-q", "FETCH_HEAD"], checkout);
    for (const [file, extra] of Object.entries(builds)) {
      const dir = join(work, file);
      run("cmake", ["-S", checkout, "-B", dir, ...options, ...extra]);
      run("cmake", [
        ...["--build", dir, "--config", "Release"],
        // Without a number, Make starts every compiler at once and can fill the
        // memory of a small computer.
        ...["--target", target, "--parallel", String(availableParallelism())],
      ]);
      const exe = target + (platform === "win32" ? ".exe" : "");
      const built = [
        join(dir, "bin", "Release", exe),
        join(dir, "bin", exe),
      ].find(fs.existsSync);
      if (!built) throw Error("CMake did not produce " + exe + ".");
      if (platform === "win32") {
        const runtime = fs
          .readFileSync(built)
          .toString("latin1")
          .match(/\b(?:msvcp|vcruntime|vcomp|libomp)\d+[\w.]*\.dll/i);
        if (runtime)
          throw Error(
            file + " needs " + runtime[0] + ", missing on clean PCs.",
          );
      } else run("strip", ["-x", built]);
      fs.copyFileSync(built, join(output, file));
    }
    fs.copyFileSync(join(checkout, "LICENSE"), join(output, "LICENSE"));
    fs.writeFileSync(stamp, id);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log(name + " built in " + output);
}
function folder(name) {
  const output = join(project, "vendor", name, os + "-" + arch);
  fs.mkdirSync(output, { recursive: true });
  return output;
}
module.exports = { compile, folder, digest, os, platform };
