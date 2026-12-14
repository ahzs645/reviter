// Rebuilds the current rvt-rs reader (lib/rvt-rs) from its pinned commit.
//
// This is a second, separate copy of rvt-rs, kept beside the patched 0.4.0
// build in lib/rvt-wasm. Reviter uses it only for semantic enrichment of
// Revit 2027 files, which 0.4.0 refuses; geometry stays Reviter's own.
//
// The target is pinned to wasm32-unknown-unknown with wasm-bindgen's web
// output. Native builds of the same commit are not interchangeable: on the
// UNBC model the glibc build agrees with this WebAssembly build while the musl
// build reads wall 1734187 differently, so only this target's output is
// vouched for.
//
// usage: node scripts/rebuild-rvt-rs.mjs [--source <checkout>] [--out <dir>]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const upstream = "https://github.com/DrunkOnJava/rvt-rs";
const commit = "4980cbefe7a3bc7ed8bae4dd03c7e6aef3cf3a99";
const packageVersion = "0.29.0";
const target = "wasm32-unknown-unknown";
const root = fileURLToPath(new URL("../", import.meta.url));
const optionAt = process.argv.indexOf("--source");
const outputAt = process.argv.indexOf("--out");
const source = optionAt < 0 ? mkdtempSync(resolve(tmpdir(), "reviter-rvt-rs-")) : resolve(process.argv[optionAt + 1]);
const output = outputAt < 0 ? resolve(root, "lib/rvt-rs") : resolve(process.argv[outputAt + 1]);

function run(command, args, cwd = source) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${command} failed (${result.status})`);
  return result.stdout.trim();
}

if (optionAt < 0) {
  run("git", ["clone", upstream, source], root);
  run("git", ["checkout", "--detach", commit]);
}
if (run("git", ["rev-parse", "HEAD"]) !== commit) throw Error("The rvt-rs source must be the pinned upstream commit");
if (run("git", ["status", "--porcelain", "--untracked-files=no"])) throw Error("The rvt-rs source has local changes; this copy is unpatched");
const lock = readFileSync(resolve(source, "Cargo.lock"), "utf8");
const bindgen = /name = "wasm-bindgen"\nversion = "([^"]+)"/.exec(lock)?.[1];
if (run("wasm-bindgen", ["--version"]) !== `wasm-bindgen ${bindgen}`) throw Error(`Install wasm-bindgen-cli ${bindgen} with cargo install --locked`);
run("rustup", ["target", "add", target]);
const build = `cargo build --locked --release --target ${target} -p rvt-wasm`;
run("cargo", build.split(" ").slice(1));
mkdirSync(output, { recursive: true });
const wasm = resolve(process.env.CARGO_TARGET_DIR ?? resolve(source, "target"), target, "release/rvt_wasm.wasm");
run("wasm-bindgen", [wasm, "--target", "web", "--out-dir", output, "--out-name", "rvt"]);
copyFileSync(resolve(source, "LICENSE"), resolve(output, "LICENSE"));
copyFileSync(resolve(source, "NOTICE"), resolve(output, "NOTICE"));
const files = ["rvt.js", "rvt.d.ts", "rvt_bg.wasm", "rvt_bg.wasm.d.ts"];
const hashes = Object.fromEntries(files.map((file) => [file, createHash("sha256").update(readFileSync(resolve(output, file))).digest("hex")]));
writeFileSync(
  resolve(output, "provenance.json"),
  JSON.stringify(
    {
      upstream,
      commit,
      packageVersion,
      licence: "Apache-2.0",
      localPatches: [],
      rustc: run("rustc", ["--version"]),
      wasmBindgen: bindgen,
      target,
      bindgenTarget: "web",
      wasmOpt: false,
      build,
      hashes,
    },
    null,
    2,
  ) + "\n",
);
if (!existsSync(resolve(output, "package.json"))) {
  writeFileSync(
    resolve(output, "package.json"),
    JSON.stringify(
      {
        name: "rvt-rs-wasm",
        version: packageVersion,
        private: true,
        license: "Apache-2.0",
        type: "module",
        main: "rvt.js",
        types: "rvt.d.ts",
        files: [...files, "LICENSE", "NOTICE", "provenance.json"],
      },
      null,
      2,
    ) + "\n",
  );
}
console.log(`Built rvt-rs ${packageVersion} (${commit}) for ${target} into ${output}`);
