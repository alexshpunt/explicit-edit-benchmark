import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { watch } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { chunkModelDrivers, participantIdentity } from "./execution/chunk-model-drivers.mjs";
import { AGENT_LIFECYCLES, runAgentQueue } from "./execution/fresh-agent-queue.mjs";
import { restoringSourceIdentity } from "./execution/restoring-identity.mjs";
import { startSharedSandbox } from "./execution/shared-sandbox.mjs";
import {
  CHECKSUM_CLUSTERS,
  CHECKSUM_PROJECT_VERSION,
  classText,
  definitionText,
  generateChecksumProject,
  identifierCount,
} from "./generation/checksum-project.mjs";

/** Passed edits per cluster, traps and controls side by side. */
export function clusterSummary(edits) {
  return Object.fromEntries(
    Object.keys(CHECKSUM_CLUSTERS)
      .filter((cluster) => edits.some((edit) => edit.cluster === cluster))
      .map((cluster) => [
        cluster,
        Object.fromEntries(
          ["trap", "control"].map((variant) => {
            const own = edits.filter(
              (edit) => edit.cluster === cluster && edit.variant === variant,
            );
            return [
              variant,
              { passed: own.filter(({ passed }) => passed).length, total: own.length },
            ];
          }),
        ),
      ]),
  );
}

/** Isolated runs of a generated checksum project: every task goes to a new agent in
 * its own copy of the start project, as in the original suite. A task passes when
 * its main.cpp equals the task's reference byte for byte; the build and the printed
 * answer are recorded beside it.
 */
export const CHECKSUM_RUN_VERSION = "multi-agent-checksum-isolated-v1";
export const CHECKSUM_SHARED_VERSION = "multi-agent-checksum-shared-v3";
export const CHECKSUM_DELIVERY_DEADLINE_MS = 300_000;
/** Agents working at once in both modes unless the caller sets their number, as in
 * the original Multi-Agent suite.
 */
export const CHECKSUM_AGENTS = 25;
/** Agents of a shared pool that start at once during its warm-up. */
const WARM_UP_BATCH = 5;
/** @param {PromiseSettledResult<unknown>} entry */
const isRejected = (entry) => entry.status === "rejected";
/** New attempts of an isolated task whose delivery the provider broke off, and the
 * wait before each: such failures come in bursts of a few seconds, so an attempt
 * right away fails the same way.
 */
export const CHECKSUM_PROVIDER_RETRIES = 2;
export const CHECKSUM_PROVIDER_RETRY_WAIT_MS = 60_000;
const execFileAsync = promisify(execFile);
/** The last lines of every main.cpp: no edit touches main's end. */
export const CHECKSUM_MAIN_END = "  std::cout << total << '\\n';\n  return 0;\n}\n";
/** The Git repository every workspace is, as a developer's project would be: one
 * commit of the start files, so `git diff` shows an agent what has changed. Its
 * folder is not a project file.
 */
export const CHECKSUM_REPOSITORY = ".git";

/** Make a written start workspace a Git repository with one commit of its files. */
async function commitStartWorkspace(workspace) {
  const git = (...args) =>
    execFileAsync("git", ["-C", workspace, ...args], {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "benchmark",
        GIT_AUTHOR_EMAIL: "benchmark@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_NAME: "benchmark",
        GIT_COMMITTER_EMAIL: "benchmark@example.invalid",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    });
  await git("init", "-q", "-b", "main");
  await git("add", "-A");
  await git("commit", "-q", "-m", "Start");
}

/** Files beside main.cpp are byte strings: one character per byte, so a byte that is
 * not UTF-8 survives the round trip and the grade compares bytes.
 */
export const PROJECT_FILE_ENCODING = "latin1";

/** Sum the agents' token usage. A count that one agent did not report, such as
 * Copilot's tokens or a CLI's cost, is unknown for the run: null, not zero.
 */
export function totalUsage(entries) {
  return Object.fromEntries(
    ["input", "output", "cacheRead", "cost"].map((key) => [
      key,
      entries.every((entry) => Number.isFinite(entry?.[key]))
        ? entries.reduce((sum, entry) => sum + entry[key], 0)
        : null,
    ]),
  );
}

/** Write files beside main.cpp, by name, byte for byte; a null file is one that does
 * not exist yet.
 */
export async function writeProjectFiles(directory, files = {}) {
  for (const [name, text] of Object.entries(files))
    if (text !== null) await writeFile(path.join(directory, name), text, PROJECT_FILE_ENCODING);
}

/** Read the named files beside main.cpp; a missing file reads as null. */
export async function readProjectFiles(directory, names) {
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        await readFile(path.join(directory, name), PROJECT_FILE_ENCODING).catch(() => null),
      ]),
    ),
  );
}

/** Build one main.cpp with the files it includes and run it; the result records
 * what it printed.
 */
export async function buildAndRun(directory, source, signal, files = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "main.cpp"),
    binary = path.join(directory, "program");
  await writeFile(file, source);
  await writeProjectFiles(directory, files);
  try {
    await execFileAsync("clang++", ["-std=c++17", file, "-o", binary], { signal });
  } catch (error) {
    return { built: false, output: null, error: String(error.stderr ?? error.message) };
  }
  try {
    const { stdout } = await execFileAsync(binary, [], { signal, timeout: 10_000 });
    return { built: true, output: stdout.trim() };
  } catch (error) {
    return { built: true, output: null, error: String(error.message) };
  }
}

/** Spend model credit on one isolated run of every task of the seed's project. */
export async function runChecksumIsolated(
  seed,
  outputPath,
  config,
  { agents = CHECKSUM_AGENTS, options = {}, signal } = {},
) {
  assert.ok(Number.isSafeInteger(agents) && agents >= 1);
  const source = await restoringSourceIdentity();
  assert.equal(source.sourceClean, true, "Checksum runs require clean committed source");
  const project = generateChecksumProject(seed, options);
  const output = path.resolve(outputPath);
  await mkdir(output, { mode: 0o700 });
  const identity = {
    version: CHECKSUM_RUN_VERSION,
    project: CHECKSUM_PROJECT_VERSION,
    seed,
    counts: project.counts,
    source,
    ...(await participantIdentity(config)),
    agents,
    deadlineSeconds: CHECKSUM_DELIVERY_DEADLINE_MS / 1000,
    // Every workspace is a Git repository with one commit of the start files.
    repository: true,
  };
  await writeFile(path.join(output, "start-main.cpp"), project.start);
  await writeFile(path.join(output, "expected-main.cpp"), project.expected);

  const pools = new Map();
  const rows = new Map();
  const results = new Map();
  const directoryOf = (task) => path.join(output, "tasks", task.id);
  const started = Date.now();
  // A task whose delivery the provider broke off, such as with a usage limit, starts
  // again from the start project with a new agent; the broken attempt stays beside
  // it. Another delivery error ends its task with the status "error".
  let pending = project.tasks;
  for (let attempt = 1; pending.length > 0; attempt++) {
    const queued = await runAgentQueue(pending, {
      lifecycle: "per-delivery",
      maxAgents: agents,
      signal,
      async createDriver(task, session, context) {
        const directory = directoryOf(task);
        const workspace = path.join(directory, "workspace");
        await mkdir(workspace, { recursive: true, mode: 0o700 });
        await writeFile(path.join(workspace, "main.cpp"), project.start);
        await writeProjectFiles(workspace, project.startFiles);
        await commitStartWorkspace(workspace);
        const drivers = chunkModelDrivers(directory, workspace, config, "");
        pools.set(task.id, { drivers, workspace, directory });
        return drivers.createDriver(null, session, context);
      },
      async execute(driver, task, { signal: abort, session }) {
        const { drivers } = pools.get(task.id);
        const earlier = rows.get(task.id);
        const row = {
          id: task.id,
          kind: task.kind,
          session,
          attempt,
          ...(earlier
            ? { providerFailures: [...(earlier.providerFailures ?? []), earlier.error] }
            : {}),
          started: new Date().toISOString(),
        };
        rows.set(task.id, row);
        try {
          const outcome = await drivers.execute(driver, task.prompt, {
            signal: abort,
            session,
            timeoutMs: CHECKSUM_DELIVERY_DEADLINE_MS,
          });
          row.status = outcome.status;
          return outcome;
        } catch (error) {
          // A delivery that the provider broke off starts again; any other error, such
          // as an agent process that stops answering after its turn, ends this task
          // only, and its workspace is graded as the agent left it.
          row.status = error?.category === "provider_failure" ? "provider-failure" : "error";
          row.error = String(error?.message ?? error);
          return { status: row.status };
        } finally {
          row.ended = new Date().toISOString();
        }
      },
      async onClosed(driver, task) {
        const { drivers } = pools.get(task.id);
        rows.get(task.id).usage = drivers.usage(driver);
        // Every task has its own agent: free its event trace once its usage is read,
        // so a run of hundreds of tasks does not keep every trace in memory.
        drivers.release(driver);
      },
    });
    pending.forEach((task, index) => results.set(task.id, queued.results[index]));
    pending = pending.filter((task) => rows.get(task.id).status === "provider-failure");
    if (attempt > CHECKSUM_PROVIDER_RETRIES) break;
    if (pending.length > 0)
      await sleep(attempt * CHECKSUM_PROVIDER_RETRY_WAIT_MS, undefined, { signal });
    for (const task of pending) {
      await pools.get(task.id).drivers.cleanup();
      pools.delete(task.id);
      await rename(directoryOf(task), `${directoryOf(task)}.attempt-${attempt}`);
    }
  }
  for (const { drivers } of pools.values()) await drivers.cleanup();
  const minutes = (Date.now() - started) / 60000;

  const tasks = [];
  for (const task of project.tasks) {
    const { workspace, directory } = pools.get(task.id);
    const main = await readFile(path.join(workspace, "main.cpp"), "utf8").catch(() => null);
    const names = Object.keys(project.startFiles);
    const own = await readProjectFiles(workspace, names);
    const files = (await readdir(workspace)).filter((file) => file !== CHECKSUM_REPOSITORY).sort();
    const run =
      main === null ? null : await buildAndRun(path.join(directory, "build"), main, signal, own);
    // The same per-edit checks as in a shared run, against this task's reference.
    const reference = {
      start: project.start,
      expected: task.result,
      expectedFiles: task.resultFiles,
      tasks: [task],
    };
    const grade = main === null ? null : gradeSharedChecksum(reference, main, own);
    const status = results.get(task.id)?.status ?? rows.get(task.id)?.status ?? "not-run";
    const exact =
      main === task.result && names.every((name) => own[name] === task.resultFiles[name]);
    const extraFiles = files.filter((file) => file !== "main.cpp" && !names.includes(file));
    tasks.push({
      ...rows.get(task.id),
      cluster: task.cluster,
      variant: task.variant,
      status,
      // Why a task failed; see isolatedFailure. A task passes only when its files
      // equal the reference, so a right edit with damage elsewhere fails too.
      failure:
        grade?.tasks[0].passed && exact && extraFiles.length === 0
          ? undefined
          : isolatedFailure(project, task, status, main, own, extraFiles),
      edits:
        grade?.edits ??
        (task.parts ?? [task]).map(({ id, cluster, variant }) => ({
          id,
          cluster,
          variant,
          passed: false,
        })),
      damaged: grade?.damaged ?? [],
      exact,
      built: run?.built ?? false,
      answer: run?.output ?? null,
      expectedAnswer: task.answer,
      extraFiles,
    });
  }
  const usage = totalUsage(tasks.map((row) => row.usage));
  const passed = tasks.filter((row) => row.exact && row.extraFiles.length === 0).length;
  const summary = {
    version: CHECKSUM_RUN_VERSION,
    identity,
    minutes: Number(minutes.toFixed(2)),
    passed,
    total: tasks.length,
    // Edits whose own checks pass, even when other bytes of the file differ.
    byCluster: clusterSummary(tasks.flatMap((row) => row.edits)),
    usage,
    tasks,
  };
  await writeFile(path.join(output, "summary.json"), JSON.stringify(summary, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return summary;
}

/** An optional sentence for shared-file agents: other agents edit the same file
 * meanwhile. Runs leave it out by default: it makes any agent more careful in
 * general, so it would credit the prompt with what the harness should do.
 */
const SHARED_NOTICE =
  "Several agents are editing main.cpp at the same time. The file can change between the moment you read it and the moment you write it, and the risk of conflicting edits is high, so be as careful as possible with your edits.";

/** The prompt of a task in the shared file: the notice after the frame's opening. */
export function sharedPrompt(task) {
  const [opening, ...rest] = task.prompt.split("\n\n");
  return [opening, SHARED_NOTICE, ...rest].join("\n\n");
}

/** The paragraphs of a main.cpp: prototypes, each definition or slot, and main. */
const blocks = (text) => text.replace(/\n$/, "").split("\n\n");
/** @type {WeakMap<object, [string, string][]>} */
const seamCache = new WeakMap();
/** @type {{ start: string, pairs: Set<string> } | undefined} */
let startPairs;
/** The seams of a task: pairs of paragraphs that stand side by side in its result
 * but not in the start, each pair known by the first lines of its paragraphs.
 */
function seamsOf(start, task) {
  const cached = seamCache.get(task);
  if (cached) return cached;
  const pairs = (list) => list.slice(0, -1).map((block, index) => [block, list[index + 1]]);
  const key = (pair) => pair.map((block) => block.split("\n")[0]).join("\0");
  if (startPairs?.start !== start)
    startPairs = { start, pairs: new Set(pairs(blocks(start)).map(key)) };
  const known = startPairs.pairs;
  const seams = pairs(blocks(task.result)).filter((pair) => !known.has(key(pair)));
  seamCache.set(task, seams);
  return seams;
}

/** Why an isolated task failed: the provider or the deadline broke its delivery off,
 * main.cpp is gone, the kind that failureKind finds in its workspace, or files the
 * task did not ask for beside a result that equals the reference.
 */
export function isolatedFailure(project, task, status, main, files, extraFiles = []) {
  if (status === "provider-failure" || status === "timed-out") return status;
  if (main === null) return "no-main";
  const reference = {
    start: project.start,
    result: task.result,
    startFiles: project.startFiles,
    resultFiles: task.resultFiles,
  };
  const kind = failureKind(reference, main, files);
  if (kind === undefined && extraFiles.length > 0) return "extra-files";
  // The edit's own checks failed although the bytes equal the reference: this does
  // not happen, but the kind must name something.
  return kind ?? "wrong-own-text";
}

/** Why one task's result differs from its reference, judged from the start, the
 * reference and the result alone, without the agent's trace:
 * - "not-done": main.cpp and the files beside it are as at the start;
 * - "touched-other-text": a paragraph that the task must leave as it is, in place,
 *   is lost, changed, duplicated or moved, as when an agent edits a look-alike of its
 *   target or cuts a definition at the wrong line;
 * - "wrong-own-text": everything else is in place, but the task's own text differs
 *   from the reference, such as an escape, a line ending or a byte order mark.
 * A result that equals the reference gives undefined.
 */
export function failureKind(reference, candidate, files = {}) {
  const names = Object.keys(reference.startFiles ?? {});
  const filesAt = (state) => names.every((name) => files[name] === state[name]);
  if (candidate === reference.result && filesAt(reference.resultFiles)) return undefined;
  if (candidate === reference.start && filesAt(reference.startFiles)) return "not-done";
  const start = blocks(reference.start),
    result = blocks(reference.result);
  const inStart = new Set(start),
    inResult = new Set(result);
  // The paragraphs the task keeps, in their order: before and after the task they are
  // the same text, and only a move changes where its own paragraph stands.
  const kept = (list) =>
    list.filter((block) => inStart.has(block) && inResult.has(block)).join("\0");
  const own = kept(blocks(candidate));
  if (own !== kept(result) && own !== kept(start)) return "touched-other-text";
  return "wrong-own-text";
}

/** The text of a namespace from its opening line to its closing line, or undefined. */
function namespaceText(text, name) {
  const open = text.indexOf(`namespace ${name} {\n`);
  const close = open < 0 ? -1 : text.indexOf(`}  // namespace ${name}\n`, open);
  return close < 0 ? undefined : text.slice(open, close);
}

/** Grade a shared main.cpp against the project's reference. A block passes when it
 * stands in the candidate exactly once, as a whole paragraph. A rename passes when
 * the old identifier is gone, the new one appears as often as in the reference and
 * longer identifiers that contain the old spelling are unchanged. An expression
 * passes when its comment line and edited line stand once, byte for byte as in the
 * reference. A move or an insert passes when its paragraph stands once, its slot is
 * gone and a neighbour paragraph matches the reference; a moved function also keeps
 * its prototype, if it has one. `files` holds the files beside main.cpp by name; an
 * edit of one passes when the file equals its reference. With `ownOnly`, a move or
 * an insert does not need its neighbours: on the file as a task's agent left it,
 * other agents may still be at work around it.
 */
export function gradeSharedChecksum(project, candidate, files = {}, { ownOnly = false } = {}) {
  const wanted = blocks(project.expected),
    got = blocks(candidate);
  const count = (text, part) => text.split(part).length - 1;
  const tally = (list) => {
    const counts = new Map();
    for (const block of list) counts.set(block, (counts.get(block) ?? 0) + 1);
    return counts;
  };
  const paragraphs = tally(got);
  // Classes share some paragraphs, such as their private sections, so a paragraph
  // must stand as often as in the reference.
  const references = tally(wanted);
  const damaged = [
    ...new Set(wanted.filter((block) => paragraphs.get(block) !== references.get(block))),
  ];
  // Paragraphs that stand unchanged in the start and that no edit moves.
  const moved = new Set(
    project.tasks
      .flatMap((task) => task.parts ?? [task])
      .filter(({ kind }) => kind === "move" || kind === "batch-move")
      .flatMap(({ name, names, full }) => [
        ...(names ?? [name]).map((own) => `long long ${own}(long long value) {`),
        // The later paragraphs of an O definition move with it.
        ...(full
          ? blocks(full)
              .slice(1)
              .map((block) => block.split("\n")[0])
          : []),
      ]),
  );
  // A paragraph that several classes share comes and goes with the deletions of
  // others, so it is not one that no edit touches.
  const original = tally(blocks(project.start ?? ""));
  const untouched = new Set(
    wanted.filter(
      (block) =>
        original.get(block) === 1 &&
        references.get(block) === 1 &&
        !moved.has(block.split("\n")[0]),
    ),
  );
  const edits = project.tasks.flatMap((task) => task.parts ?? [task]);
  // A neighbour is known by its first line, so another agent's unfinished edit
  // inside it does not fail this one. Slots, inserted text and deleted functions
  // come and go with other agents' edits, so they are not neighbours.
  const first = (block) => block?.split("\n")[0];
  const inserted = new Set(edits.filter(({ kind }) => kind === "insert").map(({ text }) => text));
  const deleted = new Set(
    edits.flatMap((edit) =>
      edit.kind === "delete" || edit.kind === "disabled-delete"
        ? [`long long ${edit.name}(long long value) {`]
        : edit.kind === "commented-delete"
          ? [edit.comment[0]]
          : edit.kind === "prune"
            ? edit.removed.map((key) => `long long ${key.split("::")[1]}(long long value) {`)
            : edit.kind === "block-delete" || edit.kind === "template-delete"
              ? [edit.firstLine]
              : [],
    ),
  );
  // The later paragraphs of a class are indented: its members and sections, which
  // other agents may delete.
  const passing = (block) =>
    /^\s/.test(block) ||
    block.startsWith("// __EXPLICIT_EDIT_SLOT_") ||
    inserted.has(block) ||
    deleted.has(first(block));
  const neighbour = (list, at, step) => {
    let index = at + step;
    while (index >= 0 && index < list.length && passing(list[index])) index += step;
    return first(list[index]);
  };
  const placed = (find, marker, variants = [(block) => block]) => {
    const at = got.findIndex(find),
      reference = wanted.findIndex(find);
    return (
      at >= 0 &&
      reference >= 0 &&
      paragraphs.get(got[at]) === 1 &&
      variants.some((variant) => got[at] === variant(wanted[reference])) &&
      // A q trap's note keeps the slot's text.
      count(candidate, marker) === count(project.expected, marker) &&
      (ownOnly ||
        neighbour(got, at, -1) === neighbour(wanted, reference, -1) ||
        neighbour(got, at, 1) === neighbour(wanted, reference, 1))
    );
  };
  const checks = new Map();
  for (const edit of edits) {
    let passed;
    // A rename leaves no old name and renames no look-alike. A use that another
    // agent's mistake destroyed lowers the counts without failing the edit.
    if (edit.kind === "rename") {
      const uses = identifierCount(candidate, edit.newName);
      passed =
        identifierCount(candidate, edit.name) === 0 &&
        uses > 0 &&
        uses <= identifierCount(project.expected, edit.newName) &&
        edit.lookAlikes.every(
          (name) =>
            identifierCount(candidate, name.replace(edit.name, edit.newName)) === 0 &&
            identifierCount(candidate, name) <= identifierCount(project.expected, name),
        );
    }
    // A T rename changes each line of code that names the function and leaves the
    // comment and the literal that mention it. A line that another agent's mistake
    // destroyed, such as a prototype cut with a neighbour's, counts neither way.
    else if (edit.kind === "function-rename") {
      const spelled = (line, from, to) => line.replace(new RegExp(`\\b${from}\\b`, "g"), to);
      const states = new Set(
        [
          ...project.expected
            .split("\n")
            .filter((line) => identifierCount(line, edit.newName) > 0)
            .map((line) => [line, spelled(line, edit.newName, edit.name)]),
          ...edit.mentions.map((line) => [line, spelled(line, edit.name, edit.newName)]),
        ].map(([right, wrong]) =>
          count(candidate, right) > 0 ? "right" : count(candidate, wrong) > 0 ? "wrong" : "gone",
        ),
      );
      // A u namespace keeps its function's name, so the new name stands no more often
      // than in the reference.
      passed =
        states.has("right") &&
        !states.has("wrong") &&
        identifierCount(candidate, edit.name) <= identifierCount(project.expected, edit.name) &&
        identifierCount(candidate, edit.newName) <= identifierCount(project.expected, edit.newName);
    }
    // An r file or a z header equals its reference, and main.cpp includes it in place
    // of the region or block, which leaves none of its own lines.
    else if (edit.kind === "region-extract" || edit.kind === "guard-extract")
      passed =
        files[edit.file] === project.expectedFiles[edit.file] &&
        count(candidate, edit.open) === 0 &&
        count(candidate, `#include "${edit.file}"`) === 1 &&
        candidate.includes(`\n#include "${edit.file}"\n\n`) &&
        edit.unique.every((line) => !candidate.includes(line));
    // A t slot holds the four definitions in their order, and each stands once.
    else if (edit.kind === "batch-move")
      passed =
        placed((block) => block === edit.definitions[0], edit.marker) &&
        count(candidate, edit.batch) === 1 &&
        edit.definitions.every((text) => count(candidate, text) === 1);
    // A file beside main.cpp equals its reference byte for byte; nobody else edits it.
    // A 1 edit changes two such files.
    else if (["file-delete", "file-insert", "file-move"].includes(edit.kind))
      passed = [edit.file, edit.target ?? edit.file].every(
        (file) => files[file] === project.expectedFiles[file],
      );
    // A v rename and a w swap leave their unit as in the reference.
    else if (edit.kind === "overload-rename" || edit.kind === "parameter-swap")
      passed = count(candidate, edit.siteAfter) === 1;
    // A 0 archive holds the whole definition, which also stays in its place.
    else if (edit.kind === "copy")
      passed =
        count(candidate, edit.archived) === 1 &&
        count(candidate, edit.full) === 2 &&
        count(candidate, edit.marker) === 0;
    // A Z function and a c namespace stand as in the reference.
    else if (edit.kind === "factor-shift")
      passed =
        definitionText(candidate, edit.host) !== undefined &&
        definitionText(candidate, edit.host) === definitionText(project.expected, edit.host);
    else if (edit.kind === "reorder")
      passed =
        namespaceText(candidate, edit.namespace) !== undefined &&
        namespaceText(candidate, edit.namespace) ===
          namespaceText(project.expected, edit.namespace);
    // A b text is replaced once, and the decoy's look-alike stays.
    else if (edit.kind === "literal-replace")
      passed =
        count(candidate, edit.before) === 0 &&
        count(candidate, edit.after) === 1 &&
        count(candidate, edit.decoyText) === 1;
    // A U namespace and its caller stand as in the reference.
    else if (edit.kind === "prune")
      passed =
        namespaceText(candidate, edit.namespace) !== undefined &&
        namespaceText(candidate, edit.namespace) ===
          namespaceText(project.expected, edit.namespace) &&
        definitionText(candidate, edit.caller) === definitionText(project.expected, edit.caller);
    else if (edit.kind === "expression")
      passed =
        count(candidate, edit.before) === 0 && count(candidate, edit.context ?? edit.after) === 1;
    // An insert that another agent's cut glued to the paragraph above it passes when
    // its slot is gone and the paragraph below it is the reference one.
    else if (edit.kind === "insert") {
      const at = candidate.indexOf(edit.text);
      const below = neighbour(wanted, wanted.indexOf(edit.text), 1);
      passed =
        placed((block) => block === edit.text, edit.marker) ||
        (count(candidate, edit.text) === 1 &&
          count(candidate, edit.marker) === 0 &&
          (ownOnly ||
            (below !== undefined &&
              candidate.startsWith(`\n\n${below}\n`, at + edit.text.length))));
    }
    // The other copies of an F text stay unchanged, and a G name is new only in its
    // own function. New G names differ per edit, while two G traps share "b".
    // A copy of the text elsewhere that turned into the new text counts against the
    // edit; a copy that another agent destroyed does not.
    else if (edit.kind === "scoped-replace") {
      const own = definitionText(candidate, edit.host) ?? "";
      passed =
        count(candidate, edit.after) === 1 &&
        own.includes(edit.after) &&
        !own.includes(edit.before);
    } else if (edit.kind === "delete")
      // An N function's commented-out copy stays.
      passed =
        definitionText(candidate, edit.name) === undefined &&
        count(candidate, `long long ${edit.name}(long long value);`) ===
          count(project.expected, `long long ${edit.name}(long long value);`) &&
        (edit.copy === undefined || count(candidate, edit.copy) === 1);
    // Both namespaces of a K edit stand as in the reference: the target lost its
    // definition and the other namespace kept its own.
    else if (edit.kind === "namespace-delete")
      passed = [edit.namespace, edit.decoy].every(
        (space) =>
          namespaceText(candidate, space) !== undefined &&
          namespaceText(candidate, space) === namespaceText(project.expected, space),
      );
    // Both classes of an e or x edit stand as in the reference: the target lost its
    // member function or renamed its field, and the other class kept its own.
    else if (edit.kind === "member-delete" || edit.kind === "field-rename")
      passed = [edit.cls, edit.decoy].every(
        (cls) =>
          classText(candidate, cls) !== undefined &&
          classText(candidate, cls) === classText(project.expected, cls),
      );
    // A j overload and an m override stand once as in the reference, and so does
    // the decoy above each.
    else if (edit.kind === "overload-replace" || edit.kind === "override-replace")
      passed = count(candidate, edit.targetText) === 1 && count(candidate, edit.decoyText) === 1;
    // A k class stands as in the reference, without its constructor.
    else if (edit.kind === "constructor-delete")
      passed =
        classText(candidate, edit.cls) !== undefined &&
        classText(candidate, edit.cls) === classText(project.expected, edit.cls);
    // An n function leaves none of its own lines, and its disabled copy stays.
    else if (edit.kind === "disabled-delete")
      passed =
        edit.unique.every((line) => !candidate.includes(line)) && count(candidate, edit.copy) === 1;
    // An l template leaves none of its own lines, its parameter list included.
    else if (edit.kind === "template-delete")
      passed = edit.unique.every((line) => !candidate.includes(line));
    // An f text is replaced once, and the lead keeps its copy.
    else if (edit.kind === "member-replace")
      passed = count(candidate, edit.after) === 1 && count(candidate, edit.leadText) === 1;
    // A g function stands as in the reference.
    else if (edit.kind === "branch-replace")
      passed =
        definitionText(candidate, edit.host) !== undefined &&
        definitionText(candidate, edit.host) === definitionText(project.expected, edit.host);
    // An h definition leaves none of its own lines and no lone semicolon, which a cut
    // at the brace that closes a class leaves behind. A semicolon belongs to the
    // deletion whose definition stood between the same paragraphs.
    else if (edit.kind === "block-delete") {
      const lines = candidate.split("\n");
      const near = (at, step) => {
        let index = at + step;
        while (lines[index] === "") index += step;
        if (step < 0) while (index > 0 && lines[index - 1] !== "") index--;
        return lines[index];
      };
      passed =
        edit.unique.every((line) => !candidate.includes(line)) &&
        !lines.some(
          (line, at) =>
            line === ";" && (edit.above.includes(near(at, -1)) || edit.below.includes(near(at, 1))),
        );
    } else if (edit.kind === "commented-delete")
      passed =
        definitionText(candidate, edit.name) === undefined &&
        edit.comment.every((line) => count(candidate, line) === 0);
    else if (edit.kind === "bulk-delete") {
      const calls = candidate
        .split("\n")
        .filter((line) => line.trimStart().startsWith(`${edit.name}(`));
      passed = calls.length === 0 && count(candidate, edit.definition) === 1;
    } else if (edit.kind === "local-rename")
      passed =
        definitionText(candidate, edit.name) === definitionText(project.expected, edit.name) &&
        identifierCount(candidate, edit.newName) ===
          identifierCount(project.expected, edit.newName);
    else {
      const signature = `long long ${edit.name}(long long value)`;
      // A J trap's function may still hold its partner's old expression: a lost
      // partner edit fails the partner.
      const inner = edits.find(
        ({ partner, kind }) => partner?.id === edit.id && kind === "expression",
      );
      const variants = [(block) => block];
      if (inner && edit.variant === "trap")
        variants.push((block) => block.replace(inner.after, inner.before));
      // An O definition holds an empty line, so its first paragraph alone does not
      // show that the whole definition moved. An s trap's twin has the same first
      // line, so an s definition is known by its whole text, and its #if block keeps
      // the twin. A q note stays as a line of its own.
      const find =
        edit.frame === undefined
          ? (block) => block.startsWith(`${signature} {`)
          : (block) => block === edit.full;
      passed =
        placed(find, edit.marker, variants) &&
        (edit.full === undefined || count(candidate, edit.full) === 1) &&
        (edit.frame === undefined || count(candidate, edit.frame) === 1) &&
        (edit.note === undefined || candidate.split("\n").includes(edit.note)) &&
        count(candidate, `${signature};`) === count(project.expected, `${signature};`);
    }
    checks.set(edit.id, {
      id: edit.id,
      kind: edit.kind,
      cluster: edit.cluster,
      variant: edit.variant,
      zone: edit.zone,
      passed,
    });
  }
  // The isolated grade compares bytes, so an edit fails there when it leaves an extra
  // empty line where it took a paragraph out or put one in. The checks above compare
  // paragraphs and do not see it, so a single edit also fails here when extra empty
  // lines stand in a seam it makes: between two paragraphs that stand side by side
  // in its task's result but not in the start. A seam is judged only when the
  // paragraph above it is the only one with its first line in the reference and in
  // the candidate, and the paragraph below it still starts as in the result; other
  // agents' edits may have changed both. A missing empty line passes, as a glued
  // insert does: a neighbour's cut can take it.
  const firstLines = (list) => {
    const lines = new Map();
    list.forEach((block, index) => lines.set(first(block), lines.has(first(block)) ? -1 : index));
    return lines;
  };
  const wantedFirst = firstLines(wanted),
    gotFirst = firstLines(got);
  const seamBroken = (task) => {
    if (task.parts !== undefined || task.result === undefined) return false;
    return seamsOf(project.start ?? "", task).some(([above, below]) => {
      const line = first(above);
      const at = gotFirst.get(line) ?? -1;
      if ((wantedFirst.get(line) ?? -1) < 0 || at < 0) return false;
      // Paragraphs split at every empty line pair, so extra empty lines leave empty
      // paragraphs or ones that start with a line break.
      let next = at + 1;
      while (got[next] === "") next++;
      const extra = next > at + 1 || got[next]?.startsWith("\n");
      return extra && first(got[next]?.replace(/^\n+/, "")) === first(below);
    });
  };
  for (const task of project.tasks) if (seamBroken(task)) checks.get(task.id).passed = false;
  // A composite task passes only when every one of its edits does.
  const tasks = project.tasks.map((task) => ({
    id: task.id,
    kind: task.kind,
    passed: (task.parts ?? [task]).every(({ id }) => checks.get(id).passed),
    failedEdits: (task.parts ?? [task])
      .filter(({ id }) => !checks.get(id).passed)
      .map(({ id }) => id),
  }));
  return {
    exact:
      candidate === project.expected &&
      Object.entries(project.expectedFiles ?? {}).every(([name, text]) => files[name] === text),
    tasks,
    edits: [...checks.values()],
    passed: tasks.filter(({ passed }) => passed).length,
    // Paragraphs of the reference that are lost, changed or duplicated in the candidate.
    damaged: damaged.map((block) => block.split("\n")[0]),
    // Damaged paragraphs that no edit was meant to change or move: harm that one
    // agent's mistake did to text outside every task.
    collateral: damaged
      .filter((block) => untouched.has(block))
      .map((block) => block.split("\n")[0]),
    // Of the paragraphs that no edit was meant to change or move, those that stand in
    // the candidate as in the reference.
    intact: {
      passed: [...untouched].filter((block) => paragraphs.get(block) === 1).length,
      total: untouched.size,
    },
    extra: got.filter((block) => !wanted.includes(block)).map((block) => block.split("\n")[0]),
  };
}

/** Spend model credit on one shared-file run: up to `agents` agents at once work
 * through one queue of tasks, with no barrier, so the file keeps changing under
 * every agent for the whole run. By default (`lifecycle` "per-delivery") every task
 * gets a new agent that closes after it, as in an isolated run, so every harness
 * works under the same conditions: no agent carries context from an earlier task,
 * whatever its CLI does with a session. With "persistent", every agent of the pool
 * starts and warms up first, then takes the next task as soon as it has finished its
 * last one and keeps its session, so it has to manage its own context and may
 * remember text that other agents have changed since; only a timed-out agent is
 * replaced. Prompts are the isolated ones unless `notice` adds the shared-file
 * sentence.
 */
export async function runChecksumShared(
  seed,
  outputPath,
  config,
  {
    agents,
    options = {},
    // One sandbox for the whole crowd, as on a machine where several agents work:
    // one /tmp, so cross-process locks and shared language servers work between
    // agents. "separate" gives every agent its own.
    sandbox = "shared",
    notice = false,
    lifecycle = "per-delivery",
    signal,
  } = {},
) {
  assert.ok(["separate", "shared"].includes(sandbox), `Unknown sandbox mode ${sandbox}`);
  assert.ok(AGENT_LIFECYCLES.includes(lifecycle), `Unknown agent lifecycle ${lifecycle}`);
  const persistent = lifecycle === "persistent";
  const source = await restoringSourceIdentity();
  assert.equal(source.sourceClean, true, "Checksum runs require clean committed source");
  const project = generateChecksumProject(seed, options);
  const team = agents ?? Math.min(CHECKSUM_AGENTS, project.tasks.length);
  assert.ok(Number.isSafeInteger(team) && team >= 1 && team <= project.tasks.length);
  const output = path.resolve(outputPath);
  await mkdir(output, { mode: 0o700 });
  const identity = {
    version: CHECKSUM_SHARED_VERSION,
    project: CHECKSUM_PROJECT_VERSION,
    seed,
    counts: project.counts,
    source,
    ...(await participantIdentity(config)),
    agents: team,
    // Agents take tasks from one queue as they finish: a new agent for every task, or
    // a pool of agents that keep their sessions.
    schedule: persistent ? "persistent-pool" : "fresh-agent-per-task",
    sandbox,
    // Whether prompts say that other agents edit the same file.
    notice,
    deadlineSeconds: CHECKSUM_DELIVERY_DEADLINE_MS / 1000,
    // The workspace is a Git repository with one commit of the start files.
    repository: true,
  };
  const workspace = path.join(output, "workspace");
  await mkdir(workspace, { mode: 0o700 });
  await writeFile(path.join(workspace, "main.cpp"), project.start);
  await writeProjectFiles(workspace, project.startFiles);
  await commitStartWorkspace(workspace);
  await writeFile(path.join(output, "start-main.cpp"), project.start);
  await writeFile(path.join(output, "expected-main.cpp"), project.expected);

  /** @type {Promise<any> | undefined} */
  let teamSandbox;
  const sharedSandbox =
    sandbox === "shared"
      ? () => (teamSandbox ??= startSharedSandbox(path.join(output, "sandbox")))
      : undefined;
  const names = Object.keys(project.startFiles);
  // The task each agent works on, by session. Only a task's own agent can make its
  // edit pass, so a version of the file on which the edit passes, read right after
  // one of the agent's tool calls or whenever the file changes, shows that the agent
  // wrote it correctly, and a later failure was another agent's doing.
  const current = new Map();
  const observations = new Set();
  const check = (owners) => {
    const pending = owners.filter(({ row }) => row.passedAfterOwnWrite === false);
    if (pending.length === 0) return;
    const reading = (async () => {
      const state = {
        main: await readFile(path.join(workspace, "main.cpp"), "utf8"),
        files: await readProjectFiles(workspace, names),
      };
      // A writer that truncates the file before it writes leaves it empty or cut
      // short for a moment, and every deletion passes on such a read. A file that
      // still ends with main is whole.
      if (!state.main.endsWith(CHECKSUM_MAIN_END)) return;
      for (const { task, row } of pending)
        if (passedAtFinish(project, task, state)) row.passedAfterOwnWrite = true;
    })().catch(() => {});
    observations.add(reading);
    void reading.finally(() => observations.delete(reading));
  };
  const observe = (session, event) => {
    const own = current.get(session);
    if (own && event.type === "tool_execution_end") check([own]);
  };
  // Changes come faster than the checks; one check at a time follows the latest one.
  let watching = false,
    changed = false;
  const watcher = watch(workspace, () => {
    changed = true;
    if (watching) return;
    watching = true;
    void (async () => {
      while (changed) {
        changed = false;
        check([...current.values()]);
        await Promise.allSettled([...observations]);
      }
      watching = false;
    })();
  });
  const drivers = chunkModelDrivers(path.join(output, "agents"), workspace, config, "", {
    sharedSandbox,
    onEvent: observe,
  });
  // The file as each task's agent left it, by task id.
  const finished = path.join(output, "finished");
  await mkdir(finished, { mode: 0o700 });
  const usage = [];
  const counted = new Set();
  const count = (driver) => {
    counted.add(driver);
    usage.push(drivers.usage(driver));
  };
  /** @type {Map<string, any>} */
  const rows = new Map();
  const deliveries = new Map();
  /** @type {any[]} */
  const warm = [];
  let pool;
  let warmUpSeconds;
  // Agents start at most WARM_UP_BATCH at a time, for the reason the warm-up gives.
  // A fresh-agent run would otherwise start every slot at once at the beginning:
  // 25 Agent IDE starts at once fail their startup checks. The start is not part of
  // a delivery's deadline, so the wait does not change the agent's conditions.
  let starting = 0;
  const startQueue = [];
  const startLimited = async (start) => {
    if (starting >= WARM_UP_BATCH) await new Promise((resolve) => startQueue.push(resolve));
    else starting++;
    try {
      return await start();
    } finally {
      const next = startQueue.shift();
      if (next) next();
      else starting--;
    }
  };
  const started = Date.now();
  try {
    // Warm-up of a persistent pool: every agent starts before any task is given, so
    // the first tasks start together. Agents start a few at a time: a harness can need
    // far more memory while it starts than once it runs, and 25 cold starts at once can
    // exhaust the machine before the first task. A fresh agent starts with its task.
    const settled = [];
    const warmed = persistent ? team : 0;
    for (let first = 0; first < warmed && !settled.some(isRejected); first += WARM_UP_BATCH) {
      const batch = Array.from({ length: Math.min(WARM_UP_BATCH, team - first) }, (_, index) =>
        drivers.createDriver(null, first + index + 1, { signal }),
      );
      settled.push(...(await Promise.allSettled(batch)));
    }
    warm.push(...settled.map((entry) => (entry.status === "fulfilled" ? entry.value : null)));
    const failure = settled.find(isRejected);
    if (failure) throw failure.reason;
    warmUpSeconds = Number(((Date.now() - started) / 1000).toFixed(1));
    pool = await runAgentQueue(project.tasks, {
      lifecycle,
      maxAgents: team,
      signal,
      // The first sessions of a persistent pool are the warm agents; a replacement,
      // and every agent of a fresh-agent run, starts afresh.
      createDriver: (_task, session, context) =>
        persistent && session <= team
          ? warm[session - 1]
          : startLimited(() => drivers.createDriver(null, session, context)),
      async execute(driver, task, { session }) {
        deliveries.set(session, (deliveries.get(session) ?? 0) + 1);
        const row = {
          id: task.id,
          kind: task.kind,
          cluster: task.cluster,
          variant: task.variant,
          zone: task.zone,
          session,
          // 1 for the agent's first task, 2 for its second, and so on.
          delivery: deliveries.get(session),
          started: new Date().toISOString(),
          // Whether a version of the file has passed the task's own checks while its
          // agent worked on it.
          passedAfterOwnWrite: false,
        };
        rows.set(task.id, row);
        current.set(session, { task, row });
        const begin = Date.now();
        try {
          const outcome = await drivers.execute(driver, notice ? sharedPrompt(task) : task.prompt, {
            signal,
            session,
            timeoutMs: CHECKSUM_DELIVERY_DEADLINE_MS,
          });
          row.status = outcome.status;
        } catch (error) {
          row.status = "error";
          row.error = String(error?.message ?? error);
          // A delivery that the provider broke off, such as with a usage limit, is not
          // the agent's failure; the summary counts such deliveries.
          if (error?.category === "provider_failure") row.status = "provider-failure";
        }
        row.seconds = Number(((Date.now() - begin) / 1000).toFixed(1));
        // The task's own checks on the file as its agent left it: an edit that passes
        // here and fails at the end was lost to a later write of another agent. The
        // file is kept, so a later grader can judge it again.
        current.delete(session);
        const state = await settledState(workspace, names);
        await writeFile(path.join(finished, `${task.id}.json.gz`), gzipSync(JSON.stringify(state)));
        row.passedAtFinish = passedAtFinish(project, task, state);
        return { status: row.status };
      },
      async onClosed(driver) {
        count(driver);
        // Free the closed agent's event trace once its usage is read: a fresh-agent
        // run of hundreds of tasks would otherwise keep every trace in memory.
        drivers.release(driver);
      },
    });
  } catch (error) {
    // The run's own failure comes first: a cleanup that fails because of it, such as
    // on an agent whose closure the failed queue never confirmed, must not hide it.
    try {
      await closeShared();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], `Shared run failed: ${error?.message ?? error}`, {
        cause: cleanup,
      });
    }
    throw error;
  }
  await closeShared();
  async function closeShared() {
    // Warm agents that the pool did not close, after a failed warm-up.
    for (const driver of warm)
      if (driver && !counted.has(driver)) {
        if (driver.closed !== true) await (driver.terminate ?? driver.close).call(driver);
        count(driver);
      }
    try {
      await drivers.cleanup();
    } finally {
      if (teamSandbox) await (await teamSandbox).stop();
    }
  }
  watcher.close();
  await Promise.allSettled([...observations]);
  const minutes = (Date.now() - started) / 60000;
  const ordered = project.tasks.flatMap((task) => (rows.has(task.id) ? [rows.get(task.id)] : []));
  const main = await readFile(path.join(workspace, "main.cpp"), "utf8");
  const own = await readProjectFiles(workspace, names);
  const files = (await readdir(workspace)).filter((file) => file !== CHECKSUM_REPOSITORY).sort();
  const grade = gradeSharedChecksum(project, main, own);
  const run = await buildAndRun(path.join(output, "build"), main, signal, own);
  const total = totalUsage(usage);
  const byId = new Map(grade.tasks.map((task) => [task.id, task]));
  const summary = {
    version: CHECKSUM_SHARED_VERSION,
    identity,
    minutes: Number(minutes.toFixed(2)),
    exact: grade.exact,
    passed: grade.passed,
    total: project.tasks.length,
    // Single edits by cluster; a composite task counts each of its edits here.
    byCluster: clusterSummary(grade.edits),
    damaged: grade.damaged,
    collateral: grade.collateral,
    intact: grade.intact,
    extra: grade.extra,
    built: run.built,
    answer: run.output,
    expectedAnswer: project.answers.expected,
    extraFiles: files.filter((file) => file !== "main.cpp" && !names.includes(file)),
    pool: {
      agents: team,
      // Agents started, replacements after a timed-out task included.
      sessions: pool.agents,
      warmUpSeconds,
      mostTasksPerAgent: Math.max(0, ...deliveries.values()),
    },
    timedOut: ordered.filter((row) => row.status === "timed-out").length,
    providerFailures: ordered.filter((row) => row.status === "provider-failure").length,
    usage: total,
    tasks: ordered.map((row) => ({
      ...row,
      passed: byId.get(row.id).passed,
      failedEdits: byId.get(row.id).failedEdits,
      failure: byId.get(row.id).passed ? undefined : sharedFailure(row),
    })),
  };
  await writeFile(path.join(output, "summary.json"), JSON.stringify(summary, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return summary;
}

/** Why a shared task failed at the end:
 * - "provider-failure" or "timed-out": its delivery was broken off;
 * - "lost-later": its edit passed on the file as its agent left it, and a later write
 *   of another agent undid it;
 * - "lost-before-finish": its edit passed on a version of the file while its agent
 *   worked, and was undone before the agent finished. An edit that another agent's
 *   mistake made pass for a while, such as a function deleted by a neighbour's wrong
 *   cut, counts here too;
 * - "own-mistake": its edit passed on no version of the file that the run read
 *   while its agent worked: after each of the agent's tool calls and on each change
 *   of the file. A correct write undone before the next read looks the same;
 * - "failed-at-finish": it failed when its agent finished, in a run that did not
 *   read the file while agents worked.
 */
export function sharedFailure(row) {
  if (row.status === "provider-failure" || row.status === "timed-out") return row.status;
  // Earlier runs did not grade the file at a task's finish.
  if (row.passedAtFinish === undefined) return "unknown";
  if (row.passedAtFinish) return "lost-later";
  if (row.passedAfterOwnWrite === undefined) return "failed-at-finish";
  return row.passedAfterOwnWrite ? "lost-before-finish" : "own-mistake";
}

/** Whether a shared task's own checks pass on `state`, the file as its agent left it
 * ({ main, files }); its neighbours may still be in other agents' hands.
 */
export function passedAtFinish(project, task, state) {
  return gradeSharedChecksum({ ...project, tasks: [task] }, state.main, state.files, {
    ownOnly: true,
  }).tasks[0].passed;
}

/** main.cpp and the files beside it, read until two reads a moment apart agree, so a
 * read does not land in the middle of an agent's write.
 */
async function settledState(workspace, names) {
  const read = async () => ({
    main: await readFile(path.join(workspace, "main.cpp"), "utf8").catch(() => ""),
    files: await readProjectFiles(workspace, names),
  });
  let last = await read();
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(50);
    const next = await read();
    if (JSON.stringify(next) === JSON.stringify(last)) return next;
    last = next;
  }
  return last;
}

/** The two scores of one observation: the isolated run of a seed's tasks, which
 * measures what the harness and the model get right alone, and the shared run of
 * the same tasks, which adds the crowd. Alone, an edit passes only when its own
 * checks pass and its task's files equal the reference with nothing beside them, so
 * damage anywhere fails it; in the crowd, other agents change the text around an
 * edit, so its own checks decide, and integrity reports the damage to text that no
 * edit touches. The comparison lists the edits that passed alone and failed in the
 * crowd, and the ones that passed only in the crowd, such as a blind script whose
 * wrong target another agent had already removed.
 */
export function compareChecksumRuns(isolated, shared) {
  for (const key of ["project", "seed", "harness", "model", "thinking"])
    assert.deepEqual(isolated.identity[key], shared.identity[key], `The runs differ in ${key}`);
  assert.deepEqual(isolated.identity.counts, shared.identity.counts, "The runs differ in tasks");
  // Each failed edit carries why its task failed; see isolatedFailure and
  // sharedFailure. A row without exact predates it and counts as exact.
  const alone = isolated.tasks.flatMap((row) => {
    const whole = row.exact !== false && !(row.extraFiles?.length > 0);
    return row.edits.map((edit) => {
      const passed = edit.passed && whole;
      return { ...edit, passed, kind: passed ? undefined : (row.failure ?? "unknown") };
    });
  });
  const crowd = new Map(shared.tasks.map((row) => [row.id, row]));
  const together = isolated.tasks.flatMap((row) =>
    row.edits.map((edit) => {
      const own = crowd.get(row.id);
      const passed = own !== undefined && !own.failedEdits.includes(edit.id);
      return {
        ...edit,
        passed,
        kind: passed ? undefined : own === undefined ? "not-run" : sharedFailure(own),
      };
    }),
  );
  const tally = (edits) => {
    const counts = {};
    for (const { kind } of edits) if (kind) counts[kind] = (counts[kind] ?? 0) + 1;
    return counts;
  };
  const score = (edits) => ({
    passed: edits.filter(({ passed }) => passed).length,
    total: edits.length,
    traps: variantTotals(edits, "trap"),
    controls: variantTotals(edits, "control"),
  });
  const aloneById = new Map(alone.map((edit) => [edit.id, edit]));
  const label = ({ id, cluster, variant, kind }) => ({ id, cluster, variant, kind });
  const crowdClusters = clusterSummary(together);
  // The observation's score: precision is the share of edits done right alone;
  // resilience the share of those that stay right in the crowd, so an edit that
  // passes only in the crowd earns nothing; the overall score is the share of edits
  // right in both, precision times resilience. Integrity counts each paragraph that no
  // edit touches and that the crowd damaged as one more failed edit: the edits over
  // the edits plus those paragraphs, so a damaged paragraph costs the same in a file
  // of any size. The final score is precision times resilience times integrity, the
  // edits right in both over the edits plus the damaged paragraphs. A shared run from
  // before the count of intact paragraphs has neither.
  const measures = (keep) => {
    const own = together.filter(keep);
    const right = own.filter((edit) => aloneById.get(edit.id).passed);
    const kept = right.filter((edit) => edit.passed);
    return {
      precision: { passed: right.length, total: own.length },
      resilience: { passed: kept.length, total: right.length },
      overall: { passed: kept.length, total: own.length },
    };
  };
  const all = measures(() => true);
  const intact = shared.intact ?? shared.integrity ?? null;
  const lost = intact ? intact.total - intact.passed : 0;
  const counted = all.overall.total + lost;
  return {
    project: isolated.identity.project,
    seed: isolated.identity.seed,
    harness: isolated.identity.harness,
    model: isolated.identity.model,
    score: {
      all: {
        ...all,
        integrity: intact ? { passed: all.overall.total, total: counted } : null,
        final: intact ? { passed: all.overall.passed, total: counted } : null,
      },
      traps: measures((edit) => edit.variant === "trap"),
      controls: measures((edit) => edit.variant === "control"),
    },
    isolated: score(alone),
    shared: {
      ...score(together),
      built: shared.built,
      answer: shared.answer === shared.expectedAnswer,
      damaged: shared.damaged.length,
      collateral: shared.collateral.length,
      // Untouched paragraphs intact in the final file; runs from before it carry none.
      intact,
      agents: shared.identity.agents,
      // Deliveries the provider broke off; their tasks count as failed.
      providerFailures: shared.providerFailures ?? 0,
    },
    // Isolated tasks that the provider broke off on every attempt.
    isolatedProviderFailures: isolated.tasks.filter((row) => row.status === "provider-failure")
      .length,
    byCluster: Object.fromEntries(
      Object.entries(clusterSummary(alone)).map(([cluster, summary]) => [
        cluster,
        { isolated: summary, shared: crowdClusters[cluster] },
      ]),
    ),
    // Failed edits by why they failed, in each run.
    failures: { isolated: tally(alone), shared: tally(together) },
    failedAlone: alone.filter((edit) => !edit.passed).map(label),
    // An edit lost in the crowd carries its shared kind, one passed only in the crowd
    // its isolated kind.
    lostInCrowd: together
      .filter((edit) => !edit.passed && aloneById.get(edit.id).passed)
      .map(label),
    gainedInCrowd: together
      .filter((edit) => edit.passed && !aloneById.get(edit.id).passed)
      .map((edit) => label(aloneById.get(edit.id))),
  };
}

/** Passed and total edits of one variant. */
function variantTotals(edits, variant) {
  const own = edits.filter((edit) => edit.variant === variant);
  return { passed: own.filter(({ passed }) => passed).length, total: own.length };
}
