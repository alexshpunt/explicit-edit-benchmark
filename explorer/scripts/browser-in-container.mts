import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getuid, getgid } from "node:process";

// The linux/amd64 image must match @playwright/test in package-lock.json.
const image =
  "mcr.microsoft.com/playwright:v1.63.0-noble@sha256:bc6ab0d6d44ff4826e4cb8c1e6d801e185bfc42bb0753f8e2a30efc70db054c7";
const explorer = fileURLToPath(new URL("../", import.meta.url));
const engine = process.env.CONTAINER_ENGINE ?? "docker";
const identity =
  engine === "podman" ? ["--userns=keep-id"] : ["--user", `${getuid?.()}:${getgid?.()}`];

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { cwd: explorer, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(process.execPath, ["scripts/build-static.mts"]);
run(engine, [
  "run",
  "--rm",
  "--platform",
  "linux/amd64",
  "--network=none",
  "--shm-size=1g",
  ...identity,
  "--env",
  "HOME=/tmp",
  "--env",
  "CI=true",
  "--env",
  "EXPLORER_VISUAL_CONTAINER=1",
  "--volume",
  `${explorer}:/explorer`,
  "--workdir",
  "/explorer",
  image,
  ...process.argv.slice(2),
]);
