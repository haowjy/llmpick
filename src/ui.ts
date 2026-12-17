// Wording and formatting shared by the commands and the dashboard.

import { homedir } from "node:os";
import type { Measure } from "./bench";
import { type Engine } from "./config";
import { type EngineStatus, type ModelStatus, type ProfileStatus, type Snapshot, endpoint, huggingFace, isLive, missing, need } from "./runtime";

const color = !!process.stdout.isTTY && !process.env.NO_COLOR;
const sgr = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
export const bold = sgr("1");
export const dim = sgr("2");
export const red = sgr("31");
export const green = sgr("32");
export const yellow = sgr("33");

export const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
export const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - visible(s)));

export const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
export const mib = (m: number) => `${(m / 1024).toFixed(1)} GB`;
const memSize = (bytes: number) => (bytes < 100e6 ? `${Math.max(1, Math.round(bytes / 1e6))} MB` : gb(bytes));

export function cacheSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1e6) return `${Math.round(bytes / 1e3)} KB`;
  if (bytes < 100e6) return `${Math.round(bytes / 1e6)} MB`;
  return gb(bytes);
}

export function shortPath(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function ago(epochSeconds: number): string {
  const s = Math.max(0, Math.round(Date.now() / 1000 - epochSeconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  const h = Math.floor(s / 3600);
  return h < 48 ? `${h}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/**
 * How each state looks. The marker tells states apart by shape as well as colour;
 * a `faint` state also dims unselected rows in the dashboard's list.
 */
const LOOK = {
  serving: { dot: "●", paint: green },
  loading: { dot: "●", paint: yellow },
  starting: { dot: "●", paint: yellow },
  stopping: { dot: "●", paint: yellow },
  crashed: { dot: "✗", paint: red },
  available: { dot: "○", paint: (text: string) => text },
  "not downloaded": { dot: "·", paint: dim, faint: true },
  "engine missing": { dot: "·", paint: dim, faint: true },
  "won't fit": { dot: "·", paint: dim, faint: true },
} satisfies Record<string, { dot: string; paint: (text: string) => string; faint?: true }>;

/** A profile's standing: the plain word (also the JSON `state`), and its marker and label as shown. */
export function phase(s: ProfileStatus): { word: string; dot: string; label: string; faint: boolean } {
  const u = s.unit;
  const word: keyof typeof LOOK =
    u.state === "running" ? (s.healthy ? "serving" : "loading")
    : u.state === "starting" || u.state === "stopping" ? u.state
    : u.state === "failed" ? "crashed"
    : !s.bin ? "engine missing"
    : missing(s).length ? "not downloaded"
    : s.fit === "too big" ? "won't fit"
    : "available";
  const look: { dot: string; paint: (text: string) => string; faint?: true } = LOOK[word];
  return { word, dot: look.paint(look.dot), label: look.paint(u.exitCode === null ? word : `${word} (exit ${u.exitCode})`), faint: !!look.faint };
}

/** Where a serving profile's memory is: VRAM/RAM/swap/cache on Linux, or model size and RSS on a Mac's unified memory. */
export function memoryLine(s: ProfileStatus, gpu?: Snapshot["gpu"]): string {
  if (gpu?.kind === "unified") {
    const bytes = need(s);
    const parts = [
      bytes !== null ? `${gb(bytes)} model` : "",
      s.unit.ram ? `${memSize(s.unit.ram)} RSS` : "",
      s.profile.context ? dim(`${s.profile.context} context`) : "",
    ];
    return parts.filter(Boolean).join("   ");
  }
  const parts = [
    s.vram ? `${mib(s.vram)} VRAM` : "",
    s.unit.ram ? `${memSize(s.unit.ram)} RAM` : "",
    s.unit.swap ? yellow(`${memSize(s.unit.swap)} in swap`) : "",
    s.unit.cache ? dim(`${memSize(s.unit.cache)} file cache`) : "",
  ];
  return parts.filter(Boolean).join("   ");
}

/** What each harness calls a serving profile, harnesses that share a name together: "llmpick/local in pi, opencode". Empty when none has it. */
export function harnessLine(s: ProfileStatus): string {
  const models = [...new Set(s.harnesses.map((h) => h.model))];
  return models.map((m) => `${m} ${dim(`in ${s.harnesses.filter((h) => h.model === m).map((h) => h.name).join(", ")}`)}`).join("   ");
}

/** Shortens raw `version_command` output (e.g. "version: 1.0.0-dev (build 12359, commit ...)" -> "b12359") for compact display. */
export function shortVersion(e: Engine): string {
  let v = e.version.trim();
  if (!v) return "";
  const build = v.match(/\bbuild\s+(\d+)\b/i);
  if (build) return `b${build[1]}`;
  for (const prefix of [e.name, e.id]) {
    if (prefix && v.toLowerCase().startsWith(`${prefix.toLowerCase()} `)) v = v.slice(prefix.length).trim();
  }
  v = v.replace(/^version[: ]+\s*/i, "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  if (v.length > 24) v = v.split(/\s+/)[0].slice(0, 24);
  return /^\d+$/.test(v) ? `b${v}` : v;
}

export const engineTitle = (e: Engine) => `${e.name} ${shortVersion(e)}`.trim();
export const engineLabel = (s: ProfileStatus) => engineTitle(s.profile.engine);

/** Labels for the columns of a profile list, in the order both front ends show them. */
export const COLUMNS = { id: "profile", model: "model", state: "state", speed: "tok/s", engine: "engine" };

/** The headline speed for a list row, in tok/s: measured here if known, else the published figure, dimmed and marked "pub". */
export function speed(s: ProfileStatus): string {
  const p = s.profile;
  const head = (text: string | undefined) => text?.split("/")[0].trim().replace(/\d+\.\d+/g, (n) => String(Math.round(Number(n)))) ?? "";
  if (p.local) return head(p.local);
  return /^[\d-]+$/.test(head(p.published)) ? dim(`${head(p.published)} pub`) : "";
}

/** One request's speed: "25 tok/s writing 128 tokens, 520 tok/s reading 3,012". */
export const rates = (m: Measure) =>
  `${Math.round(m.genRate)} tok/s ${dim(`writing ${m.gen.toLocaleString()} tokens`)}, ${Math.round(m.promptRate)} tok/s ${dim(`reading ${m.prompt.toLocaleString()}`)}`;

/** The question to ask before serving a profile, or null when nothing has to stop. */
export function stopQuestion(id: string, stops: string[]): string | null {
  if (!stops.length) return null;
  return stops.length === 1 && stops[0] === id ? `Restart ${id}?` : `Stop ${stops.join(", ")} and start ${id}?`;
}

/** The question to ask before clearing a profile's prompt cache. */
export function clearCacheQuestion(s: ProfileStatus): string {
  const p = s.profile;
  const what = s.cache ? `${cacheSize(s.cache)} cache` : "cache";
  return isLive(s) ? `Stop ${p.id}, clear ${what}, and restart it?` : `Clear ${what} for ${p.id}?`;
}

/**
 * Where a detail row leads when chosen in the dashboard: another thing's details, a page or
 * folder opened outside, a download, or clearing a prompt cache. The command line prints the rows and ignores this.
 */
export type Go = { to: "profile" | "model" | "engine"; id: string } | { open: string } | { download: string } | { clearCache: string };
export type Row = [label: string, value: string, go?: Go];
type Rows = Row[];
const collect = () => {
  const rows: Rows = [];
  return { rows, add: (label: string, value: string | undefined, go?: Go) => void (value && rows.push(go ? [label, value, go] : [label, value])) };
};

/** A model's size on disk, or that it is not downloaded, and how it compares with this machine's memory. */
export function modelSummary(m: ModelStatus): string {
  if (m.files.some((f) => f.size === null)) return yellow("not downloaded");
  const size = gb(m.files.reduce((sum, f) => sum + (f.size ?? 0), 0));
  return m.fit === "too big" ? red(`${size}  won't fit`) : m.fit === "tight" ? yellow(`${size}  tight`) : size;
}

/**
 * One row per profile, labelled only on the first: its marker, the other side of the pairing,
 * its state, its speed, and its id when that differs from the model's. Each leads to the profile.
 */
function pairings(add: ReturnType<typeof collect>["add"], label: string, list: ProfileStatus[], name: (s: ProfileStatus) => string) {
  if (!list.length) return add(label, dim("none set up: add a profile for it"));
  const w = Math.max(...list.map((s) => visible(name(s))));
  const sw = Math.max(...list.map((s) => visible(phase(s).label)));
  for (const [i, s] of list.entries()) {
    const sp = speed(s);
    add(i ? " " : label, `${phase(s).dot} ${pad(name(s), w)}  ${pad(phase(s).label, sw)}${sp ? `  ${sp} tok/s` : ""}${s.profile.id === s.profile.model.id ? "" : dim(`  ${s.profile.id}`)}`, { to: "profile", id: s.profile.id });
  }
}

/** Everything about one model: its files, where they come from, what they take on disk, and the engines set up for it. */
export function modelDetail(m: ModelStatus, snap: Snapshot): Rows {
  const { rows, add } = collect();
  const list = snap.profiles.filter((s) => s.profile.model === m.model);
  const present = m.files.filter((f) => f.size !== null);
  // The machine's memory in the meter's units (1024³), so "48 GB" reads the same in both places.
  const room = mib(snap.memory.total / 2 ** 20);
  add("state", present.length < m.files.length ? yellow("not downloaded") : m.fit === "too big" ? red(`won't fit: more than this machine's ${room}`) : m.fit === "tight" ? yellow(`downloaded, tight: more than the GPU holds`) : `downloaded, fits in ${room}`);
  for (const f of m.files) add(f.key, f.size === null ? `${red("✗")} ${f.name} ${red("missing")}` : `${green("✓")} ${f.name} ${dim(gb(f.size))}`);
  add("on disk", present.length ? gb(present.reduce((sum, f) => sum + f.size!, 0)) : "nothing yet");
  add("folder", m.model.dir, { open: m.model.dir });
  const page = huggingFace(m.model);
  add("from", page, page ? { open: page } : undefined);
  if (present.length < m.files.length && m.model.repo && list.length) add("download", `llmpick download ${list[0].profile.id}`, { download: list[0].profile.id });
  pairings(add, "engines", list, (s) => engineLabel(s));
  return rows;
}

/** Everything about one engine: where its program is, its version, and the models set up on it. */
export function engineDetail(e: EngineStatus, snap: Snapshot): Rows {
  const { rows, add } = collect();
  add("state", e.bin ? "installed" : red(`not installed (${e.engine.requires ?? e.engine.bin})`));
  add("program", e.bin ?? e.engine.bin);
  add("version", e.engine.version);
  pairings(add, "models", snap.profiles.filter((s) => s.profile.engine === e.engine), (s) => s.profile.model.id);
  return rows;
}

/** Everything about one profile: how it runs. Its model's files are in the model's details. */
export function detail(s: ProfileStatus, snap: Snapshot): Rows {
  const p = s.profile;
  const { rows, add } = collect();
  const m = snap.models.find((x) => x.model === p.model)!;
  // First, because the dashboard's list shows only a marker and this is where the word is.
  add("state", phase(s).label + (s.unit.since ? ` for ${ago(s.unit.since)}` : ""));
  add("endpoint", endpoint(p));
  add("model", `${p.model.id}  ${modelSummary(m)}`, { to: "model", id: p.model.id });
  add("engine", `${engineLabel(s)}  ${s.bin ? dim(s.bin) : red(`not installed (${p.engine.requires ?? p.engine.bin})`)}`, { to: "engine", id: p.engine.id });
  if (missing(s).length && p.model.repo) add("download", `llmpick download ${p.id}`, { download: p.id });
  add("context", p.context);
  if (p.cache) {
    if (s.cacheRefused) add("cache", `${red("not measured")}  ${dim(shortPath(p.cache))}  ${dim(s.cacheRefused)}`);
    else {
      const size = s.cache ? cacheSize(s.cache) : dim("empty");
      add("cache", `${size}  ${dim(shortPath(p.cache))}`, s.cache || isLive(s) ? { clearCache: p.id } : undefined);
    }
  }
  add("published", p.published && `${p.published} ${dim("tok/s")}`);
  add("measured", p.local ? `${p.local} ${dim("tok/s here")}` : dim(`not yet: llmpick bench ${p.id}`));
  if (s.last) add("last request", rates(s.last));
  // One option per line: it reads better than a wrapped line and survives a narrow terminal.
  add("command", [p.engine.bin, ...p.args].map((a) => (/[\s"'$]/.test(a) ? JSON.stringify(a) : a)).join(" ").replace(/ (?=-)/g, "\n  "));
  add("note", p.note);
  return rows;
}
