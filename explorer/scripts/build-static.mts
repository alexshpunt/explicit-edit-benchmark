import { spawnSync } from "node:child_process";
import { cp, glob, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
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

const shell = await readFile(resolve(root, "index.html"), "utf8");
const fragments = new Map<string, string>();
for (const [marker, path] of shell.matchAll(
  /^ *<!-- include (views\/[a-z-]+\/[a-z-]+\.html) -->$/gmu,
)) {
  if (path) fragments.set(marker, (await readFile(resolve(root, path), "utf8")).trimEnd());
}
const html = shell.replace(/^ *<!-- include .* -->$/gmu, (marker) => {
  const fragment = fragments.get(marker);
  if (!fragment) throw Error(`Invalid Explorer markup include: ${marker.trim()}`);
  return fragment;
});

await mkdir(output, { recursive: true });
await Promise.all([
  writeFile(resolve(output, "index.html"), html),
  ...["styles", "vendor", "SPACE.md"].map((asset) =>
    cp(resolve(root, asset), resolve(output, asset === "SPACE.md" ? "README.md" : asset), {
      recursive: true,
      filter: (source) => !source.endsWith(".d.mts"),
    }),
  ),
]);
for await (const style of glob("views/*/*.css", { cwd: root })) {
  const destination = resolve(output, style);
  await mkdir(dirname(destination), { recursive: true });
  await cp(resolve(root, style), destination);
}
