import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, realpathSync } from "node:fs";
import { cp, mkdir, copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import readline from "node:readline";
import { missingProfileTools } from "./pi-codemode-profile.mjs";

const persistentHarnesses = new Map();

function terminateHarness(child) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function watchDelivery(timeoutMs, signal, stop) {
  const abort = () => stop(false);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = timeoutMs === null ? undefined : setTimeout(() => stop(true), timeoutMs);
  if (signal?.aborted) abort();
  return () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  };
}

function addReadOnlyMount(args, mount, createdDirectories) {
  const absolute = path.resolve(mount);
  if (!absolute.startsWith("/usr/") && !absolute.startsWith("/etc/")) {
    const missingParents = [];
    for (let parent = path.dirname(absolute); parent !== "/"; parent = path.dirname(parent))
      missingParents.push(parent);
    for (const parent of missingParents.reverse()) {
      if (createdDirectories.has(parent)) continue;
      args.push("--dir", parent);
      createdDirectories.add(parent);
    }
  }
  args.push("--ro-bind", absolute, absolute);
}

/** Run a CLI in an allowlisted filesystem and retain output even after a timeout.
 * The trusted adapter config owns command, runtime mounts and credential seeds.
 * Fixtures and verifier files are never mounted into the child except for workspace inputs.
 */
/** Keep the isolated harness state and resume its only session for oracle recovery. */
export function recoveryAdapter(adapter, continuation) {
  if (continuation && typeof adapter.continueSession === "function") {
    const resumed = adapter.continueSession(adapter);
    return { ...resumed, seedFiles: {}, stateFiles: {} };
  }
  let args = adapter.args.filter((value) => !["--ephemeral", "--no-session"].includes(value));
  if (continuation) {
    if (adapter.kind === "codex-cli-default") args = ["exec", "resume", "--last", ...args.slice(1)];
    else if (
      [
        "opencode-default",
        "oh-my-pi-default",
        "github-copilot-cli-default",
        "pi-default",
        "baseline-agent",
        "pi-agent-ide",
        "pi-agent-ide-codemode",
      ].includes(adapter.kind)
    )
      args = ["--continue", ...args];
    else if (!["dsh-standard", "dsh-code"].includes(adapter.kind))
      throw Error(`No session continuation contract for ${adapter.kind}`);
    if (adapter.kind === "opencode-default") args = ["run", "--continue", ...adapter.args.slice(1)];
  }
  return { ...adapter, args, ...(continuation ? { seedFiles: {}, stateFiles: {} } : {}) };
}
async function copyStateArtifacts(adapter, state, artifacts) {
  for (const [relativeSource, relativeDestination] of Object.entries(
    adapter.stateArtifacts ?? {},
  )) {
    const source = path.resolve(state, relativeSource);
    const destination = path.resolve(artifacts, relativeDestination);
    if (!source.startsWith(path.resolve(state) + path.sep))
      throw Error("Invalid state artifact source");
    if (!destination.startsWith(path.resolve(artifacts) + path.sep))
      throw Error("Invalid state artifact destination");
    try {
      await cp(source, destination, { recursive: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function deliveryResult(signal, result) {
  if (signal?.aborted) {
    // Each participant needs its own receipt, not mutable fields on a shared abort reason.
    const error = Error("Harness delivery cancelled", { cause: signal.reason });
    error.name = "AbortError";
    error.execution = result;
    throw error;
  }
  return result;
}
async function runPersistentHarness(
  adapter,
  { state, artifacts, prompt, timeoutMs, signal, args, env },
) {
  const key = path.resolve(state);
  let process = persistentHarnesses.get(key);
  if (!process) {
    const child = spawn("/usr/bin/bwrap", args, {
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    process = {
      child,
      current: null,
      closing: false,
      terminal: null,
      closed: new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      }),
    };
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      const current = process.current;
      if (!current) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {}
      if (event?.type === "eval/turn-complete") {
        current.reason = event.reason;
        current.resolve();
      } else {
        current.output.write(line + "\n");
      }
    });
    child.stderr.on("data", (chunk) => process.current?.errors.write(chunk));
    process.closed.then(
      ({ code, signal }) => {
        process.terminal ??= new Error(
          `Persistent harness exited before turn completion (${code ?? signal})`,
        );
        if (!process.closing) process.current?.reject(process.terminal);
      },
      (error) => {
        process.terminal ??= error;
        process.current?.reject(process.terminal);
      },
    );
    child.stdin.on("error", (error) => {
      process.terminal ??= error;
      process.current?.reject(process.terminal);
    });
    persistentHarnesses.set(key, process);
  }
  if (
    process.terminal ||
    process.closing ||
    process.child.exitCode !== null ||
    process.child.signalCode !== null
  )
    throw process.terminal ?? new Error("Persistent harness is closed");
  if (process.current) throw Error("Persistent harness already has an active turn");
  const output = createWriteStream(path.join(artifacts, "stdout.jsonl"));
  const errors = createWriteStream(path.join(artifacts, "stderr.log"));
  const started = performance.now();
  let timedOut = false;
  const turn = new Promise((resolve, reject) => {
    process.current = { resolve, reject, output, errors, reason: undefined };
  });
  const stopping = { requested: false };
  const unwatch = watchDelivery(timeoutMs, signal, (expired) => {
    timedOut = expired;
    stopping.requested = true;
    process.closing = true;
    terminateHarness(process.child);
    process.current?.resolve();
  });
  process.child.stdin.write(`${JSON.stringify({ prompt })}\n`);
  let reason;
  try {
    await turn;
    reason = process.current?.reason;
  } finally {
    unwatch();
    if (stopping.requested) await process.closed;
    process.current = null;
    output.end();
    errors.end();
    await Promise.all([finished(output), finished(errors)]);
    await copyStateArtifacts(adapter, state, artifacts);
  }
  return deliveryResult(signal, {
    exitCode: signal?.aborted ? null : reason?.kind === "completed" ? 0 : 1,
    signal: null,
    timedOut,
    processSeconds: (performance.now() - started) / 1000,
  });
}

/** Close one persistent adapter after its trial and flush its durable state. */
export async function closeHarness(state) {
  const key = path.resolve(state);
  const process = persistentHarnesses.get(key);
  if (!process) return;
  persistentHarnesses.delete(key);
  process.closing = true;
  process.child.stdin.end();
  const timer = setTimeout(() => terminateHarness(process.child), 10000);
  try {
    await process.closed;
  } finally {
    clearTimeout(timer);
  }
}

/** Deliver a prompt using shared workspace and isolated durable harness state.
 * A null timeout has no deadline. Cancellation waits for the isolated process to close,
 * keeps partial evidence, then rejects with an AbortError carrying execution facts
 * and the signal's reason as its cause.
 */
export async function runHarness(
  adapter,
  { workspace, state, artifacts, prompt, timeoutMs, signal },
) {
  signal?.throwIfAborted();
  if (timeoutMs !== null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
    throw Error("Harness timeout must be positive or null");
  await mkdir(state, { recursive: true });
  await mkdir(path.join(state, "home"), { recursive: true });
  await mkdir(artifacts, { recursive: true });
  for (const [relative, source] of Object.entries(adapter.seedFiles ?? {})) {
    const dest = path.resolve(state, relative);
    if (!dest.startsWith(path.resolve(state) + path.sep)) throw Error("Invalid seed destination");
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(source, dest);
  }
  for (const [relative, content] of Object.entries(adapter.stateFiles ?? {})) {
    const dest = path.resolve(state, relative);
    if (!dest.startsWith(path.resolve(state) + path.sep)) throw Error("Invalid state destination");
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }
  const interpolate = (value) =>
    value
      .replaceAll("{workspace}", "/workspace")
      .replaceAll("{state}", "/state")
      .replaceAll("{prompt}", prompt);
  const args = [
    "--die-with-parent",
    "--unshare-user",
    ...(execFileSync("/usr/bin/bwrap", ["--help"], { encoding: "utf8" }).includes(
      "--disable-userns",
    )
      ? ["--disable-userns"]
      : []),
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/etc",
    "/etc",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/sbin",
    "/sbin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
  ];
  const createdDirectories = new Set();
  for (const mount of adapter.readOnly ?? []) addReadOnlyMount(args, mount, createdDirectories);

  const resolver = realpathSync("/etc/resolv.conf");
  if (resolver !== "/etc/resolv.conf") args.push("--ro-bind", resolver, resolver);
  args.push(
    "--bind",
    path.resolve(workspace),
    "/workspace",
    "--bind",
    path.resolve(state),
    "/state",
    "--chdir",
    "/workspace",
    "--",
    adapter.command,
    ...adapter.args.map(interpolate),
  );
  const environment = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/state/home",
    LANG: "C.UTF-8",
    TERM: "dumb",
    CI: "true",
    ...Object.fromEntries(Object.entries(adapter.env ?? {}).map(([k, v]) => [k, interpolate(v)])),
  };
  const command = adapter.driver?.command ?? adapter.command;
  const commandArgs = adapter.driver?.args ?? adapter.args;
  args.splice(
    args.indexOf("--") + 1,
    1 + adapter.args.length,
    command,
    ...commandArgs.map(interpolate),
  );
  if (adapter.driver?.persistent)
    return runPersistentHarness(adapter, {
      state,
      artifacts,
      prompt,
      timeoutMs,
      signal,
      args,
      env: environment,
    });
  const output = createWriteStream(path.join(artifacts, "stdout.jsonl"));
  const errors = createWriteStream(path.join(artifacts, "stderr.log"));
  const started = performance.now();
  let timedOut = false;
  const child = spawn("/usr/bin/bwrap", args, {
    env: environment,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.pipe(output);
  child.stderr.pipe(errors);
  child.stdin.on("error", () => {});
  const unwatch = watchDelivery(timeoutMs, signal, (expired) => {
    timedOut = expired;
    terminateHarness(child);
  });
  let exitCode, exitSignal;
  try {
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, sig) => resolve([code, sig]));
    });
    child.stdin.end(adapter.promptStdin ? prompt : undefined);
    [exitCode, exitSignal] = await closed;
  } finally {
    unwatch();
    terminateHarness(child);
    await Promise.all([finished(output), finished(errors)]);
    await copyStateArtifacts(adapter, state, artifacts);
  }
  return deliveryResult(signal, {
    exitCode,
    signal: exitSignal,
    timedOut,
    processSeconds: (performance.now() - started) / 1000,
  });
}

function sumUsage(records, fields) {
  if (!records.length) return null;
  return records.reduce(
    (sum, record) => {
      for (const field of fields) sum[field] += Number(record[field] ?? 0);
      return sum;
    },
    Object.fromEntries(fields.map((field) => [field, 0])),
  );
}

// Preserve every native error; only an explicitly recovered retry may cease
// being terminal. A toolUse response alone does not settle the delivery.
function piTerminalEventErrors(events, errors) {
  const recovered = new Set();
  const candidates = new Set();
  const hasSettledEvent = events.some((event) => event.type === "agent_settled");
  let retryErrors, lastAssistant;
  for (const event of events) {
    if (event.type === "message_end" && event.message?.role === "assistant") {
      lastAssistant = event;
      if (event.message.stopReason === "error") retryErrors?.add(event);
    } else if (event.type === "auto_retry_start") {
      retryErrors ??= new Set();
      if (lastAssistant?.message.stopReason === "error") retryErrors.add(lastAssistant);
    } else if (event.type === "auto_retry_end") {
      if (
        event.success === true &&
        ["stop", "length", "toolUse"].includes(lastAssistant?.message.stopReason)
      ) {
        for (const error of retryErrors ?? []) candidates.add(error);
      }
      retryErrors = undefined;
    } else if (
      (event.type === "agent_settled" && event.aborted !== true) ||
      (!hasSettledEvent && event.type === "agent_end" && event.willRetry !== true)
    ) {
      if (["stop", "length"].includes(lastAssistant?.message.stopReason)) {
        for (const error of candidates) recovered.add(error);
        candidates.clear();
      }
    }
  }
  return errors.filter((error) => !recovered.has(error)).length;
}

/** Normalize only observable events; absent metrics stay null rather than zero. */
export async function inspectHarnessOutput(kind, file) {
  if (typeof kind === "object" && typeof kind.inspectOutput === "function")
    return kind.inspectOutput(file);
  if (typeof kind === "object") kind = kind.kind;
  const events = [];
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    try {
      events.push(JSON.parse(line));
    } catch {}
  }
  let calls = null,
    rounds = null,
    terminalEventErrors;
  const errors = [];
  if (kind === "codex-cli-default") {
    calls = events.filter(
      (e) =>
        e.type === "item.completed" &&
        ["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(e.item?.type),
    );
    rounds = null; // A Codex turn can contain several model requests.
    errors.push(...events.filter((e) => e.type === "error" || e.type === "turn.failed"));
  } else if (kind === "opencode-default") {
    calls = events.filter((e) => e.type === "tool_use");
    rounds = events.filter((e) => e.type === "step_finish").length;
    errors.push(...events.filter((e) => e.type === "error"));
  } else if (
    [
      "oh-my-pi-default",
      "pi-default",
      "baseline-agent",
      "pi-agent-ide",
      "pi-agent-ide-codemode",
    ].includes(kind)
  ) {
    calls = events.filter((e) => e.type === "tool_execution_start");
    rounds = events.filter(
      (e) => e.type === "message_end" && e.message?.role === "assistant",
    ).length;
    errors.push(
      ...events.filter((e) => e.type === "message_end" && e.message?.stopReason === "error"),
    );
    terminalEventErrors = piTerminalEventErrors(events, errors);
  } else if (["dsh-standard", "dsh-code"].includes(kind)) {
    calls = events.filter((e) => e.type === "tool/call");
    rounds = events.filter((e) => e.type === "assistant/message").length;
    errors.push(
      ...events.filter((e) => e.type === "turn/end" && e.data?.reason?.kind !== "completed"),
    );
  } else if (kind === "github-copilot-cli-default") {
    calls = events.filter((e) => e.type === "tool.execution_start");
    rounds = events.filter((e) => e.type === "assistant.turn_start").length;
    errors.push(...events.filter((e) => e.type === "session.error"));
  }
  if (kind === "pi-agent-ide-codemode") {
    try {
      const profile = JSON.parse(
        await readFile(path.join(path.dirname(file), "codemode-profile.json"), "utf8"),
      );
      if (profile.phase !== "model" || missingProfileTools(profile.tools).length)
        throw Error("Codemode and standalone tool declarations were not verified");
    } catch (error) {
      errors.push({ type: "profile_error", message: error.message });
    }
  }
  let usage = null;
  let costUsd = null;
  let failedToolCalls = null;
  let invalidToolCalls = null;
  if (
    [
      "oh-my-pi-default",
      "pi-default",
      "baseline-agent",
      "pi-agent-ide",
      "pi-agent-ide-codemode",
    ].includes(kind)
  ) {
    const assistantEnds = events.filter(
      (event) => event.type === "message_end" && event.message?.role === "assistant",
    );
    usage = sumUsage(assistantEnds.map((event) => event.message?.usage).filter(Boolean), [
      "input",
      "output",
      "cacheRead",
      "cacheWrite",
      "totalTokens",
    ]);
    const costs = assistantEnds
      .map((event) => event.message?.usage?.cost?.total)
      .filter((value) => typeof value === "number");
    if (costs.length) costUsd = costs.reduce((sum, value) => sum + value, 0);
    const toolEnds = events.filter((event) => event.type === "tool_execution_end");
    failedToolCalls = toolEnds.length
      ? toolEnds.filter((event) => event.isError === true || event.result?.isError === true).length
      : null;
    invalidToolCalls = null;
  } else if (kind === "codex-cli-default") {
    const completed = events.filter((event) => event.type === "turn.completed" && event.usage);
    const native = sumUsage(
      completed.map((event) => event.usage),
      ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens"],
    );
    if (native) {
      const cacheRead = native.cached_input_tokens;
      const cacheWrite = native.cache_write_input_tokens;
      const input = native.input_tokens - cacheRead - cacheWrite;
      if (input >= 0)
        usage = {
          input,
          output: native.output_tokens,
          cacheRead,
          cacheWrite,
          totalTokens: native.input_tokens + native.output_tokens,
        };
    }
    const completedTools = events.filter(
      (event) => event.type === "item.completed" && calls?.includes(event),
    );
    failedToolCalls = completedTools.length
      ? completedTools.filter(
          (event) =>
            event.item?.status === "failed" ||
            (typeof event.item?.exit_code === "number" && event.item.exit_code !== 0),
        ).length
      : null;
    invalidToolCalls = null;
  }
  return {
    toolCalls: calls?.length ?? null,
    modelRounds: rounds,
    errors,
    ...(terminalEventErrors === undefined ? {} : { terminalEventErrors }),
    calls,
    eventCount: events.length,
    costUsd,
    inputTokens: usage?.input ?? null,
    outputTokens: usage?.output ?? null,
    cacheReadTokens: usage?.cacheRead ?? null,
    cacheWriteTokens: usage?.cacheWrite ?? null,
    totalTokens: usage?.totalTokens ?? null,
    failedToolCalls,
    invalidToolCalls,
    // Built-in adapters currently expose no documented machine-readable provider cause.
    providerFailure: null,
  };
}
