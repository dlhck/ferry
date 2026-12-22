/** Plan and commit one-way links from a target home into a store checkout. */

import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import {
  RemoteTargetError,
  commitRemoteTarget,
  inspectRemoteTarget,
  type InspectedEntry,
  type InspectedPath,
  type TargetAction,
  type TargetInspection,
  type TargetInspectionRequest,
} from "./apply-remote.ts";
import { BOX_INSTRUCTIONS, boxInstructionsPath, type ManagedPaths } from "./box-identity.ts";
import type { Link } from "./link.ts";
import { CODEX_SYSTEM_SKILLS, instructionStorePath } from "./manifest.ts";
import { ownsSkills, type HarnessDescriptor } from "./registry/types.ts";

export type ApplyInput = {
  readonly checkout: string;
  readonly targetHome: string;
  /** The harnesses to link. Apply owns the plan, not the layout. */
  readonly harnesses: readonly HarnessDescriptor[];
  /**
   * The harnesses whose agent CLI is off. Apply links nothing there, and
   * removes only its own links: the links that resolve into the checkout.
   */
  readonly offHarnesses?: readonly HarnessDescriptor[];
  readonly force?: boolean;
  readonly dryRun?: boolean;
  /** Fixed value for reproducible plans. The default is the current UTC time. */
  readonly timestamp?: string;
};

/**
 * A remote target is a box. On a box, each instruction file links to its
 * generated file below `~/.ferry/box`, which sync writes before Apply.
 */
export type RemoteApplyInput = ApplyInput & {
  readonly link: Pick<Link, "run">;
};

type LinkAction = {
  readonly harness: string;
  readonly path: string;
  readonly target: string;
};

export type ApplyAction =
  | ({ readonly kind: "create-symlink" } & LinkAction)
  | ({ readonly kind: "repair-symlink" } & LinkAction)
  | {
      readonly kind: "refuse-live-directory";
      readonly harness: string;
      readonly path: string;
    }
  | ({ readonly kind: "backup-and-link"; readonly backupPath: string } & LinkAction)
  | {
      readonly kind: "delete-managed-name";
      readonly harness: string;
      readonly path: string;
      readonly name: string;
    }
  | {
      /** The instruction file or extra root link of an off harness. */
      readonly kind: "delete-managed-link";
      readonly harness: string;
      readonly path: string;
      readonly expectedTarget: string;
    };

export type UnmanagedExtra = {
  readonly harness: string;
  readonly path: string;
  readonly name: string;
};

export type ApplyPlan = {
  readonly checkout: string;
  readonly targetHome: string;
  readonly actions: readonly ApplyAction[];
  readonly unmanaged: readonly UnmanagedExtra[];
  /** The paths that are links of Ferry after the commit of this plan. Sync records them on a box. */
  readonly managed: ManagedPaths;
};

export class ApplyError extends Error {
  readonly code: "refused" | "commit-failed";
  readonly harness: string;
  readonly path: string;

  constructor(
    code: "refused" | "commit-failed",
    harness: string,
    path: string,
    options?: ErrorOptions,
  ) {
    super(
      code === "refused"
        ? `${harness}: refusing live path ${path}`
        : `${harness}: failed to apply ${path}`,
      options,
    );
    this.name = "ApplyError";
    this.code = code;
    this.harness = harness;
    this.path = path;
  }
}

/** Read the local checkout and target home. This function does not write. */
export function planApply(input: ApplyInput): ApplyPlan {
  const checkout = resolve(input.checkout);
  const targetHome = resolve(input.targetHome);
  const timestamp = input.timestamp ?? currentTimestamp();
  const off = input.offHarnesses ?? [];
  const request = inspectionRequest([...input.harnesses, ...off], checkout, targetHome, timestamp, join);
  return planInspection(
    input.harnesses,
    off,
    checkout,
    targetHome,
    input.force ?? false,
    timestamp,
    inspectLocalTarget(request),
    join,
    (file) => join(checkout, instructionStorePath(file)),
  );
}

/** Commit a complete plan. A refusal stops all writes. */
export function commitApply(plan: ApplyPlan): void {
  refusePlan(plan);

  for (const action of plan.actions) {
    try {
      commitAction(action, plan.checkout);
    } catch (cause) {
      throw new ApplyError("commit-failed", action.harness, action.path, { cause });
    }
  }
}

/** Plan and apply to a local target, or to a remote target when Link is present. */
export function apply(input: RemoteApplyInput): Promise<ApplyPlan>;
export function apply(input: ApplyInput): ApplyPlan;
export function apply(input: ApplyInput | RemoteApplyInput): ApplyPlan | Promise<ApplyPlan> {
  if ("link" in input) return applyRemote(input);
  const plan = planApply(input);
  if (!input.dryRun) commitApply(plan);
  return plan;
}

async function applyRemote(input: RemoteApplyInput): Promise<ApplyPlan> {
  const checkout = posix.resolve(input.checkout);
  const targetHome = posix.resolve(input.targetHome);
  const timestamp = input.timestamp ?? currentTimestamp();
  const off = input.offHarnesses ?? [];
  const request = inspectionRequest([...input.harnesses, ...off], checkout, targetHome, timestamp, posix.join);
  let inspection: TargetInspection;
  try {
    inspection = await inspectRemoteTarget(request, input.link);
  } catch (cause) {
    throw new ApplyError("commit-failed", "Remote target", targetHome, { cause });
  }
  const plan = planInspection(
    input.harnesses,
    off,
    checkout,
    targetHome,
    input.force ?? false,
    timestamp,
    inspection,
    posix.join,
    (file) => posix.join(targetHome, boxInstructionsPath(file)),
  );
  if (input.dryRun) return plan;
  refusePlan(plan);

  const mutations = plan.actions.map((action) => targetAction(action, inspection));
  try {
    await commitRemoteTarget(mutations, input.link);
  } catch (cause) {
    const index = cause instanceof RemoteTargetError ? cause.actionIndex : undefined;
    const failed = index === undefined ? undefined : plan.actions[index];
    throw new ApplyError(
      "commit-failed",
      failed?.harness ?? "Remote target",
      failed?.path ?? targetHome,
      { cause },
    );
  }
  return plan;
}

function inspectionRequest(
  harnesses: readonly HarnessDescriptor[],
  checkout: string,
  targetHome: string,
  timestamp: string,
  joinPath: (...paths: string[]) => string,
): TargetInspectionRequest {
  return {
    storeSkills: joinPath(checkout, "skills"),
    instructionSources: [
      ...new Set(harnesses.flatMap((harness) =>
        harness.instructionFile ? [joinPath(checkout, instructionStorePath(harness.instructionFile))] : [],
      )),
    ],
    targetRoots: harnesses.flatMap((harness) =>
      harness.skillRoot
        ? [{
            root: joinPath(targetHome, harness.skillRoot),
            backupDirectory: backupDirectory(joinPath, targetHome, timestamp, harness.id),
          }]
        : [],
    ),
    instructionTargets: harnesses.flatMap((harness) =>
      harness.instructionFile
        ? [{
            path: joinPath(targetHome, harness.instructionFile),
            backupPath: joinPath(
              backupDirectory(joinPath, targetHome, timestamp, harness.id),
              nameOf(harness.instructionFile),
            ),
          }]
        : [],
    ),
    rootTargets: harnesses.flatMap((harness) =>
      (harness.extraRoots ?? []).map((root) => ({
        source: joinPath(checkout, "roots", root),
        path: joinPath(targetHome, root),
        backupPath: joinPath(backupDirectory(joinPath, targetHome, timestamp, harness.id), root),
      })),
    ),
  };
}

/** Backups live outside harness skill roots so harnesses never scan them. */
function backupDirectory(
  joinPath: (...paths: string[]) => string,
  targetHome: string,
  timestamp: string,
  harnessId: string,
): string {
  return joinPath(targetHome, ".ferry", "backups", timestamp, harnessId);
}

function nameOf(path: string): string {
  return path.split(/[\\/]/).at(-1)!;
}

function planInspection(
  harnesses: readonly HarnessDescriptor[],
  offHarnesses: readonly HarnessDescriptor[],
  checkout: string,
  targetHome: string,
  force: boolean,
  timestamp: string,
  inspection: TargetInspection,
  joinPath: (...paths: string[]) => string,
  /** The link target of an instruction file: its store copy, or its generated box file. */
  instructionTarget: (file: string) => string,
): ApplyPlan {
  const storeSkills = joinPath(checkout, "skills");
  // An older snapshot can still hold the Codex system skills. Links to them are leftovers.
  const skillNames = inspection.skillNames.filter((name) => name !== CODEX_SYSTEM_SKILLS);
  const snapshotNames = new Set(skillNames);
  const actions: ApplyAction[] = [];
  const unmanaged: UnmanagedExtra[] = [];
  // Two harnesses can have the same path, so each list is a set.
  const managed = { instructionFiles: new Set<string>(), skillRoots: new Set<string>(), roots: new Set<string>() };

  for (const harness of harnesses) {
    if (!harness.skillRoot) continue;
    const root = joinPath(targetHome, harness.skillRoot);
    const owns = ownsSkills(harness);
    const backups = backupDirectory(joinPath, targetHome, timestamp, harness.id);
    if (owns) {
      managed.skillRoots.add(harness.skillRoot);
      for (const name of skillNames) {
        planLink(
          harness.name,
          joinPath(root, name),
          joinPath(storeSkills, name),
          force,
          joinPath(backups, name),
          inspection,
          actions,
        );
      }
    }
    planRemovedNames(
      harness.name,
      root,
      storeSkills,
      snapshotNames,
      inspection.roots.get(root) ?? [],
      actions,
      unmanaged,
      joinPath,
      !owns,
    );
  }

  /**
   * The target of an instruction file that is a link of Ferry, or null. Earlier
   * Ferry versions linked each instruction file to the store copy of
   * `~/AGENTS.md` or to its generated box file, so those links are Ferry's too.
   */
  const ferryInstructionLink = (file: string): string | null => {
    const state = inspection.paths.get(joinPath(targetHome, file));
    const targets = [
      instructionTarget(file),
      joinPath(checkout, instructionStorePath(file)),
      joinPath(checkout, "AGENTS.md"),
      joinPath(targetHome, BOX_INSTRUCTIONS),
    ];
    return state?.kind === "symlink" && targets.includes(state.resolvedLink) ? state.resolvedLink : null;
  };

  /** Remove the link of an instruction file that Apply does not link. */
  const removeInstructionLink = (harness: string, file: string): void => {
    const expectedTarget = ferryInstructionLink(file);
    if (expectedTarget !== null) {
      actions.push({ kind: "delete-managed-link", harness, path: joinPath(targetHome, file), expectedTarget });
    }
  };

  /**
   * True when an instruction file without a source of its own links to the file
   * of `~/AGENTS.md`. A file or a link that the user made at the path stays.
   */
  const linksShared = (harness: HarnessDescriptor, file: string): boolean =>
    harness.sharedInstructions === true &&
    inspection.instructionSources.has(joinPath(checkout, "AGENTS.md")) &&
    ((inspection.paths.get(joinPath(targetHome, file)) ?? { kind: "missing" }).kind === "missing" || ferryInstructionLink(file) !== null);

  // Each instruction file links to its own source when the checkout has it, else to the file of ~/AGENTS.md when the harness needs it.
  for (const harness of harnesses) {
    const file = harness.instructionFile;
    if (!file) continue;
    const own = inspection.instructionSources.has(joinPath(checkout, instructionStorePath(file)));
    if (!own && !linksShared(harness, file)) {
      removeInstructionLink(harness.name, file);
      continue;
    }
    managed.instructionFiles.add(file);
    planLink(
      harness.name,
      joinPath(targetHome, file),
      instructionTarget(own ? file : "AGENTS.md"),
      force,
      joinPath(backupDirectory(joinPath, targetHome, timestamp, harness.id), nameOf(file)),
      inspection,
      actions,
    );
  }

  // An extra root links whole. A root the checkout lacks stays as it is.
  for (const harness of harnesses) {
    for (const root of harness.extraRoots ?? []) {
      const source = joinPath(checkout, "roots", root);
      if (!inspection.rootSources.has(source)) continue;
      managed.roots.add(root);
      planLink(
        harness.name,
        joinPath(targetHome, root),
        source,
        force,
        joinPath(backupDirectory(joinPath, targetHome, timestamp, harness.id), root),
        inspection,
        actions,
      );
    }
  }

  for (const harness of offHarnesses) {
    if (harness.skillRoot) {
      const root = joinPath(targetHome, harness.skillRoot);
      // The other entries of an off harness are not Ferry's, so the plan does not list them as unmanaged.
      planRemovedNames(harness.name, root, storeSkills, snapshotNames, inspection.roots.get(root) ?? [], actions, [], joinPath, true);
    }
    if (harness.instructionFile) removeInstructionLink(harness.name, harness.instructionFile);
    for (const root of harness.extraRoots ?? []) {
      const path = joinPath(targetHome, root);
      const state = inspection.paths.get(path);
      if (state?.kind === "symlink" && state.resolvedLink === joinPath(checkout, "roots", root)) {
        actions.push({ kind: "delete-managed-link", harness: harness.name, path, expectedTarget: state.resolvedLink });
      }
    }
  }

  return {
    checkout,
    targetHome,
    actions,
    unmanaged,
    managed: {
      instructionFiles: [...managed.instructionFiles],
      skillRoots: [...managed.skillRoots],
      roots: [...managed.roots],
    },
  };
}

function planLink(
  harness: string,
  path: string,
  target: string,
  force: boolean,
  backupPath: string,
  inspection: TargetInspection,
  actions: ApplyAction[],
): void {
  const state = inspection.paths.get(path) ?? { kind: "missing" };
  if (state.kind === "missing") {
    actions.push({ kind: "create-symlink", harness, path, target });
    return;
  }
  if (state.kind === "symlink") {
    if (state.resolvedLink !== target) {
      actions.push({ kind: "repair-symlink", harness, path, target });
    }
    return;
  }
  if (state.kind === "empty-directory") {
    actions.push({ kind: "repair-symlink", harness, path, target });
    return;
  }
  if (!force) {
    actions.push({ kind: "refuse-live-directory", harness, path });
    return;
  }

  if ((inspection.paths.get(backupPath) ?? { kind: "missing" }).kind !== "missing") {
    throw new ApplyError("refused", harness, backupPath);
  }
  actions.push({ kind: "backup-and-link", harness, path, target, backupPath });
}

function planRemovedNames(
  harness: string,
  root: string,
  storeSkills: string,
  snapshotNames: ReadonlySet<string>,
  entries: readonly InspectedEntry[],
  actions: ApplyAction[],
  unmanaged: UnmanagedExtra[],
  joinPath: (...paths: string[]) => string,
  dropStoreLinks: boolean,
): void {
  for (const entry of entries) {
    if (snapshotNames.has(entry.name) && !dropStoreLinks) continue;
    const path = joinPath(root, entry.name);
    if (
      entry.state.kind === "symlink" &&
      entry.state.resolvedLink === joinPath(storeSkills, entry.name)
    ) {
      actions.push({ kind: "delete-managed-name", harness, path, name: entry.name });
    } else {
      unmanaged.push({ harness, path, name: entry.name });
    }
  }
}

function inspectLocalTarget(request: TargetInspectionRequest): TargetInspection {
  const skillNames = readdirSync(request.storeSkills, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compare);
  const paths = new Map<string, InspectedPath>();
  const roots = new Map<string, readonly InspectedEntry[]>();

  for (const root of request.targetRoots) {
    const entries = inspectLocalEntries(root.root);
    roots.set(root.root, entries);
    for (const entry of entries) paths.set(join(root.root, entry.name), entry.state);
    for (const name of skillNames) {
      paths.set(join(root.root, name), inspectLocalPath(join(root.root, name)));
      const backup = join(root.backupDirectory, name);
      paths.set(backup, inspectLocalPath(backup));
    }
  }
  // Each target path is read, as on a remote target, so an off harness finds its links without a source.
  for (const target of request.instructionTargets) {
    paths.set(target.path, inspectLocalPath(target.path));
    paths.set(target.backupPath, inspectLocalPath(target.backupPath));
  }
  const rootSources = new Set<string>();
  for (const target of request.rootTargets) {
    if (isDirectory(target.source)) rootSources.add(target.source);
    paths.set(target.path, inspectLocalPath(target.path));
    paths.set(target.backupPath, inspectLocalPath(target.backupPath));
  }
  return {
    skillNames,
    instructionSources: new Set(request.instructionSources.filter(isFile)),
    rootSources,
    paths,
    roots,
  };
}

function inspectLocalEntries(root: string): readonly InspectedEntry[] {
  let names: string[];
  try {
    names = readdirSync(root).sort(compare);
  } catch (error) {
    if (isMissing(error) || isNotDirectory(error)) return [];
    throw error;
  }
  return names.map((name) => ({ name, state: inspectLocalPath(join(root, name)) }));
}

function inspectLocalPath(path: string): InspectedPath {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (isMissing(error) || isNotDirectory(error)) return { kind: "missing" };
    throw error;
  }
  if (stat.isSymbolicLink()) {
    return { kind: "symlink", link: readlinkSync(path), resolvedLink: resolvedLink(path) };
  }
  if (stat.isDirectory() && readdirSync(path).length === 0) return { kind: "empty-directory" };
  return { kind: "other" };
}

function targetAction(action: ApplyAction, inspection: TargetInspection): TargetAction {
  switch (action.kind) {
    case "create-symlink":
    case "repair-symlink":
      return { kind: action.kind, path: action.path, target: action.target };
    case "backup-and-link":
      return {
        kind: action.kind,
        path: action.path,
        target: action.target,
        backupPath: action.backupPath,
      };
    case "delete-managed-name":
    case "delete-managed-link": {
      const state = inspection.paths.get(action.path);
      return {
        kind: "delete-managed-name",
        path: action.path,
        expectedLink: state?.kind === "symlink" ? state.link : "",
      };
    }
    case "refuse-live-directory":
      throw new Error("refusal reached target commit");
  }
}

function refusePlan(plan: ApplyPlan): void {
  const refusal = plan.actions.find(
    (action): action is Extract<ApplyAction, { kind: "refuse-live-directory" }> =>
      action.kind === "refuse-live-directory",
  );
  if (refusal) throw new ApplyError("refused", refusal.harness, refusal.path);
}

function commitAction(action: ApplyAction, checkout: string): void {
  switch (action.kind) {
    case "create-symlink":
      mkdirSync(dirname(action.path), { recursive: true });
      symlinkSync(action.target, action.path);
      return;
    case "repair-symlink": {
      const stat = lstatSync(action.path);
      if (stat.isDirectory()) rmdirSync(action.path);
      else if (stat.isSymbolicLink()) unlinkSync(action.path);
      else throw new Error("path changed after planning");
      symlinkSync(action.target, action.path);
      return;
    }
    case "backup-and-link":
      mkdirSync(dirname(action.backupPath), { recursive: true });
      renameSync(action.path, action.backupPath);
      symlinkSync(action.target, action.path);
      return;
    case "delete-managed-name":
      if (
        !lstatSync(action.path).isSymbolicLink() ||
        resolvedLink(action.path) !== join(checkout, "skills", action.name)
      ) {
        throw new Error("managed link changed after planning");
      }
      unlinkSync(action.path);
      return;
    case "delete-managed-link":
      if (!lstatSync(action.path).isSymbolicLink() || resolvedLink(action.path) !== action.expectedTarget) {
        throw new Error("managed link changed after planning");
      }
      unlinkSync(action.path);
      return;
    case "refuse-live-directory":
      return;
  }
}

function resolvedLink(path: string): string {
  return resolve(dirname(path), readlinkSync(path));
}

function currentTimestamp(): string {
  return new Date().toISOString().replaceAll(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isNotDirectory(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOTDIR";
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
