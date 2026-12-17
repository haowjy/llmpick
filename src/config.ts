// Reads profiles.toml into engines, models, the profiles that pair them, and harnesses.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { fill, names } from "./template";

export type Engine = {
  id: string;
  name: string;
  /** As typed in the profiles file, until `versionCommand` has been asked. */
  version: string;
  /** A command that prints the engine's version. */
  versionCommand?: string[];
  /** A path, or a command found on PATH. */
  bin: string;
  cwd?: string;
  /** A path that must exist for the engine to count as installed, when `bin` alone cannot tell. */
  requires?: string;
  /** The path that answers once the server can take requests. */
  health: string;
};

export type ModelFile = { key: string; name: string; path: string };

/** Weights on disk: named files in `dir`, or the whole folder. */
export type Model = {
  id: string;
  dir: string;
  /** Hugging Face repo to download from. */
  repo?: string;
  files: ModelFile[];
  /** `dir` is the whole model (MLX, safetensors): a [models] entry with a folder and no named files. */
  whole: boolean;
};

/** One thing to serve: an engine, the model it loads, a port and the engine's arguments. */
export type Profile = {
  id: string;
  engine: Engine;
  model: Model;
  port: number;
  context: string;
  note: string;
  args: string[];
  cache?: string;
  published?: string;
  local?: string;
};

/** What a harness entry may say about the model being served, written {name} in the entry. `context` is null when the server does not say. */
export type Served = { id: string; engine: string; url: string; context: number | null; inputs: string[] };
const SERVED = ["id", "engine", "url", "context", "inputs"] satisfies (keyof Served)[];

/** A coding harness whose config llmpick keeps pointed at what is serving. */
export type Harness = {
  name: string;
  /** Folders its config may be in; the first whose $VARIABLES are all set is the one. The harness is skipped if it does not exist. */
  dir: string[];
  /** Config file names in that folder; the first that exists is edited, else the first is created. */
  files: string[];
  /** Where llmpick's entry sits in that JSON file. */
  at: string[];
  /** What the harness calls the model, for people and scripts to type. */
  model: string;
  /** The entry, with {name} where a fact about the served model goes. */
  entry: object;
};

/** Every engine and model in the file, in its order, including those no profile uses; a profile written before [models] adds its own model. */
export type Config = { engines: Engine[]; models: Model[]; profiles: Profile[]; harnesses: Harness[] };

export class UserError extends Error {}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** ~/.config/llmpick/profiles.toml, unless LLMPICK_CONFIG names another file (for trying llmpick against dummy engines). */
export function configPath(): string {
  return process.env.LLMPICK_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "llmpick", "profiles.toml");
}

/**
 * Sets one string field of a profile in the profiles file, editing the text so comments and
 * layout stay as they are. The edited file must still load; if it doesn't, it is put back.
 */
export function setProfileField(id: string, key: string, value: string): void {
  const path = configPath();
  const before = readFileSync(path, "utf8");
  const lines = before.split("\n");
  const quoted = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = new RegExp(`^\\s*\\[profiles\\.(?:"${quoted}"|${quoted})\\]\\s*(#.*)?$`);
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) throw new UserError(`Could not find [profiles.${id}] in ${path}; add ${key} = ${JSON.stringify(value)} there yourself.`);
  let end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  if (end < 0) end = lines.length;
  const line = `${key} = ${JSON.stringify(value)}`;
  const at = lines.findIndex((l, i) => i > start && i < end && new RegExp(`^\\s*${key}\\s*=`).test(l));
  if (at >= 0) lines[at] = line;
  else {
    let last = start;
    for (let i = start + 1; i < end; i++) if (lines[i].trim() && !lines[i].trim().startsWith("#")) last = i;
    lines.splice(last + 1, 0, line);
  }
  writeFileSync(path, lines.join("\n"));
  try {
    loadConfig();
  } catch (e) {
    writeFileSync(path, before);
    throw new UserError(`Writing ${key} to ${path} broke it, so it was put back: ${(e as Error).message}`);
  }
}

export function loadConfig(): Config {
  const path = configPath();
  if (!existsSync(path)) throw new UserError(`No profiles file at ${path}. Create one with: llmpick init`);
  let raw: any;
  try {
    raw = Bun.TOML.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new UserError(`${path} is not valid TOML: ${(e as Error).message}`);
  }
  const bad = (where: string, what: string): never => {
    throw new UserError(`${path}: ${where} ${what}`);
  };

  const engines = new Map<string, Engine>();
  for (const [id, e] of Object.entries<any>(raw.engines ?? {})) {
    if (typeof e.bin !== "string") bad(`engines.${id}`, "needs `bin`");
    const cmd = e.version_command;
    if (cmd !== undefined && !(Array.isArray(cmd) && cmd.length && cmd.every((x) => typeof x === "string")))
      bad(`engines.${id}`, "needs `version_command` as a list of strings: a command and its arguments");
    engines.set(id, {
      id,
      name: e.name ?? id,
      version: e.version ?? "",
      versionCommand: cmd,
      bin: expandHome(e.bin),
      cwd: e.cwd ? expandHome(e.cwd) : undefined,
      requires: e.requires ? expandHome(e.requires) : undefined,
      health: e.health ?? "/health",
    });
  }

  // Inline models with no files have nothing to check, even when they name a repo.
  const readModel = (where: string, id: string, m: any, named: boolean): Model => {
    const dir: string = expandHome(m.dir ?? "");
    const files: ModelFile[] = Object.entries<any>(m.files ?? {}).map(([key, name]) => ({
      key,
      name: String(name),
      path: join(dir, String(name)),
    }));
    const whole = named && !!dir && !files.length;
    if ((files.length || (named && m.repo)) && !dir) bad(where, "needs `dir`, the folder its files are in");
    return { id, dir, repo: m.repo, files, whole };
  };
  const models = new Map<string, Model>();
  for (const [id, m] of Object.entries<any>(raw.models ?? {})) models.set(id, readModel(`models.${id}`, id, m, true));

  const entries = Object.entries<any>(raw.profiles ?? {});
  for (const [id, p] of entries) {
    if (p.model !== undefined) continue;
    const where = `profiles.${id}`;
    if (models.has(id)) bad(where, `shares its id with model "${id}"; use \`model = "${id}"\` to pair with that model`);
    models.set(id, readModel(where, id, p, false));
  }

  const profiles: Profile[] = [];
  for (const [id, p] of entries) {
    const where = `profiles.${id}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))
      bad(where, "has an id the supervisor cannot use; keep to letters, digits, . _ -");
    const engine = engines.get(p.engine) ?? bad(where, `names an unknown engine "${p.engine}"`);
    if (!Number.isInteger(p.port)) bad(where, "needs an integer `port`");
    if (!Array.isArray(p.args)) bad(where, "needs `args` as a list");
    const inline = ["dir", "files", "repo"].filter((k) => p[k] !== undefined);
    // A profile written before [models] existed carries its model itself; it still loads.
    const model =
      p.model === undefined ? models.get(id)!
      : inline.length ? bad(where, `names model "${p.model}" and also has ${inline.join(", ")}; those belong on the model`)
      : (models.get(p.model) ?? bad(where, `names an unknown model "${p.model}"`));
    let cache: string | undefined;
    if (p.cache !== undefined) {
      // clear-cache empties it, so it must not depend on the directory llmpick runs from.
      const path = typeof p.cache === "string" ? expandHome(p.cache) : "";
      if (!isAbsolute(path)) bad(where, "needs `cache` as a folder path that starts with / or ~/");
      cache = resolvePath(path);
    }
    const values: Record<string, string> = { port: String(p.port), dir: model.dir };
    if (cache) values.cache = cache;
    for (const f of model.files) values[f.key] = f.path;
    for (const k of names(p.args))
      if (!Object.hasOwn(values, k))
        bad(
          where,
          k === "cache"
            ? "uses {cache} in args, which needs `cache` on the profile"
            : `uses {${k}} in args, which is not port, dir, cache or a file name`,
        );
    const args: string[] = fill(p.args.map(String), values);
    profiles.push({
      id,
      engine,
      model,
      port: p.port,
      context: p.context ?? "",
      note: p.note ?? "",
      args,
      cache,
      published: p.published,
      local: p.local,
    });
  }
  if (!profiles.length) throw new UserError(`${path} defines no profiles`);

  const strings = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string");
  const harnesses = Object.entries<any>(raw.harnesses ?? {}).map(([name, h]): Harness => {
    const where = `harnesses.${name}`;
    for (const k of ["dir", "files", "at"]) if (!strings(h[k])) bad(where, `needs \`${k}\` as a list of strings`);
    if (typeof h.model !== "string") bad(where, "needs `model`, the name the harness calls the model");
    if (typeof h.entry !== "object" || h.entry === null) bad(where, "needs an `entry` table");
    for (const k of names(h.entry)) if (!(SERVED as string[]).includes(k)) bad(where, `uses {${k}} in entry, which is not one of ${SERVED.join(", ")}`);
    return { name, dir: h.dir, files: h.files, at: h.at, model: h.model, entry: h.entry };
  });
  return { engines: [...engines.values()], models: [...models.values()], profiles, harnesses };
}

function haystack(p: Profile): string {
  const m = p.model;
  return [p.id, p.engine.id, p.engine.name, p.engine.version, m.id, m.repo ?? "", ...m.files.map((f) => f.name)].join(" ");
}

export function matchText(terms: string[]): (text: string) => boolean {
  const want = terms.map((t) => t.toLowerCase()).filter(Boolean);
  return (text) => {
    const lower = text.toLowerCase();
    return want.every((t) => lower.includes(t));
  };
}

/** Profiles whose text contains every term: so a model's id finds its engines, and an engine's id its models. No terms matches everything. */
export function search(cfg: Config, terms: string[]): Profile[] {
  const matches = matchText(terms);
  return cfg.profiles.filter((p) => matches(haystack(p)));
}

/** The one profile the terms name: an exact id, or the only search match. */
export function resolve(cfg: Config, terms: string[]): Profile {
  const ids = cfg.profiles.map((p) => p.id).join(", ");
  if (!terms.length) throw new UserError(`Name a profile. Profiles: ${ids}`);
  const exact = cfg.profiles.find((p) => p.id === terms.join(" "));
  if (exact) return exact;
  const hits = search(cfg, terms);
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new UserError(`No profile matches "${terms.join(" ")}". Profiles: ${ids}`);
  throw new UserError(
    `"${terms.join(" ")}" matches ${hits.length} profiles: ${hits.map((p) => p.id).join(", ")}. Use one id.`,
  );
}
