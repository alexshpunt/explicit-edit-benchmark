import { spawnSync } from "node:child_process";
import { cp, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const output = resolve(process.argv[2] ?? "dist");
const compile = spawnSync(
  process.execPath,
  [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.browser.json", "--outDir", output],
  { cwd: root, stdio: "inherit" },
);
if (compile.error) throw compile.error;
if (compile.status !== 0) process.exit(compile.status ?? 1);

await mkdir(output, { recursive: true });
await Promise.all(
  ["index.html", "styles", "vendor", "SPACE.md"].map((asset) =>
    cp(resolve(root, asset), resolve(output, asset === "SPACE.md" ? "README.md" : asset), {
      recursive: true,
      filter: (source) => !source.endsWith(".d.mts"),
    }),
  ),
);
