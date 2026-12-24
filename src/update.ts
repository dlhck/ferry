/**
 * Update puts each managed tool on each selected box at the version that the
 * policy of that box selects, with the same rules as install. It changes a
 * tool only when the box version differs. On the operator machine it runs the
 * own update command of an agent CLI that is already there, once for all
 * boxes. It never installs a tool there.
 */

import * as prompts from "@clack/prompts";
import { planBoxFerry } from "./box-ferry.ts";
import { quoteShell } from "./box-settings.ts";
import { resolveBoxes, type ResolvedBox } from "./boxes.ts";
import {
  completeHostConfig,
  ConfigMissingError,
  readConfig,
  resolveLinkOptions,
  type PartialOperatorConfig,
  type ToolsConfig,
} from "./config.ts";
import { hasBoxPart, INTEGRATIONS, type BoxIntegration, type Integration } from "./integrations/index.ts";
import { BunHostAdapter, Link, type HostAdapter, type LinkError, type LinkOptions } from "./link.ts";
import { FerryError, linkFailure } from "./errors.ts";
import { RESTART_GATEWAY_COMMAND } from "./mcp-gateway/service.ts";
import { RESTART_QUEUE_COMMAND } from "./queue/service.ts";
import { RESTART_MESSAGING_COMMAND } from "./messaging/setup.ts";
import { errorInfo, type ErrorInfo } from "./output.ts";
import { noProgress, plural, step, type Progress } from "./progress.ts";
import { boxLocker } from "./sync.ts";
import { loadRegistry } from "./registry/load.ts";
import type { ToolDescriptor } from "./registry/types.ts";
import { outputLines } from "./install.ts";
import { describeStep, effectivePolicy, planTools, ToolPlanError, type ToolStep } from "./tools/resolve.ts";
import { VERSION } from "./version.ts";

const UPDATE_COMMAND_TIMEOUT_MS = 30 * 60 * 1_000;
const PROBE_TIMEOUT_MS = 10_000;

/** A tool on the operator machine: its update command, or why ferry skips it. */
export type OperatorUpdate =
  | { readonly tool: string; readonly command: string }
  | { readonly tool: string; readonly reason: string };

export type UpdateCommandInput = {
  readonly yes: boolean;
  readonly dryRun: boolean;
  /** The --box selection. Empty selects all boxes. */
  readonly boxes?: readonly string[];
  /**
   * Also update the enabled integrations. A restart stops the agents on the
   * box, so only `ferry update` sets it. `ferry watch` never does.
   */
  readonly includeIntegrations?: boolean;
  /**
   * Update only the tools whose policy is `latest`. `ferry watch` sets it, so
   * an `operator` or exact version changes only with `ferry update`.
   */
  readonly latestOnly?: boolean;
};

export type UpdateCommandDependencies = {
  /** The tools this ferry manages. Without them, update reads the registry of the config. */
  readonly tools?: readonly ToolDescriptor[];
  readonly integrations: readonly Integration[];
  readonly readConfig: () => PartialOperatorConfig | null;
  readonly createLink: (options: LinkOptions) => Pick<Link, "run">;
  /** Runs commands on the operator machine. Tests inject a recording fake. */
  readonly local: HostAdapter;
  readonly confirm: () => Promise<boolean | symbol | undefined>;
  readonly writeLine: (line: string) => void;
  readonly progress: Progress;
  /** The Ferry version to keep on each box: the version of this Ferry. */
  readonly ferryVersion: string;
  /**
   * The home of the operator machine, which has the box locks. With it, the
   * update takes the lock of each box that it changes, and skips a box that
   * does not give the lock. Without it, the update takes no lock.
   */
  readonly home?: string;
  /** The command name in the lock file of each box. The default is `update`. The watch gives `watch update`. */
  readonly lockCommand?: string;
};

/** The plan of each box and of the operator machine, and the updates that ran. */
export type UpdateCommandResult = {
  readonly dryRun: boolean;
  readonly boxes: readonly {
    readonly name: string;
    /** False when the box is offline or an update of the box failed. */
    readonly ok: boolean;
    /** Why the box failed: `box-offline`, or `update-failed` with the failed updates. */
    readonly error?: ErrorInfo;
    /** The Link error message when the box did not answer, else null. */
    readonly offline: string | null;
    /** Why Ferry did not change the box: a sync or another command held its lock, or the box left the config or changed in it during the update. It is not a failure. */
    readonly skipped?: string;
    readonly plan: readonly ToolStep[];
    /** The plan lines of each enabled integration. */
    readonly integrations: readonly { readonly id: string; readonly plan: readonly string[] }[];
  }[];
  readonly operator: readonly OperatorUpdate[];
  /** The updates that ran, such as `box gh`, `[a] box gh`, or `operator codex`. Empty for a dry run. */
  readonly updated: readonly string[];
  /** The updates that failed or that Ferry skipped after a failed dependency, with the same names. */
  readonly failed: readonly string[];
};

/** The update failed. `result` has the outcome of each box when the update ran. */
export class UpdateError extends Error {
  constructor(
    message: string,
    readonly result?: UpdateCommandResult,
  ) {
    super(message);
    this.name = "UpdateError";
  }
}

/** The operator machine gets only the installed agent CLIs whose `[tools]` policy is not `off`, in registry order. */
export async function planOperator(
  tools: readonly ToolDescriptor[],
  local: HostAdapter,
  policies?: ToolsConfig,
): Promise<OperatorUpdate[]> {
  const operator: OperatorUpdate[] = [];
  for (const tool of tools) {
    if (effectivePolicy(tool, policies) === "off") {
      operator.push({ tool: tool.id, reason: "off" });
    } else if (tool.update?.binary === undefined) {
      operator.push({ tool: tool.id, reason: "no own update command" });
    } else {
      const path = await installedPath(local, tool.update.binary);
      if (path === null) {
        operator.push({ tool: tool.id, reason: "not installed" });
      } else if (tool.update.operatorSkip !== undefined && path.includes(tool.update.operatorSkip.pathIncludes)) {
        operator.push({ tool: tool.id, reason: tool.update.operatorSkip.reason });
      } else {
        const home = process.env.HOME?.replace(/\/+$/, "");
        const command =
          tool.id === "codex" && home !== undefined && path.startsWith(`${home}/.codex/packages/standalone/`)
            ? `env -u CODEX_HOME ${tool.update.command}`
            : tool.update.command;
        operator.push({ tool: tool.id, command });
      }
    }
  }
  return operator;
}

/** One selected box: its link, its enabled integrations, and its plan or why Ferry could not reach it. */
type BoxUpdate = {
  readonly name: string;
  /** The box as the update read it at its start. */
  readonly box: ResolvedBox;
  /** `[<name>] ` in front of each box line when more than one box is selected, else empty. */
  readonly prefix: string;
  readonly link: Pick<Link, "run">;
  readonly integrations: readonly BoxIntegration[];
  readonly plan: readonly ToolStep[];
  /** The link error when the box did not answer. Ferry then skips the box. */
  readonly offline: LinkError | null;
};

/**
 * Update each selected box, one after the other, and the operator machine
 * once. The box gets the tools whose box version differs from the version
 * of its policy. A box that does not answer fails alone. The other boxes and
 * the operator machine still update, and the command fails at the end.
 *
 * With `home`, the update holds the lock of each box that it changes, from
 * after the confirmation to its end. A box that does not give its lock is
 * skipped and is not a failure.
 */
export async function runUpdateCommand(
  input: UpdateCommandInput,
  dependencies: Partial<UpdateCommandDependencies> = {},
): Promise<UpdateCommandResult | null> {
  const locks: (() => void)[] = [];
  try {
    return await updateBoxes(input, dependencies, locks);
  } finally {
    for (const release of locks) release();
  }
}

/** `runUpdateCommand`. It adds each box lock that it takes to `locks`, and the caller releases them. */
async function updateBoxes(
  input: UpdateCommandInput,
  dependencies: Partial<UpdateCommandDependencies>,
  locks: (() => void)[],
): Promise<UpdateCommandResult | null> {
  const resolved = { ...defaultDependencies, ...dependencies };
  const { config, boxes: selected } = loadBoxes(resolved.readConfig, input.boxes ?? []);
  const registered = resolved.tools ?? registryTools(config);
  const selectTools = (policies: ToolsConfig | undefined) =>
    input.latestOnly === true
      ? registered.filter((tool) => effectivePolicy(tool, policies) === "latest")
      : registered;
  const several = selected.length > 1;
  // Ferry on the box follows this Ferry, like an `operator` policy, so only `ferry update` changes it.
  const planBox = async (box: ResolvedBox, link: Pick<Link, "run">): Promise<ToolStep[]> => [
    ...(await planTools("update", selectTools(box.tools), box.tools, resolved.local, link)),
    ...(input.latestOnly === true ? [] : [withGatewayRestart(box, await planBoxFerry("update", link, resolved.ferryVersion))]),
  ];

  let boxes: BoxUpdate[];
  let operator: OperatorUpdate[];
  try {
    ({ boxes, operator } = await step(
      resolved.progress,
      "Checking the tool versions",
      async () => {
        const boxes: BoxUpdate[] = [];
        for (const box of selected) {
          const link = resolved.createLink(resolveLinkOptions(box.host));
          const probe = await link.run("true");
          const offline = probe.ok ? null : probe.error;
          boxes.push({
            name: box.name,
            box,
            prefix: several ? `[${box.name}] ` : "",
            link,
            integrations: input.includeIntegrations === true
              ? resolved.integrations.filter(hasBoxPart).filter((integration) => box.integrations[integration.id] === true)
              : [],
            plan: offline === null ? await planBox(box, link) : [],
            offline,
          });
        }
        return { boxes, operator: await planOperator(selectTools(config.tools), resolved.local, config.tools) };
      },
      (plan) => plan.boxes.some((box) => box.offline !== null),
      (plan) => {
        const count = runnable(plan.boxes, plan.operator).length;
        const planned = plan.boxes.reduce((total, box) => total + box.plan.length, plan.operator.length);
        const offline = plan.boxes.filter((box) => box.offline !== null).length;
        return `${plural(count, "update")}, ${planned - count} skipped${offline > 0 ? `, ${plural(offline, "box", "boxes")} offline` : ""}`;
      },
    ));
  } catch (error) {
    if (error instanceof ToolPlanError) throw new UpdateError(`Update stopped before it changed anything. ${error.message}`);
    throw error;
  }
  const reached = boxes.filter((box) => box.offline === null);
  const steps = runnable(boxes, operator);
  const integrationCount = reached.reduce((total, box) => total + box.integrations.length, 0);
  resolved.progress.plan(input.dryRun ? 1 : 1 + steps.length + integrationCount);

  for (const box of boxes) {
    if (box.offline !== null) resolved.writeLine(`${box.prefix}Box offline, Ferry skips it: ${box.offline.message}`);
    for (const entry of box.plan) resolved.writeLine(`${box.prefix}Box ${entry.tool}: ${describeStep(entry)}`);
  }
  for (const entry of operator) {
    resolved.writeLine(
      "command" in entry ? `Operator ${entry.tool}: ${entry.command}` : `Operator ${entry.tool}: skipped, ${entry.reason}`,
    );
  }
  const integrationPlans = new Map<string, { id: string; plan: readonly string[] }[]>();
  for (const box of reached) {
    const plans: { id: string; plan: readonly string[] }[] = [];
    for (const integration of box.integrations) {
      resolved.writeLine(`${box.prefix}Box ${integration.id}:`);
      const plan = await integration.box.plan("update", box.link);
      plans.push({ id: integration.id, plan });
      for (const line of plan) resolved.writeLine(`${box.prefix}  ${line}`);
    }
    integrationPlans.set(box.name, plans);
  }
  const updated: string[] = [];
  const failed: string[] = [];
  /** The failed updates of each box, as in `failed`. */
  const failedOnBoxes = new Map(boxes.map((box) => [box.name, [] as string[]]));
  /** The reason of each box that did not give its lock. */
  const skipped = new Map<string, string>();
  const boxError = (box: BoxUpdate): ErrorInfo | undefined => {
    if (box.offline !== null) return errorInfo(linkFailure(box.offline));
    const names = failedOnBoxes.get(box.name) ?? [];
    if (names.length === 0) return undefined;
    return errorInfo(new FerryError("update-failed", `${plural(names.length, "update")} failed on box ${box.name}: ${names.join(", ")}`));
  };
  const result = (): UpdateCommandResult => ({
    dryRun: input.dryRun,
    boxes: boxes.map((box) => {
      const error = boxError(box);
      return {
        name: box.name,
        ok: error === undefined,
        ...(error !== undefined ? { error } : {}),
        offline: box.offline?.message ?? null,
        ...(skipped.has(box.name) ? { skipped: skipped.get(box.name) } : {}),
        plan: box.plan,
        integrations: integrationPlans.get(box.name) ?? [],
      };
    }),
    operator,
    updated,
    failed,
  });
  if (input.dryRun) return result();
  if (!input.yes) {
    resolved.progress.pause();
    if ((await resolved.confirm()) !== true) {
      resolved.writeLine("Update cancelled.");
      return null;
    }
  }

  // The plan and the confirmation can take a long time, so the box can leave the config before this point.
  const lockBox = resolved.home === undefined ? null : boxLocker(resolved.home, resolved.readConfig, "update", resolved.lockCommand);
  for (const box of reached) {
    if (lockBox === null) break;
    if (box.integrations.length === 0 && !steps.some((step) => step.box === box)) continue;
    const lock = lockBox(box.box);
    if (typeof lock === "function") {
      locks.push(lock);
    } else {
      skipped.set(box.name, lock.reason);
      resolved.writeLine(`${box.prefix}Skipped box ${box.name}: ${lock.reason}.`);
    }
  }
  for (const box of boxes) if (box.offline !== null) failed.push(`${box.prefix}box offline`);
  const failedOnBox = new Map(boxes.map((box) => [box.name, new Set<string>()]));
  const fail = (name: string, box: BoxUpdate | undefined) => {
    failed.push(name);
    if (box !== undefined) failedOnBoxes.get(box.name)?.push(name);
  };
  for (const [index, step] of steps.entries()) {
    const name = `${step.box?.prefix ?? ""}${step.box === undefined ? "operator" : "box"} ${step.tool}`;
    if (step.box !== undefined && skipped.has(step.box.name)) {
      resolved.progress.skip(`Updating ${name} (${index + 1}/${steps.length})`, "box skipped");
      continue;
    }
    const failedTools = step.box === undefined ? undefined : failedOnBox.get(step.box.name);
    const failedDependency = step.dependsOn.find((dependency) => failedTools?.has(dependency));
    if (failedDependency !== undefined) {
      resolved.progress.skip(`Updating ${name} (${index + 1}/${steps.length})`, `${failedDependency} failed`);
      fail(name, step.box);
      failedTools?.add(step.tool);
      resolved.writeLine(`Skipped ${name}: it depends on ${failedDependency}, which failed.`);
      continue;
    }
    resolved.progress.start(`Updating ${name} (${index + 1}/${steps.length})`);
    const { failure, stdout } =
      step.box === undefined
        ? await runOnOperator(resolved.local, step.command)
        : await runOnBox(step.box.link, step.command);
    if (failure === null) {
      resolved.progress.done();
      // The update output can hold a warning, such as the gh fallback to the latest version.
      for (const line of outputLines(stdout)) resolved.writeLine(`  ${line}`);
      resolved.writeLine(`Updated ${name}.`);
      updated.push(name);
    } else {
      resolved.progress.fail(failure);
      fail(name, step.box);
      failedTools?.add(step.tool);
      resolved.writeLine(`Failed to update ${name}: ${failure}`);
    }
  }
  for (const box of reached) {
    if (skipped.has(box.name)) continue;
    for (const integration of box.integrations) {
      try {
        for (const line of await integration.box.update(box.link, resolved.progress)) resolved.writeLine(`${box.prefix}${line}`);
        updated.push(`${box.prefix}box ${integration.id}`);
      } catch (error) {
        fail(`${box.prefix}box ${integration.id}`, box);
        resolved.writeLine(`Failed to update ${box.prefix}box ${integration.id}: ${messageOf(error)}`);
      }
    }
  }
  if (several) {
    for (const box of boxes) {
      const count = failed.filter((name) => name.startsWith(box.prefix)).length;
      resolved.writeLine(
        box.offline !== null
          ? `Box ${box.name}: failed, the box is offline.`
          : skipped.has(box.name)
            ? `Box ${box.name}: skipped.`
            : count > 0
            ? `Box ${box.name}: failed, ${plural(count, "update")} failed.`
            : `Box ${box.name}: done.`,
      );
    }
  }
  if (failed.length > 0) {
    throw new UpdateError(
      `${failed.length} of ${steps.length + integrationCount + boxes.length - reached.length} updates failed: ${failed.join(", ")}`,
      result(),
    );
  }
  return result();
}

/**
 * The Ferry step of a box with the MCP gateway, the command queue, agent messaging, or the relay
 * also restarts these services, so that they run the new binary.
 */
function withGatewayRestart(box: ResolvedBox, step: ToolStep): ToolStep {
  if (step.command === undefined) return step;
  const restarts = [...(box.mcpGateway ? [RESTART_GATEWAY_COMMAND] : []), ...(box.commandQueue ? [RESTART_QUEUE_COMMAND] : []), ...(box.messaging || box.relay ? [RESTART_MESSAGING_COMMAND] : [])];
  if (restarts.length === 0) return step;
  // The last line of the command writes the box marker, so the restart runs only after a complete install.
  return { ...step, command: [step.command, ...restarts].join(" && ") };
}

/** The commands to run: the box changes of each box in `depends` order, then the operator updates. */
function runnable(boxes: readonly BoxUpdate[], operator: readonly OperatorUpdate[]): {
  /** The box of a box command. Undefined for an operator command. */
  readonly box?: BoxUpdate;
  readonly tool: string;
  readonly command: string;
  readonly dependsOn: readonly string[];
}[] {
  return [
    ...boxes.flatMap((box) =>
      box.plan.flatMap(({ tool, command, dependsOn }) => (command === undefined ? [] : [{ box, tool, command, dependsOn }])),
    ),
    ...operator.flatMap((entry) =>
      "command" in entry ? [{ tool: entry.tool, command: entry.command, dependsOn: [] }] : [],
    ),
  ];
}

const defaultDependencies: UpdateCommandDependencies = {
  integrations: INTEGRATIONS,
  readConfig,
  createLink: (options) => new Link(options),
  local: new BunHostAdapter(),
  confirm: () => prompts.confirm({ message: "Run these updates?" }),
  writeLine: console.log,
  progress: noProgress,
  ferryVersion: VERSION,
};

function loadBoxes(
  read: () => PartialOperatorConfig | null,
  selection: readonly string[],
): { config: PartialOperatorConfig; boxes: ResolvedBox[] } {
  let config: PartialOperatorConfig | null;
  try {
    config = read();
  } catch {
    throw new ConfigMissingError("Could not read Ferry config. Run ferry init.");
  }
  if (!config || (!config.boxes && !completeHostConfig(config.host))) {
    throw new ConfigMissingError("Ferry config has no complete host. Run ferry init.");
  }
  return { config, boxes: resolveBoxes(config, selection) };
}

/** The builtin tools and the `[tools.<id>]` tables of the config, as `ferry update` in the CLI resolves them. */
function registryTools(config: PartialOperatorConfig): readonly ToolDescriptor[] {
  const registry = loadRegistry(config);
  if (!registry.ok) {
    throw new UpdateError(
      `ferry refused the registry: ${registry.problems.map((problem) => problem.reason).join("; ")}`,
    );
  }
  return registry.tools;
}

/** The resolved executable path, or null when the executable is not on PATH. */
async function installedPath(local: HostAdapter, binary: string): Promise<string | null> {
  try {
    const command = [
      `ferry_binary=$(command -v ${quoteShell(binary)}) || exit 1`,
      'while [ -L "$ferry_binary" ]; do',
      '  ferry_link=$(readlink "$ferry_binary") || exit 1',
      '  case "$ferry_link" in',
      '    /*) ferry_binary="$ferry_link" ;;',
      '    *) ferry_binary="$(dirname "$ferry_binary")/$ferry_link" ;;',
      "  esac",
      "done",
      'ferry_dir=$(cd "$(dirname "$ferry_binary")" && pwd -P) || exit 1',
      'printf "%s/%s\\n" "$ferry_dir" "$(basename "$ferry_binary")"',
    ].join("\n");
    const result = await local.run({ argv: ["sh", "-c", command], timeoutMs: PROBE_TIMEOUT_MS });
    if (result.exitCode !== 0 || result.timedOut) return null;
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

/** The failure message, or null on success, and the standard output. */
type CommandOutcome = { readonly failure: string | null; readonly stdout: string };

async function runOnBox(link: Pick<Link, "run">, command: string): Promise<CommandOutcome> {
  const result = await link.run(command, { timeoutMs: UPDATE_COMMAND_TIMEOUT_MS });
  return result.ok ? { failure: null, stdout: result.stdout } : { failure: result.error.message, stdout: "" };
}

async function runOnOperator(local: HostAdapter, command: string): Promise<CommandOutcome> {
  try {
    const result = await local.run({ argv: ["sh", "-c", command], timeoutMs: UPDATE_COMMAND_TIMEOUT_MS });
    if (result.timedOut) return { failure: "the command timed out", stdout: "" };
    if (result.exitCode === 0) return { failure: null, stdout: result.stdout };
    return {
      failure: result.stderr.trim() || result.stdout.trim() || `the command exited with ${result.exitCode}`,
      stdout: "",
    };
  } catch (error) {
    return { failure: messageOf(error), stdout: "" };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}
