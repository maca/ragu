// The bridge's files live under the repository root, but the entry points also
// run from a copied store path (nix develop, launchd) where import.meta.dirname
// says nothing about where the repo is. Resolve it from the environment, then
// the script's own location, then the working directory upwards.

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function looksLikeRepo(dir: string): boolean {
  return existsSync(join(dir, "src", "pi-signal", "protocol.ts"));
}

export function repoRoot(): string {
  const env = process.env.PI_SIGNAL_REPO;
  if (env) return resolve(env);
  const fromHere = resolve(import.meta.dirname, "..", "..");
  if (looksLikeRepo(fromHere)) return fromHere;
  let dir = process.cwd();
  for (;;) {
    if (looksLikeRepo(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("pi-signal: cannot find the ragu repository; set PI_SIGNAL_REPO");
}
