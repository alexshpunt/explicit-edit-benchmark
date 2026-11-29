import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { recoveryAdapter } from "../../../../scripts/harness-runtime.mjs";
import { cliParticipant } from "./cli-participant.mjs";
import { participantSandboxArgs, writeSandboxAccounts } from "./participant-sandbox.mjs";

/** Claude Code, which the original benchmark has no adapter for. It reaches a model
 * through an Anthropic-compatible endpoint named in its environment file. */
export const CLAUDE_CODE_HARNESS = "claude-code-default";
const CLAUDE_PACKAGE = "node_modules/@anthropic-ai/claude-code";
/** Adapters of the original benchmark that a participant can run, by kind. */
const ADAPTER_KINDS = new Set([
  "codex-cli-default",
  "github-copilot-cli-default",
  "opencode-default",
]);

/** Whether a participant config runs an agent CLI through an adapter: a file prepared
 * with `scripts/prepare-benchmark.mjs`, or Claude Code. */
export const isAdapterParticipant = (config) =>
  typeof config?.adapter === "string" || config?.harness === CLAUDE_CODE_HARNESS;

const inside = (root, file) => file.startsWith(root + path.sep);

/** Resolve an adapter participant without starting a process. A prepared config is
 * `{ adapter, profile? }`: the file `prepare-benchmark.mjs --output` wrote, and the
 * profile to take when it holds several. Its one runtime directory becomes /runtime,
 * and every path into it is rewritten to match. Claude Code takes `runtime`, `model`
 * as provider/model, `thinking` as its effort, and `envFile`, a JSON object of string
 * variables such as ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY. Environment values reach
 * Bubblewrap as arguments, so a key in them is visible to the user's own processes.
 */
export async function resolveAdapterParticipant(config) {
  if (config.harness === CLAUDE_CODE_HARNESS) return resolveClaudeCode(config);
  const keys = new Set(["adapter", "profile"]);
  assert.ok(
    Object.keys(config).every((key) => keys.has(key)),
    "Unknown adapter participant configuration key",
  );
  const prepared = JSON.parse(await readFile(config.adapter, "utf8"));
  const profiles = Object.keys(prepared?.harnesses ?? {});
  const profile = config.profile ?? (profiles.length === 1 ? profiles[0] : undefined);
  assert.ok(profile && Object.hasOwn(prepared.harnesses, profile), "Unknown adapter profile");
  const adapter = prepared.harnesses[profile];
  assert.ok(ADAPTER_KINDS.has(adapter.kind), `Unsupported adapter participant ${adapter.kind}`);
  assert.ok(
    Array.isArray(adapter.readOnly) && adapter.readOnly.length === 1,
    "An adapter participant needs exactly one runtime directory",
  );
  const runtime = await realpath(adapter.readOnly[0]);
  assert.ok(inside(runtime, adapter.command), "The adapter command is outside its runtime");
  const local = (value) =>
    value.replaceAll(runtime + path.sep, "/runtime/").replaceAll("{state}", "/state");
  for (const source of Object.values(adapter.seedFiles ?? {}))
    assert.ok(path.isAbsolute(source), "Seed files need absolute paths");
  return {
    runtime,
    version: String(adapter.agentVersion ?? adapter.version).split(/\r?\n/, 1)[0],
    identity: {
      harness: profile,
      kind: adapter.kind,
      model: adapter.model,
      thinking: adapter.thinking,
      transport: adapter.transport ?? null,
    },
    adapter: {
      ...adapter,
      command: local(adapter.command),
      args: adapter.args.map(local),
      env: Object.fromEntries(Object.entries(adapter.env ?? {}).map(([k, v]) => [k, local(v)])),
    },
  };
}

async function resolveClaudeCode(config) {
  const keys = new Set(["harness", "runtime", "model", "thinking", "envFile"]);
  assert.ok(
    Object.keys(config).every((key) => keys.has(key)),
    "Unknown Claude Code participant configuration key",
  );
  assert.ok(
    typeof config.runtime === "string" &&
      typeof config.model === "string" &&
      config.model.includes("/"),
    "Explicit runtime and provider/model are required",
  );
  assert.ok(
    ["low", "medium", "high", "xhigh", "max"].includes(config.thinking),
    "Claude Code takes an effort: low, medium, high, xhigh or max",
  );
  assert.equal(typeof config.envFile, "string", "Claude Code needs an envFile");
  const env = JSON.parse(await readFile(config.envFile, "utf8"));
  assert.ok(
    env && !Array.isArray(env) && Object.values(env).every((value) => typeof value === "string"),
    "The envFile holds a JSON object of string values",
  );
  assert.equal(typeof env.ANTHROPIC_BASE_URL, "string", "The envFile names ANTHROPIC_BASE_URL");
  const runtime = await realpath(config.runtime);
  const manifest = JSON.parse(
    await readFile(path.join(runtime, CLAUDE_PACKAGE, "package.json"), "utf8"),
  );
  assert.equal(manifest.name, "@anthropic-ai/claude-code");
  return {
    runtime,
    version: manifest.version,
    identity: {
      harness: CLAUDE_CODE_HARNESS,
      kind: CLAUDE_CODE_HARNESS,
      model: config.model,
      thinking: config.thinking,
      transport: "anthropic-messages",
    },
    adapter: claudeCodeAdapter(config, env, manifest.bin?.claude ?? "cli.js"),
  };
}

/** Claude Code in print mode with stream-json output: no setting sources or MCP
 * servers of a user, every tool allowed, and no updates or nonessential traffic. */
export function claudeCodeAdapter(config, env, bin = "bin/claude.exe") {
  return {
    kind: CLAUDE_CODE_HARNESS,
    command: `/runtime/${CLAUDE_PACKAGE}/${bin}`,
    args: [
      "--model",
      config.model.slice(config.model.indexOf("/") + 1),
      "--effort",
      config.thinking,
      "--print",
      "--output-format",
      "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "{prompt}",
    ],
    env: {
      ...env,
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    seedFiles: {},
  };
}

/** Arguments of one delivery: the adapter's own, with the continuation its CLI
 * documents for a later delivery, and the prompt in place of `{prompt}`. */
export function adapterCommand(adapter, prompt, { continuation = false } = {}) {
  const args = !continuation
    ? adapter.args
    : adapter.kind === CLAUDE_CODE_HARNESS
      ? ["--continue", ...adapter.args]
      : recoveryAdapter(adapter, true).args;
  return [adapter.command, ...args.map((value) => value.replaceAll("{prompt}", prompt))];
}

const textOf = (value) =>
  typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.map((part) => (typeof part === "string" ? part : (part?.text ?? ""))).join("\n")
      : value === undefined || value === null
        ? ""
        : JSON.stringify(value);

const assistantText = (text) => ({
  type: "assistant_text",
  message: { role: "assistant", content: [{ type: "text", text: String(text) }] },
});

const usageEnd = ({ input, output, cacheRead = 0, cacheWrite = 0 }, stopReason, error) => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [],
    stopReason,
    ...(error === undefined ? {} : { errorMessage: String(error) }),
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: input + output + cacheRead + cacheWrite,
    },
  },
});

/** A failed request reports no usage, so its message has none. */
const errorEnd = (error) => ({
  type: "message_end",
  message: { role: "assistant", content: [], stopReason: "error", errorMessage: String(error) },
});

/** Codex items that are tool calls; the same set the original benchmark counts. */
const CODEX_TOOLS = new Set(["command_execution", "file_change", "mcp_tool_call", "web_search"]);

/** Turn one CLI's JSON output into Pi-shaped events: a `session`, tool calls as
 * `tool_execution_start` and `tool_execution_end`, assistant text as `assistant_text`,
 * each request's or turn's token usage as an assistant `message_end`, and `agent_end`
 * when the CLI reports a finished turn. A call still open when the process exits ends
 * as an error. Usage counts input without cached tokens, as Pi does.
 */
export function adapterNormalizer(kind) {
  const open = new Map();
  let settled = false;
  let session = false;
  const start = (id, toolName, args) => {
    if (open.has(id)) return [];
    open.set(id, toolName);
    return [{ type: "tool_execution_start", toolCallId: id, toolName, args: args ?? {} }];
  };
  const end = (id, toolName, isError, text) => {
    const out = start(id, toolName);
    open.delete(id);
    out.push({
      type: "tool_execution_end",
      toolCallId: id,
      toolName,
      isError,
      result: { content: [{ type: "text", text: textOf(text) }], isError },
    });
    return out;
  };
  const sessionEvent = (id) => {
    if (session || id === undefined || id === null) return [];
    session = true;
    return [{ type: "session", id: String(id) }];
  };
  const finished = () => {
    settled = true;
    return [{ type: "agent_end", willRetry: false }];
  };
  const normalizers = {
    "codex-cli-default"(record) {
      const item = record.item ?? {};
      if (record.type === "thread.started") return sessionEvent(record.thread_id);
      if (record.type === "item.started" && CODEX_TOOLS.has(item.type))
        return start(item.id, item.type, item);
      if (record.type === "item.completed" && CODEX_TOOLS.has(item.type))
        return end(
          item.id,
          item.type,
          item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0),
          item.aggregated_output ?? item.changes ?? item.result ?? "",
        );
      if (record.type === "item.completed" && item.type === "agent_message")
        return [assistantText(item.text ?? "")];
      if (record.type === "turn.completed") {
        const usage = record.usage ?? {};
        const cached = usage.cached_input_tokens ?? 0;
        return [
          usageEnd(
            {
              input: (usage.input_tokens ?? 0) - cached,
              output: usage.output_tokens ?? 0,
              cacheRead: cached,
            },
            "stop",
          ),
          ...finished(),
        ];
      }
      if (record.type === "turn.failed") return [errorEnd(record.error?.message ?? "turn failed")];
      // Codex also reports a stream it reconnects as an error, so only a failed turn fails.
      if (record.type === "error") return [{ type: "codex_error", message: record.message }];
      return [];
    },
    "github-copilot-cli-default"(record) {
      const data = record.data ?? {};
      if (record.type === "tool.execution_start")
        return start(data.toolCallId, data.toolName, data.arguments);
      if (record.type === "tool.execution_complete")
        return end(
          data.toolCallId,
          open.get(data.toolCallId) ?? "unknown",
          data.success !== true,
          data.result?.content ?? data.error?.message ?? data.error ?? "",
        );
      if (record.type === "assistant.message" && data.content) return [assistantText(data.content)];
      if (record.type === "session.error") return [errorEnd(data.message ?? data.errorType)];
      if (record.type === "result")
        return [
          ...sessionEvent(record.sessionId),
          ...(record.exitCode === 0 ? finished() : [errorEnd(`exit code ${record.exitCode}`)]),
        ];
      return [];
    },
    "opencode-default"(record) {
      const part = record.part ?? {};
      const out = sessionEvent(record.sessionID);
      if (record.type === "tool_use" && ["completed", "error"].includes(part.state?.status))
        out.push(
          ...start(part.callID ?? part.id, part.tool, part.state.input),
          ...end(
            part.callID ?? part.id,
            part.tool,
            part.state.status === "error",
            part.state.output ?? part.state.error ?? "",
          ),
        );
      else if (record.type === "text" && part.text) out.push(assistantText(part.text));
      else if (record.type === "step_finish") {
        const tokens = part.tokens ?? {};
        out.push(
          usageEnd(
            {
              input: tokens.input ?? 0,
              output: (tokens.output ?? 0) + (tokens.reasoning ?? 0),
              cacheRead: tokens.cache?.read ?? 0,
              cacheWrite: tokens.cache?.write ?? 0,
            },
            part.reason === "stop" ? "stop" : "toolUse",
          ),
        );
      } else if (record.type === "error")
        out.push(errorEnd(record.error?.data?.message ?? record.error?.name ?? "error"));
      return out;
    },
    [CLAUDE_CODE_HARNESS](record) {
      const content = Array.isArray(record.message?.content) ? record.message.content : [];
      if (record.type === "system" && record.subtype === "init")
        return sessionEvent(record.session_id);
      if (record.type === "assistant")
        return content.flatMap((block) =>
          block.type === "tool_use"
            ? start(block.id, block.name, block.input)
            : block.type === "text" && block.text
              ? [assistantText(block.text)]
              : [],
        );
      if (record.type === "user")
        return content.flatMap((block) =>
          block.type === "tool_result"
            ? end(
                block.tool_use_id,
                open.get(block.tool_use_id) ?? "unknown",
                block.is_error === true,
                block.content,
              )
            : [],
        );
      if (record.type === "result") {
        const usage = record.usage ?? {};
        const counted = usageEnd(
          {
            input: usage.input_tokens ?? 0,
            output: usage.output_tokens ?? 0,
            cacheRead: usage.cache_read_input_tokens ?? 0,
            cacheWrite: usage.cache_creation_input_tokens ?? 0,
          },
          record.is_error ? "error" : "stop",
          record.is_error ? (record.result ?? record.subtype) : undefined,
        );
        return [counted, ...(record.is_error ? [] : finished())];
      }
      return [];
    },
  };
  const convert = normalizers[kind];
  assert.equal(typeof convert, "function", `No output normalizer for ${kind}`);
  const normalize = (record) =>
    record && typeof record === "object" ? convert(record) : [{ type: "stdout", record }];
  /** After the process exits: unfinished calls, OpenCode's end of the run, and a
   * fresh start for the next delivery. */
  const finish = ({ code }) => {
    const out = [...open.entries()].flatMap(([id, toolName]) =>
      end(id, toolName, true, "(the agent stopped before the call finished)"),
    );
    if (kind === "opencode-default" && code === 0 && !settled) out.push(...finished());
    settled = false;
    session = false;
    return out;
  };
  return { normalize, finish };
}

/** One agent CLI participant run through an adapter, in the same sandbox as native
 * Pi participants. Each delivery runs one process; a later one resumes the session
 * that the participant's own state holds. Credential seeds are copied into that state
 * and removed with it. Native records go to `<eventsFile without .jsonl>-native.jsonl`.
 */
export async function startAdapterParticipant(
  workspace,
  stateDirectory,
  config,
  { eventsFile, signal, sharedSandbox, onProviderFailure, onEvent } = {},
) {
  signal?.throwIfAborted();
  const { runtime, version, adapter, identity } = await resolveAdapterParticipant(config);
  const state = path.resolve(stateDirectory);
  await mkdir(state, { mode: 0o700 });
  await mkdir(path.join(state, "home"));
  for (const [relative, source] of Object.entries(adapter.seedFiles ?? {})) {
    const destination = path.resolve(state, relative);
    assert.ok(inside(state, destination), "Invalid seed destination");
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await copyFile(source, destination);
  }
  for (const [relative, content] of Object.entries(adapter.stateFiles ?? {})) {
    const destination = path.resolve(state, relative);
    assert.ok(inside(state, destination), "Invalid state destination");
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(destination, content, { mode: 0o600 });
  }
  const accounts = await writeSandboxAccounts(state);
  const sandboxArgs = await participantSandboxArgs({
    sharedSandbox,
    accounts,
    runtime,
    state,
    workspace,
    environment: {
      PATH: "/runtime/node_modules/.bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      TERM: "dumb",
      CI: "true",
      SHELL: "/bin/bash",
      ...adapter.env,
    },
  });
  const { normalize, finish } = adapterNormalizer(adapter.kind);
  return cliParticipant({
    name: identity.harness,
    version,
    config: { model: identity.model, thinking: identity.thinking },
    sandboxArgs,
    command: (prompt, options) => adapterCommand(adapter, prompt, options),
    normalize,
    finish,
    sharedSandbox,
    eventsFile,
    nativeFile: eventsFile?.replace(/\.jsonl$/, "") + "-native.jsonl",
    onProviderFailure,
    onEvent,
    continues: true,
  });
}
