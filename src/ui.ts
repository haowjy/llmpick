// Wording and formatting shared by the commands and the dashboard.

import { type Engine } from "./config";
import { type EngineStatus, type ModelStatus, type ProfileStatus, type Snapshot, endpoint, huggingFace, missing, need } from "./runtime";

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

/** The question to ask before serving a profile, or null when nothing has to stop. */
export function stopQuestion(id: string, stops: string[]): string | null {
  if (!stops.length) return null;
  return stops.length === 1 && stops[0] === id ? `Restart ${id}?` : `Stop ${stops.join(", ")} and start ${id}?`;
}

type Rows = [string, string][];
const collect = () => {
  const rows: Rows = [];
  return { rows, add: (label: string, value: string | undefined) => void (value && rows.push([label, value])) };
};

/** A model's size on disk, or that it is not downloaded, and how it compares with this machine's memory. */
export function modelSummary(m: ModelStatus): string {
  if (m.files.some((f) => f.size === null)) return yellow("not downloaded");
  const size = gb(m.files.reduce((sum, f) => sum + (f.size ?? 0), 0));
  return m.fit === "too big" ? red(`${size}  won't fit`) : m.fit === "tight" ? yellow(`${size}  tight`) : size;
}

/** One line per profile: its marker, the other side of the pairing, its state, and its id when that differs from the model's. */
function pairings(list: ProfileStatus[], name: (s: ProfileStatus) => string): string | undefined {
  if (!list.length) return undefined;
  const w = Math.max(...list.map((s) => visible(name(s))));
  return list.map((s) => `${phase(s).dot} ${pad(name(s), w)}  ${phase(s).label}${s.profile.id === s.profile.model.id ? "" : dim(`  ${s.profile.id}`)}`).join("\n");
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
  add("folder", m.model.dir);
  add("from", huggingFace(m.model));
  if (present.length < m.files.length && m.model.repo && list.length) add("download", `llmpick download ${list[0].profile.id}`);
  add("engines", pairings(list, (s) => engineLabel(s)) ?? dim("none set up: add a profile for it"));
  return rows;
}

/** Everything about one engine: where its program is, its version, and the models set up on it. */
export function engineDetail(e: EngineStatus, snap: Snapshot): Rows {
  const { rows, add } = collect();
  add("state", e.bin ? "installed" : red(`not installed (${e.engine.requires ?? e.engine.bin})`));
  add("program", e.bin ?? e.engine.bin);
  add("version", e.engine.version);
  add("models", pairings(snap.profiles.filter((s) => s.profile.engine === e.engine), (s) => s.profile.model.id) ?? dim("none set up: add a profile for it"));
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
  add("model", `${p.model.id}  ${modelSummary(m)}`);
  add("engine", `${engineLabel(s)}  ${s.bin ? dim(s.bin) : red(`not installed (${p.engine.requires ?? p.engine.bin})`)}`);
  if (missing(s).length && p.model.repo) add("download", `llmpick download ${p.id}`);
  add("context", p.context);
  add("published", p.published && `${p.published} ${dim("tok/s")}`);
  add("measured", p.local && `${p.local} ${dim("tok/s here")}`);
  // One option per line: it reads better than a wrapped line and survives a narrow terminal.
  add("command", [p.engine.bin, ...p.args].map((a) => (/[\s"'$]/.test(a) ? JSON.stringify(a) : a)).join(" ").replace(/ (?=-)/g, "\n  "));
  add("note", p.note);
  return rows;
}
