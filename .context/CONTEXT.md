# llmpick design

llmpick chooses which local model is served on this machine, and shows and stops what is
serving. It is a thin controller: it starts nothing itself and remembers nothing.

## The three ideas

1. **The OS supervisor is the daemon.** Serving a profile means starting a systemd user unit
   `llmpick-<id>.service` with `systemd-run` on Linux, or a launchd job `dev.llmpick.<id>` on
   macOS. The supervisor keeps the process alive after the shell or agent session that started
   it ends. Logs go to the journal on Linux and to `~/Library/Logs/llmpick` on macOS. llmpick
   has no state file: "what is serving" is always asked of the supervisor, so it cannot go
   stale. The bash version it replaced kept a PID file, which was wrong within hours. The
   launchd plist lives under `~/Library/Application Support/llmpick/units` so it is not loaded
   at login; bootstrap/kickstart starts it, bootout stops it.
2. **`~/.config/llmpick/profiles.toml` holds only what cannot be checked.** An engine is a program that serves
   models; a model is weights on disk and the Hugging Face repo they come from; a profile is one
   thing to serve, pairing an engine with a model, a port and arguments. Ports and
   published speeds are written there by hand; the measured speed `local` too, or by
   `llmpick bench`, which asks first and edits only that line (`setProfileField`), so the user's
   comments and layout survive. A speed is measured, not checked, so it belongs in the file; the
   last request's speed, which the engine's log already holds, is read from the log and never stored. So is an engine's version, unless the engine has a
   `version_command`: llmpick then runs that once per launch (`askVersions`, two seconds at
   most) and uses its version line, so an engine update needs no edit. Whether an engine is
   installed, files are downloaded, a model fits in memory or a profile is running is worked out
   on every run.
3. **One profile serves at a time.** The card holds one model, so starting a profile stops
   whatever llmpick is serving first. Restart is the same operation on the profile already
   serving.

## Harnesses follow what is serving

A coding harness reaches the model through one fixed name, `llmpick/local`. llmpick owns one
entry in each harness's own config file (pi's `models.json`, opencode's `opencode.json`) and
makes it describe the serving profile. There are two writers, each for one event:

- **The server answered.** `serve` writes the entry as its last step, so a switch rewrites it.
- **The server ended.** On Linux each unit carries `ExecStopPost=llmpick sync`, which systemd
  runs however the server ends: a stop, a switch or a crash. On macOS the job is a bash script that
  runs the engine as its child, passes on bootout's SIGTERM, and sends SIGKILL after a grace
  period if the engine is still alive. It runs the same `sync` and exits with the engine's
  status (128+n for a signal). launchd can remove the job without killing its child, so
  llmpick remembers the engine PID until the stop completes. The hook names the llmpick that
  started the unit by its real path, so it is lost if that binary or checkout later moves.

`sync` is the one repair path. `llmpick status`, opening the dashboard and `stopAll` run it,
and it fixes what neither event could: a hook that was skipped (a power cut) or lost (a moved
llmpick, a unit started by 0.2.0), and a harness installed after the server started. It leaves
the entry alone while a server runs without answering, so a busy server is not disconnected.

A harness config that cannot be edited never fails a start, a stop or a status. `connect`
returns such problems as text, `sync` carries them in the snapshot's `problems`, and the front
ends show them as warnings. A file is refused, and left untouched, when it is not JSON, when
something other than a table sits on the entry's path, or when the edit does not read back
(the same key twice).

A harness is data, a `[harnesses.<name>]` block in `profiles.toml`: the folders its config may
be in, the file names, where the entry sits, the model name, and the entry as a template with
`{id}`, `{engine}`, `{url}`, `{context}` and `{inputs}`. The code knows no harness. It reads
the JSON file, fills the template, and edits the file in place with `jsonc-parser`. The file's
other content and its comments are never changed. Only the entry is laid out, in the file's
own indentation and line endings, and a file on one line gets the entry on that line. Removing
the entry also removes each table that held nothing else, judged on the text, so a table with
a comment in it stays. For an ordinary file, adding and then removing the entry returns it
byte for byte. The known exceptions are all layout, never content:

- A table that was already there and empty is removed with the entry.
- A file that llmpick created, or found as `{}`, is left as an empty object over two lines.
- An entry added to a table that was empty starts on the table's own line.
- Removing the first key of a table leaves the next key on the line of the opening brace. This
  needs the user to have added a key after llmpick's entry. The label a harness shows, the fixed name and which harnesses are touched are
therefore the user's to change without a release, and llmpick edits no file its profiles file
does not name. A profiles file without harness blocks, such as one written before 0.3.0,
connects nothing.

The context size and image support in the entry are asked of the server (`GET /v1/models`),
not recorded in `profiles.toml`. An engine that does not report them gets the harness's
defaults.

The fixed name is for people and agents who want "the local model". It does not say which
model answers, and neither does an address, because profiles may share a port. A program that
needs one particular model checks `status` for the profile's id first. For the same reason
`connected` can only say that a harness points at the serving address.

## How a start works

Both front ends follow the same two steps, and both live in `runtime.ts`:

- `plan(snapshot, profile)` says what starting takes right now. It returns one of three
  answers: `blocked` (engine missing, files missing with nowhere to fetch them, or a model bigger
  than the machine's memory), `download` (with the `hf` command to run), or `go` (with the ids
  that must stop first). `llmpick download` also asks `plan`: it checks for missing files before
  looking for the engine, so fetching a model does not need its engine.
- `serve(config, profile)` does it: takes a fresh snapshot, stops what is serving, checks the
  port is free, starts the OS job (`systemd-run` or `launchctl bootstrap`/`kickstart`), then
  polls the job and the engine's health path until the server answers. It throws with the last
  log lines if the server exits first.

The command line and the dashboard differ only in how they ask the question that `plan`
raises. Neither decides anything about starting on its own.

If the old server is stopped and the new one then fails to start, nothing is serving. That is
accepted: with one card there is no way to bring up the new one first.

## Code

TypeScript run by Bun, in `src/`. Dependencies point one way: `cli` and `tui` use `runtime` and
`ui`; `ui` uses `runtime`; `runtime` uses `harness` and `config`; `harness` uses `config`; `config`
and `harness` use `template`.

| File | Owns |
|---|---|
| `config.ts` | Finds, reads and validates the profiles file, and sets one profile field in it for `bench`: engines, models, the profiles that pair them, and harness blocks; reads a profile written before `[models]` as carrying its own model; fills `{port}`, `{dir}`, `{cache}` and `{file}` in arguments; finds profiles from search words (profile, engine and model ids, repo, file names). |
| `bench.ts` | Times one streamed chat request against a serving profile: prompt-reading and generation tok/s, from the engine's own `timings` when it sends them (llama.cpp), else the clock. Random words, so a prompt cache can't flatter a later request. |
| `runtime.ts` | Everything that looks at or changes the machine: `snapshot` (OS jobs, health, GPU, memory, files on disk, prompt cache size and whether models fit), `plan`, `serve`, `stopAll`, `clearCache`, and the log command. The only file that runs another program or reads the disk for status; harness config files are `harness.ts`'s. |
| `template.ts` | `{name}` placeholders in config values: `names` lists the ones a template uses, `fill` replaces them. Used for a profile's arguments and a harness's entry; knows nothing about either. |
| `harness.ts` | Putting an entry into a harness's JSON config file and taking it out: finding the file, filling the template, editing in place. Knows no particular harness, and nothing about systemd. |
| `ui.ts` | Wording shared by both front ends: a profile's state word, its detail rows, the confirmation question, number formats. It formats a snapshot and looks nothing up itself. |
| `cli.ts` | Argument parsing and the subcommands; prints text or JSON. Also `init`, `agents` and `help profiles`, which write or print files compiled into the executable. |
| `tui.tsx` | The dashboard, built with Ink (React for terminals). Polls `snapshot` every 2 seconds. |

A profile's state has one vocabulary (`serving`, `loading`, `starting`, `stopping`, `available`, `not downloaded`,
`engine missing`, `won't fit`, `crashed`), produced by `phase()` in `ui.ts` and used unchanged by the text
output, the dashboard and `--json`.

One poll costs the supervisor query (`systemctl show` on Linux, one `launchctl print` per
profile on macOS), two `nvidia-smi` queries when that tool exists (one `vm_stat` on macOS), one HTTP request per
running profile, a read of each harness config file, and a walk of each profile's `cache`
folder for its size. The walk does not follow links, so its cost is the number of entries in
the folder itself: a handful of files for an engine's prompt cache. A folder `clear-cache` would
refuse (one that holds the home folder, the profiles file, an engine or a model) is not walked,
and the walk gives up past 10,000 entries, so a cache set one folder too high costs little and
shows as refused instead of a size.

## The dashboard

People open it for four things, most often first: see what is serving and its address, stop
it, serve something else, and occasionally look into one profile.

- **Top line:** how full the memory models load into is: the card's VRAM on Linux (plus how
  much other programs hold on wide screens), or unified memory on a Mac (used counted as
  Activity Monitor does: app memory, wired and compressed; no "other programs" figure there,
  since every program shares it).
- **Serving:** the one thing running: its address, how long it has been up, and its memory
  (VRAM, RAM, swap and file cache on Linux; model weight size, RSS and context on a Mac's
  unified memory). Always three lines, so the list below does not move when a server starts or
  stops; when nothing is serving, a crashed profile is shown on the second line. Border colour
  follows state (green when serving, yellow while loading). `s` during a start cancels it and
  stops the job; it does not wait for the engine to answer.
- **Models / Engines:** a two-step picker. The first list is every model (or every engine;
  `tab` switches) with its size or install state and how many pairings it has. `enter` swaps the
  list for that model's engines (or that engine's models), each with its state word from
  `phase()`, speed and profile id when it differs from the model id; `enter` there starts it and
  `esc` goes back. `←→` step to the previous or next model (or engine) from anywhere, keeping
  what is shown for it (its pairings, its details), so one can compare without backing out; they
  stop at the ends, as `↑↓` do. `tab` from a pairing opens the other list with the cursor on that pairing's
  engine (or model), so a user can come at one profile from either side. A model or engine no
  profile uses is listed with `no engine set up` or `no model set up` and can be found by its own
  name in the filter. Rows sit four columns in (cursor, marker) and
  share one name column, capped and cut with `…`, so the state column never moves.
- **Details** follow the cursor and are hidden until asked for: on a model, its files, size on
  disk, folder, Hugging Face page, fit and the engines set up for it; on an engine, its program,
  full version and models; on a pairing, how it runs (state, endpoint, model and engine in one
  line each, context, speeds, command). `llmpick show` prints the same three. In the dashboard
  `↑↓` move a cursor over the rows (the view moves only to keep it in sight), and `enter` follows
  a row that leads somewhere: a pairing or a model or engine line opens those details (`esc` steps
  back through them), the Hugging Face page or the folder opens outside, `download` fetches, and
  `cache` clears the profile's prompt cache.
  The rows carry where they lead (`Go` in `ui.ts`), so the command line prints the same rows
  and ignores it. They take the list's place.
- **The keys mean one thing everywhere:** `space` (or `i`) shows more about what the cursor is
  on, and only ever goes deeper: the cursor's details, then the details of a pairing, model or
  engine a row names. `esc` is the only way back, one step at a time. `enter` acts: open a
  model's engines, start a pairing, open a page or folder, download, or go to the details a row
  names. A key that would toggle a view was confusing in use, because pressing it again to go
  deeper closed the view instead.
- **Bottom two lines:** a question (with `y yes  n no` kept visible on the right while long
  questions wrap), filter input, progress or result, then the keys. Every key keeps its
  position; one that does nothing right now is dimmed, and `enter` names its current action
  (`engines`/`models` in the first list; `start`, `download` or `restart` among pairings). The
  bar's height is worked out from its text, so the panels above leave it room.

Every line puts what matters first (name, then state, then speed, then profile id), so a narrow
terminal cuts the least important text. Both the list and details panels scroll and clip when the terminal is short.

Colour is spent on state (serving, loading, crashed) and the selected row only. Quitting the
dashboard leaves the server running and says so on exit.

## Choices and their reasons

- **Bun and TypeScript, not Rust.** The tool is glue around other commands. Bun runs the
  source directly, so there is no build step.
- **Ink for the dashboard.** Layout, borders, key handling and handing the terminal to
  `journalctl` or `hf` come from the library. It brings about 50 packages; the alternative was
  roughly 150 lines of hand-written terminal drawing.
- **Plain subcommands beside the dashboard.** Agents and scripts use `status --json`, `start`
  and `stop`; they cannot drive a dashboard.
- **A script is not asked for confirmation.** Without a terminal, `start` switches models
  directly. It never downloads: that is `llmpick download`, so a script cannot fetch 14 GB by
  accident.
- **No daemon of our own.** One would add a single fixed endpoint that swaps models from the
  `model` field of each request. It can be built on `plan` and `serve` if that becomes wanted.
- **Engines and models are two lists; a profile is the pairing.** People choose from either
  side ("I have this GGUF", "I want llama.cpp"), so `ls` searches engine and model ids as well as
  the profile's, and the dashboard picks a model then an engine, or the reverse. A model is files, not a family name: the GGUF and
  the MLX weights of one model are two `[models]` rows. There is no separate pairing table, because
  the arguments belong to the pairing and the profile already holds them. An engine or model no
  profile uses shows only in the dashboard's first list; `ls` lists profiles.
- **A model with `dir` and no `files` is the whole folder.** MLX and safetensors models are
  folders, not one file. This applies whether or not a Hugging Face repo is set. Such a folder
  counts as downloaded when it holds something besides `.cache` and `hf` left
  no `.incomplete` file in it. A split GGUF lists every part in `files`, since checking only the
  first would call a broken-off download complete.
- **Fit blocks only the impossible.** `won't fit` means the files are bigger than RAM (plus VRAM
  on Linux), which no engine setting can load. Over the GPU's share (75% of unified memory on a
  Mac, Metal's default limit; the card's VRAM on Linux) is only marked tight in `show`. Only the
  files' size is counted: the context's memory depends on layer and head counts in the GGUF and on
  context settings inside each engine's own arguments, and a fixed guess would be wrong by about
  4x between an 8B and a 70B model. llama.cpp, Ollama, Jan and LocalAI parse the GGUF for this,
  and none of them refuses a load on its estimate either.
- **No Ollama, LM Studio or Jan engines.** Each keeps its own model store and server, and decides
  what is loaded: they are pickers like llmpick, and running one under it would fight it.

## Distribution

A release is one self-contained executable per processor, built with `bun build --compile`, so
a user needs neither Bun nor the source. Targets are `bun-linux-x64-baseline`,
`bun-linux-arm64` and `bun-darwin-arm64`. `llmpick init` writes the starter for this OS. On Apple
Silicon it has engines mlx-lm and llama.cpp and the profiles `qwen3-14b-mlx-4bit` (first, the one
to try) and `qwen3-14b-q4` on Metal; it is `profiles.darwin.toml` swapped into the example file.
On Linux it is `profiles.example.toml` as it stands: llama.cpp with `-ngl 999` and
`qwen3-14b-q4`. Neither installs an engine. Because the executable has no directory of its own to
keep files in, the profiles file lives in `~/.config/llmpick/`, and the starter profiles file
and the agent guide are compiled in (`llmpick init`, `llmpick agents`). Pushing a new `version`
in `package.json` to `main` makes the workflow tag and publish it; `install.sh` downloads the
latest release and checks its SHA-256.

## Known limits

- If a profile is renamed in `profiles.toml` while it is serving, llmpick no longer sees its
  job. `systemctl --user list-units 'llmpick-*'` or `launchctl print gui/$UID | grep llmpick`
  does.
- A server started outside llmpick is shown only as a process on the GPU, and as an error when
  a profile wants its port.
- opencode's entry uses its version 2 config format. An opencode 1.x install is written the
  same entry and will not understand it.
- When the stop hook does not run (a power cut, or a crash after the llmpick that started the
  unit was moved or deleted), the harness entries are stale until `llmpick status`, `stop`,
  the dashboard or a start next runs.
- Two llmpicks editing one harness file at the same instant, or llmpick and the harness
  itself, can lose one of the two edits. The next `sync` puts llmpick's entry right.
- There are no tests. `LLMPICK_CONFIG` points llmpick at another profiles file, which is how to
  try start, switch and crash against a dummy engine without touching the GPU.
