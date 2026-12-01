import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";

const port = Number(process.argv[2] ?? 8768);
const root = resolve(process.argv[3] ?? "dist");
const host = "127.0.0.1";
const url = `http://${host}:${port}/`;
const contentTypes: Readonly<Record<string, string>> = {
  ".css": "text/css",
  ".gz": "application/gzip",
  ".html": "text/html",
  ".json": "application/json",
  ".mjs": "text/javascript",
  ".js": "text/javascript",
};

async function serve(request: IncomingMessage, response: ServerResponse) {
  try {
    const path = decodeURIComponent(new URL(request.url ?? "/", url).pathname);
    const file = resolve(root, path === "/" ? "index.html" : `.${path}`);
    if (!file.startsWith(root + sep)) {
      response.writeHead(404).end();
      return;
    }
    const asset = await stat(file);
    if (!asset.isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "Content-Type": contentTypes[extname(file)] ?? "application/octet-stream",
      "Content-Length": asset.size,
    });
    if (request.method === "HEAD") response.end();
    else
      createReadStream(file)
        .on("error", () => response.destroy())
        .pipe(response);
  } catch {
    response.writeHead(404).end();
  }
}

const server = createServer((request, response) => void serve(request, response));
server.listen(port, host, () => console.log(`Preview: ${url}`));
const ping = setInterval(() => {
  void fetch(url, { signal: AbortSignal.timeout(5000) })
    .then((response) => {
      console.log(`Preview ping: ${response.status} ${url}`);
      return response.body?.cancel();
    })
    .catch((error: unknown) => console.error("Preview ping failed:", error));
}, 60_000);
ping.unref();
