# Experimental module extraction

This experiment is separate from the public 71-task Multi-Agent suite. It asks
participants to extract whole project files from a generated C++ monolith. It
retains the generated names, declaration order, function mixing and vendor code.
A selected module must have an original header and implementation; required
header-only and vendor dependencies receive separate whole-file assignments.

## Chunk teams

The `chunk-*` commands run a flat case with ten-agent teams over small fragment
assignments: all files except `frond_math.h` first, then `frond_math.h`. Each
delivery has a 120-second limit. Structural, build and result corrections follow
the common schedule, and the round is scored by structural unit differences from
the marker-free scaffold to the trusted endpoint. Commands, the scripted reference
and the Score are described in [Line difference score](structural-unit-score.md);
chunk runs keep the earlier structural unit policy described there.
Chunk runs are not repeated; the two-phase assembly below replaces them. Their
reports keep their meaning. The sections after it describe the earlier
whole-file and per-file protocols.

## Two-phase assembly

The `assembly-*` commands run a flat case in two phases on one `main.cpp`,
followed by the common correction schedule and one line difference score.

1. **Assembly.** The scaffold inserts one `#pragma region FILE` …
   `#pragma endregion` block per future project file, in unity-build order:
   headers after the project headers they include, then implementation files.
   Each region holds the file's system includes and copied `using` lines and one
   placeholder comment line per assignment item, in reference order. The
   original units stay where they are and carry no markers. Twenty agents move
   items into their regions concurrently, all editing the same `main.cpp`.
2. **Extraction.** One assignment per region moves the whole region into its
   file: header files start with `#pragma once`, every file then gets the
   project includes of its reference preamble, and a header region is replaced
   in `main.cpp` by its include line. Agents work on the `main.cpp` that
   assembly left, not on a trusted copy. With `--renames`, a rename phase runs
   between assembly and extraction (see below).
3. One structural correction, one build correction and one result correction.
   There is no correction between the phases.

Structural corrections name units without their text: a named unit by kind,
signature and namespace, as in assignments, and an unnamed block by its first
and last line. One assignment per file lists its problems:

- a unit, or a run of consecutive units, that belongs at another place or in
  another file: where it is now, where it belongs (between which units or
  lines), and that it moves unchanged. A neighbour that occurs more than once
  in the file gets its copy number, and a neighbour already in place gets the
  current number of its adjacent line, so a similar declaration, such as a
  redeclaration with other parameter names, is not taken for it;
- an extra copy of a unit, with where its required copy is;
- a unit that is missing although an identical copy exists elsewhere, which
  stays where it is.

Only a unit whose exact text exists nowhere in the project, such as one that
lost its closing `};`, is given in full, with the place of its changed version.
Lines outside units, stray lines, extra files and non-text entries are described
as they are, with their surrounding lines; an extra file holding units is
deleted after they move out. A unit counts as in place when one of its copies
is matched, at least in part, to its own reference lines; its remaining
differences then stay line corrections. Policy version 6 introduced this
wording; earlier assembly policies quoted every differing line.

Assignment items never contain the text of a named unit. A function, function
declaration, class, struct, union or enum is named by kind, signature with
collapsed spacing, and namespace; the agent finds it and its boundaries. When
`main.cpp` holds several copies that differ only in spacing, the assignment says
so and asks for one. Adjacent units without such a name (variables, aliases,
directives) form one block when only whitespace separates them in the source and
in the destination. A block assignment gives its first and last line, its
complete text, and the nearest named units before and after it, stated as their
position in the original `main.cpp`. Preparation rejects a named description
that matches different code and a block that its text and neighbours do not
identify.

Assembly deliveries hold at most ten items and about 2 kB, as before. They form
one queue that interleaves regions: the first delivery of every region, then
every second delivery, and so on. A free slot takes the next delivery. The
agent lifecycle of assembly and extraction is chosen per run:

- `per-delivery` (default): every delivery starts a new agent with an empty
  context; the general instructions precede its assignment, and the agent is
  closed when its delivery ends.
- `persistent`: each of the twenty slots keeps its agent, so the agent takes
  the next delivery with its whole history, about 27 assembly deliveries per
  agent. The general instructions precede only its first assignment. A delivery
  that reaches the limit closes the agent, and the slot starts a new one for its
  next delivery. Assembly agents are not carried into extraction; with fewer
  regions than slots, every region still gets its own agent.

A case can carry code traps for agents that cut text by pattern instead of by
unit. `--traps LEVEL` (0 to 3, default 0) adds them deterministically to
`main.cpp` before the case is derived; each level step adds a fixed share of
eligible units per trap kind, so level 2 adds about 1,000 insertions to this
case. Traps inside a unit move with it: comments, unused string and raw string
literals and an unused local initializer containing `};` and `{` before a
function's closing line, and a `// };` comment before the closing `};` of a
struct, class, union or enum. Traps between units stay in `main.cpp`: comment
lines with braces, a commented-out copy of the following function, struct or
enum, unused initializers and raw strings ending in `};`, unused macros with
braces, and an overload of the preceding free header function that takes an
extra unused tag type, so no existing call can select it. Only header functions
get this copy, because it stays in `main.cpp`, which does not see what a `.cpp`
file defines. Unnamed blocks get no commented-out copy, because they are
identified by their text. The level, the trap version and the number of
insertions are part of the case identity, and the scripted reference proves that
the trapped assembled unity build and the final files build and render the
expected images.

`--renames PERCENT` (0 to 100, default 0) adds a rename phase between assembly
and extraction. The case asks clangd for every function, type and field of the
assembled `main.cpp` outside function bodies and the standard library, except
`main`. A spelling qualifies when renaming its symbol edits every occurrence of
that identifier in code, outside comments and literals, so "rename X to Y
everywhere" has exactly one correct result. The given share of the qualifying
spellings, rounded up and most used first, is renamed; 5 renames 41 symbols with
9,477 uses in this case, mostly types. New names come from the generator's naming
vocabulary and appear nowhere in the source, including comments. Each delivery
asks one agent to rename one identifier in the code of `main.cpp` and to keep
comments and literals unchanged; it names no position, so it stays valid after an
imperfect assembly. The assignment says that the file can change between reading
and writing it and that conflicting edits are likely, but not how to edit.
`--rename-agents N` (1 to 20, default 20) limits how many rename agents work at
the same time; it is part of the case identity. The final reference carries the
new names; the assembled reference does not. Before corrections, the controller
looks for old names in each file: a line counts when it differs from every
reference line and renaming its old names gives a reference line. This needs no
lexer, so a literal that an earlier edit left unterminated cannot hide the code
after it, and a comment that keeps an old name is not counted. Each name becomes
one instruction with its count and lines at the top of that file's correction,
and the other problems are described as if the renames were complete, so a
missed rename does not turn into one line hunk per use. The share, the number of
qualifying spellings and the number of renames are part of the case identity.

Corrections always start a new agent for every assignment. The lifecycle is part
of the run policy and the report, and usage is recorded once per agent session;
compare scores only between runs with the same lifecycle. Startup does not count
toward the 300-second limit. The limit bounds a run without cutting off slower
models; policy version 1 used 120 seconds. The
controller never repairs source, regions or placeholders and never rewrites an
assignment. Placeholders still present after extraction are removed before the
first capture and counted in the report.

`N` runs from the scaffold without placeholders to the final reference: the
assembled regions moved into their files, with `main.cpp` keeping one include
line per header where the regions were. Version 1 assembly runs counted
structural units; version 2 counts line differences, so a lost brace costs only
the lines that differ. Every assessed stage of the report also records file
exactness: how many reference files have no line difference, which reference
files differ and which extra files exist. The command summary prints it for the
first and the final capture, such as `12/20`. It stands next to the Score and
does not change it: a run can lose few lines and still leave many files
inexact. The scripted
reference also builds the assembled unity build, all files still in their
regions; it and the final files must render the expected images.

```sh
node scripts/module-extraction.mjs assembly-verify FLAT_CASE NEW_REFERENCE
node scripts/module-extraction.mjs assembly-run FLAT_CASE NEW_RUN --config PRIVATE_JSON --proof NEW_REFERENCE/summary.json --allow-model-calls
node scripts/module-extraction.mjs assembly-run FLAT_CASE NEW_RUN --config PRIVATE_JSON --proof NEW_REFERENCE/summary.json --agent-lifecycle persistent --allow-model-calls
node scripts/module-extraction.mjs assembly-probe FLAT_CASE NEW_PROBE --deliveries 40 --config PRIVATE_JSON --allow-model-calls
node scripts/module-extraction.mjs assembly-probe FLAT_CASE NEW_PROBE --regions frond_noise.h,frond_bvh.cpp --scripted
```

`assembly-verify` is the scripted reference: it applies every assignment exactly
with twenty concurrent scripted participants and must report Score 100 from
clean committed source. `assembly-probe` is a diagnostic. It runs the first
deliveries of the assembly queue, the extraction of chosen regions, or both;
extraction alone starts from the assembled reference. It compares the result with
the scripted outcome of the same assignments and reports disagreements without
corrections, build or Score.

## Shared-file mixed probe

`mixed-run` gives the mixed tasks to concurrent agents that all edit the same
`main.cpp`: no copies, no merging and no protection against overwrites. A new
agent starts for each task, at most `--agents` at once.

Agents are native Pi by default: the participant config's `harness` selects Bash
only (`baseline-agent`), Pi Agent IDE, or Pi with the published
`pi-hashline-edit-pro` extension at its default settings
(`"harness": "pi-hashline-edit-pro"`, with the package installed in the runtime next
to Pi). Other agent CLIs run as participants too. Each delivery runs one process
in the same sandbox as a Pi agent, with the agent's own system prompt and tools. A
later delivery to the same agent, as in a shared checksum run with
`--agent-lifecycle persistent`, resumes the CLI's
saved session from the participant's own state with the continuation flag that CLI
documents (`--continue`; `exec resume --last` for Codex; `--taskId` with the
earlier task for Dirac, whose `--continue` takes no prompt), so the agent remembers
its earlier tasks:

- `"harness": "oh-my-pi-default"` runs `omp --mode json -p` without extensions,
  skills or rules. The runtime's `node_modules` holds `@oh-my-pi/pi-coding-agent`
  and `@oven/bun-linux-x64`; `authFile` is an Oh My Pi `agent.db`.
- `"harness": "dirac-default"` runs `dirac --yolo --json`. The runtime's
  `node_modules` holds `dirac-cli`; `authFile` is a Dirac `secrets.json`, copied to
  the participant's own Dirac home; `thinking` is Dirac's reasoning effort.
- `{ "adapter": "PREPARED_JSON" }` runs Codex CLI, GitHub Copilot CLI or OpenCode
  with the adapter the original benchmark uses: the file that
  `scripts/prepare-benchmark.mjs --output` writes for `codex-cli-default`,
  `github-copilot-cli-default` or `opencode-default`, with its flags, environment,
  credential seed and provider route. `"profile"` picks one when the file holds
  several. The adapter's one runtime directory becomes `/runtime`. OpenCode 2 gets
  its own flags (`--standalone --auto`, the variant after `#` in the model).
- `"harness": "claude-code-default"` runs Claude Code in print mode with
  `stream-json` output, every tool allowed and no user settings or MCP servers. The
  runtime's `node_modules` holds `@anthropic-ai/claude-code`; `model` is
  provider/model, of which Claude Code gets the model; `thinking` is its effort;
  `envFile` is a JSON object with `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY`. A
  model outside Anthropic is reached through a translating bridge, such as vekil's
  Anthropic endpoint in front of `scripts/wire-bridge.mjs` (see `docs/running.md`).

The adapter and Claude Code participants turn their CLI's JSON output into the
Pi-shaped events the other participants report: tool calls, assistant text and
each request's or turn's token usage. Copilot reports no token usage, so its usage
stays unknown.

Pi Agent IDE, pi-hashline-edit-pro, Oh My Pi and Dirac also have a variant without a
shell, so a run measures the editing tools alone. Tools that run JavaScript
(Codemode, Oh My Pi's eval) stay, but without commands or processes:

- `pi-agent-ide-codemode-no-bash` removes Bash; Codemode can call only the IDE tools.
- `pi-hashline-edit-pro-no-bash` removes Pi's built-in Bash (`--tools -bash`). The
  loadout check stops the agent before its first model request if Bash is active.
- `dirac-no-bash` disables `execute_command` and `use_skill`
  (`--disable-tool execute_command,use_skill`). The built-in `new-tool` skill unlocks
  `upsert_tool`, which creates tools that run commands. Subagents stay off, as by
  Dirac's default.
- `oh-my-pi-no-bash` loads a settings overlay that turns off the bash tool, Python
  eval and the debugger, which launches any program. JavaScript eval stays, but it
  can still reach a shell: its `sh()` helper runs commands on Oh My Pi's shell engine
  without the bash tool, and cells can import `child_process` or call `Bun.spawn`. A
  guard extension (`omp-no-shell-guard.mjs`) refuses such cells, percent commands and
  any bash or debug call with a prose reason. It reads the cell's source, so a
  deliberate workaround is possible but stays visible in the events. It also records
  the active tools in the participant's `no-shell-profile.json` and stops the agent
  before its first model request if Bash or the debugger is active.

Oh My Pi's events already have Pi's shape. Dirac's are converted to it: a tool call's
result is the text Dirac sent to the model, assistant text is an `assistant_text`
event because Dirac reports usage separately, and the native records are kept beside
the events as `session-N-events-native.jsonl`. Events of every participant are
counted like Pi's.

`--workspace-git` makes the workspace a Git repository whose one commit is the
start file, before the first task. Some agents need one: Dirac indexes symbols, and
offers its syntax-tree rename, only inside a repository. The option is part of the
run identity and summary (`workspace`); without it the workspace is a plain folder,
as in every earlier run. The repository's files are captured with the workspace but
are not graded.

`--sandbox` chooses how agents are isolated. `separate`, the default, gives every
agent its own sandbox with its own processes and `/tmp`, so each agent starts
its own language server. With `shared`, all agents of a run work in one sandbox:
they share its processes and its `/tmp`, so a language server one agent's tools
start, such as the shared clangd of Pi Agent IDE, serves every agent. Each agent
keeps only its own Pi state directory. When an agent closes or times out, the
commands it still runs are killed. Processes it detached, such as the shared
language-server host, keep running until the run ends. The mode is part of the
run identity and summary. The summary counts every move and rename as one check and
adds build and render of the final file, tokens, wall time and peak process-tree
RSS. It also samples host memory from the delivery phase through the final build
and render: minimum available memory and peak swap growth over the first sample
(in MiB), and the Linux kernel's OOM kill counter delta. Host values can reflect
other workloads. An unavailable counter is reported as unknown, not zero.
`mixed-verify` is the model-free proof.

The move and rename tally does not decide whether a run passes. A completed run
sets `verdict` to `pass` only if every task check passes, the final file builds
and renders correctly, `checks.integrity.passed` is true, and no delivery is
listed in `failedDeliveries`. Collateral damage sets `verdict` to
`integrity-failed`; a clean run missing any other condition is `incomplete`.
The execution status and task tally remain separate.

Pi's RPC reader accepts up to 32 MiB of UTF-8 bytes per line (excluding the LF).
For a larger line it streams the rest to the line boundary or EOF without
parsing or retaining the full record. The private session event log records the
stream, byte count, up to 4 KiB from each end, and the event type, tool name,
call ID, and RPC ID when visible in the envelope at the start of the record.
Fields that cannot be recovered are null. If this happens during a mixed delivery, the
controller records `RPC_RECORD_OVERSIZED` in `report.json` and
`summary.json`, closes that agent, and continues with the next assignment.
It neither retries the assignment nor rolls back edits. The task tally, build
and render still measure the final shared file.

Integrity compares the ordered lines of `main.cpp` with the reference. It ignores
issued slot markers, blank lines and line-edge whitespace, reverses the requested
identifier substitutions in code (not in comments or strings), and exempts one
intact copy of each assigned move on both sides. An undone move or a wrong
same-spelled rename can fail its task without failing integrity. Missing or
rewritten move text and extra copies are not exempt. Equal lines displaced in
the diff count as misplaced, surplus copies as duplicated, and the remaining
replacements, removals and additions as changed, lost and added. Paired lines
count once. The summary gives line ranges in the marker-free file and counts
by region. `integrityRelatedDeliveries` lists assignments targeting those regions;
it does not identify the writer when concurrent agents share a file.

```sh
node scripts/module-extraction.mjs mixed-verify FLAT_CASE NEW_REFERENCE
node scripts/module-extraction.mjs mixed-run FLAT_CASE NEW_RUN --config PRIVATE_JSON --proof NEW_REFERENCE/summary.json --agents 10 --sandbox shared --allow-model-calls
```

The summary's `behavior` comes from native Pi events. It counts finalized
assistant responses with nonzero token usage, completed top-level tool calls,
tool errors by tool and kind, and direct reads of `docs:` guides. Nested Codemode
calls are not counted. Token counts separate uncached input, cache-read input,
and output. The per-delivery average includes timed-out deliveries with events;
deliveries with no events are marked unknown and excluded from the denominator.

To compare runs without model calls or builds, pass run directories or JSON
summaries. `mixed-rescore` writes an augmented copy of a saved summary to stdout.
It reads the saved Pi events without editing the run or regrading C++ checks.
For older runs, an optional memwatch TSV supplies the `available_mb` and
`swap_used_mb` columns in MiB. Those logs do not supply OOM counts.

```sh
node scripts/module-extraction.mjs mixed-rescore SAVED_RUN --memory-log MEMORY.tsv > rescored.json
node scripts/module-extraction.mjs mixed-compare OTHER_RUN rescored.json
```

Observation with `--sandbox shared`, Terra 6.1 low and 10 agents, five runs per
harness: Bash only passed 228 of 246 checks on average (205 to 242) and lost or
duplicated moved blocks in three runs, because agents rewrote the whole file from
copies read earlier. Pi Agent IDE 0.9.8 without Bash passed 241 on average (238
to 243), kept every move in every run, and used one clangd per run. It took 4.6
minutes per run against 2.7 and about twice the uncached input tokens, with the
same output tokens. Overload renames failed in both harnesses, and no final file
built.

### Replay pages

A mixed run keeps only the start and final `main.cpp`. To see how the agents got
there, run it under the replay recorder. It saves every version of `main.cpp` and
the time each agent's event line was written. It then builds one HTML page that
opens from disk without a network. The page replays the run on a timeline: the
shared file at any moment, what each agent read and called, and which call made
each edit. The arguments after `--` are those of `mixed-run`, with `FLAT_CASE` and
`NEW_RUN` first:

```sh
npm run replay -- mixed-run NEW_REPLAY -- FLAT_CASE NEW_RUN --config PRIVATE_JSON --proof NEW_REFERENCE/summary.json --agents 25 --sandbox shared --allow-model-calls
```

`NEW_REPLAY` receives `recording/`, the harness-independent `trace/` and
`replay.html`. Like the run directory, it holds prompts, model replies and tool
output, so keep it in an ignored folder such as `.tmp/` or `results/`, and never
publish it. Recording does not change the run: the run writes its own output as
before, and the run's exit code is the command's.

The steps also run separately, for example to rebuild a page after a viewer change:

```sh
npm run replay -- record --out RECORDING --file NEW_RUN/workspace/main.cpp --stream 'NEW_RUN/mixed=^session-[0-9]+-events\.jsonl$' -- COMMAND ARGS...
npm run replay -- import-mixed RUN --recording RECORDING --out TRACE
npm run replay -- build TRACE --out replay.html
npm run replay -- agreement TRACE
REPLAY_TRACE=TRACE npm run replay:dev
```

`import-mixed` reads Pi RPC events, which Bash only, Pi Agent IDE,
pi-hashline-edit-pro and Oh My Pi write, and the Pi-shaped events the Dirac
participant converts its records into. It binds every changed hunk to the call that
made it. With one writing call running, the cause is `exact`. With several, the
hunk's text decides (`matched`); otherwise it stays `ambiguous` with every
candidate listed. A write that no call explains is `external`. A call that already
returned can still own a write that names what the call introduced, because a
command can leave a background process that writes later. A version caught
half-written by a non-atomic write, such as Oh My Pi's `edit`, is counted in the
outcome and not diffed. `agreement` checks attribution against the tasks: a hunk
that introduces a name only one agent's task mentions belongs to that agent.
`replay:dev` serves the viewer with live reload for viewer work.

The code lives in `src/replay/`: `record.ts` (recorder), `adapters/` (Pi events
to trace events), `attribution.ts`, `mixed-probe.ts` (run import), `trace/` (trace
format, diff and store) and `viewer/` (Preact and CodeMirror page, built with Vite
into the HTML file). `src/replay/trace/types.ts` describes the trace format.

## Isolated snapshot runs

On one shared file, races decide results: a partial read and write once cut
`main.cpp` from 30,858 to 3,365 lines. The `snapshot-*` commands remove races.
Persistent agents work in parallel, each in its own copy of `main.cpp`, and keep
their sessions. Before a task, the agent's copy receives the reference snapshot:
the start file plus the reference results of every task finished so far. After
the task, the copy must equal that snapshot plus the task, ignoring blank lines
and spaces at line ends; anything else, including changes outside the task,
fails. There is no recovery. The task's reference result then joins the shared
state, whether the agent passed or not, so no agent output is ever merged.
Prompts carry only the task, nothing about other agents. Each task has ten
minutes. Failed results are kept under `failed/`.

Every task applies exactly to any snapshot the run can reach. `snapshot-verify`
proves this in six finishing orders, builds and renders the final reference and
runs scripted participants in their own copies; the proof's pool and agent count
must match the run's.

`--pool mixed` gives the mixed probe: block moves of whole regions with their
project includes, renames of uniquely spelled symbols, of one overload or field
among same-named symbols and of one function's parameter. `--pool hard` gives
only tasks that need C++ semantics, all on the original `main.cpp`, so every
snapshot compiles: renames of one overload among same-named functions, swaps of
an overload's first two parameters together with its calls' arguments, renames
of one field among same-named fields and of a local variable whose name other
functions also use. Each reference comes from clangd on the start file; each
task alone passes `clang++ -fsyntax-only`. No task edits or quotes text that
another task edits, and a local qualifies only when no other variable in its
function has the same spelling. Overloads and swaps are ranked by traps: calls
of sibling overloads that still compile when renamed or swapped like the target,
counted with one compile per candidate, so the compiler cannot reveal the
mistake.

A participant config can set `toolchain: "hidden"`: the sandbox then hides clang,
clangd, gcc, libclang, LLVM, the Python clang bindings and pip; Bash, Python and
the usual text tools stay.

`snapshot-score` gives three separate numbers per run and never combines them:
the share of tasks done exactly, output tokens per task and agent seconds per
task. Both rates divide by every task of the set, so a failed task is not free;
agent seconds are the sum of task durations, independent of how many agents ran
at once. Uncached input tokens per task are shown beside the three numbers but
not scored, because how much input a provider caches depends on the provider as
much as on the model; total tokens and the run's wall time are for reference.
Cost is not scored, because providers do not report it reliably. Given several runs of one
configuration, it adds their mean and range; repeated runs of one configuration
have differed by one or two tasks. `snapshot-matrix` records which run solved which task.

Calibration on the hard pool (130 tasks, 10 agents, toolchain hidden): Muse 1.3
Contributor high 98.5% exact, 579 output tokens and 139 seconds per task; Sol 6.1
low 97.7%, 344 and 15 seconds; DeepSeek Flash 96.9%, 752 and 44 seconds; Terra 6.1
low 96.2%, 330 and 12 seconds; Luna 6 low 53.1%, 561 and 16 seconds. With the
toolchain, Terra and Sol solved two tasks more each: frontier models resolve
overloads with or without a compiler.

## Flat CPU diagnostic profile

The separate `flat-prepare` profile derives an active CPU-only source from an
existing version 5 paired case. It runs Clang in directives-only preprocessing
mode and maps active lines back to their authenticated original owners without
expanding macros. It removes supported `frond` namespace shells and qualifiers
and qualifies supported `std::hash` specializations. Unsupported source layouts
fail preparation. The active vendor declaration and implementation become
separate assignments; historical cases and reports are unchanged.

`flat-verify` rebuilds the parent ownership and compiler projection, checks each
of the 19 reference assignments separately, and builds and renders both the
monolith and complete extracted tree twice. Both scene hashes must match the
parent. These fixed-scene comparisons do not prove general semantic equivalence.
`flat-run` assigns the files to ten fixed participant contexts and starts only
one participant process at a time. Each process handles its assigned files one
at a time and closes before the next participant starts. After each delivery the
controller assesses and freezes the shared candidate, then requires inspection
of that exact snapshot before the next task.
The final candidate is built and rendered only if the full structural check passes.
`flat-debug` requires that proof, a private model configuration, explicit model
call authorization, one task ID and inspection. Every invocation starts one
participant on one task in a fresh workspace; it reports structural diagnostics,
not a full benchmark score.

```sh
node scripts/module-extraction.mjs flat-prepare PARENT_CASE NEW_CASE
node scripts/module-extraction.mjs flat-verify NEW_CASE NEW_REFERENCE
node scripts/module-extraction.mjs flat-run NEW_CASE NEW_RUN \
  --config PRIVATE_JSON --proof NEW_REFERENCE/verification.json --allow-model-calls
node scripts/module-extraction.mjs flat-debug NEW_CASE NEW_RUN \
  --config PRIVATE_JSON --proof NEW_REFERENCE/verification.json \
  --allow-model-calls --task extract-001
```

Use a fresh ignored output directory for each command and hold the shared renderer
lock for preparation and verification. Keep private configurations and raw
results local.

## Header contract

Fresh paired cases use `#pragma once` for the project's own headers. The final
reversible generation step removes only their ordinary outer `#ifndef`,
`#define` and matching `#endif` directives from the monolith. It rejects ambiguous
guards and unsupported dependencies on guard macros. Token-paste vocabularies
capable of spelling a guard are unsupported. Internal conditions, vendor
protection and activation-macro/include
ordering remain unchanged. No `#pragma once` is inserted into `main.cpp`.

Each own-header assignment requires exactly one `#pragma once` as the first
non-empty line, with no include guard. Structural
verification checks this requirement independently of successful compilation.
Missing, duplicate, inactive or misplaced pragmas and retained old guards fail
that file's transfer obligation; they do not create a new scoring stage.

Generation replay tracks each source unit back to its original file. Header
ownership therefore does not depend on guard envelopes in the current source.
Participants locate complete current units, not old snapshot offsets. They retain shared namespace shells and import context.
Insert each extracted project-header include at its first owned unit's current
global position, before the outermost containing namespace opener when needed.
Leave preceding source and imports in place; do not hoist or sort the includes.
This retains external-header macro context as well as activation-macro ordering.
Temporary header-local macro overrides require matching literal-preserving
conditions, one definition and a matching cleanup, with no include while the
override is active. Unsupported macro lifetimes or dependencies fail preparation.

## Scattered input

Generate an aggressively scattered input with the experimental profile:

```sh
node src/suites/explicit-edit-multi-agent/generation/run.mjs \
  generate-extraction-scatter NEW_GENERATION
```

The profile is deterministic. It moves eligible complete namespace-level
functions, including supported `inline` definitions, across compatible slots.
It searches for more moved definitions, then scores same-source separation and
displacement. It retains a per-source separation floor using final byte positions,
including shifts caused by moving definitions of different lengths. The generation
report records the search budget, convergence, coverage and cross-source bounds.
One bound accounts for slot dependency limits;
neither accounts for the per-source separation floor. These bounds do not prove
a globally optimal permutation.

The generator checks compiler bindings and builds and renders every checkpoint.
Unsupported templates, `constexpr` definitions and other unsafe units remain
in place. The ordinary public suite generation retains its existing profile.
Use the generated journal and matching preparation to prepare the extraction
case, and verify the chosen input with the language server and scripted editors.

## Agent assignments

Fresh version 5 cases provide explicit file obligations alongside the public symbol inventories.
They describe preprocessing barriers, conditional membership, copied imports, vendor phases,
source removal and replacement placement. They also explain which rearrangements structural
comparison accepts and require preservation of compiler bindings, which structural comparison alone
does not prove. Unsupported or unresolved source ambiguity fails preparation rather than being
assigned by guesswork.

When ownership or a macro definition is ambiguous, assignments include exact source anchors and
snapshot line numbers. Each displayed exact excerpt has a length, ending and digest so its boundary,
including any final newline, can be verified independently of the code fence. Coordinates are hints,
not edit positions. Participants must re-find and verify anchors in the current source and report
unresolved ambiguity rather than guessing.
The same requirements and selected anchors are available during recovery. A scripted reference
uses private ownership data; passing it does not by itself prove that a model can solve the task.

The historical version 4 assignment format works as follows. Each agent receives prose describing its destination file and a sorted inventory of its entities:
namespace, kind and exact signature. Agent-facing assignments and recovery messages do not contain
serialized structured data. Exact `using` declarations, repeated
occurrence counts and destination dependencies are included. Shared `using`
declarations are marked for copying. Some type entries include member signatures
to distinguish different types with the same name. The inventory has no source
positions, neighbouring anchors, function bodies or destination template. The
same boundary applies to recovery messages and their assignment files; an agent
may inspect the workspace and run the supplied integration validation script.

During structural recovery, compare the latest frozen candidate with the private
reference and report identifiable missing, extra or changed assigned entities by
their public signatures. Report unexpected candidate macro names, includes and
files without copying their contents. Preserve occurrence counts and public member
declarations when distinguishing vendor entities. Unsupported or ambiguous syntax
may limit these details; do not infer a missing entity from an incomplete parse.
Diagnostic feedback does not disclose private reference bodies or diagnostic locations.
The version 5 assignment files may separately provide exact original-source context
and snapshot coordinates where needed to identify ambiguous ownership.

Preparation rejects unsupported syntax and ambiguities it cannot resolve. The scripted
reference retains private ownership data for execution and verification; it is not
mounted for model participants. A passed scripted reference establishes the checked
extraction, not that an agent can independently solve it from the inventory.

## Model-free reference

Use the renderer prerequisites and shared-worker rules in [the Multi-Agent
run guide](multi-agent.md). On the worker, under the shared project lock:

```sh
node scripts/module-extraction.mjs prepare PREPARATION NEW_CASE \
  --generation GENERATION --modules frond_shape --agents 1
node scripts/module-extraction.mjs verify NEW_CASE NEW_REFERENCE_RUN
```

Use fresh ignored output directories. `prepare` derives a new generation journal;
it does not modify its input preparation or journal. `verify` uses isolated
scripted editors, then checks structure, compilation and both reference scenes.
These editors verify the machinery, not a model's extraction ability.

Fresh paired artifacts use case version 5, plan version 3 and proof version 7,
with the `explicit-inventory-v2` assignment contract. Earlier artifacts remain
loadable and retain their original reconstruction and proof rules, but their
incomplete assignment contracts cannot authorize model execution. Historical
inputs, candidates and reports must not be rewritten.

## Isolated task diagnostics

For debugging, `debug` runs each selected assignment in a separate copy of the
original source and a new participant session. It first runs the scripted
reference independently on every selected assignment; any failure stops the
model before it starts. The normal clean-source reference proof is still
required. Each finished candidate and its individual report must be inspected
and approved before the next task starts. A failure is retained and does not
change the next task's input. To diagnose one task, add `--task TASK_ID`.

```sh
node scripts/module-extraction.mjs debug CASE NEW_DEBUG_RUN \
  --config PRIVATE_JSON --proof REFERENCE_RUN/verification.json --allow-model-calls
```

The `preflight` and `model` directories contain separate diagnostic reports and
snapshots. The only quality assessment compares the assigned destination, residual
source, unrelated files and physical inventory against a one-task reference.
C++ peer units are sorted within their namespace and conditional branch, between
preprocessor barriers. Directives and conditional blocks retain their order, and
units cannot cross them. Reopened plain named namespaces without preprocessing
may be combined or empty within a segment. Multiplicity, full unit contents, class
member structure and conditional ancestry remain significant. Non-C++ files are compared losslessly. This diagnostic
comparison does not establish compiler bindings. A partial extraction may depend on files belonging to other
assignments, so diagnostics do not build, render, run recovery or produce a
benchmark score. They are not benchmark observations. The ordinary `run`
continues to use its shared candidate and normal scoring.

## Recovery and Score

Original file queues finish before a common verification barrier. Participants
remain live through that barrier. A failed file may receive one structural
repair in its original owner's context. Model tasks and repairs run one at a
time, with a fresh inspection after each one. Build and image correction each
retain their separate bounded fresh-context budget.

Before each original round and each recovery batch, the model runner displays a
snapshot path, report path and candidate hash. Inspect the snapshot and report,
then enter `approve <inspection number> <candidate hash>` to continue. A changed
workspace, wrong approval, closed input or cancellation stops the run. The runner keeps the
participant contexts alive while waiting; a closed run cannot resume them.
Each approval permits one delivery. For transient provider errors, the runner
keeps the same session and retries at most three times per delivery, with a
60-second cooldown before each retry. Billing, quota and authentication errors
stop the run.

For a chunked team run, both original teams finish and close before the
controller captures the initial structural differences. A separate fresh team
receives all of those differences in one repair wave. Repairs are serialized,
but structure is not verified again until the final check.

After structural repair, the controller checks the build and, if it succeeds,
both images. A failed build receives one build correction. A failing image check
or a build that remains broken receives one final result-recovery attempt. The
controller then checks structure, build and images one final time. No further
attempt is allowed. When the final build fails, images are unavailable and both
integration factors are 0.5.

The structural Score starts with one point per assigned fragment. A fragment
fails when its source or destination obligation fails. Identical copies are
counted by multiplicity rather than individually attributed. Preservation
failures remain separate differences. Each initial difference costs one point;
an initial difference absent at the final check returns half a point. Each
final difference absent initially costs one point. Normalize this balance to
the fragment count and clamp it between zero and one.
Multiply it by the build and image factors: 1 for first-pass success, 0.75 for
success after correction, and 0.5 for final failure or an unavailable result.

The checker always returns a result for any candidate. A changed unit of the
same kind as a failed fragment counts as that fragment's damaged copy. Other
unattributed code, unreadable files and lost unrelated code are preservation
differences.

Initial and final evidence, correction attempts and the shared team Score are
retained separately. An interrupted run has no final Score. Structural feedback
uses public information and may fail to localize a defect. The new final-snapshot
policy is versioned independently; prior scoring policies and saved reports
retain their original meaning.

Each chunk or repair delivery has a 120-second execution deadline. A timed-out
participant is stopped and its process boundary is drained before it is retired;
partial edits remain in the shared project. The delivery is recorded
as timed out and is not retried. Surviving participants continue the queue; if
none remain, unissued work is recorded and the controller proceeds to verification.
External cancellation and infrastructure failures are not successful deliveries.

A completed single-snapshot team experiment can report its unassisted Score with
`scoreExtractionSnapshot`. The calculation uses the existing extraction policy,
including preservation differences and build/image factors. It describes the
shared candidate, not individual participants. When correction has not run,
`structural.correctionComplete` remains false; the score does not imply that the
recovery budget was used. The report retains the structural and integration
components alongside the numerical Score.

The canonical structural credit and build/image factors are unchanged. Header
protection is part of the existing file-transfer check. A matching render alone
does not establish source preservation or a correct header. Model calls require
separate approval; preparing or verifying a case does not authorize a paid run.
