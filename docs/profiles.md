# Set up llmpick profiles

Run `llmpick init` if you don't have a profiles file yet. Edit the path it prints, normally
`~/.config/llmpick/profiles.toml`. If set, `XDG_CONFIG_HOME` replaces `~/.config`;
`LLMPICK_CONFIG` overrides the whole path. llmpick reads the file each time you run it.

An **engine** is a program that serves a model. A **model** is the weights on disk and, optionally,
where to download them. A **profile** pairs one engine with one model and tells llmpick how to run
them. Define each engine and model once, then refer to their ids from as many profiles as you need.
llmpick serves one profile at a time.

## Install an engine

- **llama.cpp on macOS:** `brew install llama.cpp` installs `llama-server`. Metal support is
  enabled by default on macOS; start with the default GPU offload settings.
  See the [Homebrew formula](https://formulae.brew.sh/formula/llama.cpp) and
  [llama.cpp build guide](https://github.com/ggml-org/llama.cpp/blob/master/docs/build.md).
- **llama.cpp on Linux:** use a package that supplies `llama-server`, or build it yourself.
  For NVIDIA GPU offload, choose a CUDA build, or follow the build guide with the CUDA toolkit
  installed. From the llama.cpp source directory:
  ```sh
  cmake -B build -DGGML_CUDA=ON
  cmake --build build --config Release --target llama-server
  ```
  Set `bin` to the full path of `build/bin/llama-server` if it isn't on your `PATH`.
  Put `"-ngl", "999"` in the profile's `args` to request offload of all layers when they fit.
- **mlx-lm on Apple Silicon:** `uv tool install mlx-lm` installs `mlx_lm.server` for serving MLX
  folders. See the [MLX LM server guide](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md).
- **Hugging Face downloads:** `uv tool install huggingface_hub` installs
  [`hf`](https://huggingface.co/docs/huggingface_hub/guides/cli). llmpick needs `hf` on your
  `PATH` only if it has to download files.

## Write the tables

Use simple ids such as `llamacpp` and `qwen3-14b-q4`. Quote an id containing a dot in its
table header (for example, `[models."qwen3.5-9b-q4"]`); otherwise TOML treats the dot as a
nested table. A profile id must start with a letter or digit and can then contain letters,
digits, dots, underscores and hyphens. Rename a profile only while it is stopped: the OS job
is named after that id.

### Engine: `[engines.<id>]`

| Field | Required / default | Meaning |
|---|---|---|
| `bin` | Required | Executable name on `PATH` or a full path. |
| `name` | No; engine id | Name shown in lists. |
| `version` | No; empty string | Version shown when no version command succeeds. |
| `version_command` | No; not run | Nonempty list of strings: executable and its arguments, e.g. `["llama-server", "--version"]`. llmpick uses a version line from stdout or stderr. Falls back to `version` if the command fails, times out after two seconds or prints nothing. |
| `cwd` | No; no working directory set | Directory the OS should run the engine from. |
| `requires` | No; no extra path checked | Path that must exist for llmpick to count the engine as installed. Useful when `bin` is a generic executable like Python. |
| `health` | No; `"/health"` | HTTP path on the profile's port that returns a successful response when the server is ready. Start it with `/`. |

In `bin`, `cwd`, `requires`, a model's `dir` and a profile's `cache`, llmpick expands a leading `~/` to your
home directory. Use an absolute path or `~/` for folders and executable paths so they don't
depend on the directory you ran llmpick from.

### Model: `[models.<id>]`

| Field | Required / default | Meaning |
|---|---|---|
| `dir` | Required with `repo` or a nonempty `files` table; otherwise empty string | Folder where the files live or will be downloaded. |
| `repo` | No; no download source | Hugging Face model repo as `"owner/repo"`, not a URL. Without this, put the files in `dir` yourself. |
| `files` | No; no named files | Table of keys you choose mapped to file names relative to `dir`, e.g. `{ weights = "model.gguf" }`. List every part of a split GGUF, even if the engine only takes the first part in `args`. |

To use a **whole folder**, set `dir` and leave out `files`. Give each such model its own
folder: llmpick checks the folder's contents, not a list of expected files. This works for
MLX, where the engine needs the weights, config and tokenizer together. If the engine
manages the files itself, leave out `dir`, `repo` and `files`; llmpick has nothing to
check or download.

`llmpick download <profile>` uses `hf download` to put the named model's missing files in
`dir`, or fetch the whole repo for a whole-folder model. It doesn't need the engine installed
and doesn't serve anything. `llmpick start` never downloads files for you.

### Profile: `[profiles.<id>]`

| Field | Required / default | Meaning |
|---|---|---|
| `engine` | Required | Id of an engine in the file. |
| `model` | Required for a named model; otherwise uses an inline model | Id of the model this profile serves. |
| `port` | Required | Integer port for the server. Put `"{port}"` in `args` so the engine listens on the port llmpick checks. |
| `args` | Required | Engine arguments as a list, one string per argument. Use `[]` if the engine takes none. |
| `context` | No; empty string | Display label, e.g. `"8K"`. Set the actual context size in the engine's arguments. |
| `note` | No; empty string | Text shown in the profile's details. |
| `published` | No; no figure | Published generation speed, as a string. |
| `local` | No; no figure | Generation speed measured on this machine, as a string. `llmpick bench <profile>` measures it and offers to write it. |
| `cache` | No; no cache folder | Folder where the engine keeps its prompt cache on disk (e.g. `"~/.cache/llmpick/prompt-cache/<profile>"`). `llmpick show` reports its size and `llmpick clear-cache` empties it. Start it with `/` or `~/`. Give it a folder of its own: `clear-cache` deletes everything in it, and refuses a folder that holds your home folder, the profiles file, or any engine's program or model's files, or that holds over 10,000 files. `show` reports such a folder as not measured. |

Write speeds as generation tokens per second at **3K / 32K / 100K prompt tokens**, in that
order. For example, `local = "38 / 30"` records 38 tok/s at 3K and 30 tok/s at 32K, with
no 100K measurement. The list uses the first local figure if present, otherwise the first
published figure if it's numeric.

In `args`, llmpick replaces:

- `{port}` with the profile's port.
- `{dir}` with the model's folder.
- `{cache}` with the profile's `cache` folder (requires `cache` to be set on the profile).
- `{<file name>}` with the path for a **key** from `files`. For
  `files = { weights = "model.gguf" }`, write `"{weights}"`, not `"{model.gguf}"`.

Use letters, digits, underscores or hyphens in placeholder names. Don't use `port`, `dir` or
`cache` as file keys: the file path would replace the built-in value. Write
`["-m", "{weights}", "--port", "{port}"]`, not a shell command in one string. A path
containing spaces still goes in one item; don't add shell quotes inside the string.

Profiles can share a port (for example, `18080`) because only one serves at a time. Keep
the engine bound to `127.0.0.1` for local use. A different program already using that port
will prevent a start.

### Inline models

A profile can still carry `dir`, `repo` and `files` itself. Leave out `model` in that case.
The inline model takes the profile's id, and other profiles can refer to it by that id.
An inline model with no named files doesn't get whole-folder checks or downloads; use a
`[models.<id>]` block for that. To move an inline model to its own block, also remove the
inline fields from the profile and add `model = "<id>"`.

### Optional harnesses: `[harnesses.<name>]`

A harness block tells llmpick where to write its model entry when a profile starts, and
which entry to remove when serving ends. Omit all harness blocks to leave harness configs
alone. Each block needs `dir`, `files` and `at` (nonempty lists of strings: candidate
folders, config file names and the entry's keys in the JSON file), `model` (the name callers
use) and an `entry` table (the value to write). None has a default. The entry can use
`{id}`, `{engine}`, `{url}`, `{context}` and `{inputs}`. Copy or adapt the commented pi
and opencode blocks in the
[example file](https://github.com/haowjy/llmpick/blob/main/profiles.example.toml).
Don't put your own settings at the path in `at`; llmpick owns that entry.

## Worked examples

Each example is a complete set of engine, model and profile blocks. If you ran
`llmpick init`, edit matching blocks rather than adding a second table with the same id.
Keep any harness blocks you want.

### GGUF on llama.cpp

llmpick downloads just the named GGUF, and passes its path to `-m`. The context in
`args` is 8192 tokens; the matching `context` label is for display.

```toml
[engines.llamacpp]
name = "llama.cpp"
bin = "llama-server"
version_command = ["llama-server", "--version"]

[models.qwen3-14b-q4]
dir = "~/models"
repo = "Qwen/Qwen3-14B-GGUF"
files = { weights = "Qwen3-14B-Q4_K_M.gguf" }

[profiles.qwen3-14b-q4]
engine = "llamacpp"
model = "qwen3-14b-q4"
port = 18080
context = "8K"
args = ["-m", "{weights}", "-c", "8192", "--host", "127.0.0.1", "--port", "{port}"]
```

Check with `llmpick show qwen3-14b-q4`. If the weights are missing, fetch them with
`llmpick download qwen3-14b-q4`. Serve with `llmpick start qwen3-14b-q4`.

### MLX folder on mlx-lm

With no `files` table, the whole repo goes in the model folder and `--model` gets the folder
path, not a weight file. This is separate from the GGUF model above.

```toml
[engines.mlx]
name = "mlx-lm"
bin = "mlx_lm.server"

[models.qwen3-14b-mlx-4bit]
dir = "~/models/Qwen3-14B-4bit"
repo = "mlx-community/Qwen3-14B-4bit"

[profiles.qwen3-14b-mlx-4bit]
engine = "mlx"
model = "qwen3-14b-mlx-4bit"
port = 18080
args = ["--model", "{dir}", "--host", "127.0.0.1", "--port", "{port}"]
```

Check the folder with `llmpick show --model qwen3-14b-mlx-4bit`, then use
`llmpick download qwen3-14b-mlx-4bit` and `llmpick start qwen3-14b-mlx-4bit`.

### One GGUF on two engines

Compare llama.cpp with [ik_llama.cpp](https://github.com/ikawrakow/ik_llama.cpp), a separate
build that can serve the same GGUF. Point the second `bin` at your ik_llama.cpp executable.
The profiles have different ids but share the download and port.

```toml
[engines.llamacpp]
name = "llama.cpp"
bin = "llama-server"

[engines.ikllama]
name = "ik_llama.cpp"
bin = "~/src/ik_llama.cpp/build/bin/llama-server"

[models.qwen3-14b-q4]
dir = "~/models"
repo = "Qwen/Qwen3-14B-GGUF"
files = { weights = "Qwen3-14B-Q4_K_M.gguf" }

[profiles.qwen3-14b-q4-llamacpp]
engine = "llamacpp"
model = "qwen3-14b-q4"
port = 18080
args = ["-m", "{weights}", "-c", "8192", "--host", "127.0.0.1", "--port", "{port}"]

[profiles.qwen3-14b-q4-ikllama]
engine = "ikllama"
model = "qwen3-14b-q4"
port = 18080
args = ["-m", "{weights}", "-c", "8192", "--host", "127.0.0.1", "--port", "{port}"]
```

`llmpick show --model qwen3-14b-q4` lists both pairings. If you need to download the GGUF,
name either profile (e.g. `llmpick download qwen3-14b-q4-llamacpp`); the other uses the same file.

## Check your setup

- Run `llmpick show <profile-id>` to check the resolved command and endpoint without
  starting anything. Run `llmpick show --model <model-id>` to check the files, disk use and
  memory estimate; the flag selects the model even if a profile has the same id.
- **Leave room for context.** llmpick compares the size on disk with total machine memory
  (unified memory on Mac; RAM plus detected VRAM on Linux). If the files alone exceed it,
  the profile won't start. `tight` in the model details means the files exceed the GPU
  budget llmpick estimates, not that start is blocked. The check doesn't account for memory
  in use by other programs, the context cache or other engine allocations. Pick a quant
  (a compressed version of the weights) that leaves room for them; try a smaller quant or
  model, or lower the context size, if the engine runs out of memory.
- **Check offload and flash attention in the engine.** On NVIDIA, if `-ngl 999` runs out of
  VRAM, lower the layer count to leave some on the CPU (slower), or use a smaller quant.
  On a Mac, check the logs for Metal before adding offload flags. Flash attention can reduce
  memory use and speed up long prompts on supported builds; check your installed engine's
  flag spelling. Current [llama-server](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)
  accepts `"-fa", "on"` in `args`. Use `llmpick logs <profile-id>` to see what the engine
  actually loaded.

### Common config errors

llmpick prints the file path and, for field errors, the table where it found the problem.

| Message (after file and table names, where applicable) | Fix |
|---|---|
| `No profiles file at …. Create one with: llmpick init` | Run `llmpick init` or check the path override. |
| `is not valid TOML:` | Check the parser's detail. Look for duplicate tables, unquoted strings or a missing comma in an array. |
| `defines no profiles` | Add at least one `[profiles.<id>]` table. |
| `has an id the supervisor cannot use; keep to letters, digits, . _ -` | Use the allowed characters and start with a letter or digit. |
| `names an unknown engine "…"` or `names an unknown model "…"` | Make the reference match a table id, not the display name or repo. |
| `` needs `bin` `` | Set the engine's executable as a quoted string. |
| `` needs `dir`, the folder its files are in `` | Set the model's folder if you're listing files or using a repo in a named model. |
| `` needs an integer `port` `` or `` needs `args` as a list `` | Write `port = 18080` without quotes, and `args = ["--port", "{port}"]` as a list. |
| `names model "…" and also has …; those belong on the model` | Move `dir`, `repo` and `files` off the profile when using `model`. |
| `` shares its id with model "…"; use `model = "…"` to pair with that model `` | Refer to the named model explicitly instead of leaving `model` out. |
| `` needs `cache` as a folder path that starts with / or ~/ `` | Write the folder as an absolute path or one under `~/`. |
| `` uses {cache} in args, which needs `cache` on the profile `` | Set `cache = "~/.cache/llmpick/prompt-cache/<profile>"` on the profile before using `{cache}` in `args`. |
| `uses {…} in args, which is not port, dir, cache or a file name` | Use a key from the model's `files` table, or `{port}`, `{dir}` or `{cache}`. |
