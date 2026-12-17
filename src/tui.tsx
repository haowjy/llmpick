// The dashboard: what is serving on top, a picker below, one key per action.
// The picker lists models (or engines; tab switches). Enter on one swaps the list for its
// pairings: a model's engines, or an engine's models. Enter there starts that profile; esc goes back.
// The pairings and one profile's details share the same place; space switches between them.
// Lines put what matters first, so a narrow terminal cuts the least important text.

import { useEffect, useRef, useState } from "react";
import { Box, Text, render, useApp, useInput, useWindowSize } from "ink";
import Spinner from "ink-spinner";
import { type Config, matchText, search } from "./config";
import { SELF, type EngineStatus, type ModelStatus, type ProfileStatus, type Snapshot, attach, clearCache, endpoint, reveal, isLive, live, logCommand, missing, noHf, plan, serve, snapshot, stopAll, sync } from "./runtime";
import { COLUMNS, type Go, type Row, ago, cacheSize, clearCacheQuestion, detail, dim, engineDetail, modelDetail, engineLabel, engineTitle, gb, harnessLine, memoryLine, mib, pad, phase, shortPath, speed, stopQuestion, visible } from "./ui";

type Flash = { text: string; error: boolean };
type View = "model" | "engine";
/** A heading names a model or an engine; the pairings under it are the rows the cursor moves over. */
type Group = { key: string; title: string; state: string; faint: boolean; rows: ProfileStatus[] };
type Ask = { text: string; yes: () => void };
type Action = { kind: "start"; cancel: AbortController } | { kind: "stop" };

/** A bordered region. One that may `clip` gives up its last rows when the terminal is too short. */
function Panel(props: { title: string; right?: string; color?: string; clip?: boolean; children: React.ReactNode }) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={props.color ?? "gray"} paddingX={1} flexShrink={props.clip ? 1 : 0} overflow="hidden">
      <Box justifyContent="space-between" flexShrink={0}>
        <Text bold color={props.color}>{props.title}</Text>
        <Text dimColor>{props.right}</Text>
      </Box>
      {props.children}
    </Box>
  );
}

/** How full the memory models load into is (the card, or a Mac's unified memory). Sheds its parts as the terminal narrows. */
function GpuMeter({ gpu, serving, room }: { gpu: Snapshot["gpu"]; serving: ProfileStatus[]; room: number }) {
  if (!gpu) return <Text dimColor>no GPU reading</Text>;
  const label = gpu.kind === "unified" ? "memory" : "GPU";
  const cells = room >= 70 ? 16 : 8;
  const full = Math.max(0, Math.min(cells, Math.round((gpu.used / gpu.total) * cells)));
  // Dedicated VRAM held by other programs warns that the card is busy; on unified memory every program shares it.
  const other = gpu.kind === "vram" && room >= 96 ? gpu.used - serving.reduce((sum, s) => sum + (s.vram ?? 0), 0) : 0;
  return (
    <Text wrap="truncate-end">
      <Text dimColor>{other >= 100 ? `${mib(other)} used by other programs   ` : ""}{label} </Text>
      {room >= 44 ? <Text color={gpu.used / gpu.total > 0.9 ? "yellow" : "green"}>{"█".repeat(full)}</Text> : null}
      {room >= 44 ? <Text dimColor>{"░".repeat(cells - full)} </Text> : null}
      <Text>{mib(gpu.used)} of {mib(gpu.total)}</Text>
    </Text>
  );
}

/** A key hint. Every hint keeps its place; one that does nothing right now is dimmed. */
function Key({ k, what, off, last }: { k: string; what: string; off?: boolean; last?: boolean }) {
  return (
    <Text dimColor={off}>
      <Text bold={!off}>{k}</Text>
      <Text dimColor>{`\u00a0${what}`}</Text>
      {last ? "" : "  "}
    </Text>
  );
}

function modelState(m: ModelStatus): { state: string; faint: boolean } {
  const size = m.files.every((f) => f.size !== null) && m.files.length ? gb(m.files.reduce((sum, f) => sum + f.size!, 0)) : "";
  if (m.files.some((f) => f.size === null)) return { state: "not downloaded", faint: true };
  if (m.fit === "too big") return { state: `${size} won't fit`, faint: true };
  return { state: m.fit === "tight" ? `${size} tight` : size, faint: false };
}

/** Pads to exactly w columns, cutting with "…" when longer. */
const cut = (t: string, w: number) => (t.length > w ? `${t.slice(0, Math.max(0, w - 1))}…` : pad(t, w));

function groups(snap: Snapshot, view: View, matches: Set<string>, headingMatches: (text: string) => boolean): Group[] {
  const out: Group[] =
    view === "model"
      ? snap.models.map((m) => ({ key: m.model.id, title: m.model.id, ...modelState(m), rows: snap.profiles.filter((s) => s.profile.model === m.model) }))
      : snap.engines.map((e: EngineStatus) => ({
          key: e.engine.id,
          title: engineTitle(e.engine),
          state: e.bin ? "installed" : `not installed (${e.engine.requires ?? e.engine.bin})`,
          faint: !e.bin,
          rows: snap.profiles.filter((s) => s.profile.engine === e.engine),
        }));
  return out.flatMap((g) => {
    if (!g.rows.length) return headingMatches(`${g.key} ${g.title}`) ? [g] : [];
    const rows = g.rows.filter((s) => matches.has(s.profile.id));
    return rows.length ? [{ ...g, rows }] : [];
  });
}

type Target = { title: string; rows: Row[] };
/** The details of a profile, model or engine, by id; null when it has gone from the config. */
function describe(snap: Snapshot, at: Extract<Go, { to: string }>): Target | null {
  if (at.to === "profile") {
    const s = snap.profiles.find((x) => x.profile.id === at.id);
    return s ? { title: `${s.profile.id}  profile`, rows: detail(s, snap) } : null;
  }
  if (at.to === "model") {
    const m = snap.models.find((x) => x.model.id === at.id);
    return m ? { title: `${m.model.id}  model`, rows: modelDetail(m, snap) } : null;
  }
  const e = snap.engines.find((x) => x.engine.id === at.id);
  return e ? { title: `${engineTitle(e.engine)}  engine`, rows: engineDetail(e, snap) } : null;
}
const goWhat = (go: Go | undefined) =>
  !go ? "—"
  : "to" in go ? `${go.to} details`
  : "open" in go ? (go.open.startsWith("http") ? "open page" : "open folder")
  : "download" in go ? "download"
  : "clear cache";

function App({ cfg, first }: { cfg: Config; first: Snapshot }) {
  const { exit, suspendTerminal } = useApp();
  const { columns, rows } = useWindowSize();
  const [snap, setSnap] = useState(first);
  const [selected, setSelected] = useState(first.profiles[0].profile.id);
  /** The model or engine the cursor is on in the first list, and the one whose pairings are open (null: none). */
  const [groupSel, setGroupSel] = useState(first.profiles.find(isLive)?.profile.model.id ?? "");
  const [picked, setPicked] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [filtering, setFiltering] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  /** The detail row the cursor is on, and the details opened from details (enter), newest last; esc goes back through them. */
  const [detailSel, setDetailSel] = useState(0);
  const [trail, setTrail] = useState<Extract<Go, { to: string }>[]>([]);
  const [view, setView] = useState<View>("model");
  const [flash, setFlash] = useState<Flash | null>(first.problems.length ? { text: `Harness not updated: ${first.problems[0]}`, error: true } : null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const working = useRef<Action | null>(null);
  const away = useRef(false);
  const listScroll = useRef(0);

  const refresh = async () => {
    if (away.current) return;
    const next = await snapshot(cfg);
    if (!away.current) setSnap(next);
  };
  useEffect(() => {
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, []);

  const terms = filter.split(/\s+/);
  const matches = new Set(search(cfg, terms).map((p) => p.id));
  const grouped = groups(snap, view, matches, matchText(terms));
  const curGroup = grouped.find((g) => g.key === groupSel) ?? grouped[0];
  const open = picked === null ? undefined : grouped.find((g) => g.key === picked);
  const list = open?.rows ?? []; // the pairings the cursor moves over
  const cur: ProfileStatus | undefined = open && (list.find((s) => s.profile.id === selected) ?? list[0]);
  const serving = live(snap);
  const crashed = snap.profiles.filter((s) => s.unit.state === "failed");
  const todo = cur && plan(snap, cur);
  // Details follow the cursor (the pairing when one is open, else the model or engine it is on),
  // unless a detail row was followed to something else.
  const at: Extract<Go, { to: string }> | null = trail.at(-1) ?? (cur ? { to: "profile", id: cur.profile.id } : curGroup ? { to: view, id: curGroup.key } : null);
  const target = at && describe(snap, at);
  const detailRows = detailOpen && target ? target.rows : [];
  const row = detailRows[Math.min(detailSel, detailRows.length - 1)];
  const deeper = !!row?.[2] && "to" in row[2];
  const closeDetails = () => (setDetailOpen(false), setTrail([]), setDetailSel(0));

  const say = (text: string, error = false) => setFlash({ text: text.split("\n")[0], error });
  /** How an action ended: its message, or the harness config that could not follow it. The panels already show that it worked. */
  const ended = (text: string, problems: string[]) => (problems.length ? void say(`Harness not updated: ${problems[0]}`, true) : text);

  /** Runs one action at a time, showing progress, then reports how it ended. */
  async function act(action: Action, label: string, fn: () => Promise<string | void>) {
    if (working.current) return;
    working.current = action;
    setBusy(label);
    setFlash(null);
    try {
      const msg = await fn();
      if (msg) say(msg);
    } catch (e) {
      say((e as Error).message, true);
    }
    working.current = null;
    setBusy(null);
    await refresh();
  }

  /** Hands the terminal to a command, then takes it back. */
  async function handOff(cmd: string[], intro: string, pauseAfter: boolean): Promise<number> {
    let code = 1;
    away.current = true;
    await suspendTerminal(async () => {
      console.log(dim(intro));
      code = await attach(cmd);
      if (pauseAfter) {
        console.log(dim(`\n${code === 0 ? "Done" : `Exited with ${code}`}. Press any key to return to llmpick.`));
        await attach(["bash", "-c", "read -rsn1"]);
      }
    });
    away.current = false;
    await refresh();
    return code;
  }

  /** Enter and r: serve the profile, after whatever that takes first. */
  function start(s: ProfileStatus) {
    const p = s.profile;
    const planResult = plan(snap, s);
    if (planResult.kind === "blocked") return say(`Cannot start ${p.id}: ${planResult.why}`, true);
    if (planResult.kind === "download") {
      const cmd = planResult.command;
      const cannot = noHf(p.model);
      if (cannot) return say(cannot, true);
      const what = p.model.files.length ? `${missing(s).length} file${missing(s).length > 1 ? "s" : ""}` : "repo";
      return setAsk({
        text: `Download ${p.model.id} (${what} from ${p.model.repo})?`,
        yes: async () => {
          const code = await handOff(cmd, `$ ${cmd.join(" ")}`, true);
          say(code === 0 ? `Downloaded ${p.id}. Enter starts it.` : `Download failed (exit ${code}).`, code !== 0);
        },
      });
    }
    const go = () => {
      const cancel = new AbortController();
      return act({ kind: "start", cancel }, `starting ${p.id}`, async () => {
        try {
          const problems = await serve(cfg, p, (stage, info) => setBusy(info ? `${stage} · ${info}` : stage), cancel.signal);
          return ended(`${p.id} is ready at ${endpoint(p)}.`, problems);
        } catch (e) {
          if (!cancel.signal.aborted || e !== cancel.signal.reason) throw e;
          setBusy(`stopping ${p.id}`);
          return stop(p.id);
        }
      });
    };
    const question = stopQuestion(p.id, planResult.stops);
    if (question) setAsk({ text: question, yes: go });
    else go();
  }

  async function stop(cancelledStart?: string) {
    const { stopped, problems } = await stopAll(cfg);
    const names = stopped.join(", ") || cancelledStart;
    return ended(names ? `Stopped ${names}.` : "Nothing is serving.", problems);
  }

  function stopServing() {
    const action = working.current;
    if (action?.kind === "start") {
      working.current = { kind: "stop" };
      action.cancel.abort();
      return;
    }
    if (action) return;
    if (!serving.length) return say("Nothing is serving.");
    const names = serving.map((s) => s.profile.id).join(", ");
    setAsk({ text: `Stop ${names}?`, yes: () => act({ kind: "stop" }, `stopping ${names}`, () => stop()) });
  }

  /** Enter on a model or engine: show its pairings, the cursor on the one serving if any. */
  function pick(g: Group) {
    if (!g.rows.length) return say(`No ${view === "model" ? "engine" : "model"} is set up for ${g.key}. Add a profile for it to profiles.toml.`, true);
    setSelected((g.rows.find(isLive) ?? g.rows[0]).profile.id);
    setPicked(g.key);
  }

  /** Tab: the other list, with the cursor on the open profile's engine or model, or on the first. */
  function swapView() {
    const next: View = view === "model" ? "engine" : "model";
    setGroupSel(cur ? (next === "model" ? cur.profile.model.id : cur.profile.engine.id) : "");
    setPicked(null);
    setView(next);
  }

  /** Enter on a detail row: open what it names, open its page or folder outside, fetch the model, or clear its prompt cache. */
  function follow(go: Go | undefined) {
    if (!go) return;
    if ("to" in go) return (setTrail([...trail, go]), setDetailSel(0));
    if ("open" in go) return (reveal(go.open), say(`Opened ${go.open}`));
    if ("download" in go) {
      const s = snap.profiles.find((x) => x.profile.id === go.download);
      if (s && !working.current) start(s);
      return;
    }
    const s = snap.profiles.find((x) => x.profile.id === go.clearCache);
    if (s && !working.current) clearProfileCache(s);
  }

  function clearProfileCache(s: ProfileStatus) {
    const p = s.profile;
    const liveNow = isLive(s);
    setAsk({
      text: clearCacheQuestion(s),
      yes: () => {
        const cancel = new AbortController();
        const action: Action = liveNow ? { kind: "start", cancel } : { kind: "stop" };
        return act(action, `clearing cache for ${p.id}`, async () => {
          try {
            const res = await clearCache(cfg, p, (stage, info) => setBusy(info ? `${stage} · ${info}` : stage), cancel.signal);
            const msg = res.freed ? `Cleared ${cacheSize(res.freed)} from ${shortPath(res.path)}.` : `Cleared cache for ${p.id}.`;
            return ended(msg, res.problems);
          } catch (e) {
            if (!cancel.signal.aborted || e !== cancel.signal.reason) throw e;
            setBusy(`stopping ${p.id}`);
            return stop(p.id);
          }
        });
      },
    });
  }

  /** ←→: the previous or next model (or engine), keeping whatever is shown for it: its pairings, its details. */
  function step(by: number) {
    const here = grouped.indexOf(open ?? curGroup!);
    // With pairings open, skip what has none to show. Like ↑↓, it stops at the ends.
    const ahead = (by > 0 ? grouped.slice(here + 1) : grouped.slice(0, here).reverse()).filter((g) => !open || g.rows.length);
    const g = ahead[0];
    if (!g) return;
    setGroupSel(g.key);
    setTrail([]);
    setDetailSel(0);
    if (open) {
      setSelected((g.rows.find(isLive) ?? g.rows[0]).profile.id);
      setPicked(g.key);
    }
  }

  function move(by: number) {
    if (detailOpen) return setDetailSel((n) => Math.max(0, Math.min(detailRows.length - 1, n + by)));
    // From the previous value, so two arrow presses in one tick both count.
    if (!open) {
      if (!grouped.length) return;
      return setGroupSel((was) => {
        const i = Math.max(0, grouped.findIndex((g) => g.key === was));
        return grouped[Math.min(grouped.length - 1, Math.max(0, i + by))].key;
      });
    }
    if (!list.length) return;
    setSelected((was) => {
      const i = Math.max(0, list.findIndex((s) => s.profile.id === was));
      return list[Math.min(list.length - 1, Math.max(0, i + by))].profile.id;
    });
  }

  useInput((input, key) => {
    if (away.current) return;
    // Quit is ctrl+q (ctrl+c also works) from anywhere, so a stray q never closes the dashboard.
    if (key.ctrl && input === "q") return exit();
    if (ask) {
      setAsk(null);
      if (input === "y" || input === "Y") ask.yes();
      return;
    }
    if (filtering) {
      if (key.return || key.upArrow || key.downArrow) setFiltering(false);
      else if (key.escape) (setFiltering(false), setFilter(""));
      else if (key.backspace || key.delete) setFilter(filter.slice(0, -1));
      else if (input && !key.ctrl && !key.meta) setFilter(filter + input);
      return;
    }
    setFlash(null);
    if (key.upArrow || input === "k") return move(-1);
    if (key.downArrow || input === "j") return move(1);
    if (key.leftArrow) return step(-1);
    if (key.rightArrow) return step(1);
    if (key.escape) return detailOpen ? (trail.length ? (setTrail(trail.slice(0, -1)), setDetailSel(0)) : closeDetails()) : open ? (setGroupSel(open.key), setPicked(null)) : setFilter("");
    if (input === "/") return (closeDetails(), setPicked(null), setFiltering(true));
    // Space only ever goes deeper: the cursor's details, then the details of a model, engine or profile a row names. Esc goes back.
    if (input === "i" || input === " ") return detailOpen ? (deeper ? follow(row?.[2]) : undefined) : target ? (setDetailSel(0), setDetailOpen(true)) : undefined;
    if (key.return && detailOpen) return follow(row?.[2]);
    if (key.tab && !detailOpen) return swapView();
    if (key.return && !open && curGroup) return pick(curGroup);
    if (input === "s") return stopServing();
    if (working.current) return;
    if (key.return && cur) return start(cur);
    if (input === "r") return serving.length ? start(serving[0]) : say("Nothing is serving, so there is nothing to restart.");
    if (input === "b" && cur && !busy) return void handOff([...SELF, "bench", cur.profile.id], `Measuring ${cur.profile.id}.`, true);
    if (input === "l" && cur) handOff(logCommand(cur.profile.id, 200, true), `Output of ${cur.profile.id}. Ctrl-C returns to llmpick.`, false);
  });

  const width = Math.min(columns, 120);
  const servingColor = !serving.length ? undefined : serving.every((s) => s.healthy) ? "green" : "yellow";

  const other = view === "model" ? "engine" : "model";
  const modal = !!ask || filtering;
  const enterWhat = !open ? `${other}s` : todo?.kind === "download" ? "download" : cur && isLive(cur) ? "restart" : "start";
  const enterable = open ? !!cur && todo?.kind !== "blocked" : !!curGroup?.rows.length;
  // The key bar, in order. Every key keeps its place; one that does nothing right now is dimmed.
  const keys: [string, string, boolean][] = [
    ["↑↓", "move", modal || (!detailOpen && (open ? list.length : grouped.length) <= 1)],
    ["←→", `${view}s`, modal || grouped.length <= 1],
    ["enter", detailOpen ? goWhat(row?.[2]) : enterWhat, modal || (detailOpen ? !row?.[2] || (!!busy && ("download" in row[2] || "clearCache" in row[2])) : !enterable || (!!busy && !!open))],
    ["s", "stop", modal || (busy ? working.current?.kind !== "start" : !serving.length)],
    ["r", "restart", modal || !!busy || !serving.length],
    ["l", "logs", modal || !!busy || !cur],
    ["b", "bench", modal || !!busy || !cur || plan(snap, cur).kind !== "go"],
    ["space", detailOpen ? "more" : "details", modal || (detailOpen ? !deeper : !target)],
    ["esc", "back", modal || (!open && !detailOpen && !filter)],
    ["tab", `${other}s`, modal || detailOpen],
    ["/", "filter", modal],
    ["ctrl+q", "quit", false],
  ];
  // First list: a model's (or engine's) name, its state, and how many pairings it has.
  // Pairings: the engine (or model), its state word, speed, then the profile id when it differs
  // from the model's, so a narrow terminal cuts the least important first.
  // Every row sits 4 in (cursor, marker); long names are cut so the next column never moves.
  const firstCol = open ? other : view;
  const rowName = (s: ProfileStatus) => (view === "model" ? s.profile.engine.name : s.profile.model.id);
  const names = open ? list.map(rowName) : grouped.map((g) => g.title);
  const nameW = Math.min(Math.max(24, Math.floor(width / 3)), Math.max(firstCol.length, ...names.map((n) => visible(n))));
  const stateW = Math.max(COLUMNS.state.length, ...(open ? list.map((s) => visible(phase(s).label)) : grouped.map((g) => visible(g.state))));
  const speedW = open && list.some((s) => speed(s)) ? Math.max(COLUMNS.speed.length, ...list.map((s) => visible(speed(s)))) : 0;
  const hasProfileCol = list.some((s) => s.profile.id !== s.profile.model.id);
  const count = (g: Group) => (g.rows.length ? `${g.rows.length} ${other}${g.rows.length > 1 ? "s" : ""}` : `no ${other} set up`);
  /** A model or engine's marker: its serving pairing's, else an available one's, else dimmed. */
  const groupLook = (g: Group) => {
    const best = g.rows.find(isLive) ?? g.rows.find((r) => !phase(r).faint);
    return { dot: best ? phase(best).dot : dim("·"), faint: g.faint || !best };
  };

  // Keep the cursor inside the terminal height on short screens.
  const keyLines = Math.ceil(keys.reduce((n, [k, what]) => n + k.length + what.length + 3, 0) / Math.max(20, width - 4));
  const chrome = 1 + 6 + 3 + 1 + 1 + keyLines;
  const listBudget = Math.max(3, rows - chrome);
  const total = open ? list.length : grouped.length;
  const curIdx = open ? Math.max(0, list.indexOf(cur!)) : Math.max(0, grouped.indexOf(curGroup!));
  let scrollStart = 0;
  if (total > listBudget) {
    scrollStart = Math.min(listScroll.current, curIdx);
    if (curIdx >= scrollStart + listBudget) scrollStart = curIdx - listBudget + 1;
    scrollStart = Math.max(0, Math.min(scrollStart, total - listBudget));
  }
  listScroll.current = scrollStart;
  const scrollHint = total > listBudget ? `${scrollStart > 0 ? "↑" : ""}${scrollStart + listBudget < total ? "↓" : ""}` : "";
  // The view moves only when the selected detail row would leave it; a value can take several lines.
  let detailStart = 0;
  for (let used = 0, i = Math.min(detailSel, detailRows.length - 1); i >= 0; i--) {
    used += detailRows[i][1].split("\n").length;
    if (used > listBudget + 1) break;
    detailStart = i;
  }

  const listRight = filtering
    ? `/${filter}▏`
    : filter
      ? `/${filter}  esc: clear`
      : `${scrollHint ? `${scrollHint}  ` : ""}${open ? `${open.state}  esc: back` : `tab: ${other}s`}`;

  return (
    <Box flexDirection="column" width={width} height={rows}>
      <Box justifyContent="space-between" paddingX={2} flexShrink={0}>
        <Box flexShrink={0} marginRight={2}><Text bold>llmpick</Text></Box>
        <GpuMeter gpu={snap.gpu} serving={serving} room={width} />
      </Box>

      <Panel title="Serving" color={servingColor}>
        {/* Three lines whether or not anything is serving, so the list below never moves. */}
        <Box flexDirection="column" minHeight={3}>
          {!serving.length ? (
            <>
              <Text dimColor>Nothing is serving.</Text>
              {crashed.length ? (
                <Text wrap="truncate-end">
                  {phase(crashed[0]).dot} <Text bold>{crashed[0].profile.id}</Text>{"  "}{phase(crashed[0]).label}
                  {crashed.length > 1 ? <Text dimColor>{`  +${crashed.length - 1} more`}</Text> : null}
                </Text>
              ) : null}
            </>
          ) : null}
          {serving.map((s) => (
            <Box key={s.profile.id} flexDirection="column">
              <Text wrap="truncate-end">
                {phase(s).dot} <Text bold>{s.profile.id}</Text>{"   "}{phase(s).label}
                <Text dimColor>{s.unit.since ? ` for ${ago(s.unit.since)}` : ""}{"   "}{engineLabel(s)}</Text>
              </Text>
              <Text wrap="truncate-end">{"  "}{endpoint(s.profile)}{harnessLine(s) ? `   ${harnessLine(s)}` : ""}</Text>
              <Text wrap="truncate-end">{"  "}{memoryLine(s, snap.gpu)}</Text>
            </Box>
          ))}
        </Box>
      </Panel>

      {detailOpen && target ? (
        <Panel title={target.title} right={`${detailStart > 0 ? "↑  " : ""}esc: back`} clip>
          {detailRows.slice(detailStart).map(([k, v, go], idx) => {
            const on = detailStart + idx === Math.min(detailSel, detailRows.length - 1);
            return (
              <Box key={`${k}-${idx}`} flexShrink={0}>
                <Box width={2} flexShrink={0}><Text color="cyan">{on ? "❯" : ""}</Text></Box>
                <Box width={10} flexShrink={0}><Text dimColor={!on} bold={on}>{k}</Text></Box>
                <Text wrap="wrap" bold={on && !!go}>{v}</Text>
              </Box>
            );
          })}
        </Panel>
      ) : (
        <Panel title={open ? open.title : view === "model" ? "Models" : "Engines"} right={listRight} clip>
          {!grouped.length ? (
            <Text dimColor>{filter ? `Nothing matches "${filter}". Press esc to clear.` : "Nothing configured."}</Text>
          ) : (
            <Text dimColor wrap="truncate-end">
              {"    "}
              {pad(firstCol, nameW)}
              {"  "}
              {pad(COLUMNS.state, stateW)}
              {open ? `${speedW ? `  ${pad(COLUMNS.speed, speedW)}` : ""}${hasProfileCol ? `  ${COLUMNS.id}` : ""}` : `  ${other}s`}
            </Text>
          )}
          {open
            ? list.slice(scrollStart, scrollStart + listBudget).map((s) => {
                const on = s === cur;
                const ph = phase(s);
                const id = s.profile.id === s.profile.model.id ? "" : s.profile.id;
                return (
                  <Text key={s.profile.id} wrap="truncate-end">
                    <Text color="cyan">{on ? "❯" : " "}</Text> {ph.dot}{" "}
                    <Text bold={on} dimColor={ph.faint && !on}>{cut(rowName(s), nameW)}</Text>
                    {"  "}
                    {pad(ph.label, stateW)}
                    {speedW ? `  ${pad(speed(s), speedW)}` : ""}
                    {id ? <Text dimColor>{`  ${id}`}</Text> : ""}
                  </Text>
                );
              })
            : grouped.slice(scrollStart, scrollStart + listBudget).map((g) => {
                const on = g === curGroup;
                const look = groupLook(g);
                return (
                  <Text key={g.key} wrap="truncate-end">
                    <Text color="cyan">{on ? "❯" : " "}</Text> {look.dot}{" "}
                    <Text bold={on} dimColor={look.faint && !on}>{cut(g.title, nameW)}</Text>
                    <Text dimColor={look.faint && !on}>{"  "}{pad(g.state, stateW)}</Text>
                    <Text dimColor>{"  "}{count(g)}</Text>
                  </Text>
                );
              })}
        </Panel>
      )}

      <Box flexGrow={1} />
      <Box paddingX={2} minHeight={1} flexShrink={0}>
        {ask ? (
          <Box justifyContent="space-between" width="100%">
            <Text color="yellow" bold wrap="wrap">{ask.text}</Text>
            <Box flexShrink={0} marginLeft={2}>
              <Text><Text bold>y</Text> yes  <Text bold>n</Text> no</Text>
            </Box>
          </Box>
        ) : filtering ? (
          <Text>
            filter: <Text bold>/{filter}▏</Text>
            <Text dimColor>  enter done  esc clear</Text>
          </Text>
        ) : busy ? (
          <Text wrap="truncate-end"><Spinner type="dots" /> {busy}</Text>
        ) : flash ? (
          <Text color={flash.error ? "red" : "green"} wrap="wrap">{flash.text}</Text>
        ) : null}
      </Box>
      <Box paddingX={2} flexShrink={0}>
        <Text wrap="wrap">
          {keys.map(([k, what, off], i) => <Key key={k} k={k} what={what} off={off} last={i === keys.length - 1} />)}
        </Text>
      </Box>
    </Box>
  );
}

export async function dashboard(cfg: Config): Promise<void> {
  const app = render(<App cfg={cfg} first={await sync(cfg)} />, { alternateScreen: true });
  await app.waitUntilExit();
  // Quitting the dashboard leaves the server running; say so.
  for (const s of live(await snapshot(cfg)))
    console.log(`${s.profile.id} is still serving at ${endpoint(s.profile)}. Stop it with: llmpick stop`);
}
