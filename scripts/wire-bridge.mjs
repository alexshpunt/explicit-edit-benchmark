#!/usr/bin/env node
import http from "node:http";
import { appendFileSync } from "node:fs";
import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { parseArgs } from "node:util";

/**
 * Sit in front of a bridge that exposes an OAuth subscription as an OpenAI-compatible endpoint
 * (vekil and friends) and repair the two things those bridges get wrong for the Responses API:
 *
 * 1. a streaming body labelled `application/json` instead of `text/event-stream`;
 * 2. a final `response.completed` event with an empty `output`, while the items were already
 *    delivered in `response.output_item.done` events.
 *
 * Requests are forwarded unchanged, and nothing rewrites the model, the reasoning setting, or the
 * generated text. That is deliberate: this is a transport fix, not a place to shape results.
 * Two repairs change the wire form and are opt-in. `--system-instructions` moves the text of `system` input items
 * into `instructions`, word for word, for a ChatGPT subscription upstream that refuses system
 * items ("System messages are not allowed") and takes the system prompt only there.
 * `--drop-event TYPE` leaves out stream events of that type, such as `response.metadata`, which
 * the subscription upstream sends and a translating bridge in front of it rejects as unknown.
 *
 *   node scripts/wire-bridge.mjs --upstream http://127.0.0.1:1337 --port 1339 [--log FILE] [--system-instructions] [--drop-event TYPE ...]
 *
 * A bridge that never answers would otherwise hang the harness until its own timeout, so the
 * connection phase is bounded. Wait for the first token is not bounded: a model may think for a
 * long time before it streams, and cutting that off would corrupt a valid run.
 *
 * `--log` appends one line per request with the path, model, reasoning setting and stream flag,
 * and one with the token usage of each completed response, so a client that reports no usage,
 * such as Copilot, still has a count. It never writes headers, prompts, or generated text.
 */

/** Reconstruct the final Responses output from completed streamed items when omitted upstream.
 * `dropEvents` names stream event types to leave out whole, `event:` and `data:` lines together.
 * `onUsage(usage)` receives the token usage of the final `response.completed` event.
 */
export function responseCompletionStream({ dropEvents = [], onUsage } = {}) {
  const dropped = new Set(dropEvents);
  let pending = "";
  let block = [];
  const items = new Map();
  const decoder = new StringDecoder("utf8");
  const convert = (line) => {
    if (!line.startsWith("data: ")) return line;
    try {
      const event = JSON.parse(line.slice(6));
      if (event.type === "response.output_item.done") items.set(event.output_index, event.item);
      if (event.type === "response.completed" && event.response?.usage)
        onUsage?.(event.response.usage);
      if (
        event.type === "response.completed" &&
        event.response &&
        !event.response.output?.length &&
        items.size
      ) {
        event.response.output = [...items.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, value]) => value);
        return "data: " + JSON.stringify(event);
      }
    } catch {}
    return line;
  };
  const typeOf = (line) => {
    if (line.startsWith("event: ")) return line.slice(7).trim();
    if (!line.startsWith("data: ")) return undefined;
    try {
      return JSON.parse(line.slice(6)).type;
    } catch {
      return undefined;
    }
  };
  // Lines of one event wait for the blank line that ends it, so that a dropped event goes whole.
  const emit = (push, lines) => {
    if (lines.some((line) => dropped.has(typeOf(line)))) return;
    for (const line of lines) push(convert(line));
  };
  return new Transform({
    transform(chunk, encoding, done) {
      pending += decoder.write(chunk);
      let index;
      while ((index = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        if (!dropped.size) this.push(convert(line) + "\n");
        else if (line === "" || line === "\r") {
          emit((text) => this.push(text + "\n"), [...block, line]);
          block = [];
        } else block.push(line);
      }
      done();
    },
    flush(done) {
      if (block.length) emit((text) => this.push(text + "\n"), block);
      if (pending) this.push(convert(pending));
      done();
    },
  });
}

/** Move the text of the `system` items of a Responses request into `instructions`, after any
 * instructions it already has, and return the new body. A body without system items, or with a
 * system item that holds anything but text, comes back unchanged, so nothing is ever dropped.
 */
export function systemToInstructions(body) {
  if (!Array.isArray(body?.input)) return body;
  const systems = body.input.filter((item) => item?.role === "system");
  if (!systems.length) return body;
  const texts = [];
  for (const item of systems) {
    if (typeof item.content === "string") texts.push(item.content);
    else if (
      Array.isArray(item.content) &&
      item.content.every((part) => part?.type === "input_text" && typeof part.text === "string")
    )
      texts.push(item.content.map((part) => part.text).join("\n"));
    else return body;
  }
  const instructions = [body.instructions, ...texts].filter(
    (text) => typeof text === "string" && text,
  );
  return {
    ...body,
    instructions: instructions.join("\n\n"),
    input: body.input.filter((item) => item?.role !== "system"),
  };
}

/** Proxy one upstream endpoint with the repairs above. Pass a URL, not a port. */
export function createWireBridge({
  upstream,
  logFile,
  connectTimeoutMs = 10_000,
  systemInstructions = false,
  dropEvents = [],
}) {
  const target = new URL(upstream);
  return http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      let body = Buffer.concat(chunks);
      if (
        systemInstructions &&
        request.method === "POST" &&
        new URL(request.url ?? "/", "http://bridge").pathname.endsWith("/responses")
      ) {
        try {
          const data = JSON.parse(body);
          const moved = systemToInstructions(data);
          if (moved !== data) body = Buffer.from(JSON.stringify(moved));
        } catch {}
      }
      if (logFile) {
        try {
          const data = JSON.parse(body);
          appendFileSync(
            logFile,
            JSON.stringify({
              timestamp: Date.now(),
              path: request.url,
              model: data.model,
              reasoning: data.reasoning,
              stream: data.stream,
            }) + "\n",
          );
        } catch {}
      }
      const forwarded = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: request.url,
          method: request.method,
          headers: {
            ...request.headers,
            host: target.host,
            ...(request.headers["content-length"] === undefined
              ? {}
              : { "content-length": String(body.length) }),
          },
        },
        (incoming) => {
          let sent = false;
          const normalized = responseCompletionStream({
            dropEvents,
            onUsage: (usage) => {
              if (!logFile) return;
              try {
                appendFileSync(
                  logFile,
                  JSON.stringify({
                    timestamp: Date.now(),
                    path: request.url,
                    usage: {
                      input_tokens: usage.input_tokens,
                      cached_tokens: usage.input_tokens_details?.cached_tokens,
                      output_tokens: usage.output_tokens,
                      reasoning_tokens: usage.output_tokens_details?.reasoning_tokens,
                    },
                  }) + "\n",
                );
              } catch {}
            },
          });
          normalized.pipe(response);
          const pending = [];
          const send = () => {
            const first = Buffer.concat(pending);
            const headers = { ...incoming.headers };
            if (/^(event:|data:)/.test(first.toString("utf8")))
              headers["content-type"] = "text/event-stream";
            delete headers["content-length"];
            response.writeHead(incoming.statusCode, headers);
            normalized.write(first);
            sent = true;
          };
          incoming.on("data", (chunk) => {
            if (sent) normalized.write(chunk);
            else {
              pending.push(chunk);
              if (Buffer.concat(pending).length >= 6) send();
            }
          });
          incoming.on("end", () => {
            if (!sent) send();
            normalized.end();
          });
          incoming.on("error", () => response.destroy());
        },
      );
      let connectTimer;
      forwarded.on("socket", (socket) => {
        if (!socket.connecting) return;
        connectTimer = setTimeout(
          () => forwarded.destroy(Error("upstream connect timeout")),
          connectTimeoutMs,
        );
        socket.once("connect", () => clearTimeout(connectTimer));
      });
      forwarded.on("error", () => {
        clearTimeout(connectTimer);
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      response.on("close", () => forwarded.destroy());
      forwarded.end(body);
    });
  });
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: {
      upstream: { type: "string" },
      port: { type: "string", default: "1339" },
      "connect-timeout-ms": { type: "string", default: "10000" },
      log: { type: "string" },
      "system-instructions": { type: "boolean" },
      "drop-event": { type: "string", multiple: true },
      help: { type: "boolean" },
    },
  });
  if (values.help || !values.upstream) {
    console.log(
      "Usage: node scripts/wire-bridge.mjs --upstream URL [--port 1339] [--log FILE] [--connect-timeout-ms 10000] [--system-instructions] [--drop-event TYPE ...]. Repairs an OpenAI-compatible endpoint that an OAuth subscription is bridged through; --system-instructions moves system input items into instructions, and --drop-event leaves out stream events of a type the client cannot read.",
    );
    process.exit(values.help ? 0 : 1);
  }
  const bridge = createWireBridge({
    upstream: values.upstream,
    logFile: values.log,
    connectTimeoutMs: Number(values["connect-timeout-ms"]),
    systemInstructions: values["system-instructions"] === true,
    dropEvents: values["drop-event"] ?? [],
  });
  bridge.listen(Number(values.port), "127.0.0.1", () =>
    console.log(`wire bridge: http://127.0.0.1:${values.port} -> ${values.upstream}`),
  );
}
