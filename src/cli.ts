#!/usr/bin/env bun
// llmpick: choose which local model is served, and see and stop what is.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import guide from "../AGENTS.md" with { type: "text" };
import profilesGuide from "../docs/profiles.md" with { type: "text" };
import darwinProfiles from "../profiles.darwin.toml" with { type: "text" };
import example from "../profiles.example.toml" with { type: "text" };
import { version } from "../package.json";
import { REPLY, SIZES, measure, sizeLabel } from "./bench";
import { type Config, type Profile, UserError, configPath, loadConfig, resolve, search, setProfileField } from "./config";
import { type ProfileStatus, type Snapshot, askVersions, attach, clearCache, endpoint, servedContext, freeSpace, huggingFace, isLive, live, logCommand, missing, noHf, plan, safeCacheDir, serve, snapshot, statusOf, stopAll, sync } from "./runtime";
import { COLUMNS, type Row, ago, bold, cacheSize, clearCacheQuestion, detail, dim, engineDetail, engineLabel, modelDetail, harnessLine, memoryLine, mib, pad, phase, rates, red, shortPath, speed, stopQuestion, visible } from "./ui";

const HELP = `llmpick: choose which local model is served, and see and stop what is.

  llmpick                     dashboard (in a terminal); otherwise the same as status
  llmpick status              what is serving now, and what holds the GPU
  llmpick stop                stop what is serving
  llmpick start <profile>     serve it; stops whatever llmpick is serving first
  llmpick restart             stop and start what is serving
  llmpick logs [profile]      server output; -f to follow, -n N for N lines
  llmpick ls [terms]          all profiles, or those matching the terms
  llmpick show <id>           a profile in full; or a model (files, disk use, engines) or
                              an engine (program, version, models); --model/--engine when
                              a profile has the same id
  llmpick download <profile>  fetch the profile's missing model files
  llmpick clear-cache <profile>  delete the profile's prompt cache on disk (restarts if serving)
  llmpick bench [profile]     measure its speed here (starting it if needed) and offer to
                              save it as the profile's measured speed
  llmpick init                write a starter profiles file to edit
  llmpick help profiles       print the profiles file guide
  llmpick agents              print the guide for coding agents: commands, output, cautions
  llmpick sync                point harnesses at what is serving (llmpick does this itself)

  <profile> is an id, or words that match exactly one profile (llmpick start ink 5.4).
  -y, --yes   do not ask before stopping, downloading or clearing cache
  --json      machine-readable output for status and ls
  --version   print the version

Engines and models are defined in ~/.config/llmpick/profiles.toml.`;

const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;

const toJson = (s: ProfileStatus) => ({
  id: s.profile.id,
  engine: `${s.profile.engine.name} ${s.profile.engine.version}`.trim(),
  model: s.profile.model.id,
  state: phase(s).word,
  endpoint: endpoint(s.profile),
  pid: s.unit.pid,
  since: s.unit.since,
  vram_mib: s.vram,
  harnesses: s.harnesses.map((h) => ({ name: h.name, model: h.model })),
  ...(s.profile.cache ? { cache: { path: s.profile.cache, bytes: s.cache ?? 0, ...(s.cacheRefused ? { refused: s.cacheRefused } : {}) } } : {}),
});

/** A harness config llmpick could not update is worth saying, and no reason to fail the command. */
const warn = (problems: string[]) => problems.forEach((m) => console.error(`Harness not updated: ${m}`));

function printStatus(snap: Snapshot, json: boolean) {
  const serving = live(snap);
  const crashed = snap.profiles.filter((s) => s.unit.state === "failed");
  if (json)
    return console.log(JSON.stringify({ serving: serving.map(toJson), crashed: crashed.map((s) => s.profile.id), gpu: snap.gpu, problems: snap.problems }, null, 2));
  warn(snap.problems);

  if (!serving.length) console.log(`Nothing is serving. ${dim("Start a profile: llmpick start <profile>   List them: llmpick ls")}`);
  for (const s of serving) {
    const ph = phase(s);
    console.log(`${ph.dot} ${bold(s.profile.id)}  ${ph.label}${s.unit.since ? ` for ${ago(s.unit.since)}` : ""}`);
    console.log(`  endpoint  ${endpoint(s.profile)}`);
    if (harnessLine(s)) console.log(`  model     ${harnessLine(s)}`);
    console.log(`  engine    ${engineLabel(s)}`);
    if (s.unit.pid !== null) console.log(`  process   pid ${s.unit.pid}`);
    console.log(`  memory    ${memoryLine(s, snap.gpu)}`);
    if (s.last) console.log(`  last      ${rates(s.last)}`);
    console.log(`  stop      llmpick stop        ${dim("logs: llmpick logs -f")}`);
  }
  for (const s of crashed) console.log(`${phase(s).dot} ${bold(s.profile.id)}  ${phase(s).label}  ${dim(`see: llmpick logs ${s.profile.id}`)}`);

  const g = snap.gpu;
  if (!g) return;
  console.log(`\n${g.kind === "unified" ? "Memory" : "GPU"}  ${mib(g.used)} of ${mib(g.total)} in use${g.kind === "unified" ? dim("  (unified: the GPU shares it with every program)") : ""}`);
  for (const a of g.apps) {
    const ours = serving.find((s) => s.unit.pid === a.pid);
    console.log(`     ${pad(mib(a.used), 8)} ${a.name.split("/").pop()} (pid ${a.pid})${ours ? dim(`  ${ours.profile.id}`) : ""}`);
  }
}

function printList(list: ProfileStatus[], json: boolean) {
  if (json) return console.log(JSON.stringify(list.map(toJson), null, 2));
  const idW = Math.max(COLUMNS.id.length, ...list.map((s) => s.profile.id.length));
  const speedW = Math.max(COLUMNS.speed.length, ...list.map((s) => visible(speed(s))));
  console.log(dim(`  ${pad(COLUMNS.id, idW)}  ${pad(COLUMNS.state, 14)}  ${pad(COLUMNS.speed, speedW)}  ${COLUMNS.engine}`));
  for (const s of list) console.log(`${phase(s).dot} ${pad(bold(s.profile.id), idW)}  ${pad(phase(s).label, 14)}  ${pad(speed(s), speedW)}  ${dim(engineLabel(s))}`);
}

function printRows(title: string, rows: Row[]) {
  console.log(title);
  for (const [k, v] of rows) console.log(`  ${pad(dim(k), 10)} ${v.replaceAll("\n", "\n" + " ".repeat(13))}`);
}

/** `show`: a profile by id, else a model or an engine by id, else the one profile the words match. */
function show(cfg: Config, snap: Snapshot, terms: string[]) {
  const id = terms.join(" ");
  const m = snap.models.find((x) => x.model.id === id);
  const e = snap.engines.find((x) => x.engine.id === id);
  if (!cfg.profiles.some((p) => p.id === id)) {
    if (m) return printRows(`${bold(m.model.id)} ${dim("model")}`, modelDetail(m, snap));
    if (e) return printRows(`${bold(e.engine.name)} ${dim("engine")}`, engineDetail(e, snap));
  }
  const s = statusOf(snap, resolve(cfg, terms));
  printRows(`${phase(s).dot} ${bold(s.profile.id)}`, detail(s, snap));
  if (m && m.model === s.profile.model) console.log(dim(`  Files and disk use: llmpick show --model ${m.model.id}`));
}

async function main() {
  const { values: flags, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      yes: { type: "boolean", short: "y", default: false },
      json: { type: "boolean", default: false },
      model: { type: "boolean", default: false },
      engine: { type: "boolean", default: false },
      follow: { type: "boolean", short: "f", default: false },
      lines: { type: "string", short: "n", default: "60" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", default: false },
    },
  });
  if (flags.help) return console.log(HELP);
  if (flags.version) return console.log(version);
  const [cmd, ...terms] = positionals;
  if (cmd === "help") return console.log(terms[0] === "profiles" ? profilesGuide : HELP);
  if (cmd === "agents") return console.log(guide);
  if (cmd === "init") {
    const path = configPath();
    if (existsSync(path)) throw new UserError(`${path} already exists; edit it instead.`);
    mkdirSync(dirname(path), { recursive: true });
    const apple = process.platform === "darwin";
    const body = apple
      ? example.replace(/\[engines\.llamacpp\][\s\S]*?(?=\n# HARNESSES)/, `${darwinProfiles.trim()}\n\n`)
      : example;
    // The Mac starter replaces the example's engine, model and profile blocks; never write the Linux one on a Mac.
    if (apple && body === example) throw new Error("the Mac starter no longer fits into profiles.example.toml");
    writeFileSync(path, body);
    const next = apple
      ? "Starter: Apple Silicon. qwen3-14b on mlx-lm first, the same model as GGUF on llama.cpp second.\nInstall mlx-lm (uv tool install mlx-lm) and the hf command, then: llmpick download qwen3-14b-mlx-4bit"
      : "Starter: Linux, llama.cpp with GPU offload.\nPut llama-server on PATH, install the hf command, then: llmpick download qwen3-14b-q4";
    return console.log(`Wrote ${path}\n${next}`);
  }
  const cfg = await askVersions(loadConfig());
  // Asks only a person: a script or agent that runs a command means it.
  const confirm = (question: string) => flags.yes || !tty || /^y(es)?$/i.test((prompt(`${question} [y/N]`) ?? "").trim());

  async function start(p: Profile, sure: boolean) {
    const snap = await snapshot(cfg);
    const todo = plan(snap, statusOf(snap, p));
    if (todo.kind === "blocked") throw new UserError(`Cannot start ${p.id}: ${todo.why}`);
    if (todo.kind === "download") throw new UserError(`${p.id} is not downloaded. Run: llmpick download ${p.id}   (${huggingFace(p.model)})`);
    const question = stopQuestion(p.id, todo.stops);
    if (question && !sure && !confirm(question)) return;
    let shown = "";
    const problems = await serve(cfg, p, (stage) => {
      if (stage !== shown) console.log(dim(stage));
      shown = stage;
    });
    printStatus({ ...(await snapshot(cfg)), problems }, flags.json);
  }

  switch (cmd) {
    case undefined:
      if (tty) return (await import("./tui")).dashboard(cfg);
    // Without a terminal there is no dashboard to show.
    case "status":
      return printStatus(await sync(cfg), flags.json);
    case "sync": {
      const { problems } = await sync(cfg);
      if (problems.length) throw new UserError(problems.map((m) => `Harness not updated: ${m}`).join("\n"));
      return;
    }
    case "ls": {
      const snap = await snapshot(cfg);
      const hits = search(cfg, terms).map((p) => statusOf(snap, p));
      if (!hits.length) throw new UserError(`No profile matches "${terms.join(" ")}"`);
      return printList(hits, flags.json);
    }
    case "show": {
      const snap = await snapshot(cfg);
      if (flags.model || flags.engine) {
        const id = terms.join(" ");
        const m = flags.model && snap.models.find((x) => x.model.id === id);
        const e = flags.engine && snap.engines.find((x) => x.engine.id === id);
        if (m) return printRows(`${bold(m.model.id)} ${dim("model")}`, modelDetail(m, snap));
        if (e) return printRows(`${bold(e.engine.name)} ${dim("engine")}`, engineDetail(e, snap));
        const ids = flags.model ? snap.models.map((x) => x.model.id) : snap.engines.map((x) => x.engine.id);
        throw new UserError(`No ${flags.model ? "model" : "engine"} "${id}". ${flags.model ? "Models" : "Engines"}: ${ids.join(", ")}`);
      }
      return show(cfg, snap, terms);
    }
    case "start":
      return start(resolve(cfg, terms), false);
    case "restart": {
      const [serving] = live(await snapshot(cfg));
      if (!serving) throw new UserError("Nothing is serving, so there is nothing to restart");
      return start(serving.profile, true);
    }
    case "stop": {
      const { stopped, problems } = await stopAll(cfg);
      console.log(stopped.length ? `Stopped ${stopped.join(", ")}.` : "Nothing is serving.");
      return warn(problems);
    }
    case "logs": {
      const id = terms.length ? resolve(cfg, terms).id : live(await snapshot(cfg))[0]?.profile.id;
      if (!id) throw new UserError("Nothing is serving. Name a profile to see its last run: llmpick logs <profile>");
      process.exitCode = await attach(logCommand(id, Number(flags.lines), flags.follow));
      return;
    }
    case "download": {
      const p = resolve(cfg, terms);
      const snap = await snapshot(cfg);
      const s = statusOf(snap, p);
      const m = p.model;
      if (!missing(s).length) return console.log(`${p.id}: model ${m.id} is already in ${m.dir}`);
      const todo = plan(snap, s);
      if (todo.kind !== "download") throw new UserError(`Cannot download ${p.id}: ${todo.kind === "blocked" ? todo.why : "nothing is missing"}`);
      const command = todo.command;
      const cannot = noHf(m);
      if (cannot) throw new UserError(cannot);
      console.log(`${huggingFace(m)}\n${dim("$")} ${command.join(" ")}\n${dim(`${await freeSpace(m.dir)} free in ${m.dir}`)}`);
      if (confirm("Download now?")) process.exitCode = await attach(command);
      return;
    }
    case "clear-cache": {
      const p = resolve(cfg, terms);
      const dir = safeCacheDir(cfg, p);
      const snap = await snapshot(cfg);
      const s = statusOf(snap, p);
      if (s.cacheRefused) throw new UserError(s.cacheRefused);
      if (!s.cache && !isLive(s)) return console.log(`Cache for ${p.id} is already empty (${shortPath(dir)}).`);
      if (!confirm(clearCacheQuestion(s))) return;
      let shown = "";
      const res = await clearCache(cfg, p, (stage) => {
        if (stage !== shown) console.log(dim(stage));
        shown = stage;
      });
      console.log(
        res.freed
          ? `Cleared ${cacheSize(res.freed)} from ${shortPath(res.path)}.`
          : `Cleared cache for ${p.id} (${shortPath(res.path)} was empty).`,
      );
      return warn(res.problems);
    }
    case "bench": {
      const snap = await snapshot(cfg);
      const p = terms.length ? resolve(cfg, terms) : live(snap)[0]?.profile;
      if (!p) throw new UserError("Nothing is serving. Name the profile to measure: llmpick bench <profile>");
      if (!statusOf(snap, p).healthy) {
        if (!confirm(`${p.id} is not serving. Start it to measure it?`)) return;
        await start(p, false);
        if (!statusOf(await snapshot(cfg), p).healthy) return;
      }
      const context = await servedContext(p);
      const sizes = SIZES.filter((n) => !context || n + REPLY < context);
      console.log(`Measuring ${bold(p.id)}: ${REPLY} tokens after a ${sizes.map(sizeLabel).join(" and a ")} prompt.${context ? dim(`  (context ${context.toLocaleString()})`) : ""}`);
      await measure(endpoint(p), 64); // the first request after loading is slow
      const gens: number[] = [];
      let last: { promptRate: number } | undefined;
      for (const n of sizes) {
        // A long prompt on a slow machine takes minutes; say so before waiting.
        const rate = gens.length ? last?.promptRate : undefined;
        if (rate && n / rate > 30) console.log(dim(`  ${sizeLabel(n)} prompt: about ${Math.ceil(n / rate / 60)} min at ${Math.round(rate)} tok/s reading`));
        try {
          const m = await measure(endpoint(p), n);
          last = m;
          console.log(`  ${pad(sizeLabel(n), 4)} ${rates(m)}`);
          gens.push(m.genRate);
        } catch (e) {
          console.log(`  ${pad(sizeLabel(n), 4)} ${red(`failed: ${(e as Error).message}`)}`);
          break;
        }
      }
      if (!gens.length) throw new UserError(`Could not measure ${p.id}.`);
      const value = gens.map((r) => String(Math.round(r))).join(" / ");
      console.log(dim(`Generation tok/s at ${sizes.slice(0, gens.length).map(sizeLabel).join(" / ")} prompt tokens. ${p.id} is still serving; llmpick stop stops it.`));
      if (p.local === value) return;
      if (confirm(`Save local = "${value}" to ${p.id} in ${configPath()}?`)) {
        setProfileField(p.id, "local", value);
        console.log(`Saved. It shows as ${p.id}'s measured speed.`);
      }
      return;
    }
    default:
      throw new UserError(`"${cmd}" is not a command. See llmpick --help`);
  }
}

main().catch((e) => {
  if (e instanceof UserError || e?.code?.startsWith?.("ERR_PARSE_ARGS")) console.error(e.message);
  else console.error(red("llmpick failed: ") + (e?.stack ?? e));
  process.exit(1);
});
