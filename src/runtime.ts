// What is serving, and starting and stopping it.
//
// Each served profile is a user job the OS supervises: a systemd user unit
// `llmpick-<id>.service` on Linux, or a launchd job `dev.llmpick.<id>` on
// macOS. The supervisor holds the truth about what runs, so llmpick keeps no
// state file: a server outlives the shell that started it, and status is
// correct after a crash or a reboot.

import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { basename, join, relative } from "node:path";
import { type Config, type Engine, type Harness, type Model, type ModelFile, type Profile, type Served, UserError } from "./config";
import { connect, connected, variables } from "./harness";

const READY_TIMEOUT_SECONDS = 900;
/** How to run llmpick again: the compiled executable alone, or bun and this source. */
const SELF = Bun.main.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, Bun.main];
/**
 * One word of a systemd command line, so a path with a space in it arrives whole. The line is
 * given the ":" prefix, which turns off $VARIABLE substitution, and a property set through
 * systemd-run has no % specifiers, so only the quote and the backslash need escaping.
 */
const word = (a: string) => `"${a.replace(/[\\"]/g, "\\$&")}"`;
const shWord = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;
const xml = (a: string) => a.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function host(): "linux" | "darwin" {
  if (process.platform === "linux") return "linux";
  if (process.platform === "darwin") return "darwin";
  throw new UserError(`llmpick runs on Linux (systemd) or macOS (launchd), not ${process.platform}`);
}

const unitName = (id: string) => `llmpick-${id}.service`;
const jobLabel = (id: string) => `dev.llmpick.${id}`;
const uid = () => process.getuid!();
const launchDomain = () => `gui/${uid()}`;
const unitDir = () => join(homedir(), "Library/Application Support/llmpick/units");
const logDir = () => join(homedir(), "Library/Logs/llmpick");
const plistPath = (id: string) => join(unitDir(), `${jobLabel(id)}.plist`);
const logPath = (id: string) => join(logDir(), `${id}.log`);

const envKeys = (cfg: Config) =>
  ["PATH", "XDG_CONFIG_HOME", "LLMPICK_CONFIG", ...variables(cfg.harnesses)].filter((k) => process.env[k] !== undefined);

export type Unit = {
  state: "stopped" | "starting" | "running" | "stopping" | "failed";
  pid: number | null;
  since: number | null; // epoch seconds
  ram: number | null; // bytes the process itself holds in RAM
  cache: number | null; // bytes of files (the model, mostly) the kernel keeps in RAM for it and can drop
  swap: number | null; // bytes pushed out to swap
  exitCode: number | null; // set when failed
};

export type ProfileStatus = {
  profile: Profile;
  unit: Unit;
  healthy: boolean;
  bin: string | null; // its engine's, from `engines`
  files: ModelStatus["files"]; // its model's, from `models`
  fit: ModelStatus["fit"];
  vram: number | null; // MiB held by the unit's main process
  harnesses: Harness[]; // harnesses whose entry points at this profile now
};

/**
 * The memory models load into: an NVIDIA card's VRAM (from nvidia-smi), or on Apple Silicon the
 * unified memory the GPU shares with everything else (from vm_stat). Null when neither is there.
 */
export type Gpu = {
  kind: "vram" | "unified";
  used: number; // MiB
  total: number;
  /** Programs holding VRAM. Empty for unified memory, which every program shares. */
  apps: { pid: number; used: number; name: string }[];
};

export type EngineStatus = { engine: Engine; bin: string | null }; // bin: resolved, null when not installed

export type ModelStatus = {
  model: Model;
  /** Its files, or for a whole repo its folder; size in bytes, null when not (fully) downloaded. */
  files: (ModelFile & { size: number | null })[];
  /**
   * How the downloaded model compares with this machine's memory: `too big` for all of it (no
   * engine setting can load it), `tight` for the GPU alone (may run partly on the CPU, or fail).
   * Null until it is downloaded. Weights only: the context's memory is left to the margin.
   */
  fit: "fits" | "tight" | "too big" | null;
};

/** Bytes a model can be loaded into: `total` is RAM plus the card's VRAM; `gpu` is what the GPU alone holds (Metal's share of unified memory on a Mac), null when there is no GPU llmpick can see. */
export type Memory = { total: number; gpu: number | null };

export type Snapshot = {
  profiles: ProfileStatus[];
  /** Every engine and model in the file, in its order, with or without a profile. */
  engines: EngineStatus[];
  models: ModelStatus[];
  gpu: Gpu | null;
  memory: Memory;
  /** Harness configs `sync` could not bring in line, one line each. Empty from a plain `snapshot`. */
  problems: string[];
};

async function run(cmd: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/**
 * Asks each engine that has a `version_command` for its version and records the answer, so an
 * updated engine shows its new version with no edit to the profiles file. An engine whose
 * command fails, hangs or prints nothing keeps the version typed in the file.
 */
export async function askVersions(cfg: Config): Promise<Config> {
  await Promise.all(
    cfg.engines.map(async (e) => {
      if (!e.versionCommand) return;
      try {
        const p = Bun.spawn(e.versionCommand, { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(2000) });
        const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        const said = (out.trim() || err.trim()).split("\n")[0]; // llama.cpp prints its version on stderr
        if ((await p.exited) === 0 && said) e.version = said;
      } catch {
        // the command is not there: the typed version stands
      }
    }),
  );
  return cfg;
}

async function systemctl(...args: string[]): Promise<string> {
  const r = await run(["systemctl", "--user", ...args]);
  if (r.code !== 0) throw new Error(`systemctl ${args.join(" ")} failed: ${r.err.trim()}`);
  return r.out;
}

/** Runs a command on the user's terminal. Ctrl-C ends the command, not llmpick. */
export async function attach(cmd: string[]): Promise<number> {
  const quiet = () => {};
  process.on("SIGINT", quiet);
  try {
    return await Bun.spawn(cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
  } finally {
    process.off("SIGINT", quiet);
  }
}

const STATES: Record<string, Unit["state"]> = {
  active: "running",
  reloading: "running",
  activating: "starting",
  deactivating: "stopping",
  failed: "failed",
  inactive: "stopped", // also what systemd reports for a unit that does not exist
};

const stopped = (): Unit => ({ state: "stopped", pid: null, since: null, ram: null, cache: null, swap: null, exitCode: null });

/** The units of these profiles, from one systemctl call. */
async function linuxUnits(ids: string[]): Promise<Map<string, Unit>> {
  if (!ids.length) return new Map();
  const out = await systemctl(
    "show", ...ids.map(unitName), "--timestamp=unix",
    "-p", "Id,ActiveState,MainPID,ActiveEnterTimestamp,ControlGroup,MemorySwapCurrent,ExecMainStatus",
  );
  const found = new Map<string, Unit>();
  for (const block of out.trim().split("\n\n")) {
    const f = Object.fromEntries(block.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    const state = STATES[f.ActiveState];
    if (!state) throw new Error(`systemd reports ${f.Id} as "${f.ActiveState}", which llmpick does not know`);
    const live = state !== "stopped" && state !== "failed";
    const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);
    // systemd reports one memory total; the cgroup file separates the process's own memory from cached files.
    const stat = live ? await Bun.file(`/sys/fs/cgroup${f.ControlGroup}/memory.stat`).text() : "";
    const bytes = (key: string) => num(stat.match(new RegExp(`^${key} (\\d+)$`, "m"))?.[1] ?? "");
    found.set(f.Id, {
      state,
      pid: live ? num(f.MainPID) : null,
      since: live ? num(f.ActiveEnterTimestamp.replace(/^@/, "")) : null,
      ram: bytes("anon"),
      cache: bytes("file"),
      swap: live ? num(f.MemorySwapCurrent) : null,
      exitCode: state === "failed" ? num(f.ExecMainStatus) : null,
    });
  }
  return new Map(ids.map((id) => [id, found.get(unitName(id))!]));
}

async function darwinRam(pid: number): Promise<{ ram: number | null; since: number | null }> {
  const { out, code } = await run(["ps", "-o", "rss=,lstart=", "-p", String(pid)]);
  if (code !== 0 || !out.trim()) return { ram: null, since: null };
  const m = out.trim().match(/^(\d+)\s+(.+)$/);
  if (!m) return { ram: null, since: null };
  const since = Date.parse(m[2]);
  return { ram: Number(m[1]) * 1024, since: Number.isFinite(since) ? Math.floor(since / 1000) : null };
}

async function darwinUnit(id: string): Promise<Unit> {
  const printed = await run(["launchctl", "print", `${launchDomain()}/${jobLabel(id)}`]);
  if (printed.code !== 0) return stopped();
  const text = printed.out;
  const pid = Number(text.match(/^\s*pid = (\d+)/m)?.[1] ?? 0);
  const exitRaw = text.match(/^\s*last exit code = (\d+)/m)?.[1];
  const exitCode = exitRaw !== undefined ? Number(exitRaw) : null;
  if (pid > 0) {
    // The job's process is the bash script and the engine is its child. With no child the engine
    // has ended and the script is running its sync, as systemd's ExecStopPost runs while "deactivating".
    const engine = Number((await run(["pgrep", "-P", String(pid)])).out.trim().split("\n")[0]);
    if (!engine) return { ...stopped(), state: "stopping", pid };
    const mem = await darwinRam(engine);
    return { state: "running", pid: engine, since: mem.since, ram: mem.ram, cache: null, swap: null, exitCode: null };
  }
  if (exitCode && exitCode !== 0) return { ...stopped(), state: "failed", exitCode };
  return stopped();
}

async function darwinUnits(ids: string[]): Promise<Map<string, Unit>> {
  return new Map(await Promise.all(ids.map(async (id) => [id, await darwinUnit(id)] as const)));
}

async function units(ids: string[]): Promise<Map<string, Unit>> {
  return host() === "darwin" ? darwinUnits(ids) : linuxUnits(ids);
}

async function healthy(p: Profile): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${p.port}${p.engine.health}`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false; // nothing listening yet
  }
}

/** Unified memory in use, counted as Activity Monitor does: app memory, wired, and compressed. */
async function unified(): Promise<Gpu | null> {
  const { out, code } = await run(["vm_stat"]);
  if (code !== 0) return null;
  const page = Number(out.match(/page size of (\d+) bytes/)?.[1] ?? 16384);
  const pages = (what: string) => Number(out.match(new RegExp(`^${what}:\\s+(\\d+)`, "m"))?.[1] ?? 0);
  const used = pages("Anonymous pages") - pages("Pages purgeable") + pages("Pages wired down") + pages("Pages occupied by compressor");
  return { kind: "unified", used: Math.round((used * page) / MIB), total: Math.round(totalmem() / MIB), apps: [] };
}

async function gpu(): Promise<Gpu | null> {
  if (host() === "darwin") return unified();
  if (!Bun.which("nvidia-smi")) return null;
  const query = (what: string) => run(["nvidia-smi", `--query-${what}`, "--format=csv,noheader,nounits"]);
  const [mem, apps] = await Promise.all([query("gpu=memory.used,memory.total"), query("compute-apps=pid,used_memory,process_name")]);
  if (mem.code !== 0) return null;
  const cells = (text: string) => text.trim().split("\n").filter(Boolean).map((l) => l.split(",").map((s) => s.trim()));
  const [used, total] = cells(mem.out)[0].map(Number);
  return { kind: "vram", used, total, apps: cells(apps.out).map(([pid, mib, name]) => ({ pid: Number(pid), used: Number(mib), name })) };
}

function resolveBin(e: Engine): string | null {
  if (e.requires && !existsSync(e.requires)) return null;
  return e.bin.includes("/") ? (existsSync(e.bin) ? e.bin : null) : Bun.which(e.bin);
}

const MIB = 1024 * 1024;

/**
 * What a model takes on disk. A whole repo is its folder, counted only when it holds something
 * and `hf` has no unfinished file in it, so a broken-off download is "not downloaded".
 */
function onDisk(m: Model): (ModelFile & { size: number | null })[] {
  if (!m.whole) return m.files.map((f) => ({ ...f, size: statSync(f.path, { throwIfNoEntry: false })?.size ?? null }));
  const names = existsSync(m.dir) ? (readdirSync(m.dir, { recursive: true }) as string[]) : [];
  // stat follows links, so a folder of links into the hf cache counts as its files.
  const files = names.flatMap((name) => {
    const st = statSync(join(m.dir, name), { throwIfNoEntry: false });
    return st?.isFile() ? [{ name: relative(m.dir, join(m.dir, name)), size: st.size }] : [];
  });
  const unfinished = files.some((f) => f.name.endsWith(".incomplete"));
  const weights = files.filter((f) => !f.name.startsWith(".cache/"));
  const size = weights.reduce((sum, f) => sum + f.size, 0);
  return [{ key: "files", name: `${basename(m.dir)}/`, path: m.dir, size: weights.length && !unfinished ? size : null }];
}

/** Metal lets the GPU wire about 75% of unified memory by default; llama.cpp maps the model file, so its size counts against that. */
function memory(g: Gpu | null): Memory {
  if (g?.kind === "unified") return { total: totalmem(), gpu: Math.round(totalmem() * 0.75) };
  return { total: totalmem() + (g ? g.total * MIB : 0), gpu: g ? g.total * MIB : null };
}

function fit(files: { size: number | null }[], mem: Memory): ProfileStatus["fit"] {
  if (!files.length || files.some((f) => f.size === null)) return null;
  const bytes = files.reduce((sum, f) => sum + f.size!, 0);
  return bytes > mem.total ? "too big" : mem.gpu !== null && bytes > mem.gpu ? "tight" : "fits";
}

export async function snapshot(cfg: Config): Promise<Snapshot> {
  const [g, us] = await Promise.all([gpu(), units(cfg.profiles.map((p) => p.id))]);
  const mem = memory(g);
  const engines = cfg.engines.map((engine): EngineStatus => ({ engine, bin: resolveBin(engine) }));
  const models = cfg.models.map((model): ModelStatus => {
    const files = onDisk(model);
    return { model, files, fit: fit(files, mem) };
  });
  const profiles = await Promise.all(
    cfg.profiles.map(async (profile): Promise<ProfileStatus> => {
      const unit = us.get(profile.id)!;
      const m = models.find((x) => x.model === profile.model)!;
      return {
        profile,
        unit,
        healthy: unit.state === "running" && (await healthy(profile)),
        bin: engines.find((x) => x.engine === profile.engine)!.bin,
        files: m.files,
        fit: m.fit,
        vram: g?.apps.find((a) => a.pid === unit.pid)?.used ?? null, // unified memory has no per-program figure; `unit.ram` is it
        harnesses: unit.state === "running" ? connected(cfg.harnesses, endpoint(profile)) : [],
      };
    }),
  );
  return { profiles, engines, models, gpu: g, memory: mem, problems: [] };
}

export const endpoint = (p: Profile) => `http://127.0.0.1:${p.port}/v1`;

/**
 * What a harness needs to know about a serving profile. The server is asked,
 * since profiles.toml does not record it. Null when the server does not
 * answer; an engine that answers without these facts leaves them unknown.
 */
async function served(p: Profile): Promise<Served | null> {
  const res = await fetch(`${endpoint(p)}/models`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
  if (!res) return null;
  const model = res.ok ? (await res.json().catch(() => null))?.data?.[0] : undefined; // not a model list: nothing is known
  return {
    id: p.id,
    engine: p.engine.name,
    url: endpoint(p),
    context: Number.isInteger(model?.meta?.n_ctx) ? model.meta.n_ctx : null,
    inputs: model?.architecture?.input_modalities?.includes("image") ? ["text", "image"] : ["text"],
  };
}

/**
 * A snapshot, after making the harness configs match it: the entry describes
 * what is serving and is gone when nothing is. `serve` writes the entry
 * itself; this is for when it cannot, which is a server that ended (the
 * unit's stop hook), a power cut that skipped the hook, and a harness
 * installed after the server started.
 */
export async function sync(cfg: Config): Promise<Snapshot> {
  const snap = await snapshot(cfg);
  const s = snap.profiles.find((x) => x.unit.state === "running");
  const target = s?.healthy ? await served(s.profile) : null;
  if (s && !target) return snap; // running but not answering: loading or busy, so its entry stays as it is
  const { changed, problems } = connect(cfg.harnesses, target);
  return { ...(changed ? await snapshot(cfg) : snap), problems };
}

export const isLive = (s: ProfileStatus) => s.unit.state !== "stopped" && s.unit.state !== "failed";
export const missing = (s: ProfileStatus) => s.files.filter((f) => f.size === null);
/** Bytes of the model on disk; null until it is all downloaded. */
export const need = (s: ProfileStatus) => (!s.files.length || missing(s).length ? null : s.files.reduce((sum, f) => sum + f.size!, 0));
export const huggingFace = (m: Model) => m.repo && `https://huggingface.co/${m.repo}`;
export const live = (snap: Snapshot) => snap.profiles.filter(isLive);
export const statusOf = (snap: Snapshot, p: Profile) => snap.profiles.find((s) => s.profile.id === p.id)!;

/** What starting a profile takes right now. */
export type Plan =
  | { kind: "blocked"; why: string }
  | { kind: "download"; command: string[] }
  | { kind: "go"; stops: string[] }; // ids serving now, stopped first; may be the profile itself

/** Why the `hf` command cannot run here, or null when it can. */
export const noHf = (m: Model) =>
  Bun.which("hf") ? null : `hf is not installed (uv tool install huggingface_hub). ${huggingFace(m)}`;

export function plan(snap: Snapshot, s: ProfileStatus): Plan {
  const p = s.profile;
  const m = p.model;
  // Files first: fetching a model does not need its engine, so `download` asks this too.
  if (missing(s).length)
    return m.repo
      ? { kind: "download", command: ["hf", "download", m.repo, ...(m.whole ? [] : missing(s).map((f) => f.name)), "--local-dir", m.dir] }
      : { kind: "blocked", why: `${missing(s).map((f) => f.name).join(", ")} missing from ${m.dir}, and model ${m.id} has no repo to download from` };
  if (!s.bin) return { kind: "blocked", why: `${p.engine.name} is not installed (looked for ${p.engine.requires ?? p.engine.bin})` };
  if (s.fit === "too big") {
    const gb = (b: number) => `${(b / 1e9).toFixed(1)} GB`;
    return { kind: "blocked", why: `model ${m.id} is ${gb(need(s)!)}, more than this machine's ${gb(snap.memory.total)} of memory` };
  }
  return { kind: "go", stops: live(snap).map((x) => x.profile.id) };
}

async function stopOne(id: string): Promise<void> {
  if (host() === "linux") {
    await systemctl("stop", unitName(id));
    return;
  }
  await run(["launchctl", "bootout", `${launchDomain()}/${jobLabel(id)}`]);
  // bootout returns while the server is still shutting down; systemctl stop waits, so wait here too, or the next start finds the port taken.
  for (let tries = 0; tries < 300 && (await darwinUnit(id)).state === "running"; tries++) await Bun.sleep(100);
  try {
    unlinkSync(plistPath(id));
  } catch {
    // already gone
  }
}

/** Stops everything llmpick is serving and returns the ids it stopped. */
export async function stopAll(cfg: Config): Promise<{ stopped: string[]; problems: string[] }> {
  const stoppedIds = live(await snapshot(cfg)).map((s) => s.profile.id);
  for (const id of stoppedIds) await stopOne(id);
  // The unit's stop hook has synced already, unless an older llmpick started the unit or the hook's path has gone.
  return { stopped: stoppedIds, problems: (await sync(cfg)).problems };
}

export function logCommand(id: string, lines: number, follow: boolean): string[] {
  if (host() === "darwin") {
    const path = logPath(id);
    return follow ? ["tail", "-n", String(lines), "-F", path] : ["tail", "-n", String(lines), path];
  }
  return ["journalctl", "--user", "-u", unitName(id), "-o", "cat", "-n", String(lines), follow ? "-f" : "--no-pager"];
}

const logTail = async (id: string, lines: number) => (await run(logCommand(id, lines, false))).out.trimEnd();

async function portHolder(port: number): Promise<string | null> {
  if (host() === "darwin") {
    const { out } = await run(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN"]);
    const line = out.trim().split("\n")[1];
    if (!line) return null;
    const parts = line.split(/\s+/);
    return `${parts[0]} (pid ${parts[1]})`;
  }
  const { out } = await run(["ss", "-ltnpH", `sport = :${port}`]);
  if (!out.trim()) return null;
  const m = out.match(/\(\("([^"]+)",pid=(\d+)/);
  return m ? `${m[1]} (pid ${m[2]})` : "another user's process";
}

/**
 * The job's script: bash runs the engine as its child rather than exec'ing it, so bash is still
 * there when the engine ends, however it ends, to run `llmpick sync` and exit with the engine's
 * status (128+n for a signal, which launchd records as the exit code). bootout's SIGTERM reaches
 * bash, which passes it on and keeps waiting.
 */
function jobScript(bin: string, args: string[]): string {
  return [
    `${[bin, ...args].map(shWord).join(" ")} &`,
    `child=$!`,
    `trap 'kill -TERM $child 2>/dev/null' TERM INT`,
    // wait returns early when the trap runs; wait again until the engine has really gone.
    `while :; do wait $child; code=$?; kill -0 $child 2>/dev/null || break; done`,
    `${[...SELF, "sync"].map(shWord).join(" ")}`,
    `exit $code`,
  ].join("\n");
}

function writePlist(id: string, cfg: Config, p: Profile, bin: string): void {
  mkdirSync(unitDir(), { recursive: true });
  mkdirSync(logDir(), { recursive: true });
  const env = envKeys(cfg)
    .map((k) => `    <key>${xml(k)}</key><string>${xml(process.env[k]!)}</string>`)
    .join("\n");
  const cwd = p.engine.cwd ? `  <key>WorkingDirectory</key><string>${xml(p.engine.cwd)}</string>\n` : "";
  writeFileSync(
    plistPath(id),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(jobLabel(id))}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>${xml(jobScript(bin, p.args))}</string>
  </array>
${cwd}  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>StandardOutPath</key><string>${xml(logPath(id))}</string>
  <key>StandardErrorPath</key><string>${xml(logPath(id))}</string>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>KeepAlive</key><false/>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
`,
  );
}

async function startLinux(cfg: Config, p: Profile, bin: string): Promise<void> {
  const unit = unitName(p.id);
  await run(["systemctl", "--user", "reset-failed", unit]); // clears a crashed earlier run; an error means there was none
  const started = await run([
    "systemd-run", "--user", "--quiet", `--unit=${unit}`,
    `--description=llmpick ${p.id} (${p.engine.name} ${p.engine.version})`,
    // The stop hook has to find the same files this run did, so it gets the variables they are found through.
    ...envKeys(cfg).map((k) => `--setenv=${k}=${process.env[k]}`),
    // Runs however the server ends, a crash included, so harnesses stop being offered a dead model.
    `--property=ExecStopPost=-:${[...SELF, "sync"].map(word).join(" ")}`,
    ...(p.engine.cwd ? [`--working-directory=${p.engine.cwd}`] : []),
    "--", bin, ...p.args,
  ]);
  if (started.code !== 0) throw new UserError(`systemd would not start ${p.id}: ${started.err.trim()}`);
}

async function startDarwin(cfg: Config, p: Profile, bin: string): Promise<void> {
  await run(["launchctl", "bootout", `${launchDomain()}/${jobLabel(p.id)}`]);
  writePlist(p.id, cfg, p, bin);
  const started = await run(["launchctl", "bootstrap", launchDomain(), plistPath(p.id)]);
  if (started.code !== 0) throw new UserError(`launchd would not start ${p.id}: ${started.err.trim() || started.out.trim()}`);
  const kicked = await run(["launchctl", "kickstart", "-k", `${launchDomain()}/${jobLabel(p.id)}`]);
  if (kicked.code !== 0) throw new UserError(`launchd would not start ${p.id}: ${kicked.err.trim() || kicked.out.trim()}`);
}

/**
 * Serves this profile and nothing else: stops whatever llmpick is serving
 * (the card holds one model at a time), starts the profile, and returns once
 * it answers its health check. Throws if it cannot start or exits first.
 * Returns the harness configs it could not point at the new server, which is
 * no reason to call the start a failure.
 */
export async function serve(cfg: Config, p: Profile, onStage: (stage: string, detail: string) => void): Promise<string[]> {
  const snap = await snapshot(cfg);
  const s = statusOf(snap, p);
  const todo = plan(snap, s);
  if (todo.kind !== "go") throw new UserError(`Cannot start ${p.id}: ${todo.kind === "blocked" ? todo.why : "its files are not downloaded"}`);

  for (const id of todo.stops) {
    onStage(`stopping ${id}`, "");
    await stopOne(id);
  }
  const holder = await portHolder(p.port);
  if (holder) throw new UserError(`Cannot start ${p.id}: port ${p.port} is held by ${holder}, which llmpick did not start`);

  onStage(`starting ${p.id}`, "");
  if (host() === "darwin") await startDarwin(cfg, p, s.bin!);
  else await startLinux(cfg, p, s.bin!);

  for (let seconds = 0; ; seconds++) {
    const u = (await units([p.id])).get(p.id)!;
    if (u.state === "failed" || u.state === "stopped")
      // The first line has to stand alone: the dashboard shows only that one.
      throw new UserError(`${p.id} exited while starting${u.exitCode !== null ? ` (exit ${u.exitCode})` : ""}. See: llmpick logs ${p.id}\nLast output:\n${await logTail(p.id, 15)}`);
    const ready = (await healthy(p)) && (await served(p));
    if (ready) return connect(cfg.harnesses, ready).problems;
    if (seconds > READY_TIMEOUT_SECONDS)
      throw new UserError(`${p.id} is running but has not answered ${p.engine.health} after ${READY_TIMEOUT_SECONDS}s. See: llmpick logs ${p.id}`);
    onStage(`loading ${p.id}`, `${seconds}s  ${(await logTail(p.id, 1)).slice(0, 200)}`);
    await Bun.sleep(1000);
  }
}

export async function freeSpace(dir: string): Promise<string> {
  let d = dir; // the folder may not exist before the first download
  while (!existsSync(d)) d = d.replace(/\/[^/]*$/, "") || "/";
  const line = (await run(["df", "-Pk", d])).out.trim().split("\n").pop()!;
  const kb = Number(line.split(/\s+/)[3]);
  return Number.isFinite(kb) ? `${((kb * 1024) / 1e9).toFixed(1)} GB` : line;
}
