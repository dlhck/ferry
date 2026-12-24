/**
 * Convert newly published local skill and extra root directories into managed
 * links, remove the instruction links of earlier Ferry versions, and link the
 * instruction file of a harness that does not load `~/AGENTS.md`.
 */

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { CODEX_SYSTEM_SKILLS, type Seed } from "./manifest.ts";
import type { HarnessDescriptor } from "./registry/types.ts";

export class AdoptionRefusal extends Error {
  constructor(readonly path: string) {
    super(`local skill changed after publication: ${path}`);
    this.name = "AdoptionRefusal";
  }
}

/** Adopt only live directories whose complete file set matches the store. */
export function adoptPublishedSkills(
  home: string,
  store: string,
  harnesses: readonly HarnessDescriptor[],
  seed: Seed,
): void {
  for (const harness of harnesses) {
    if (!harness.skillRoot) continue;
    for (const skill of seed.skills) {
      adopt(join(home, harness.skillRoot, skill.name), join(store, "skills", skill.name));
    }
    removeStoreLink(
      join(home, harness.skillRoot, CODEX_SYSTEM_SKILLS),
      join(store, "skills", CODEX_SYSTEM_SKILLS),
    );
  }
  // An extra root that appeared after init links whole, as Apply links it on the box.
  for (const root of seed.roots) adopt(join(home, root.path), join(store, "roots", root.path));
  // Earlier Ferry versions linked each instruction file to the store copy of ~/AGENTS.md. The seed does not carry those links.
  const shared = join(store, "AGENTS.md");
  const hasShared = seed.instructions.some((file) => file.path === "AGENTS.md");
  for (const harness of harnesses) {
    if (!harness.instructionFile || harness.instructionFile === "AGENTS.md") continue;
    const path = join(home, harness.instructionFile);
    if (harness.sharedInstructions && hasShared) linkMissing(path, shared);
    else removeStoreLink(path, shared);
  }
}

/**
 * Replace each link into the extra roots of the store with a copy of its
 * files when `kept` does not have the root. The next change of the store
 * removes such a root, and then the link would lose the files. Ferry calls this
 * after the operator removed a path from the config or turned a harness off.
 */
export function releaseRoots(home: string, harnesses: readonly HarnessDescriptor[], kept: ReadonlySet<string>): void {
  for (const harness of harnesses) {
    if (!harness.refused || !harness.settings) continue;
    const directory = dirname(harness.settings.file);
    if (!existsSync(join(home, directory))) continue;
    for (const name of readdirSync(join(home, directory))) {
      const root = join(directory, name);
      const path = join(home, root);
      const source = join(home, ".ferry", "store", "roots", root);
      if (kept.has(root) || !lstatSync(path).isSymbolicLink()) continue;
      if (resolve(dirname(path), readlinkSync(path)) !== source || !existsSync(source)) continue;
      const copy = `${path}.ferry-releasing-${process.pid}`;
      cpSync(source, copy, { recursive: true });
      unlinkSync(path);
      renameSync(copy, path);
    }
  }
}

/** Link `path` to `target` when nothing is at `path` and its directory exists. No directory means no harness on this machine. */
function linkMissing(path: string, target: string): void {
  if (!existsSync(dirname(path)) || lstatSync(path, { throwIfNoEntry: false })) return;
  symlinkSync(target, path);
}

function adopt(source: string, target: string): void {
  let stat;
  try {
    stat = lstatSync(source);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    if (resolve(dirname(source), readlinkSync(source)) === target) return;
    // A chain through another harness root that ends at the store copy becomes a direct link.
    let real;
    try {
      real = realpathSync(source);
    } catch (error) {
      // A broken link has no content to lose. Manifest reports it as a leftover.
      if (isMissing(error)) return;
      throw error;
    }
    if (real !== realpathSync(target)) throw new AdoptionRefusal(source);
    const held = `${source}.ferry-adopting-${process.pid}`;
    symlinkSync(target, held);
    try {
      renameSync(held, source);
    } catch (error) {
      unlinkSync(held);
      throw error;
    }
    return;
  }
  if (!sameTree(source, target)) throw new AdoptionRefusal(source);

  const held = `${source}.ferry-adopting-${process.pid}`;
  renameSync(source, held);
  let linked = false;
  try {
    if (!sameTree(held, target)) throw new AdoptionRefusal(source);
    mkdirSync(dirname(source), { recursive: true });
    symlinkSync(target, source);
    linked = true;
    rmSync(held, { recursive: true });
  } catch (error) {
    try {
      if (linked) unlinkSync(source);
      renameSync(held, source);
    } catch {
      // The source was already removed or restored.
    }
    throw error;
  }
}

/** Remove `source` only when it is a symlink to `target`. */
function removeStoreLink(source: string, target: string): void {
  let stat;
  try {
    stat = lstatSync(source);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (stat.isSymbolicLink() && resolve(dirname(source), readlinkSync(source)) === target) {
    unlinkSync(source);
  }
}

function sameTree(one: string, other: string): boolean {
  try {
    if (lstatSync(one).isFile() && lstatSync(other).isFile()) return readFileSync(one).equals(readFileSync(other));
    const left = files(one);
    const right = files(other);
    if (left.size !== right.size) return false;
    for (const [path, bytes] of left) {
      const candidate = right.get(path);
      if (!candidate || !bytes.equals(candidate)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function files(root: string): Map<string, Buffer> {
  const found = new Map<string, Buffer>();
  walk(root, root, found);
  return found;
}

function walk(root: string, directory: string, found: Map<string, Buffer>): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) walk(root, path, found);
    else if (stat.isFile() || stat.isSymbolicLink()) found.set(relative(root, path), readFileSync(path));
    else throw new Error(`unsupported local skill entry: ${path}`);
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
