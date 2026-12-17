// What is serving, and starting and stopping it.
//
// Each served profile is a user job the OS supervises: a systemd user unit
// `llmpick-<id>.service` on Linux, or a launchd job `dev.llmpick.<id>` on
// macOS. The supervisor holds the truth about what runs, so llmpick keeps no
// state file: a server outlives the shell that started it, and status is
// correct after a crash or a reboot.

import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { basename, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { type Config, type Engine, type Harness, type Model, type ModelFile, type Profile, type Served, UserError, configPath } from "./config";
import type { Measure } from "./bench";
import { connect, connected, variables } from "./harness";

const READY_TIMEOUT_SECONDS = 900;
const DARWIN_TERM_SECONDS = 10;
const DARWIN_STOP_SECONDS = 30;
const DARWIN_EXIT_SECONDS = 60;
/** How to run llmpick again: the compiled executable alone, or bun and this source. */
export const SELF = Bun.main.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, Bun.main];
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
  last: Measure | null; // the last request's speed, from the engine's log; llama.cpp writes it, others don't
  cache: number | null; // bytes on disk in profile.cache; null when the profile has no cache folder or it is refused
  cacheRefused: string | null; // why profile.cache is neither measured nor cleared (it holds something to keep); null when fine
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
  /** Its files, or for a whole-folder model its folder; size in bytes, null when not (fully) downloaded. */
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
        // Some engines log before the version; llama.cpp can print the version on stderr.
        const lines = [out, err].flatMap((stream) => stream.split("\n").map((line) => line.trim())).filter(Boolean);
        const names = [e.name, e.id].map((name) => `${name.toLowerCase()} `);
        const said = lines.find((line) => /^version:\s*\S/i.test(line))
          ?? lines.find((line) => {
            const lower = line.toLowerCase();
            const name = names.find((prefix) => lower.startsWith(prefix));
            return /^(?:version[: ]+)?(?:build\s+\d|v?\d|b\d)/.test(name ? lower.slice(name.length) : lower);
          })
          ?? lines[0];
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
/** Opens a web page or a folder in the desktop's own app (the browser, Finder or the file manager). */
export function reveal(target: string): void {
  Bun.spawn([host() === "darwin" ? "open" : "xdg-open", target], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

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

const printJob = (id: string) => run(["launchctl", "print", `${launchDomain()}/${jobLabel(id)}`]);

async function darwinEngine(jobPid: number, p: Profile): Promise<Pick<Unit, "pid" | "ram" | "since"> | null> {
  const bin = p.engine.bin.includes("/") ? p.engine.bin : Bun.which(p.engine.bin);
  if (!bin) return null;
  const children = (await run(["pgrep", "-P", String(jobPid)])).out.trim().split(/\s+/).filter(Boolean);
  if (!children.length) return null;
  const { out } = await run(["ps", "-ww", "-p", children.join(","), "-o", "pid=,rss=,lstart=,command="]);
  const expected = [bin, ...p.args].join(" ");
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+((?:\S+\s+){4}\S+)\s+(.+)$/);
    if (!m) continue;
    const [, pid, rss, started, command] = m;
    // A shebang adds the interpreter before the engine command (for example mlx_lm.server).
    if (command !== expected && !command.endsWith(` ${expected}`)) continue;
    const since = Date.parse(started);
    return { pid: Number(pid), ram: Number(rss) * 1024, since: Number.isFinite(since) ? Math.floor(since / 1000) : null };
  }
  return null;
}

async function darwinUnit(p: Profile): Promise<Unit> {
  const printed = await printJob(p.id);
  if (printed.code !== 0) return stopped();
  const text = printed.out;
  const pid = Number(text.match(/^\s*pid = (\d+)/m)?.[1] ?? 0);
  const exitRaw = text.match(/^\s*last exit code = (\d+)/m)?.[1];
  const exitCode = exitRaw !== undefined ? Number(exitRaw) : null;
  if (pid > 0) {
    // The bash job also has children during cleanup; only the engine counts as running.
    const engine = await darwinEngine(pid, p);
    return engine ? { ...stopped(), ...engine, state: "running" } : { ...stopped(), state: "stopping" };
  }
  if (exitCode) return { ...stopped(), state: "failed", exitCode };
  return stopped();
}

async function units(profiles: Profile[]): Promise<Map<string, Unit>> {
  if (host() === "linux") return linuxUnits(profiles.map((p) => p.id));
  return new Map(await Promise.all(profiles.map(async (p) => [p.id, await darwinUnit(p)] as const)));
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
 * What a model takes on disk. A whole-folder model is counted only when it holds something
 * and `hf` has no unfinished file in it, so a broken-off download is "not downloaded".
 */
function onDisk(m: Model): (ModelFile & { size: number | null })[] {
  if (!m.whole) return m.files.map((f) => ({ ...f, size: statSync(f.path, { throwIfNoEntry: false })?.size ?? null }));
  const names = statSync(m.dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(m.dir, { encoding: "utf8", recursive: true }) : [];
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

/**
 * Total bytes of regular files inside `dir`; 0 when the folder is missing. Links are not
 * followed (Bun's recursive readdir follows them), so the size is what clearing would free, and
 * a link to a large tree or back up the folder costs nothing on each poll.
 */
function dirBytes(dir: string, budget = { left: CACHE_MAX_ENTRIES }): number {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0; // missing, not a folder, or unreadable: nothing llmpick can count or clear
  }
  budget.left -= entries.length;
  if (budget.left < 0) throw new UserError(`it holds over ${CACHE_MAX_ENTRIES.toLocaleString("en-US")} files, more than a prompt cache; is it set one folder too high?`);
  let total = 0;
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) total += dirBytes(path, budget);
    else if (e.isFile()) total += lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
  }
  return total;
}

/** An engine's prompt cache holds tens of files; a folder with more is someone else's, and walking it on every poll would be slow. */
const CACHE_MAX_ENTRIES = 10_000;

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
  const [g, us] = await Promise.all([gpu(), units(cfg.profiles)]);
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
        last: unit.state === "running" ? lastRequest(await logTail(profile.id, 400)) : null,
        ...cacheStatus(cfg, profile),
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
    return { kind: "blocked", why: `model ${m.id} is ${gb(need(s)!)}, more than this machine's ${(snap.memory.total / 2 ** 30).toFixed(1)} GB of memory` };
  }
  return { kind: "go", stops: live(snap).map((x) => x.profile.id) };
}

function signalProcess(pid: number | null, signal: 0 | "SIGKILL"): boolean {
  if (pid === null) return false;
  try {
    return process.kill(pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw e;
  }
}

async function stopOne(p: Profile): Promise<void> {
  const { id } = p;
  if (host() === "linux") {
    await systemctl("stop", unitName(id));
    return;
  }
  // bootout can return before shutdown, or forget a child that outlives its job.
  const { pid } = await darwinUnit(p);
  await run(["launchctl", "bootout", `${launchDomain()}/${jobLabel(id)}`]);
  const deadline = performance.now() + DARWIN_STOP_SECONDS * 1000;
  while (signalProcess(pid, 0) || (await printJob(id)).code === 0) {
    if (performance.now() >= deadline) {
      const killed = signalProcess(pid, "SIGKILL");
      throw new UserError(`Could not complete the stop of ${id} within ${DARWIN_STOP_SECONDS}s after bootout${killed ? `; sent SIGKILL to engine pid ${pid}` : ""}.`);
    }
    await Bun.sleep(100);
  }
  if (existsSync(plistPath(id))) unlinkSync(plistPath(id));
}

/** Stops everything llmpick is serving and returns the ids it stopped. */
export async function stopAll(cfg: Config): Promise<{ stopped: string[]; problems: string[] }> {
  const serving = live(await snapshot(cfg));
  for (const s of serving) await stopOne(s.profile);
  // The unit's stop hook has synced already, unless an older llmpick started the unit or the hook's path has gone.
  return { stopped: serving.map((s) => s.profile.id), problems: (await sync(cfg)).problems };
}

export function logCommand(id: string, lines: number, follow: boolean): string[] {
  if (host() === "darwin") {
    const path = logPath(id);
    return follow ? ["tail", "-n", String(lines), "-F", path] : ["tail", "-n", String(lines), path];
  }
  return ["journalctl", "--user", "-u", unitName(id), "-o", "cat", "-n", String(lines), follow ? "-f" : "--no-pager"];
}

const logTail = async (id: string, lines: number) => (await run(logCommand(id, lines, false))).out.trimEnd();

/** The last request's speed from llama.cpp's timing lines ("prompt eval time = … tokens per second"). */
function lastRequest(log: string): Measure | null {
  const line = (re: RegExp) => [...log.matchAll(re)].pop();
  const rate = "=\\s*[\\d.]+ ms /\\s*(\\d+) tokens .*?([\\d.]+) tokens per second";
  const p = line(new RegExp(`prompt eval time ${rate}`, "g"));
  const g = line(new RegExp(`(?<!prompt )eval time ${rate}`, "g"));
  if (!p || !g || g.index! < p.index!) return null;
  return { prompt: Number(p[1]), promptRate: Number(p[2]), gen: Number(g[1]), genRate: Number(g[2]) };
}

/** The context size the server reports, when it does (llama.cpp's /v1/models). */
export async function servedContext(p: Profile): Promise<number | null> {
  return (await served(p))?.context ?? null;
}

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
 * bash, which gives the engine time to exit before sending KILL, within launchd's ExitTimeOut.
 */
function jobScript(bin: string, args: string[]): string {
  return [
    `${[bin, ...args].map(shWord).join(" ")} &`,
    `child=$!`,
    `stop_engine() {`,
    `  trap '' TERM INT`,
    `  kill -TERM "$child" 2>/dev/null`,
    `  local deadline=$((SECONDS + ${DARWIN_TERM_SECONDS}))`,
    `  while kill -0 "$child" 2>/dev/null; do`,
    `    if (( SECONDS >= deadline )); then kill -KILL "$child" 2>/dev/null; break; fi`,
    `    sleep 0.1`,
    `  done`,
    `  wait "$child"; code=$?`,
    `}`,
    `trap stop_engine TERM INT`,
    // The trap's wait has the engine's exit status; the interrupted outer wait does not.
    `wait "$child"; code=\${code:-$?}`,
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
  <key>ExitTimeOut</key><integer>${DARWIN_EXIT_SECONDS}</integer>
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
export async function serve(cfg: Config, p: Profile, onStage: (stage: string, detail: string) => void, cancel?: AbortSignal): Promise<string[]> {
  const snap = await snapshot(cfg);
  cancel?.throwIfAborted();
  const s = statusOf(snap, p);
  const todo = plan(snap, s);
  if (todo.kind !== "go") throw new UserError(`Cannot start ${p.id}: ${todo.kind === "blocked" ? todo.why : "its files are not downloaded"}`);

  for (const id of todo.stops) {
    onStage(`stopping ${id}`, "");
    await stopOne(snap.profiles.find((s) => s.profile.id === id)!.profile);
    cancel?.throwIfAborted();
  }
  const holder = await portHolder(p.port);
  cancel?.throwIfAborted();
  if (holder) throw new UserError(`Cannot start ${p.id}: port ${p.port} is held by ${holder}, which llmpick did not start`);

  onStage(`starting ${p.id}`, "");
  if (host() === "darwin") await startDarwin(cfg, p, s.bin!);
  else await startLinux(cfg, p, s.bin!);

  for (let seconds = 0; ; seconds++) {
    const u = (await units([p])).get(p.id)!;
    cancel?.throwIfAborted();
    if (u.state === "failed" || u.state === "stopped") {
      const tail = await logTail(p.id, 15);
      cancel?.throwIfAborted();
      // The first line has to stand alone: the dashboard shows only that one.
      throw new UserError(`${p.id} exited while starting${u.exitCode !== null ? ` (exit ${u.exitCode})` : ""}. See: llmpick logs ${p.id}\nLast output:\n${tail}`);
    }
    const ready = u.state === "running" && (await healthy(p)) && (await served(p));
    cancel?.throwIfAborted();
    if (ready) return connect(cfg.harnesses, ready).problems;
    if (seconds > READY_TIMEOUT_SECONDS)
      throw new UserError(`${p.id} is running but has not answered ${p.engine.health} after ${READY_TIMEOUT_SECONDS}s. See: llmpick logs ${p.id}`);
    const tail = await logTail(p.id, 1);
    cancel?.throwIfAborted();
    onStage(`loading ${p.id}`, `${seconds}s  ${tail.slice(0, 200)}`);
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

/**
 * The profile's cache folder, once it is safe to empty: a folder that holds nothing llmpick
 * knows to keep. A cache set one folder too high (~/.cache, the models folder, a bin folder)
 * would take what lives beside it, so it may not hold the home folder, the profiles file, or any
 * engine's program or model's files, whichever profile uses them.
 */
export function safeCacheDir(cfg: Config, p: Profile): string {
  if (!p.cache) throw new UserError(`${p.id} has no cache folder. Set \`cache\` on [profiles.${p.id}] in ${configPath()}.`);
  const st = statSync(p.cache, { throwIfNoEntry: false });
  if (!st) return p.cache; // nothing there to delete
  if (!st.isDirectory()) throw new UserError(`Cache path ${p.cache} on ${p.id} is not a folder.`);
  const real = realpathSync(p.cache);
  const kept = [
    homedir(),
    configPath(),
    ...cfg.engines.flatMap((e) => [resolveBin(e), e.requires, e.cwd]),
    ...cfg.models.flatMap((m) => [m.dir, ...m.files.map((f) => f.path)]),
  ].filter((x): x is string => !!x);
  for (const path of kept) {
    const abs = existsSync(path) ? realpathSync(path) : resolvePath(path);
    const rel = relative(real, abs);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)))
      throw new UserError(`Refusing to clear cache folder ${p.cache} of ${p.id}: it holds ${abs}.`);
  }
  return p.cache;
}

/** A cache folder is measured only once it passes the same check as clearing: a folder set too high (/, ~/.cache) would make every poll walk it. */
function cacheStatus(cfg: Config, p: Profile): { cache: number | null; cacheRefused: string | null } {
  if (!p.cache) return { cache: null, cacheRefused: null };
  try {
    const dir = safeCacheDir(cfg, p);
    try {
      return { cache: dirBytes(dir), cacheRefused: null };
    } catch (e) {
      if (e instanceof UserError) throw new UserError(`Refusing to clear cache folder ${p.cache} of ${p.id}: ${e.message}`);
      throw e;
    }
  } catch (e) {
    if (!(e instanceof UserError)) throw e;
    return { cache: null, cacheRefused: e.message };
  }
}

function emptyDir(dir: string): void {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
}

export type ClearResult = { path: string; freed: number; problems: string[] };

/**
 * Empties a profile's prompt cache folder. If the profile is live, stops it first (the engine
 * may write its cache out as it ends), empties the folder, and starts it again through `serve`.
 */
export async function clearCache(
  cfg: Config,
  p: Profile,
  onStage: (stage: string, detail: string) => void,
  cancel?: AbortSignal,
): Promise<ClearResult> {
  const dir = safeCacheDir(cfg, p);
  const snap = await snapshot(cfg);
  cancel?.throwIfAborted();
  const status = statusOf(snap, p);
  if (status.cacheRefused) throw new UserError(status.cacheRefused); // before stopping anything
  const wasLive = isLive(status);
  if (wasLive) {
    onStage(`stopping ${p.id}`, "");
    await stopOne(p); // a cancel here still clears: it only gives up the restart
  }
  // Measure after stopping so bytes flushed to disk on SIGTERM are counted too.
  const freed = dirBytes(dir);
  emptyDir(dir);
  if (!wasLive) return { path: dir, freed, problems: [] };
  cancel?.throwIfAborted();
  const problems = await serve(cfg, p, onStage, cancel);
  return { path: dir, freed, problems };
}
