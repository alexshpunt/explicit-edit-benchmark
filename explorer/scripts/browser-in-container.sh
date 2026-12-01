#!/usr/bin/env bash
set -euo pipefail

# The linux/amd64 image must match @playwright/test in package-lock.json.
image=mcr.microsoft.com/playwright:v1.63.0-noble@sha256:bc6ab0d6d44ff4826e4cb8c1e6d801e185bfc42bb0753f8e2a30efc70db054c7

main() {
  local explorer engine
  local -a identity
  explorer="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
  engine=${CONTAINER_ENGINE:-docker}
  if [[ "$engine" == podman ]]; then
    identity=(--userns=keep-id)
  else
    identity=(--user "$(id -u):$(id -g)")
  fi

  exec "$engine" run --rm --platform linux/amd64 --network=none --shm-size=1g \
    "${identity[@]}" --env HOME=/tmp --env CI=true --env EXPLORER_VISUAL_CONTAINER=1 \
    --volume "$explorer:/explorer" --workdir /explorer "$image" "$@"
}

main "$@"
