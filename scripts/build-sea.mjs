import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outArg = process.argv[2];
const outfile = resolve(root, outArg ?? `dist/llmpick-${process.platform}-${process.arch}`);
const dist = dirname(outfile);
const bundle = resolve(dist, ".llmpick-sea-bundle.mjs");
const seaConfig = resolve(dist, ".llmpick-sea-config.json");

/**
 * Homebrew and some distro packages link Node dynamically (`node_shared`), which disables
 * `--build-sea`. Fall back to the matching official nodejs.org binary cached under
 * `node_modules/.cache/node-sea/` so local builds still produce a self-contained executable.
 */
async function resolveSeaNode() {
  if (!process.config.variables.node_shared) return process.execPath;
  const tag = `node-${process.version}-${process.platform}-${process.arch}`;
  const cacheDir = resolve(root, "node_modules/.cache/node-sea");
  const cached = resolve(cacheDir, tag, "bin/node");
  if (existsSync(cached)) return cached;

  const archive = `${tag}.tar.gz`;
  const baseUrl = `https://nodejs.org/dist/${process.version}`;
  const [sumsRes, tarRes] = await Promise.all([
    fetch(`${baseUrl}/SHASUMS256.txt`),
    fetch(`${baseUrl}/${archive}`),
  ]);
  if (!sumsRes.ok) throw new Error(`Failed to fetch ${baseUrl}/SHASUMS256.txt: ${sumsRes.status}`);
  if (!tarRes.ok) throw new Error(`Failed to fetch ${baseUrl}/${archive}: ${tarRes.status}`);

  const expected = (await sumsRes.text())
    .split("\n")
    .find((line) => line.endsWith(`  ${archive}`))
    ?.split(/\s+/)[0];
  if (!expected) throw new Error(`No SHA-256 entry for ${archive} in SHASUMS256.txt`);

  const bytes = Buffer.from(await tarRes.arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`SHA-256 mismatch for ${archive}: expected ${expected}, got ${actual}`);

  mkdirSync(cacheDir, { recursive: true });
  const tarPath = resolve(cacheDir, archive);
  writeFileSync(tarPath, bytes);
  try {
    execFileSync("tar", ["-xzf", tarPath, "-C", cacheDir, `${tag}/bin/node`], { stdio: "inherit" });
  } finally {
    rmSync(tarPath, { force: true });
  }
  return cached;
}

mkdirSync(dist, { recursive: true });

try {
  await build({
    entryPoints: [resolve(root, "src/cli.ts")],
    bundle: true,
    minify: true,
    platform: "node",
    format: "esm",
    mainFields: ["module", "main"],
    target: "node26",
    outfile: bundle,
    // CJS dependencies bundled into ESM (e.g. Ink/React internals) require Node built-ins dynamically.
    banner: {
      js: 'import { createRequire as __llmpickCreateRequire } from "node:module"; const require = __llmpickCreateRequire(import.meta.url);',
    },
    // Ink imports react-devtools-core only behind a DEV=true runtime guard; stub it so
    // the SEA ESM bundle has no non-builtin external imports.
    plugins: [
      {
        name: "stub-react-devtools-core",
        setup(b) {
          b.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "react-devtools-core", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default {};", loader: "js" }));
        },
      },
    ],
  });

  writeFileSync(
    seaConfig,
    JSON.stringify(
      {
        main: bundle,
        mainFormat: "module",
        output: outfile,
        disableExperimentalSEAWarning: true,
        assets: {
          "AGENTS.md": resolve(root, "AGENTS.md"),
          "docs/profiles.md": resolve(root, "docs/profiles.md"),
          "profiles.darwin.toml": resolve(root, "profiles.darwin.toml"),
          "profiles.example.toml": resolve(root, "profiles.example.toml"),
        },
      },
      null,
      2,
    ),
  );

  const seaNode = await resolveSeaNode();
  execFileSync(seaNode, ["--build-sea", seaConfig], { stdio: "inherit" });

  if (process.platform === "darwin") {
    execFileSync("codesign", ["--sign", "-", "--force", outfile], { stdio: "inherit" });
  }
  chmodSync(outfile, 0o755);
} finally {
  rmSync(bundle, { force: true });
  rmSync(seaConfig, { force: true });
}
