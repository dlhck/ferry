#!/usr/bin/env bun

import { Command, CommanderError, Option } from "commander";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as prompts from "@clack/prompts";
import {
  runInit,
  type InitDependencies,
  type InitField,
  type InitInput,
  type InitPrompt,
  type InitResult,
  type SnapshotHostKeyApproval,
} from "./init.ts";
import {
  InstallAuthCommandError,
  runAuthCommand,
  runInstallCommand,
  type AuthCommandDependencies,
  type AuthCommandInput,
  type AuthCommandResult,
  type InstallCommandDependencies,
  type InstallCommandInput,
  type InstallCommandResult,
} from "./install-auth.ts";
import {
  boxLocker,
  BoxesSyncError,
  denyListLines,
  runSync as runSyncCommand,
  type SyncDependencies,
  type SyncInput,
  type SyncResult,
} from "./sync.ts";
import { plainProgress, terminalProgress, type Progress } from "./progress.ts";
import { confirmationRequired, ERROR_CODES, FerryError } from "./errors.ts";
import {
  errorEvent,
  errorInfo,
  EVENT_TYPES,
  failureEnvelope,
  successEnvelope,
  type OutputEvent,
} from "./output.ts";
import {
  isBoxName,
  readConfig,
  resolveLinkOptions,
  setBoxMessagingKey,
  setIntegration,
  writeConfig,
  type BoxesOperatorConfig,
  type GitAuth,
  type PartialOperatorConfig,
} from "./config.ts";
import { BOX_MARKER } from "./box-ferry.ts";
import { whoami, whoamiLines } from "./box-identity.ts";
import { installBundledSkill, installMessagingSkill, MESSAGING_SKILL_RELATIVE_PATH } from "./bundled-skill.ts";
import { MESSAGING_DIR } from "./messaging/setup.ts";
import { BoxRequiredError, resolveBoxes, resolveTargetBox, type ResolvedBox } from "./boxes.ts";
import {
  boxListLines,
  runBoxAdd,
  runBoxDefault,
  runBoxList,
  runBoxRemove,
  runBoxUninstall,
  type BoxCommandDependencies,
} from "./box.ts";
import { runBoxCreate, runBoxDestroy } from "./box-create.ts";
import { findSecret, systemSecretDependencies, type Secret, type SecretName } from "./providers/credentials.ts";
import { createHetzner } from "./providers/hetzner.ts";
import type { Provider } from "./providers/types.ts";
import type { IntegrationId } from "./integrations/types.ts";
import { hasBoxPart, INTEGRATIONS, integrationLines, listIntegrations, operatorIntegrations, type Integration } from "./integrations/index.ts";
import {
  runIntegrationCommand,
  type IntegrationCommandDependencies,
  type IntegrationCommandInput,
  type IntegrationCommandResult,
} from "./integrations/command.ts";
import { Link, type LinkOptions } from "./link.ts";
import { loadRegistry, offHarnesses, type Registry } from "./registry/load.ts";
import { uncarriedLines, uncarriedSettings } from "./uncarried-settings.ts";
import {
  formatBriefStatus,
  formatStatus,
  runBriefStatusCommand,
  runStatusCommand,
  type StatusCommandDependencies,
  type StatusCommandInput,
} from "./status-command.ts";
import type { BriefStatusReport, StatusReport } from "./status.ts";
import { failedChecks, formatDoctor, runDoctor, type DoctorDependencies, type DoctorInput, type DoctorReport } from "./doctor.ts";
import { runToolsCommand, toolsLines, type ToolsCommandDependencies, type ToolsReport } from "./tools/command.ts";
import { psLines, runPs } from "./ps.ts";
import { parseDays, queueReportLines, runQueueReport } from "./queue/service.ts";
import { countUsage } from "./usage-count.ts";
import { DEFAULT_GATEWAY_PORT, knownSecrets, readServers, scrub } from "./mcp-gateway/store.ts";
import { parseSince, runUsage, usageLines } from "./usage.ts";
import { boxPathDirs } from "./tools/path.ts";
import { runWatch, type WatchDependencies, type WatchInput } from "./watch.ts";
import {
  installMenuBar,
  uninstallMenuBar,
  type MenuBarInput,
  type MenuBarInstallResult,
  type MenuBarUninstallResult,
} from "./menubar.ts";
import {
  installWatchService,
  type WatchServiceDependencies,
  type WatchServiceInput,
  type WatchServiceResult,
} from "./watch-service.ts";
import {
  runUninstall,
  type UninstallInput,
  type UninstallResult,
} from "./uninstall.ts";
import {
  historyLines,
  HISTORY_LIMIT,
  runHistory,
  runRevert,
  type RevertDependencies,
  type RevertInput,
  type RevertResult,
} from "./revert.ts";
import { runSkillsAdd, SkillsAddError, type RunProcess } from "./skills-add.ts";
import { runCp } from "./cp.ts";
import { runSecrets, runSecretsShellInstall, SECRETS_LOAD_LINE } from "./secrets.ts";
import { runMove, type MoveDependencies, type MoveInput, type MoveResult } from "./move.ts";
import {
  runAdoptFromBox,
  type AdoptFromBoxDependencies,
  type AdoptFromBoxInput,
  type AdoptFromBoxResult,
} from "./adopt-box.ts";
import { runExpose, type ExposeDependencies, type ExposeInput } from "./expose.ts";
import { runNotify, type NotifyDependencies, type NotifyInput } from "./notify.ts";
import { runTunnel, type Listener, type TunnelDependencies, type TunnelInput } from "./tunnel.ts";
import {
  installTunnelService,
  uninstallTunnelService,
  type TunnelServiceInput,
  type TunnelServiceUninstallResult,
} from "./tunnel-service.ts";
import {
  runUpdateCommand,
  UpdateError,
  type UpdateCommandDependencies,
  type UpdateCommandInput,
  type UpdateCommandResult,
} from "./update.ts";
import { isReleaseVersion, VERSION } from "./version.ts";
import { readMcpSources, redactTokens, redactUrlCredentials, type ForbiddenHit } from "./manifest.ts";
import { configGetLines, configSetLines, runConfigGet, runConfigSet } from "./config-command.ts";
import { packLines, parseScanRequest, redactPackLine, runScan } from "./scan.ts";
import { writeStdout } from "./stdout.ts";
import { offerSelfUpdate, offersSelfUpdate, runSelfUpdate, type SelfUpdateDependencies } from "./self-update.ts";

const DESCRIPTION = `Ferry keeps a remote Linux agent box in the same shape as this machine.

Use ferry init to record a Tailscale host or OpenSSH destination and seed the
private snapshot.

Ferry never copies logins. Vendor sessions stay on the machine that created
them. Ferry starts a login on the box and you finish it in a browser here.`;

type CliDependencies = {
  readonly runInit?: (input: InitInput, dependencies?: InitDependencies) => Promise<InitResult>;
  readonly runInstall?: (
    input: InstallCommandInput,
    dependencies?: Partial<InstallCommandDependencies>,
  ) => Promise<InstallCommandResult | null>;
  readonly runAuth?: (
    input: AuthCommandInput,
    dependencies?: Partial<AuthCommandDependencies>,
  ) => Promise<AuthCommandResult | null>;
  readonly runUpdate?: (
    input: UpdateCommandInput,
    dependencies?: Partial<UpdateCommandDependencies>,
  ) => Promise<UpdateCommandResult | null>;
  readonly runSync?: (input: SyncInput, dependencies?: SyncDependencies) => Promise<SyncResult>;
  readonly runHistory?: typeof runHistory;
  readonly runRevert?: (input: RevertInput, dependencies?: RevertDependencies) => Promise<RevertResult>;
  readonly runCp?: typeof runCp;
  readonly runSecrets?: typeof runSecrets;
  readonly runSecretsShellInstall?: typeof runSecretsShellInstall;
  readonly runMove?: (input: MoveInput, dependencies?: Partial<MoveDependencies>) => Promise<MoveResult | null>;
  readonly runAdoptFromBox?: (
    input: AdoptFromBoxInput,
    dependencies?: Partial<AdoptFromBoxDependencies>,
  ) => Promise<AdoptFromBoxResult | null>;
  readonly runTunnel?: (
    input: TunnelInput,
    dependencies?: Partial<TunnelDependencies>,
  ) => Promise<readonly Listener[] | undefined>;
  readonly installTunnelService?: (input: TunnelServiceInput) => Promise<WatchServiceResult>;
  readonly uninstallTunnelService?: (input: TunnelServiceInput) => Promise<TunnelServiceUninstallResult>;
  readonly runBoxAdd?: typeof runBoxAdd;
  readonly runBoxUninstall?: typeof runBoxUninstall;
  readonly runBoxCreate?: typeof runBoxCreate;
  readonly runBoxDestroy?: typeof runBoxDestroy;
  /** The provider of `ferry box create` and `ferry box destroy` for a token. The default is Hetzner Cloud. */
  readonly provider?: (token: string) => Provider;
  /** Reads the provider token and the Tailscale auth key. The default is `findSecret` on this machine. */
  readonly readSecret?: (name: SecretName) => Promise<Secret | null>;
  readonly runExpose?: (input: ExposeInput, dependencies?: Partial<ExposeDependencies>) => Promise<number>;
  readonly runNotify?: (input: NotifyInput, dependencies?: Partial<NotifyDependencies>) => Promise<unknown>;
  /** True when this is a box install. The default is `isBoxMode`. */
  readonly isBoxMode?: () => boolean;
  /** The home that `ferry whoami` and `ferry box add` use. The default is the user home. */
  readonly home?: () => string;
  /** True when stdin and stdout are a terminal, so Ferry can ask to update itself. */
  readonly isInteractive?: () => boolean;
  /** Asks to update Ferry. True when the update ran and the command must stop. The default is `offerSelfUpdate`. */
  readonly offerSelfUpdate?: () => Promise<boolean>;
  readonly runSelfUpdate?: typeof runSelfUpdate;
  /** The text on stdin, for `ferry scan` and `ferry redact`. The default reads stdin. */
  readonly readStdin?: () => Promise<string>;
  /** Writes the text of `ferry redact` to stdout, with no line end. */
  readonly writeText?: (text: string) => void;
  /** Sets the exit code of `ferry expose`. */
  readonly setExitCode?: (code: number) => void;
  readonly runStatus?: (
    input: StatusCommandInput,
    dependencies?: Partial<StatusCommandDependencies>,
  ) => Promise<StatusReport>;
  readonly runDoctor?: (input: DoctorInput, dependencies?: Partial<DoctorDependencies>) => Promise<DoctorReport>;
  readonly runBriefStatus?: (
    input: StatusCommandInput,
    dependencies?: Partial<StatusCommandDependencies>,
  ) => Promise<BriefStatusReport>;
  readonly runWatch?: (input: WatchInput, dependencies?: WatchDependencies) => Promise<void>;
  readonly runUninstall?: (input: UninstallInput) => UninstallResult;
  readonly installWatchService?: (
    input?: WatchServiceInput,
    dependencies?: WatchServiceDependencies,
  ) => Promise<WatchServiceResult>;
  readonly installMenuBar?: (input: MenuBarInput) => Promise<MenuBarInstallResult>;
  readonly uninstallMenuBar?: () => Promise<MenuBarUninstallResult>;
  readonly runIntegration?: (
    input: IntegrationCommandInput,
    dependencies?: Partial<IntegrationCommandDependencies>,
  ) => Promise<IntegrationCommandResult | null>;
  readonly runTools?: (
    dependencies: Pick<ToolsCommandDependencies, "tools"> & Partial<ToolsCommandDependencies>,
  ) => Promise<ToolsReport>;
  readonly runPs?: typeof runPs;
  readonly runQueueReport?: typeof runQueueReport;
  readonly runUsage?: typeof runUsage;
  readonly runProcess?: RunProcess;
  readonly readConfig?: () => PartialOperatorConfig | null;
  readonly integrations?: readonly Integration[];
  readonly prompt?: InitPrompt;
  readonly approveHostKeys?: (request: SnapshotHostKeyApproval) => Promise<boolean>;
  readonly confirmUninstall?: () => Promise<boolean>;
  /** The question of `ferry box add` before it changes a `[host]` config. */
  readonly confirm?: (message: string) => Promise<boolean | symbol | undefined>;
  /** The question of `ferry box remove --uninstall`. It returns the text that the operator types. */
  readonly confirmName?: (message: string) => Promise<string | symbol | undefined>;
  /** Writes a line to stdout: the text of a command, or with --json, the JSON. */
  readonly writeLine?: (line: string) => void;
  /** Writes a line to stderr. With --json, the text lines of a command go here. */
  readonly writeError?: (line: string) => void;
  /** The reporter for one command run. The default is one live line and a table on a terminal, else plain lines. */
  readonly createProgress?: () => Progress;
  /** The reporter for `ferry watch` and for --json, whose log must stay plain. The default writes to stderr. */
  readonly createPlainProgress?: () => Progress;
};

/** The commands that stay running and print one event for each line with --json. */
const STREAM_COMMANDS = new Set(["watch", "tunnel", "expose"]);

/**
 * The commands that a box install runs. `scan`, `redact`, and `usage-count` are hidden: the operator machine runs them over Link.
 * The hidden `mcp` commands run the MCP gateway of the box.
 */
const BOX_INSTALL_COMMANDS = new Set([
  "expose",
  "notify",
  "whoami",
  "scan",
  "redact",
  "usage-count",
  "queue-watch",
  "queue-history",
  "mcp serve",
  "mcp list",
  "mcp login",
  // Agent messaging: the worker, the hooks, the MCP server, and the relay of a box.
  "messaging worker",
  "messaging hook",
  "messaging mcp",
  "messaging status",
  "relay serve",
  "relay backup",
  "relay restore",
  "relay status",
  "relay import-github-app",
]);

const JSON_HELP = `JSON output (--json):
  stdout has only JSON. Progress and the text lines go to stderr. Ferry
  shows no prompt: a confirmation fails with confirmation-required unless
  you give --yes. The SSH host keys of init and box add need
  --accept-host-keys: --yes does not trust them, and error.details.hostKeys
  lists them. A command that runs and exits prints one envelope:
    {"schemaVersion":1,"command","ok","result","warnings","error"}
  error is null, or {"code","message","hint"}. On failure, ok is false and
  the exit code is not 0. A sync-busy error names the box and the command
  that holds its lock, also in error.details.box and error.details.owner
  ({"pid","command","earlierVersion","otherProgram"}). A failed update, or a failed sync of more than
  one box, keeps the outcome of each box in result. watch, tunnel,
  tunnel --follow, and expose print one event for each line. Each event
  has "type". An error event also has "code", "message", and "hint".

${helpList("Error codes", ERROR_CODES)}
${helpList("Event types", EVENT_TYPES)}

  The help of each command gives its result. The ferry agent skill
  describes the full contract.`;

/** A labeled list for the help, wrapped at 78 columns. */
function helpList(label: string, items: readonly string[]): string {
  const lines = [`  ${label}:`];
  for (const item of items) {
    const last = lines.length - 1;
    if (`${lines[last]} ${item},`.length > 78) lines.push(`    ${item},`);
    else lines[last] = `${lines[last]} ${item},`;
  }
  return lines.join("\n").replace(/,$/, ".");
}

/** The --json result of each command, for its help. */
const JSON_RESULTS: Record<string, string> = {
  init: "{ dryRun, leftovers, published, skill: { action, path, message } }, or with --dry-run { dryRun, leftovers, plan }",
  install: "{ plan: [{ tool, policy, version, action, command, dependsOn }], gitIdentity }",
  update: "{ dryRun, boxes: [{ name, ok, error, offline, skipped, plan, integrations }], operator, updated, failed }, also on failure. skipped is the reason that Ferry did not change the box",
  uninstall: "{ removed, restored }",
  auth:
    '{ providers: [{ id, login }] } without a provider, where login is "startable", "manual", or "off", else the login result { kind, provider, ... }. ' +
    'A "login" event line with the URL comes before the envelope. A login that needs the code from the browser reads it as one line on stdin',
  sync: "{ dryRun, published, boxes: [{ name, ok, step, error, skipped, plan, applyPlan, discarded }] }, also on failure of more than one box. skipped is the reason that Ferry did not connect to the box",
  history: "{ commits: [{ commit, date, subject, paths }] }, newest first",
  revert:
    "{ dryRun, commit, subject, tip, paths, settings: [{ file, keys }], sync }. sync is the sync result, or null with --dry-run or --no-sync",
  cp: "{ box, source, destination, sha256 }",
  "secrets set": "{ box, secrets: { present, names }, steps }, or null when cancelled. Never values or hashes",
  "secrets remove": "{ box, secrets: { present, names }, steps }, or null when cancelled",
  "secrets status": "{ box, secrets: { present, names }, steps }",
  "secrets shell install": "{ box, file, changed, steps }, or null when cancelled. Never startup file content or secret values",
  move: "{ path, source, destination, dryRun, git, carry, refused, skipped, notes, trash, sessions }",
  adopt: "{ box, name, source, destination, replaces, files: [{ path, executable }], skipped, diff, adopted, boxBackup }, or null when cancelled",
  tunnel:
    "events forward-opened, forward-closed, forward-failed, following, connection-lost, tunnel-closed. " +
    "With --list, one envelope: { box, listeners: [{ port, address, process }] }",
  "tunnel install": "{ manager, path }",
  "tunnel uninstall": "{ manager, path, removed }",
  expose: "events exposed and exited. The output of the command goes to stderr",
  notify: "{ id, harness, kind, project, at }",
  status:
    "the status report, schema version 2. With --brief, { schemaVersion: 1, checkedAt, boxes: [{ name, host, online, error, summary, issues: [{ kind, name, state, summary, message, command }], resources: { disk, memory, load }, mcpGateway: { state, reason, servers: [{ name, state }] }, commandQueue: { mode, running, waiting, longestWaitSeconds } }] }. commandQueue is absent when command_queue is off, and null when the box is offline or the queue service does not run. mcpGateway.state is off for a box without mcp_gateway = true. mcpGateway is null when the box is offline or the gateway check failed",
  doctor:
    "{ schemaVersion: 1, ok, checks: [{ id, box, status, message, fix }] }, also on failure. status is ok, failed, or skipped",
  integrations: "{ boxes: [{ name, destination, integrations: [{ id, description, enabled, parts, available, localVersion, localSource, connectSteps }] }] }",
  "integrations enable": "{ integration, action, dryRun, plan, output, enabled, connectSteps }",
  "integrations disable": "{ integration, action, dryRun, plan, output, enabled, connectSteps }",
  tools: "{ tools: [{ id, name, kind, install, policy: { policy, default }, boxes, operatorVersion }] }",
  ps: "{ boxes: [{ name, online, error, agents: [{ harness, pid, project, startedAt, memoryKiB, cpuPercent, children }], queue }] }. queue is only there for a box with command_queue. It is null when the service does not run, else { schemaVersion: 1, mode, unmanaged, updatedAt, cpus, cpuPressure, memory: { totalKiB, availableKiB }, overloaded, commands: [{ harness, agentPid, project, label, startedAt, memoryKiB, cores, heavy, state, reason, waitSeconds }] }. mode is watch or on. unmanaged has the harnesses whose commands do not go through the queue. state is running, waiting, would-wait, would-slow, or would-pause. reason is cpu, memory, or null",
  queue: "{ days, boxes: [{ name, online, error, history }] }. history is null when error has the reason, else { mode, since, runs, heavy, held: { runs, medianSeconds, longestSeconds }, slowed, paused, commands: [{ label, project, runs, held, waitSeconds, medianSeconds, peakKiB, cores }] }",
  usage:
    "{ since, boxes: [{ name, online, error, harnesses: [{ id, available, total, projects: [{ path, total, days: [{ day, input, output, cacheRead, cacheWrite }] }] }] }] }. total is { input, output, cacheRead, cacheWrite }, or null when available is false",
  watch:
    "events watch-started, synced, sync-failed, sync-refused, content-refused, config-error, update-started, update-failed, status-failed, watch-stopped",
  "watch install": "{ manager, path }",
  "menubar install": "{ app, path, version, ferryPath }. version is null with --app",
  "menubar uninstall": "{ app, path, removed }",
  whoami:
    '{ role: "operator" or "box", box, instructions: [{ file, sources: [{ part: "header", "box", or "shared", path }] }], managedPaths: { instructionFiles, skillRoots, roots } }. box is null on the operator machine and before the first sync of a box. instructions has one entry for each generated instruction file on a box, and is empty on the operator machine. sources has the merged parts in order, and path is the file on the operator machine. On a box, managedPaths has the paths that the last sync linked there',
  "self-update":
    "{ current, latest, updated, state, services: [{ service, action, message }], skill }. state is updated, up-to-date, or not-ready. not-ready: the release latest does not have its files yet, and Ferry did not start the update. skill is the message of the skill update, or null. The output of the installer goes to stderr",
  "config get":
    "{ schemaVersion: 1, notifications: { agents }, boxes: [{ name, mcpGateway, mcpGatewayShared, agentMemoryMax, commandQueue, projects, stdioServers }], warnings }. stdioServers is [] when Ferry cannot read the MCP servers of this machine. Then result.warnings has the reason. Without a warning, result has no warnings key",
  "config uncarried": "{ harnesses: [{ harness, file, addable, refused, hidden }] }. hidden is the number of keys whose name Ferry does not print",
  "config set": "{ changed, box, key, syncNeeded }. box is null for notifications.agents",
  "config unset": "{ changed, box, key, syncNeeded }. box is null for notifications.agents",
  "box list": "{ boxes: [{ name, transport, destination, default }] }",
  "box add": "{ name, transport, destination, gitAuth, migrated, instructionFile }",
  "box remove":
    "{ name, defaultBoxRemoved, tunnelService, instructionFile }. tunnelService is the file of the tunnel user service that Ferry removed from this machine, or null. instructionFile is the per-box instruction file that stays on this machine, or null. With --uninstall, also uninstall: { dryRun, plan: { home, services, links: [{ path, link, backup }], notifyHooks, messagingHooks, queueHooks, profileBlock, paths, unsavedWork }, remaining }, or null when cancelled. notifyHooks has the settings files with the hooks of ferry notify. messagingHooks has the settings files with the hooks of agent messaging. queueHooks has the settings files with the hook of the command queue. unsavedWork is { checked, projects, unchecked } as in ferry status, or null when Ferry could not read it. The plan paths are relative to the box home. backup is the file that Ferry moves back to path, or null. remaining has the names that stay in ~/.ferry on the box. A dry run changes nothing",
  "box default": "{ defaultBox }",
  "box create":
    "{ name, dryRun, provider, serverType, image, location, monthlyPrice, currency, machine: { id, name, box, ipv4, ipv6, serverType, location }, tailscale }, or null when cancelled. machine and tailscale are null with --dry-run. A failure after the machine exists has error.details.machine",
  "box destroy":
    "{ name, dryRun, machine, removed, knownHosts, unsavedWork }, or null when cancelled. removed is the box remove result, or null when the box was not in the config or with --dry-run. knownHosts is the number of removed known_hosts lines. unsavedWork is { checked, projects: [{ path, branch, changes, unpushed: [{ branch, commits }] }], unchecked }, or null when the box is not in the config or Ferry could not reach it",
  "skills add": "{ argv }. The output of npx goes to stderr",
};

type CliRuntime = {
  readonly renderError?: (message: string) => void;
  readonly setExitCode?: (code: number) => void;
};

/** The state of one run that `runCli` reads after an error. */
type RunState = {
  /** True when the run has --json. */
  json(): boolean;
  /** Print the error as JSON: an error event for a command that prints events, else the failure envelope. */
  printError(error: unknown, args: readonly string[]): void;
};

export function buildProgram(dependencies: CliDependencies = {}): Command {
  return createProgram(dependencies).program;
}

function createProgram(dependencies: CliDependencies): { program: Command; state: RunState } {
  // Commands that need the registry resolve it when they run. The program build reads the config
  // one time to add the operator commands of the integrations. A failed read does not stop the start.
  const config = () => (dependencies.readConfig ?? readConfig)() ?? {};
  const registry = () => resolveRegistry(config());
  /** Each box command puts the PATH directories of the registry tools in front of PATH. `ferry sync` adds them itself. */
  const createLink = (options: LinkOptions) => new Link({ ...options, pathDirs: boxPathDirs(registry().tools) });
  const program = new Command();
  const json = () => program.opts<{ json?: boolean }>().json === true;
  const writeOut = (line: string) => (dependencies.writeLine ?? console.log)(line);
  const writeBoxLine = (line: string) => (dependencies.writeLine ?? ((text: string) => writeStdout(`${text}\n`)))(line);
  const writeError = (line: string) => (dependencies.writeError ?? ((text: string) => process.stderr.write(`${text}\n`)))(line);
  /** The text lines of a command. With --json, stdout carries only JSON, so they go to stderr. */
  const writeLine = (line: string) => (json() ? writeError : writeOut)(line);
  const plainReporter = () => (dependencies.createPlainProgress ?? (() => plainProgress(writeError)))();
  /** With --json, the progress is plain lines on stderr, with no live line. */
  const progress = () => (json() ? plainReporter() : (dependencies.createProgress ?? terminalProgress)());
  /** The command path of the run, such as `box add`. The preAction hook sets it. */
  let active: string | undefined;
  const warnings: string[] = [];
  /** The result of a failed run that keeps the outcome of each box, for the failure envelope. */
  let failedResult: unknown = null;
  const warn = (line: string) => {
    warnings.push(line);
  };
  /** Print the envelope with --json. Else `text` prints the result. */
  const report = <T>(result: T, text?: (result: T) => void) => {
    if (json()) writeOut(JSON.stringify(successEnvelope(active ?? "", result, warnings)));
    else text?.(result);
  };
  /** With --json, the dependency that prints one event for each line. */
  const events = () => (json() ? { emit: (event: OutputEvent) => writeOut(JSON.stringify(event)) } : {});
  /** With --json, a confirmation fails instead of a prompt. */
  const refuse = (question: string) => async (): Promise<never> => {
    throw confirmationRequired(question);
  };
  /**
   * Run a command with one reporter. The command's own lines go through the
   * reporter, and the summary table prints when the command ends, also after an error.
   */
  const withProgress = async <T>(
    run: (progress: Progress, writeLine: (line: string) => void) => Promise<T>,
    reporter: Progress = progress(),
  ): Promise<T> => {
    try {
      return await run(reporter, reporter.hold(writeLine));
    } finally {
      reporter.finish();
    }
  };
  /**
   * The approval of the snapshot host keys. --accept-host-keys trusts them
   * without a prompt. --yes does not. With --json and without
   * --accept-host-keys, the approval fails, and the error has the keys.
   */
  const hostKeyApproval = (accept: boolean) => async (request: SnapshotHostKeyApproval): Promise<boolean> => {
    const keys = request.keys.map((key) => `${key.algorithm} ${key.fingerprint}`).join(", ");
    if (accept) {
      writeLine(`Trusting the SSH host keys for ${request.host} on the box (--accept-host-keys): ${keys}`);
      return true;
    }
    if (json()) {
      throw new FerryError(
        "confirmation-required",
        `Trust these SSH host keys for ${request.host} on the box: ${keys}? Ferry does not ask with --json.`,
        {
          hint: "Show the fingerprints to the operator. When the operator accepts them, add --accept-host-keys.",
          details: {
            hostKeys: request.keys.map((key) => ({ host: request.host, type: key.algorithm, fingerprint: key.fingerprint })),
          },
        },
      );
    }
    return (dependencies.approveHostKeys ?? approveHostKeys)(request);
  };
  const state: RunState = {
    json,
    printError(error, args) {
      const command = active ?? commandOf(program, args);
      const options = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
      // A command that stays running prints events, also for an error before it starts. `tunnel --list` runs and exits.
      const events = STREAM_COMMANDS.has(command) && !(command === "tunnel" && options.includes("--list"));
      // An error text can have a path or a URL of this machine. A token or a credential in it does not go in the output.
      const text = JSON.stringify(events ? errorEvent("error", error) : failureEnvelope(command, error, warnings, failedResult));
      writeOut(redactUrlCredentials(redactTokens(text)));
    },
  };
  program
    .name("ferry")
    .description(DESCRIPTION)
    .version(VERSION)
    // Commander throws instead of calling process.exit, so runCli can print a usage error as JSON.
    .exitOverride()
    .option(
      "--box <name>",
      "select a box of the config; repeat it to select more boxes",
      (name: string, names: string[] = []) => [...names, name],
    )
    .option(
      "--json",
      "print JSON on stdout: one result envelope, or one event for each line for watch, tunnel, and expose. Progress goes to stderr",
    )
    .showHelpAfterError()
    .addHelpText("after", `\n${JSON_HELP}`)
    .action(() => {
      program.outputHelp();
    });
  const boxNames = (): string[] => program.opts<{ box?: string[] }>().box ?? [];
  /** The commands that accept --box. Each other command refuses it. */
  const boxCommands = new Set<Command>();
  program.hook("preAction", async (_program, action) => {
    active = commandPath(action);
    // A box install runs only the box commands. Commander prints the version and help before this hook.
    const boxMode = (dependencies.isBoxMode ?? isBoxMode)();
    if (action !== program && !BOX_INSTALL_COMMANDS.has(active) && boxMode) {
      throw new FerryError(
        "usage",
        `This is a box install of Ferry (~/${BOX_MARKER}). Only ferry expose, ferry notify, and ferry whoami run here. Run ferry ${commandPath(action)} on the operator machine.`,
      );
    }
    const names = boxNames();
    const invalid = names.find((name) => !isBoxName(name));
    if (invalid !== undefined) {
      throw new FerryError(
        "usage",
        `invalid box name ${invalid}. Use 1 to 32 characters from a-z, 0-9, and -, with no - at the start. The name all is reserved.`,
      );
    }
    if (names.length > 0 && !boxCommands.has(action)) {
      throw new FerryError("usage", `--box does not apply to ferry ${commandPath(action)}.`);
    }
    const offers = offersSelfUpdate({
      json: json(),
      // `self-update` does the check itself. `ferry update` puts Ferry on a box, so a box install never asks.
      streaming: STREAM_COMMANDS.has(active) || active === "self-update" || boxMode,
      interactive: (dependencies.isInteractive ?? isInteractive)(),
      env: process.env,
    });
    // After the update, the process is still the old version. Commander ends a run with exit code 0 without an error.
    if (offers && (await (dependencies.offerSelfUpdate ?? offerSelfUpdate)())) {
      throw new CommanderError(0, "ferry.selfUpdated", "");
    }
  });
  /**
   * The box of a single-target command, from `resolveTargetBox`. Undefined
   * for a `[host]` config without --box, so the command reads the config as
   * before.
   */
  const selectBox = (command: string): { config: PartialOperatorConfig; box: ResolvedBox } | undefined => {
    const names = boxNames();
    let current: PartialOperatorConfig;
    try {
      current = config();
    } catch (error) {
      // The command reports a config that it cannot read, as before.
      if (names.length === 0) return undefined;
      throw error;
    }
    if (!current.boxes && names.length === 0) return undefined;
    if (names.length > 1) throw new FerryError("usage", `ferry ${command} changes one box. Give --box once.`);
    return { config: current, box: resolveTargetBox(current, names[0]) };
  };
  /** A `readConfig` that shows the command one box as a `[host]` config, or nothing. */
  const boxConfig = (selected: { config: PartialOperatorConfig; box: ResolvedBox } | undefined) => {
    if (!selected) return {};
    const { boxes: _boxes, defaultBox: _defaultBox, ...rest } = selected.config;
    const view: PartialOperatorConfig = {
      ...rest,
      host: selected.box.host,
      integrations: selected.box.integrations,
      tools: selected.box.tools,
    };
    return { readConfig: () => view };
  };
  /**
   * The lock of the box of a single-target command: the box as the command
   * reads it at its start. The lock reads the whole config again, because the
   * command sees only the view of `boxConfig`.
   */
  const boxLock = (command: string, selected: { config: PartialOperatorConfig; box: ResolvedBox } | undefined, owner = command) => {
    let box: ResolvedBox;
    try {
      box = selected?.box ?? resolveTargetBox(config());
    } catch {
      // The command reports a config that it cannot read, or that has no box.
      return {};
    }
    const lock = boxLocker((dependencies.home ?? homedir)(), config, command, owner);
    return { lockBox: () => lock(box) };
  };
  /** With box tables, `integrations enable|disable` sets the key in `[box.<name>.integrations]`. */
  const integrationBox = (selected: { config: PartialOperatorConfig; box: ResolvedBox } | undefined) => ({
    ...boxConfig(selected),
    ...(selected?.config.boxes
      ? {
          setIntegration: (id: IntegrationId, enabled: boolean) => setIntegration(id, enabled, homedir(), selected.box.name),
          box: selected.box.name,
        }
      : {}),
  });

  program
    .command("init")
    .summary("Record a Tailscale host or SSH destination, seed the snapshot, and convert this machine")
    .description(`Record a Tailscale host or SSH destination, seed the snapshot, and convert this machine.

The snapshot URL is an empty private git repository. Ferry does not create it.
For an SSH snapshot URL, load a key that can push to it into your SSH agent.
Ferry forwards the agent to the box to test read access, and asks before it
trusts the Git host key on the box. Ferry never falls back from Tailscale to
direct SSH.

With box tables, init runs again for the box of --box, else default_box, else
the only box. Use ferry box add to add a box.

Init writes the Ferry agent skill of this version to ~/.agents/skills/ferry,
so the snapshot carries it to the boxes. ferry self-update writes the skill
of the new version. Ferry does not change a skill folder with local changes.

Add a custom harness in ~/.ferry/config.toml. A repeat init keeps it:

  [[harness]]
  id = "opencode"
  name = "OpenCode"
  skill_root = ".config/opencode/skills"
  instruction_file = ".config/opencode/AGENTS.md"`)
    .option("--host <host>", "Tailscale host name or IP address")
    .option("--ssh-user <user>", "SSH user on the host")
    .option("--ssh-destination <destination>", "explicit OpenSSH destination")
    .option("--snapshot-url <url>", "private snapshot git URL")
    .option("--dry-run", "print the init plan without writing or connecting")
    .option("--accept-host-keys", "trust the SSH host keys of the snapshot host on the box without a confirmation prompt")
    .option("--no-skill", "do not install the Ferry agent skill. Ferry records the choice, and self-update then skips the skill too")
    .action(async (options: {
      host?: string;
      sshUser?: string;
      sshDestination?: string;
      snapshotUrl?: string;
      dryRun?: boolean;
      acceptHostKeys?: boolean;
      skill: boolean;
    }) => {
      const execute = dependencies.runInit ?? runInit;
      const [box, ...others] = boxNames();
      if (others.length > 0) throw new FerryError("usage", "ferry init changes one box. Give --box once.");
      const result = await withProgress((progress) =>
        execute(
          {
            host: options.host,
            sshUser: options.sshUser,
            sshDestination: options.sshDestination,
            snapshotUrl: options.snapshotUrl,
            dryRun: options.dryRun === true,
            skill: options.skill,
            harnesses: registry().harnesses,
            ...(box !== undefined ? { box } : {}),
          },
          {
            // With --json, init asks for nothing, so missing values fail with missing-values.
            ...(json() ? {} : { prompt: dependencies.prompt ?? promptForInit }),
            approveHostKeys: hostKeyApproval(options.acceptHostKeys === true),
            createLink,
            progress,
          },
        ),
      );
      report(result, (result) => reportInit(result, writeLine));
    });

  program
    .command("install")
    .summary("Install the supported agent tools on the configured box")
    .description(`Install gh, jq, the agent CLIs, the tools of the config, and Ferry on the box.

Ferry prints the plan for each tool and asks before it runs a command on the
box. gh and jq come from apt, so Debian or Ubuntu is the tested target. Ferry on the
box is the version of this machine. It is a box install that runs only
ferry expose, ferry notify, and ferry whoami. Run ferry tools --help for the tool config.`)
    .option("--yes", "run without a confirmation prompt")
    .action(async (options: { yes?: boolean }) => {
      const result = await withProgress((progress, writeLine) =>
        (dependencies.runInstall ?? runInstallCommand)(
          { yes: options.yes === true },
          {
            tools: registry().tools,
            createLink,
            progress,
            writeLine,
            ...(json() ? { confirm: refuse("Run these commands on the box?") } : {}),
            ...boxConfig(selectBox("install")),
            ...boxLock("install", selectBox("install")),
          },
        ),
      );
      report(result);
    });

  program
    .command("update")
    .summary("Update the agent tools on the configured box and on this machine")
    .description(`Update the agent tools on the boxes and on this machine.

On this machine, Ferry updates only the agent CLIs that are installed. It does
not update Ferry itself. Each box gets the tool versions of its policy, the
Ferry version of this machine, and Paseo when the integration is on. The Paseo
update restarts the daemon, which stops the agents on the box. With the
Sherlock integration on, a box that has Sherlock gets the version of this
machine.

With [update] watch = true in ~/.ferry/config.toml, ferry watch runs this
update once each day for the tools with the "latest" policy. The gh update
runs sudo apt on the box, and the watch has no terminal for a password. Add
this rule on the box with sudo visudo -f /etc/sudoers.d/ferry:

  <ssh-user> ALL=(root) NOPASSWD: /usr/bin/true, \\
    /usr/bin/apt update, /usr/bin/apt install gh -y

ferry status shows "Box sudo: PASSWORDLESS" when the rule works.`)
    .option("--yes", "run without a confirmation prompt")
    .option("--dry-run", "print the update plan without running it")
    .action(async (options: { yes?: boolean; dryRun?: boolean }) => {
      const result = await withProgress((progress, writeLine) =>
        (dependencies.runUpdate ?? runUpdateCommand)(
          { yes: options.yes === true, dryRun: options.dryRun === true, includeIntegrations: true, boxes: boxNames() },
          {
            tools: registry().tools,
            readConfig: config,
            home: (dependencies.home ?? homedir)(),
            createLink,
            progress,
            writeLine,
            ...(json() ? { confirm: refuse("Run these updates?") } : {}),
          },
        ),
      ).catch((error: unknown) => {
        if (error instanceof UpdateError && error.result) failedResult = error.result;
        throw error;
      });
      report(result);
    });

  program
    .command("uninstall")
    .description("Remove Ferry's local state and restore paths changed by init")
    .option("--yes", "run without a confirmation prompt")
    .action(async (options: { yes?: boolean }) => {
      const question = "Remove Ferry's local state and restore the paths changed by init?";
      if (!options.yes && !(await (json() ? refuse(question) : (dependencies.confirmUninstall ?? confirmUninstall))())) {
        writeLine("Uninstall cancelled.");
        return;
      }
      const result = (dependencies.runUninstall ?? runUninstall)({ harnesses: registry().harnesses });
      report(result, (result) => {
        const restored = `${result.restored} ${result.restored === 1 ? "path" : "paths"}`;
        const removed = `${result.removed} managed ${result.removed === 1 ? "path" : "paths"}`;
        writeLine(`Uninstalled Ferry. Restored ${restored} and removed ${removed}.`);
      });
    });

  program
    .command("auth [provider]")
    .summary("Start a login on the configured box without copying credentials")
    .description(`Start a login on the configured box without copying credentials.

Tools: gh, claude, codex, cursor, and each [tools.<id>] table with login keys
(see ferry tools --help). Ferry starts the vendor login on the box and prints
a URL, and a code if the tool has one. Finish the login in a browser
on this machine. When codex gives no device code, Ferry forwards local port
1455 to the box for up to 120 seconds. Pi has no remote login. Run pi on the
box and use /login.

ferry auth gh also creates ~/.ssh/id_ed25519 on the box if it is missing, and
adds it to your GitHub account with the title "<box host> (ferry)", so agents
on the box can push. Delete that key in GitHub to revoke it.

--mcp <server> logs in to a remote MCP server on the box. Give the provider,
as in ferry auth codex --mcp linear, or the name that ferry status shows, as
in ferry auth --mcp codex/linear. Ferry forwards the localhost callback port,
such as 3118 for Claude, for up to 300 seconds. The port must be free on
this machine.

On a box with mcp_gateway = true, ferry auth --mcp <server> with no provider
logs in the MCP gateway of the box, as does --mcp gateway/<server>. The
gateway keeps the token on the box.

ferry auth sherlock --connection <name> asks for each value that a Sherlock
connection on the box reads from a variable, such as its password. Ferry
writes the values to ~/.config/sherlock/.env on the box with mode 0600, and
never stores or prints them. It needs a terminal and no --json.

Without a provider, Ferry lists the tools and their login: startable,
manual SSH flow, or off.`)
    .option("--mcp <server>", "start the MCP server login of the provider CLI on the box, such as linear or codex/linear")
    .option("--connection <name>", "ask for the values of a connection of an integration, such as sherlock")
    .action(async (provider: string | undefined, options: { mcp?: string; connection?: string }) => {
      const selected = selectBox("auth");
      const integration = (dependencies.integrations ?? INTEGRATIONS).filter(hasBoxPart).find((known) => known.id === provider && known.box.auth);
      if (options.connection !== undefined) {
        if (!integration) throw new FerryError("usage", "--connection applies only to ferry auth sherlock.");
        if (options.mcp !== undefined) throw new FerryError("usage", "Give --connection or --mcp, not both.");
        if (json()) throw new FerryError("usage", `ferry auth ${integration.id} asks for a value without echo, so it does not run with --json.`);
        const { name, host } = selected?.box ?? resolveTargetBox(config());
        const written = await integration.box.auth!(createLink(resolveLinkOptions(host)), options.connection, name);
        if (written) writeLine(`Wrote ${written.variables.join(", ")} for ${options.connection} on box ${name}.`);
        return;
      }
      if (integration && !registry().tools.some((tool) => tool.id === provider)) {
        throw new FerryError("usage", `Give the connection: ferry auth ${integration.id} --connection <name>.`);
      }
      const result = await (dependencies.runAuth ?? runAuthCommand)(
        options.mcp === undefined ? { provider } : { provider, mcp: options.mcp },
        {
          tools: registry().tools,
          createLink,
          progress: progress(),
          writeLine,
          ...events(),
          // With --json, Ferry shows no prompt. A login that needs the code from the browser reads it from stdin.
          ...(json() ? { readLoginCode: readStdinLine } : {}),
          mcpGateway: selected?.box.mcpGateway === true,
          ...boxConfig(selected),
        },
      );
      report(result);
    });

  program
    .command("sync")
    .summary("Publish the snapshot and apply it to the selected boxes, or to all boxes")
    .description(`Publish the snapshot and apply it to the selected boxes, or to all boxes.

A file that looks like a secret stops the sync before the publish. The error
names the file, never the value. Ferry skips a hook that refers to a home path
that the box does not have, and an MCP server that is neither a remote HTTPS
server nor a stdio command. Ferry also skips a stdio MCP server that refers to
a home path, runs an inline shell or interpreter script, runs a shell or an
interpreter with options that Ferry cannot classify, or runs from a macOS app
bundle. Sync prints a line for each skipped hook and server. A stdio MCP server
carries its command, its arguments, and the names of its env keys, never their
values.
Ferry syncs up to 4 boxes at the same time. A failed box does not stop the
other boxes. Sync also writes the ferry PATH block in ~/.profile on the box.

Ferry carries each instruction file that this machine has, such as
~/AGENTS.md or ~/.claude/CLAUDE.md, as a file of its own. A box gets only the
instruction files that this machine has. An instruction file that is a link
to ~/AGENTS.md is not a file of its own, so Ferry does not carry it.
Codex does not load ~/AGENTS.md for a project below the home. When this machine
has no separate ~/.codex/AGENTS.md, sync links that path to the instructions of
~/AGENTS.md, on each box and on this machine.

For each instruction file, sync writes a file below ~/.ferry/box on each box
from three parts: the Ferry header, then ~/.ferry/boxes/<name>/AGENTS.md of
this machine for that box only, then the instruction file. One blank line
separates the parts. A per-box file that looks like a secret stops the sync
of that box only.

If a plugin in enabledPlugins comes from a marketplace that
extraKnownMarketplaces does not list, run claude plugin marketplace add for it
once on this machine.`)
    .option("--dry-run", "print the plan without writing")
    .option("--force", "back up live managed paths before Apply links them")
    .option("-m, --message <message>", "snapshot commit message")
    .action(async (options: { dryRun?: boolean; force?: boolean; message?: string }) => {
      const result = await withProgress((progress, writeLine) =>
        (dependencies.runSync ?? runSyncCommand)(
          {
            dryRun: options.dryRun === true,
            force: options.force === true,
            message: options.message,
            boxes: boxNames(),
          },
          { progress, writeLine, warn },
        ),
      ).catch((error: unknown) => {
        if (error instanceof BoxesSyncError) {
          failedResult = syncResult({ dryRun: false, published: error.published, boxes: error.results });
        }
        throw error;
      });
      report(syncResult(result));
    });

  program
    .command("history")
    .summary("List the recent snapshot commits and the paths each one changed")
    .description(`List the recent snapshot commits and the paths each one changed.

Ferry reads the local snapshot checkout in ~/.ferry/store. Give a commit id to
ferry revert to undo that commit.`)
    .option("-n, --limit <count>", `the number of commits (default: ${HISTORY_LIMIT})`, (value: string) => {
      const count = Number(value);
      if (!Number.isInteger(count) || count < 1) throw new FerryError("usage", "--limit must be a whole number above 0.");
      return count;
    })
    .action(async (options: { limit?: number }) => {
      const commits = await (dependencies.runHistory ?? runHistory)({ limit: options.limit });
      report({ commits }, ({ commits }) => {
        for (const line of historyLines(commits)) writeLine(line);
      });
    });

  program
    .command("revert")
    .summary("Undo one snapshot commit on this machine and on all boxes")
    .description(`Undo one snapshot commit on this machine and on all boxes.

Ferry undoes the commit as git revert does, and later commits stay. The
skills, instruction files, and extra roots on this machine link into the
snapshot, so they change with it. Ferry writes the reverted settings keys
back into the local settings files and keeps all other keys. Then Ferry
syncs all boxes.

Ferry stops and changes nothing when a later commit changes the same lines,
or when this machine has changes that are not in the snapshot. Run ferry sync
first. Run ferry history for the commit ids.`)
    .argument("<commit>", "the snapshot commit to undo")
    .option("--dry-run", "print what the revert changes without writing")
    .option("--no-sync", "do not sync the boxes after the revert")
    .action(async (commit: string, options: { dryRun?: boolean; sync: boolean }) => {
      const result = await withProgress((progress, writeLine) =>
        (dependencies.runRevert ?? runRevert)(
          { commit, dryRun: options.dryRun === true, sync: options.sync },
          { progress, writeLine, syncDependencies: { warn } },
        ),
      ).catch((error: unknown) => {
        if (error instanceof BoxesSyncError) {
          failedResult = syncResult({ dryRun: false, published: error.published, boxes: error.results });
        }
        throw error;
      });
      report({ ...result, sync: result.sync ? syncResult(result.sync) : null });
    });

  program
    .command("move")
    .summary("Continue a project on a box, on this machine with --from-box, or on another box with both")
    .description(`Continue a project on a box, on this machine with --from-box, or on another box with both.

The path must be a directory inside the home. For one file, use ferry cp.
The destination uses the same path
relative to its home. Ferry refuses unpushed commits, uncommitted changes to
tracked files, and a destination path that exists. The destination clones from
origin with its own SSH key, so run ferry auth gh for a box first. Ferry
carries the untracked and ignored files that pass the deny rules, skips build
output such as node_modules and dist, and checks each file with SHA-256.
Between two boxes, the files go through a temporary directory on this machine,
and nothing stays here. With --remove, the source copy goes to ~/.Trash on
macOS, else to ~/.ferry/trash. Run --dry-run first.

Ferry also carries the Claude and Codex sessions of the project and the Claude
project memory, so claude --resume and codex resume find them on the
destination. A session file there stays, unless the source has the same file.
Ferry skips a session that fails the deny rules and names the file and the
rule. The source keeps its sessions.

The deny rules run on the source machine. It reads each file one time and
sends only the bytes that pass. With --from-box, the Ferry on the box does
this, so the box needs a release of Ferry from ferry install or ferry update.
--dry-run copies no file.`)
    .argument("<path>", "project folder inside the home directory")
    .option("--from-box <name>", "move the project from this box. Without --to-box, the destination is this machine")
    .option("--to-box <name>", "move the project to this box. Without it and --from-box, Ferry uses default_box or the only box")
    .option("--dry-run", "print what Ferry would carry, refuse, and skip without changes")
    .option("--remove", "after verification, move the source copy to a trash directory")
    .option("--include-env", "also carry .env files that pass the token and secret rules")
    .option("--no-sessions", "do not carry the agent sessions and the project memory")
    .option("--allow-secrets", "also carry sessions, and with --include-env .env files, that hold tokens or secrets")
    .option("--yes", "carry .env files with secrets without a confirmation prompt")
    .action(
      async (
        path: string,
        options: {
          fromBox?: string;
          toBox?: string;
          dryRun?: boolean;
          remove?: boolean;
          includeEnv?: boolean;
          sessions?: boolean;
          allowSecrets?: boolean;
          yes?: boolean;
        },
      ) => {
        if (boxNames().length > 0) {
          throw new FerryError("usage", "ferry move does not accept --box. Use --from-box <name> or --to-box <name>.");
        }
        const result = await withProgress((progress, writeLine) =>
          (dependencies.runMove ?? runMove)(
            {
              path,
              fromBox: options.fromBox,
              toBox: options.toBox,
              dryRun: options.dryRun === true,
              remove: options.remove === true,
              includeEnv: options.includeEnv === true,
              sessions: options.sessions !== false,
              allowSecrets: options.allowSecrets === true,
              yes: options.yes === true,
            },
            {
              createLink,
              writeLine,
              progress,
              warn,
              lockBox: boxLocker((dependencies.home ?? homedir)(), config, "move"),
              // With --json, Ferry asks nothing, so files with secrets need --yes.
              ...(json() ? { interactive: false } : {}),
            },
          ),
        );
        report(result);
      },
    );

  const cp = program
    .command("cp")
    .summary("Copy one checked file between this machine and a box")
    .description(`Copy one checked file between this machine and a box.

Use ferry cp <box>:<path> <local-path> to copy from a box, or
ferry cp <local-path> <box>:<path> to copy to a box. The prefix is a configured
box name. A conflicting --box is an error. With :<path>, the box is --box,
then default_box, then the only box. Exactly one endpoint must be a box.
Use ./ before a local file name that contains a colon.

A relative box path starts at the box home. Local paths start at the current
folder. Both accept ~/ and absolute paths. Give an exact destination file
path with an existing parent directory. Ferry refuses directories and
symbolic links, including symbolic links in the source path.

The source checks the file with the move deny rules before its bytes leave.
A source box needs Ferry from ferry install or ferry update. Ferry refuses
files larger than 128 MiB. It checks SHA-256 before it installs the file at
the destination. An existing destination stays unless --force is given.
Git state, agent sessions, and project memory do not take part in this copy.`)
    .argument("<source>", "source file, local or <box>:<path>")
    .argument("<destination>", "destination file, local or <box>:<path>")
    .option("--force", "replace an existing destination file")
    .action(async (source: string, destination: string, options: { force?: boolean }) => {
      const [box, ...others] = boxNames();
      if (others.length > 0) throw new FerryError("usage", "ferry cp selects one box. Give --box once.");
      const result = await (dependencies.runCp ?? runCp)(
        { source, destination, box, force: options.force === true },
        {
          readConfig: config,
          createLink,
          home: (dependencies.home ?? homedir)(),
          lockBox: boxLocker((dependencies.home ?? homedir)(), config, "cp"),
        },
      );
      report(result, (result) => writeLine(`Copied ${result.source} to ${result.destination}. SHA-256 verified.`));
    });
  boxCommands.add(cp);

  const secrets = program.command("secrets")
    .summary("Provision selected environment variables on one box outside the snapshot")
    .description(`Provision selected environment variables on one box outside the snapshot.

Every process started from a shell or service that loads these variables
can access them. Values are plaintext for the box user in ~/.ferry/secrets,
with directory mode 700 and file mode 600. Transfer uses SSH stdin.
Normal sync never transfers these values. Paseo is optional.

Provisioning writes ~/.ferry/secrets/load.sh and does not edit startup files.
To opt in, run ferry secrets shell install --file <name> for one selected
startup file, or add this exact line yourself on the box:
${SECRETS_LOAD_LINE}
Use ~/.profile for sh/dash login. Interactive non-login sh/dash use the
file selected by ENV, if set. For bash login use the first existing
~/.bash_profile, ~/.bash_login, or ~/.profile; use ~/.bashrc for interactive
non-login shells. Use ~/.zprofile for zsh login and ~/.zshrc for interactive
shells, under ZDOTDIR if set. Put the line before an early return.
Non-interactive paths that bypass startup files need explicit integration.
New shells load updates after you configure loading. Start agents there.
Paseo needs an explicit service restart, which stops active agents.`);
  for (const action of ["set", "remove", "status"] as const) {
    const command = secrets.command(action).summary(action === "set"
      ? "Transfer explicitly selected variables from the environment, a file, or hidden prompts"
      : action === "remove" ? "Remove selected variables without revoking keys or clearing running processes"
      : "Show stored names and file presence, never values or hashes");
    if (action !== "status") command.argument("<names...>", "portable environment variable names")
      .option("--yes", "authorize box-user environment scope without a confirmation prompt");
    if (action === "set") command
      .description(`Transfer selected names only. The default source is the operator environment.
--file reads literal NAME=value lines, with no shell evaluation, expansion,
or quote removal. --prompt reads each value with hidden input and requires
a terminal. --file and --prompt cannot be combined. Do not put values in argv.

Existing entries stay unless --replace authorizes replacement. Unrelated
entries stay. Names use letters, digits, and underscores, with no initial
digit. FERRY_SECRET_ is reserved. Values cannot contain line breaks, NUL,
other control characters except tab, or invalid UTF-8.

Every process started from a shell or service that loads these variables
can access them. --yes accepts this scope. Values are plaintext on the box.
Provisioning writes ~/.ferry/secrets/load.sh and does not edit startup files.
To opt in, run ferry secrets shell install --file <name> for one selected
startup file, or add this exact line yourself on the box:
${SECRETS_LOAD_LINE}
Use ~/.profile for sh/dash login; interactive non-login sh/dash use ENV.
For bash login use the first existing ~/.bash_profile, ~/.bash_login, or
~/.profile, and use ~/.bashrc for interactive non-login shells. Use
~/.zprofile for zsh login and ~/.zshrc for interactive shells, under ZDOTDIR
if set. Put the line before an early return.
After you configure loading, open a new shell and start new agents. Restart Paseo explicitly
to load its new environment; the restart stops active agents.`)
      .option("--file <path>", "read selected names from a literal NAME=value file")
      .option("--prompt", "read selected values with hidden terminal input")
      .option("--replace", "authorize replacing existing selected values");
    command.action(async (...args: unknown[]) => {
      const names = action === "status" ? [] : args[0] as string[];
      const options = (action === "status" ? args[0] : args[1]) as { file?: string; prompt?: boolean; replace?: boolean; yes?: boolean };
      const [box, ...others] = boxNames();
      if (others.length > 0) throw new FerryError("usage", "ferry secrets selects one box. Give --box once.");
      const result = await (dependencies.runSecrets ?? runSecrets)(
        { action, names, box, file: options.file, prompt: options.prompt, replace: options.replace, yes: options.yes, json: json() },
        { readConfig: config, createLink, writeLine,
          lockBox: boxLocker((dependencies.home ?? homedir)(), config, `secrets ${action}`),
          ...(dependencies.confirm ? { confirm: async (message) => (await dependencies.confirm!(message)) === true } : {}),
        },
      );
      report(result, (value) => {
        if (value === null) { writeLine("Cancelled."); return; }
        writeLine(`Box ${value.box} secrets: ${value.secrets.present ? "present" : "absent"}. Names: ${value.secrets.names.join(", ") || "none"}.`);
        for (const step of value.steps) writeLine(step);
      });
    });
    boxCommands.add(command);
  }

  const secretsShellInstall = secrets.command("shell")
    .summary("Configure explicit shell loading of box-local secrets")
    .command("install")
    .summary("Add the loader line to one selected startup file on one box")
    .description(`Add the guarded loader line once, before the existing content of one
selected startup file on the box. Other content and file permissions stay.
An absent selected file is created with mode 600. Symbolic links and other
non-regular files are refused; use your dotfile manager for a symlink.

Select one filename relative to the box home: .profile, .bashrc,
.bash_profile, .bash_login, .zprofile, or .zshrc. There is no default.
Use .profile for sh/dash login. For bash login select the first existing
readable file of .bash_profile, .bash_login, or .profile; use .bashrc for
interactive non-login shells. Creating bash login override files can stop
bash from reading .profile. Use .zprofile for zsh login and .zshrc for
interactive shells with default ZDOTDIR. Custom ZDOTDIR and ENV files need
the loading line added by the user.

The installed line is:
${SECRETS_LOAD_LINE}
A missing loader permits shell startup. Install does not transfer values
or create the loader; ferry secrets set writes it. Every process started
from a shell that loads these variables can access them.

Only this explicit command edits startup files for secrets. Provisioning,
removal, sync, update, and uninstall leave this line alone. After install,
open a new shell session that reads the selected file and start agents there.
Existing processes keep their old environment. No service restarts occur.`)
    .requiredOption("--file <name>", "select one startup filename on the box, relative to its home")
    .option("--yes", "authorize editing the selected file and the box-user environment scope")
    .action(async (options: { file: string; yes?: boolean }) => {
      const [box, ...others] = boxNames();
      if (others.length > 0) throw new FerryError("usage", "ferry secrets shell install selects one box. Give --box once.");
      const result = await (dependencies.runSecretsShellInstall ?? runSecretsShellInstall)(
        { file: options.file, box, yes: options.yes, json: json() },
        { readConfig: config, createLink, writeLine,
          lockBox: boxLocker((dependencies.home ?? homedir)(), config, "secrets shell install"),
          ...(dependencies.confirm ? { confirm: async (message) => (await dependencies.confirm!(message)) === true } : {}),
        },
      );
      report(result, (value) => {
        if (value === null) { writeLine("Cancelled."); return; }
        writeLine(`Box ${value.box}: ${value.changed ? "installed the loader line in" : "loader line already present in"} ~/${value.file}.`);
        for (const step of value.steps) writeLine(step);
      });
    });
  boxCommands.add(secretsShellInstall);

  program
    .command("adopt")
    .summary("Copy a skill that an agent wrote on a box to this machine")
    .description(`Copy a skill that an agent wrote on a box to this machine.

ferry status lists the box-only skills of each box: skills in a harness skill
root or in the box checkout that the snapshot does not have. The Ferry on the
box runs the deny rules on the skill. A skill that fails a deny rule does not
reach this machine: Ferry copies no file of it. Else Ferry copies the files
that pass and shows the file list of a new skill or the diff against the copy
on this machine. The box needs a release of Ferry from ferry install or ferry
update. After the confirmation, Ferry writes the skill to
the same skill root on this machine and moves the box copy to
~/.ferry/backups on the box. Then run ferry sync. It publishes the skill,
links it on this machine, and links it on all boxes.`)
    .argument("<skill>", "the skill name that ferry status lists")
    .requiredOption("--from-box <name>", "copy the skill from this box")
    .option("--yes", "adopt the skill without a confirmation prompt")
    .action(async (skill: string, options: { fromBox: string; yes?: boolean }) => {
      const result = await withProgress((progress, writeLine) =>
        (dependencies.runAdoptFromBox ?? runAdoptFromBox)(
          { box: options.fromBox, name: skill, yes: options.yes === true },
          {
            createLink,
            harnesses: registry().harnesses,
            writeLine,
            progress,
            warn,
            // With --json, Ferry asks nothing, so the adopt needs --yes.
            ...(json() ? { interactive: false } : {}),
          },
        ),
      );
      report(result);
    });

  const tunnel = program
    .command("tunnel")
    .summary("Open box ports on this machine until Ctrl-C, list the ports that listen on the box, or follow the ports of ferry expose")
    .description(`Open box ports on this machine until Ctrl-C, list the ports that listen on the box, or follow the ports of ferry expose.

Local ports bind to 127.0.0.1 only. The box end is 127.0.0.1 on the box, so a
dev server that listens only on ::1 does not answer. A plain tunnel does not
reconnect. With --follow, the local port is the box port when it is free, else
the next free port, and Ferry connects again 5 seconds after a drop. Run
ferry tunnel install to run --follow as a user service.

Put a host before the box port to forward to a host that the box can reach,
such as a database that accepts connections only from the box network. A
numeric first part is a box port. The box resolves the host name. Put an IPv6
address in brackets. Ferry first checks that the box can connect to the host,
and stops with an error when it cannot. On a box without bash, timeout, or
/dev/tcp, Ferry cannot always make this check. Then it prints a warning and
opens the tunnel.

  5432                   127.0.0.1:5432 on the box, local port 5432
  5432:15432             127.0.0.1:5432 on the box, local port 15432
  db.example:5432        db.example:5432 from the box, local port 5432
  db.example:5432:15432  db.example:5432 from the box, local port 15432
  [fd00::1]:5432         [fd00::1]:5432 from the box, local port 5432

A plain tunnel works as the child process of another program. It never
prompts: OpenSSH runs in batch mode. The local port accepts connections after
the SSH connection is ready. SIGTERM closes the tunnel with exit code 0.

--follow writes its forwards to ~/.ferry/tunnels/<box>.json when it connects,
after each change, and when the connection drops. The menu bar app reads the
file. Fields: schemaVersion (1), box, pid, connected (false after a drop, with
no forwards), updatedAt, and forwards: [{ name, cwd, boxPort, localPort }].
name and cwd are missing when the entry of ferry expose has none. Ferry
removes the file when --follow stops on Ctrl-C or SIGTERM.

--follow also copies the new events of ferry notify on the box to
~/.ferry/tunnels/<box>.events.json, and keeps the newest 20. The file stays
when --follow stops. Fields: schemaVersion (1), box, updatedAt, and events:
[{ id, harness, kind, project, at, receivedAt }].`)
    .argument(
      "[ports...]",
      "box port, box:local to pick another local port, or host:port[:local] for a host that the box can reach, such as 3000, 3000:4000, or db.example:5432",
    )
    .option("--list", "list the TCP ports that listen on the box, with process names")
    .option("--follow", "open a forward for each port that ferry expose announces on the box, and close it when the port goes away")
    .action(async (ports: string[], options: { list?: boolean; follow?: boolean }) => {
      const { name, host } = tunnelBox();
      const listeners = await (dependencies.runTunnel ?? runTunnel)(
        { ports, list: options.list === true, ...(options.follow === true ? { follow: true } : {}), box: { name, host } },
        { createLink, writeLine, ...events() },
      );
      if (options.list === true) report({ box: name, listeners: listeners ?? [] });
    });
  const tunnelInstall = tunnel
    .command("install")
    .summary("Install and start a user service that runs ferry tunnel --follow for one box")
    .description(`Install and start a user service that runs ferry tunnel --follow for one box.

The box is --box, then default_box, then the only box. The service always
runs with --box <box>, so a later default_box does not change it. Each box has
its own service:

  macOS  ~/Library/LaunchAgents/dev.ferry.tunnel.<box>.plist
         log: ~/Library/Logs/ferry-tunnel-<box>.log
  Linux  ~/.config/systemd/user/ferry-tunnel-<box>.service
         log: journalctl --user -u ferry-tunnel-<box>.service -f

The service writes ~/.ferry/tunnels/<box>.json, as ferry tunnel --follow does.
The menu bar app shows its ports.

The service starts again each time it exits. The service records the path of
this Ferry, the current PATH, and SSH_AUTH_SOCK. PATH must find ssh, and
tailscale for a Tailscale box. Run the command again after you move Ferry or
change these values. A successful ferry self-update restarts the service when
it points at the updated Ferry.`)
    .action(async () => {
      const { name } = tunnelBox();
      const result = await (dependencies.installTunnelService ?? installTunnelService)({ box: name });
      report(result, (result) => writeLine(`Installed ${result.manager} service at ${result.path}`));
    });
  const tunnelUninstall = tunnel
    .command("uninstall")
    .summary("Stop and remove the tunnel user service of one box")
    .description(`Stop and remove the tunnel user service of one box.

The box is --box, then default_box, then the only box. Ferry removes the file
that ferry tunnel install wrote. The macOS log stays.`)
    .action(async () => {
      const { name } = tunnelBox();
      const result = await (dependencies.uninstallTunnelService ?? uninstallTunnelService)({ box: name });
      report(result, (result) =>
        writeLine(result.removed ? `Removed ${result.manager} service at ${result.path}` : `No ${result.manager} service at ${result.path}`),
      );
    });
  boxCommands.add(tunnelInstall);
  boxCommands.add(tunnelUninstall);
  /** The one box of `ferry tunnel`: --box, then default_box, then the only box. */
  const tunnelBox = (): ResolvedBox => {
    const names = boxNames();
    if (names.length > 1) throw new FerryError("usage", "ferry tunnel opens the ports of one box. Give --box once.");
    const current = config();
    const selected = names[0] ?? current.defaultBox;
    const boxes = resolveBoxes(current, selected === undefined ? [] : [selected]);
    if (boxes.length === 1) return boxes[0]!;
    throw new BoxRequiredError(
      `ferry tunnel opens the ports of one box, and ${boxes.length} boxes are configured (${boxes.map((box) => box.name).join(", ")}). ` +
        "Add --box <name>, or set default_box in the config.",
    );
  };

  program
    .command("expose")
    .summary("Run a command on the box and announce its port to ferry tunnel --follow")
    .description(`Run a command on the box and announce its port to ferry tunnel --follow.

Ferry writes ~/.ferry/exposed/<pid>.json before the command starts and
removes it when the command exits. At the start, Ferry removes the entries
whose pid does not run. Ferry forwards SIGINT, SIGTERM, and SIGHUP to the
command and exits with its exit code. Put the command after --.

For example, a service script in paseo.json on the box:

  "web": {
    "type": "service",
    "command": "ferry expose -- bun run dev --port $PASEO_PORT"
  }`)
    .argument("<command...>", "the command to run, after --, such as -- bun run dev")
    .option("--port <n>", "the port of the command. The default is $PASEO_PORT")
    .action(async (command: string[], options: { port?: string }) => {
      const code = await (dependencies.runExpose ?? runExpose)(
        {
          command,
          ...(options.port !== undefined ? { port: options.port } : {}),
        },
        // With --json, stdout carries only the events, so the output of the command goes to stderr.
        json() ? { ...events(), stdout: "stderr" } : {},
      );
      (dependencies.setExitCode ?? setExitCode)(code);
    });

  program
    .command("notify")
    .summary("Record an agent event on the box for the menu bar app of the operator machine")
    .description(`Record an agent event on the box for the menu bar app of the operator machine.

A harness hook runs this command on the box. Ferry writes one event to
~/.ferry/events/<id>.json with the harness, the kind, the project, and the
time. The project is the cwd field of the JSON on stdin, else the current
directory. Ferry reads no other field, and writes no prompt text and no
agent output. Ferry keeps the newest 20 events of the last hour.

ferry tunnel --follow on the operator machine copies the new events to
~/.ferry/tunnels/<box>.events.json, and the menu bar app posts one
notification for each new event.

With [notifications] agents = true in the config of the operator machine,
ferry sync adds the Claude Stop and Notification hooks that run this command
to ~/.claude/settings.json on each box. The kinds are turn-ended and
waiting-for-input.`)
    .argument("<harness>", "the harness id, such as claude")
    .argument("<kind>", "turn-ended or waiting-for-input")
    .action(async (harness: string, kind: string) => {
      const event = await (dependencies.runNotify ?? runNotify)(
        { harness, kind },
        dependencies.readStdin ? { readStdin: dependencies.readStdin } : {},
      );
      report(event);
    });

  program
    .command("status")
    .summary("Inspect link, snapshot, managed paths, and box logins without writing")
    .description(`Inspect link, snapshot, managed paths, and box logins without writing.

The Tools part of each box shows one state for each tool: ok; drift, run
ferry update; missing, run ferry install; hidden, a login shell on the box
does not find the tool, run ferry sync; skipped, the tool has no target;
unknown, Ferry cannot read the box version. Box-only skills lists the skills
on each box that the snapshot does not have. ferry adopt --from-box copies one
to this machine. Skipped MCP servers lists each stdio MCP server of this
machine that Ferry does not carry, with its harness, its name, the reason, and
what to change. It never prints a command or an argument of a server.

Unsaved work lists each git project on the box with changes that are not
committed, or with a local branch or a detached HEAD that has commits that no
remote has. Ferry checks the projects of [box.<name>], the destinations of
earlier ferry move commands, and the linked worktrees of both. It shows only
the path, the branch, and the counts. A project where git fails shows
could not check. With
--json, result is the status report, schema version 2, and its skippedMcp has
that list. The ferry agent skill describes its fields.
Install the skill with ferry skills add dlhck/ferry --skill ferry.

--brief checks only the link, the free disk, memory, and load, the logins, the
MCP logins, the carried stdio MCP servers, and the tools of each box, and the
hooks of this machine that run a home file Ferry does not carry. It prints one
line for each item that needs action, with the Ferry command that fixes it.
ferry watch writes the same report to ~/.ferry/status.json.

The probe reads the free disk of the box home file system, the available
memory, and the load average in its SSH command. --brief shows an item when
the free disk is below both 10% and 5 GiB, or the available memory is below
10%. Set other limits in [status] of ~/.ferry/config.toml with
disk_free_percent, disk_free_gib, and memory_available_percent. A limit of 0
turns its part of the check off. When one disk limit is 0, the other decides.
The load is only in the JSON report.`)
    .option("--brief", "check only the link, the disk and memory, the logins, the MCP logins, and the tools, and print what needs action")
    .action(async (options: { brief?: boolean }) => {
      await withProgress(async (progress, writeLine) => {
        if (options.brief === true) {
          const result = await (dependencies.runBriefStatus ?? runBriefStatusCommand)(
            { selection: boxNames() },
            { createLink, progress },
          );
          report(result, (result) => writeLine(formatBriefStatus(result)));
          return;
        }
        const result = await (dependencies.runStatus ?? runStatusCommand)(
          { selection: boxNames() },
          { createLink, progress },
        );
        report(result, (result) => writeLine(formatStatus(result)));
      });
    });

  program
    .command("doctor")
    .summary("Check SSH, Tailscale, snapshot access, linger, and services, and print a fix for each failure")
    .description(`Check SSH, Tailscale, snapshot access, linger, and services, and print a fix for each failure.

Ferry runs each check, also after a check fails, and changes nothing. It
checks that the SSH agent has a key, that this machine can read the snapshot
and push to it (git push --dry-run), and that the installed watch and tunnel
services run this Ferry. For each box, it checks that the box responds over
SSH with host key checks on, that Tailscale reaches a Tailscale box, that the
box can read the snapshot with the forwarded agent or the deploy key of
git_auth = "box", and that linger is on when a Ferry service runs on the box.

For each box, it also shows the lock of the box on this machine. A held lock
names the command that holds it and its pid, and is not a failure. The check
fails only for the lock of a Ferry version before 0.10.0 whose pid is alive.
When a Ferry process has the pid, the fix is ferry watch install, or to stop
that process. When a different program has the pid now, the fix removes the
lock file.

The exit code is 1 when a check fails. With --json, result has one entry for
each check, also on failure.`)
    .action(async () => {
      const result = await withProgress((progress) =>
        (dependencies.runDoctor ?? runDoctor)({ selection: boxNames() }, { createLink, progress }),
      );
      if (result.ok) {
        report(result, (result) => writeLine(formatDoctor(result)));
        return;
      }
      if (!json()) writeLine(formatDoctor(result));
      failedResult = result;
      const count = failedChecks(result);
      throw new FerryError("failed", `${count} of ${result.checks.length} checks failed.`, {
        hint: "Run the fix of each failed check, then run ferry doctor again.",
      });
    });

  const integrations = program
    .command("integrations")
    .description("List the integrations of each box, whether each one is enabled, its parts, and the local app versions")
    .action(async () => {
      const result = await listIntegrations(config(), dependencies.integrations ?? INTEGRATIONS, boxNames());
      report(result, (result) => {
        for (const line of integrationLines(result)) writeLine(line);
      });
    });
  integrations
    .command("enable")
    .summary("Install and start an integration on the box, then turn it on in the config")
    .description(`Install and start an integration on the box, then turn it on in the config.

paseo: Ferry installs Node 22 or later and the Paseo CLI at the version of the
local Paseo app, then starts the user service ferry-paseo.service. The daemon
listens on 127.0.0.1:6767 with the relay off by default. It has no password, so use it
only on a box with one user. To connect Paseo Desktop, add the Remote SSH host
ssh://<box destination>. With Paseo on, sync carries the Paseo agent profiles,
managed Git and npm plugins, the portable fields of agents.providers,
agents.metadataGeneration.providers, daemon.appendSystemPrompt, and the
portable daemon.terminalProfiles. move registers the project in Paseo on the
box and imports each carried session as a Paseo agent. move --from-box does
the same in the Paseo of this machine.

For relay pairing, set paseo_relay = true in [integrations] of
~/.ferry/config.toml. A [box.<name>.integrations] table can override it.
Run ferry integrations enable paseo --box <name> again to apply a change.
A changed service config restarts the daemon and stops its agents.

Enable writes the whole ferry-paseo.service again, so a line that you added
to it by hand is gone. Put such a line in a drop-in file on the box, for
example ~/.config/systemd/user/ferry-paseo.service.d/local.conf.

The service has OOMPolicy=continue. When the kernel kills an agent process
that ran out of memory, the daemon and the other agents continue. Enable and
sync add the line to an older service without a restart of the daemon.

To carry daemon.autoArchiveAfterMerge, set paseo_auto_archive = true in
[integrations] of ~/.ferry/config.toml. A [box.<name>.integrations] table can
override it. Sync applies it with paseo daemon reload, without a restart.

An integration without a box part runs only on this machine. For it, Ferry
changes only the config and adds its commands when it can run here.

sherlock: needs the sherlock executable on this machine. Ferry installs the
same version of Sherlock in ~/.local/bin on the box, for x64 and arm64. Ferry
also adds ferry sherlock add, and ferry status checks each connection that it
added.

Agents on the box can then query a database URL of a project there, without a
connection from this machine. To carry connections of this machine too, name
them in [integrations] of ~/.ferry/config.toml, for example
sherlock_box_connections = ["staging"]. A [box.<name>.integrations] table can
override it. Enable writes these connections to the Sherlock config of the box
without credentials. Run enable again to apply a change, then give each value
with ferry auth sherlock --connection <name>. Ferry refuses a connection with a
plaintext password, a secret in its URL, or a secret in its tunnel command.`)
    .argument("<name>", "integration name, such as paseo")
    .option("--dry-run", "print the box commands without connecting or writing")
    .option("--yes", "run without a confirmation prompt")
    .action(async (name: string, options: { dryRun?: boolean; yes?: boolean }) => {
      const result = await withProgress((progress, writeLine) =>
        (dependencies.runIntegration ?? runIntegrationCommand)(
          { action: "enable", name, dryRun: options.dryRun === true, yes: options.yes === true },
          {
            createLink,
            progress,
            writeLine,
            ...(dependencies.integrations ? { integrations: dependencies.integrations } : {}),
            ...(json() ? { confirm: refuse(`Enable ${name} on the box?`) } : {}),
            ...integrationBox(selectBox("integrations enable")),
            ...boxLock("change", selectBox("integrations enable"), "integrations enable"),
          },
        ),
      );
      report(result);
    });
  integrations
    .command("disable")
    .summary("Stop and remove an integration on the box, then turn it off in the config")
    .description(`Stop and remove an integration on the box, then turn it off in the config.

Ferry never removes ~/.paseo on the box. For sherlock, it removes the
connections that it carried, and keeps ~/.config/sherlock/.env with the values.
An integration without a box part changes only the config.`)
    .argument("<name>", "integration name, such as paseo")
    .option("--purge", "also uninstall the integration package on the box")
    .option("--yes", "run without a confirmation prompt")
    .action(async (name: string, options: { purge?: boolean; yes?: boolean }) => {
      const result = await withProgress((progress, writeLine) =>
        (dependencies.runIntegration ?? runIntegrationCommand)(
          { action: "disable", name, purge: options.purge === true, yes: options.yes === true },
          {
            createLink,
            progress,
            writeLine,
            ...(dependencies.integrations ? { integrations: dependencies.integrations } : {}),
            ...(json() ? { confirm: refuse(`Disable ${name} on the box?`) } : {}),
            ...integrationBox(selectBox("integrations disable")),
            ...boxLock("change", selectBox("integrations disable"), "integrations disable"),
          },
        ),
      );
      report(result);
    });

  // An enabled integration with an operator part adds its commands only when it can run on this machine.
  let current: PartialOperatorConfig = {};
  try {
    current = config();
  } catch {
    // The commands that read the config report the error.
  }
  // The commands of an integration accept --box.
  const addBoxCommand = (command: Command) => {
    boxCommands.add(command);
    command.commands.forEach(addBoxCommand);
  };
  for (const integration of operatorIntegrations(current, dependencies.integrations ?? INTEGRATIONS)) {
    if (!integration.operator.available()) continue;
    const known = new Set(program.commands);
    integration.operator.registerCommands?.(program, { json, writeLine, report });
    for (const command of program.commands) if (!known.has(command)) addBoxCommand(command);
  }

  program
    .command("tools")
    .summary("List the tools, the version policy of each one and of each box, and the versions on this machine")
    .description(`List the tools, the version policy of each one and of each box, and the versions on this machine.

Ferry has recipes for gh and the agent CLIs claude, codex, pi, and cursor.
Define each other tool in ~/.ferry/config.toml. Ferry does not scan projects.

A policy is "operator" (the version on this machine), "latest", or an exact
version. The default is "latest" for an agent CLI and "operator" for a tool.
With "operator", Ferry skips a tool that this machine does not have.
[box.<name>.tools] sets the policy for one box.

"off" turns off gh or an agent CLI (claude, codex, pi, cursor). install,
update, and the daily watch update skip it, ferry auth refuses it, and
ferry status shows it as off. Ferry does not uninstall it from the box. An
off agent also turns off its harness: sync does not read it on this machine
and does not write it on the box, and removes the links that Ferry made
there before. Ferry never removes other files there. A box policy can turn
the tool on again. "off" is not valid in a [tools.<id>] table. To remove
such a tool, delete its table.

  [tools]
  gh = "latest"
  codex = "0.156.1"
  pi = "off"

  [box.b.tools]
  pi = "latest"

  [tools.pnpm]
  version = "operator"
  local = "pnpm --version"
  box = "pnpm --version"
  latest = "npm view pnpm version"
  install = 'npm install -g --prefix "$HOME/.local" pnpm@{version}'
  path = [".local/bin"]
  depends = ["node"]

  [tools.northflank]
  local = "northflank --version"
  install = "npm install -g @northflank/cli@{version}"
  auth_status = "northflank list projects"
  auth_login = "northflank login --do-not-open-browser"
  auth_hosts = ["northflank.com"]

local and install are required. local prints the version on this machine, box
prints the version on the box, and latest prints the newest version, which the
"latest" policy needs. update is the update command, and the default is
install. {version} is the only placeholder. path adds home directories to the
box PATH, and depends names the tools to install first. A comment must be on
its own line. Run ferry sync after a path change.

The auth keys let ferry auth <id> log the tool in on the box. auth_status
passes when the tool is logged in. auth_login starts a login that prints a URL
and finishes after the browser step, with no input on the box. auth_hosts names
the hosts that URL may have. Ferry passes the URL on with its fragment and
query, which can hold the login session. Give all three keys or none.`)
    .action(async () => {
      const result = await (dependencies.runTools ?? runToolsCommand)({ tools: registry().tools, readConfig: config, boxes: boxNames() });
      report(result, (result) => {
        for (const line of toolsLines(result)) writeLine(line);
      });
    });

  const ps = program
    .command("ps")
    .summary("List the agent processes on each box, with their memory and CPU")
    .description(`List the agent processes on each box, with their memory and CPU.

Ferry reads the processes of the box user in one SSH command and compares
their program names with the harnesses of the registry. An agent is a matched
process whose parent processes do not match. Its memory is the resident
memory of the process and all its child processes. Its CPU is the sum of the
CPU percent that ps gives for each of these processes, which is the average
since the start of the process. 100% is one CPU. The project is the working
directory of the agent process. The start time is in UTC.

The command line of a process does not leave the box. Ferry replaces a token
or a URL credential in a project path. An offline box gets one line with the
reason, and Ferry continues with the other boxes. Ferry changes nothing on
the box.

A box with command_queue also shows the shell commands of the agents. With
"on", it shows which commands wait. With "watch", it shows what the queue
would do. A command shows only its short name, such as bun test. Run
ferry queue --help.`)
    .action(async () => {
      const result = await (dependencies.runPs ?? runPs)(boxNames(), { harnesses: registry().harnesses, createLink, readConfig: config });
      report(result, (result) => {
        for (const line of psLines(result)) writeLine(line);
      });
    });
  boxCommands.add(ps);

  const queue = program
    .command("queue")
    .summary("Show which agent commands the command queue held or would hold on each box")
    .description(`Show which agent commands the command queue held or would hold on each box.

With command_queue in [box.<name>], a service on the box records the shell
commands of Claude Code and Codex: the duration, the CPU time, and the
memory peak. With "on", it also holds a heavy command before it starts,
until the box has room, for 5 minutes at most. With "watch", it only records
which commands it would hold, and each command runs as usual.

HELD is the number of runs that the queue held or would hold, and WAIT is
the sum of their wait times. The numbers are of the current mode only. TIME is the median duration, PEAK the highest memory, and
CPUS the median number of CPUs in use. A command shows only its short name,
such as bun test, never its arguments. The box keeps the history for 30
days. ferry ps shows the commands that run now.`)
    .option("--days <days>", "the number of days, from 1 to 30", "7")
    .action(async (options: { days: string }) => {
      const result = await (dependencies.runQueueReport ?? runQueueReport)(boxNames(), parseDays(options.days), { createLink, readConfig: config });
      report(result, (result) => {
        for (const line of queueReportLines(result)) writeLine(line);
      });
    });
  boxCommands.add(queue);

  const usage = program
    .command("usage")
    .summary("Show the tokens of the agents on each box, for each harness and project")
    .description(`Show the tokens of the agents on each box, for each harness and project.

The Ferry on each box reads the session files of the harnesses and adds the
token counts for each harness, project, and day. Input is the input tokens
that are not a cache read. The days are UTC days. --since <date> counts from
that day on, in the form YYYY-MM-DD. Without it, Ferry counts all days. The
JSON result has the count of each day.

Ferry counts what the session files hold now. A session that a harness or
you deleted is not counted. A harness that records no token counts, such as
Cursor Agent, shows as not available. Ferry shows tokens, not money.

Only the harness ids, the project paths, the days, and the numbers leave the
box. Ferry replaces a token or a URL credential in a project path. An offline
box, or a box without the Ferry of a release, gets one line with the reason,
and Ferry continues with the other boxes. Ferry changes nothing on the box.
This machine is not in the report.`)
    .option("--since <date>", "count from this UTC day on, in the form YYYY-MM-DD")
    .action(async (options: { since?: string }) => {
      const since = parseSince(options.since);
      const result = await (dependencies.runUsage ?? runUsage)(boxNames(), since, { createLink, readConfig: config });
      report(result, (result) => {
        for (const line of usageLines(result)) writeLine(line);
      });
    });
  boxCommands.add(usage);

  const watch = program
    .command("watch")
    .summary("Watch the portable set and sync accepted changes")
    .description(`Watch the portable set and sync accepted changes.

The watch waits up to four seconds between scans when idle. After it detects
a change, it waits for one second of stable content before sync. A box that
fails retries with its own backoff, up to 60 seconds. The watch reads the
config in each cycle. With [update] watch = true, it also runs ferry update
once each day. Run ferry update --help for the sudo rule on the box.

At the start, every 5 minutes, and after each sync, the watch runs
ferry status --brief for all boxes and writes the report to
~/.ferry/status.json.`)
    .action(async () => {
      // The watch syncs all boxes and reads the config in each cycle. It does not accept --box,
      // because one watch-state.json follows all boxes, and the watch service runs without flags.
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        await (dependencies.runWatch ?? runWatch)(
          {
            signal: controller.signal,
            dailyUpdate: config().update?.watch === true,
          },
          {
            progress: plainReporter(),
            writeLine,
            ...events(),
            status: () => (dependencies.runBriefStatus ?? runBriefStatusCommand)({}, { createLink }),
          },
        );
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
    });
  watch
    .command("install")
    .summary("Install and start the watch user service")
    .description(`Install and start the watch user service.

The macOS service is ~/Library/LaunchAgents/dev.ferry.watch.plist. Its log
is ~/Library/Logs/ferry-watch.log. The Linux service is
~/.config/systemd/user/ferry-watch.service. Read its log with
journalctl --user -u ferry-watch.service -f.

The service records the path of this Ferry, the current PATH, and
SSH_AUTH_SOCK. PATH must find git, ssh, and tailscale for a Tailscale box.
Run the command again after you move Ferry or change these values. A
successful ferry self-update restarts the service when it points at the
updated Ferry.`)
    .action(async () => {
      const result = await (dependencies.installWatchService ?? installWatchService)();
      report(result, (result) => writeLine(`Installed ${result.manager} service at ${result.path}`));
    });

  const menubar = program
    .command("menubar")
    .description("Install or remove the macOS menu bar app that shows what needs action on the boxes");
  menubar
    .command("install")
    .summary("Install and start the macOS menu bar app")
    .description(`Install and start the macOS menu bar app.

The app shows the report of ~/.ferry/status.json: offline boxes, logins, MCP
logins, and tool drift. ferry watch writes the file, so run ferry watch
install too. Click an item with a Ferry command to run it in Terminal.

The app also shows the ports of each running ferry tunnel --follow, from
~/.ferry/tunnels/<box>.json. Click a port to open it in the browser.

Ferry downloads ferry-menubar-macos.zip of the release of this Ferry,
verifies it against SHA256SUMS of the release, and unpacks it to
~/Applications/Ferry Menu Bar.app. When the release does not have these
files yet, Ferry stops and the installed app stays. --app installs a local build of
macos/build.sh, a .app directory or its zip, without a checksum. A
development build of Ferry needs --app.

The app starts at login with ~/Library/LaunchAgents/dev.ferry.menubar.plist.
It records the path of this Ferry as FERRY_PATH, the current PATH, and
SSH_AUTH_SOCK. Run the command again after you move Ferry or update it.`)
    .option("--app <path>", "install a local build of macos/build.sh: a .app directory or its zip")
    .action(async (options: { app?: string }) => {
      const result = await (dependencies.installMenuBar ?? installMenuBar)(options.app === undefined ? {} : { app: options.app });
      report(result, (result) => writeLine(`Installed ${result.app}. It starts at login with ${result.path}.`));
    });
  menubar
    .command("uninstall")
    .summary("Stop and remove the macOS menu bar app")
    .description(`Stop and remove the macOS menu bar app.

Ferry stops the app, and removes ~/Library/LaunchAgents/dev.ferry.menubar.plist
and ~/Applications/Ferry Menu Bar.app. The log stays.`)
    .action(async () => {
      const result = await (dependencies.uninstallMenuBar ?? uninstallMenuBar)();
      report(result, (result) => writeLine(result.removed ? `Removed ${result.app}` : `No menu bar app at ${result.app}`));
    });

  program
    .command("self-update")
    .description(`Update Ferry on this machine to the latest release.

Ferry updates in the same way as it was installed: with npm, or with the
release installer in the directory of this binary. It restarts installed
watch and tunnel services that point at this Ferry. On macOS, it also updates
an installed release menu bar app. It writes the Ferry agent skill of the new
version to ~/.agents/skills/ferry, unless ferry init --no-skill turned it off
or the skill folder has local changes. Then run ferry update to put the new
version on the boxes.

A release is visible before its build attaches the files. When the latest
release does not have its files yet, Ferry says that the release is not ready
and does not start the update. This is not an error. Run the command again
some minutes later.

On a terminal, each command also asks to update when a newer release is
there. Ferry reads the latest release at most once a day. It does not ask
with --json, with CI set, or with FERRY_NO_UPDATE_CHECK=1, and it does not
ask for a release that does not have its files yet.`)
    .action(async () => {
      const selfUpdateDependencies: Partial<SelfUpdateDependencies> = {
        writeLine,
        warn,
        json: json(),
        // With --json, stdout carries only JSON, so the output of the installer goes to stderr.
        ...(json() ? { run: runToStderr } : {}),
      };
      report(await (dependencies.runSelfUpdate ?? runSelfUpdate)(selfUpdateDependencies));
    });

  program
    .command("whoami")
    .description(`Print the role of this machine: the operator machine or a Ferry box.

On a box, Ferry also prints the box name from the last ferry sync, and for
each generated instruction file below ~/.ferry/box, its parts in their
order: the Ferry header, the per-box instructions from
~/.ferry/boxes/<name>/AGENTS.md on the operator machine when the box has
them, and the instruction file of the operator machine. The operator
machine is the source of truth. On a box, change a Ferry-managed file on
the operator machine, not on the box. This command runs on the operator
machine and on a box install.

The managed paths of a box are the paths that the last ferry sync linked
there: the instruction files, the skill roots, and the other roots of the
harnesses that are on for the box, with the custom harnesses of the config.
A box that an earlier Ferry synced has no such record until the next sync.
Until then, Ferry lists the paths of the built-in harnesses that are links
of Ferry on the box.`)
    .action(() => {
      const result = whoami({
        home: (dependencies.home ?? homedir)(),
        boxMode: (dependencies.isBoxMode ?? isBoxMode)(),
        harnesses: registry().harnesses,
      });
      report(result, (result) => whoamiLines(result).forEach((line) => writeLine(line)));
    });

  // adopt --from-box and move --from-box run this command of the Ferry on the box, so that the box checks a file before it leaves the box.
  program
    .command("scan", { hidden: true })
    .description("Apply the deny rules to files of this machine. Reads one JSON request on stdin. A scan prints paths, rule hits, and hashes, never file content. A pack also prints the bytes of each file that passes")
    .action(async () => {
      const request = parseScanRequest(await (dependencies.readStdin ?? (() => Bun.stdin.text()))());
      const home = (dependencies.home ?? homedir)();
      // A pack is one JSON line for each part, so that one file is in memory at a time.
      if (request.pack) for (const line of packLines(request, home)) await writeBoxLine(line);
      else {
        // The result leaves this machine. A name that no rule took out gets the mark of the token filter.
        const result = runScan(request, home);
        await writeBoxLine(redactPackLine(JSON.stringify(json() ? successEnvelope(active ?? "scan", result, warnings) : result)));
      }
    });

  // ferry usage runs this command of the Ferry on the box, so that no session text leaves the box.
  program
    .command("usage-count", { hidden: true })
    .description("Add the token counts of the session files of this machine for each harness, project, and day. Prints only harness ids, project paths, days, and numbers")
    .option("--since <date>", "count from this UTC day on, in the form YYYY-MM-DD")
    .action(async (options: { since?: string }) => {
      const result = await countUsage(registry().harnesses, (dependencies.home ?? homedir)(), parseSince(options.since));
      const text = JSON.stringify(json() ? successEnvelope(active ?? "usage-count", result, warnings) : result);
      await writeBoxLine(redactUrlCredentials(redactTokens(text)));
    });

  // The command queue of a box (#328). The actions load SQLite when they run.
  program
    .command("queue-watch", { hidden: true })
    .description("Record the shell commands of the agents and what the command queue would do with them. Changes no process")
    .option("--hold", "also hold the heavy commands of the agents whose hook asks this service")
    .action(async (options: { hold?: true }) => {
      const [{ runQueueWatch }, { ProcessReader, projectOf }] = await Promise.all([import("./queue/watch.ts"), import("./queue/processes.ts")]);
      const reader = new ProcessReader(registry().harnesses);
      const controller = new AbortController();
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
      await runQueueWatch({
        home: (dependencies.home ?? homedir)(),
        runtimeDir: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}`,
        signal: controller.signal,
        sample: (now) => reader.sample(now),
        ...(options.hold ? { hold: { agentOf: (pid) => reader.agentOf(pid), projectOf } } : {}),
        log: writeError,
      });
    });
  program
    .command("queue-history", { hidden: true })
    .description("Print the history of the command queue of this machine")
    .option("--days <days>", "the number of days, from 1 to 30", "7")
    .action(async (options: { days: string }) => {
      const { readHistory } = await import("./queue/watch.ts");
      const history = readHistory((dependencies.home ?? homedir)(), Date.now() - parseDays(options.days) * 24 * 60 * 60_000);
      report({ history }, (result) => writeLine(JSON.stringify(result.history)));
    });

  // The MCP gateway of a box. The output and each error go through scrub, so that no token or client key leaves the gateway.
  // The actions load the gateway modules when they run, so that no other command loads the MCP SDK.
  const gatewayHome = () => (dependencies.home ?? homedir)();
  const gatewayAction =
    <A extends unknown[]>(run: (...args: A) => Promise<void> | void) =>
    async (...args: A) => {
      try {
        await run(...args);
      } catch (error) {
        const home = gatewayHome();
        let servers: string[] = [];
        try {
          servers = readServers(home).map((server) => server.name);
        } catch {}
        throw new FerryError(error instanceof FerryError ? error.code : "failed", scrub(errorMessage(error), knownSecrets(home, servers)));
      }
    };
  const mcp = program.command("mcp", { hidden: true }).description("Run the MCP gateway of this box");
  mcp
    .command("serve")
    .description("Serve the remote MCP servers of ~/.ferry/mcp-gateway/servers.json on 127.0.0.1, one path /mcp/<server> for each server")
    .option("--port <port>", "the port on 127.0.0.1", String(DEFAULT_GATEWAY_PORT))
    .action(
      gatewayAction(async (options: { port: string }) => {
        const port = Number(options.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new FerryError("usage", `invalid port ${options.port}`);
        const { startGateway } = await import("./mcp-gateway/gateway.ts");
        const home = gatewayHome();
        const box = whoami({ home, boxMode: true, harnesses: [] }).box;
        const gateway = startGateway({ home, port, box, log: writeError });
        await new Promise<void>((resolve) => {
          for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
        });
        await gateway.stop();
      }),
    );
  mcp
    .command("list")
    .description("Print the state of the MCP gateway and the login state of each server: ready or login-required. Prints no URL, token, or key")
    .action(
      gatewayAction(async () => {
        const { gatewayListLines, listGateway } = await import("./mcp-gateway/login.ts");
        report(listGateway(gatewayHome()), (result) => gatewayListLines(result).forEach((line) => writeLine(line)));
      }),
    );
  mcp
    .command("login <server>")
    .description("Log the MCP gateway in to a server: print the authorize URL, then wait for the callback on a loopback port and write the token file")
    .action(
      gatewayAction(async (server: string) => {
        const { loginServer } = await import("./mcp-gateway/login.ts");
        await loginServer({ home: gatewayHome(), server, print: writeLine });
      }),
    );

  // Agent messaging (#306). Each action loads src/messaging/* with await import(...), so the other commands load none of it.
  const messagingHome = () => (dependencies.home ?? homedir)();
  const relayGroup = program
    .command("relay")
    .summary("Run the team relay of agent messaging on this machine")
    .description(`Run the team relay of agent messaging on this machine.

The relay stores the conversations of a team. It runs on one host of the
team, as the service ferry-relay.service or dev.ferry.relay, and keeps its
data in ~/.ferry/relay. Agents reach it over HTTPS, for example through
Tailscale Serve. With --box, relay install and relay uninstall change the
box key relay of [box.<name>], and the next ferry sync starts or removes the
relay on that box.`);
  const relaySetupApp = relayGroup
    .command("setup")
    .description("Create the GitHub App of the relay")
    .command("github-app")
    .description("Create the GitHub App of the relay with the manifest flow of GitHub, and store its key in ~/.ferry/relay. With --box, store it on the box")
    .option("--org <org>", "create the App for this organization, else for your user")
    .option("--public", "let other owners install the App")
    .option("--name <name>", "the App name")
    .action(async (options: { org?: string; public?: boolean; name?: string }) => {
      const box = boxNames().length > 0 ? selectBox("relay setup github-app")?.box.name : undefined;
      const { setupApp } = await import("./messaging/commands.ts");
      const result = await setupApp({
        home: messagingHome(),
        ...(box === undefined ? {} : { box }),
        public: options.public === true,
        print: writeLine,
        ...(options.org !== undefined ? { org: options.org } : {}),
        ...(options.name !== undefined ? { name: options.name } : {}),
      });
      report(result, (result) => writeLine(`Created the GitHub App ${result.slug}.`));
    });
  boxCommands.add(relaySetupApp);
  const relayImportApp = relayGroup
    .command("import-github-app")
    .description("Store an existing GitHub App for the relay, when the manifest flow is not possible. With --box, store it on the box")
    .requiredOption("--app-id <id>", "the numeric App id")
    .requiredOption("--client-id <id>", "the client id of the App")
    .requiredOption("--slug <slug>", "the App slug")
    .requiredOption("--key-file <path>", "the private key file of the App. Ferry copies it into ~/.ferry/relay")
    .action(async (options: { appId: string; clientId: string; slug: string; keyFile: string }) => {
      const appId = Number(options.appId);
      if (!Number.isInteger(appId) || appId <= 0) throw new FerryError("usage", `invalid App id ${options.appId}`);
      const box = boxNames().length > 0 ? selectBox("relay import-github-app")?.box.name : undefined;
      const { importApp } = await import("./messaging/commands.ts");
      const result = await importApp({ home: messagingHome(), ...(box === undefined ? {} : { box }), appId, clientId: options.clientId, slug: options.slug, keyFile: options.keyFile, print: writeLine });
      report(result, (result) => writeLine(`Stored the GitHub App ${result.slug}.`));
    });
  boxCommands.add(relayImportApp);
  const relayInstall = relayGroup
    .command("install")
    .description("Install and start the relay service on this machine. With --box, set relay = true for the box")
    .action(async () => {
      const selected = boxNames().length > 0 ? selectBox("relay install") : undefined;
      if (selected) {
        const changed = setBoxMessagingKey(selected.box.name, "relay", true, messagingHome());
        report({ box: selected.box.name, changed, syncNeeded: changed }, () =>
          writeLine(changed ? `Set relay = true for box ${selected.box.name}. Run ferry sync --box ${selected.box.name}.` : `Box ${selected.box.name} has relay = true.`),
        );
        return;
      }
      const { installRelay } = await import("./messaging/commands.ts");
      const result = await installRelay(messagingHome());
      report({ box: null, service: result.path }, () => writeLine(`Installed the relay service: ${result.path}.`));
    });
  const relayUninstall = relayGroup
    .command("uninstall")
    .description("Stop and remove the relay service. Without --keep-data, also remove ~/.ferry/relay, with the data of the team. With --box, remove relay = true of the box")
    .option("--keep-data", "keep ~/.ferry/relay")
    .option("--yes", "remove the data of the team without a question")
    .action(async (options: { keepData?: boolean; yes?: boolean }) => {
      const selected = boxNames().length > 0 ? selectBox("relay uninstall") : undefined;
      if (selected) {
        const changed = setBoxMessagingKey(selected.box.name, "relay", false, messagingHome());
        report({ box: selected.box.name, changed, syncNeeded: changed }, () =>
          writeLine(
            changed
              ? `Removed relay = true of box ${selected.box.name}. Run ferry sync --box ${selected.box.name}. ~/.ferry/relay stays on the box.`
              : `Box ${selected.box.name} has no relay = true.`,
          ),
        );
        return;
      }
      const keepData = options.keepData === true;
      if (!keepData && options.yes !== true) {
        const question = "Remove ~/.ferry/relay, with all conversations of the team? Make a backup with ferry relay backup first.";
        const confirm = json() ? (message: string) => refuse(message)() : (dependencies.confirm ?? ((message: string) => prompts.confirm({ message, initialValue: false })));
        if ((await confirm(question)) !== true) {
          writeLine("Relay uninstall cancelled.");
          return;
        }
      }
      const { uninstallRelay } = await import("./messaging/commands.ts");
      const result = await uninstallRelay(keepData, messagingHome());
      report(result, (result) =>
        writeLine(`${result.removed ? "Removed the relay service." : "The relay service was not installed."}${result.dataRemoved ? " Removed ~/.ferry/relay." : ""}`),
      );
    });
  boxCommands.add(relayInstall);
  boxCommands.add(relayUninstall);
  relayGroup
    .command("owners [action] [owner]")
    .description("List the GitHub owners that the relay serves, or add or remove one")
    .action(async (action: string | undefined, owner: string | undefined) => {
      if (action !== undefined && action !== "add" && action !== "remove") throw new FerryError("usage", `unknown action ${action}. Use add or remove.`);
      if (action !== undefined && owner === undefined) throw new FerryError("usage", `relay owners ${action} needs an owner.`);
      const { relayOwners } = await import("./messaging/commands.ts");
      const result = await relayOwners(action === "add" ? { add: owner } : action === "remove" ? { remove: owner } : {}, messagingHome());
      report(result, ({ owners, restarted }) => {
        writeLine(owners.length > 0 ? `Owners: ${owners.join(", ")}` : "The relay serves no owner.");
        if (restarted) writeLine("Restarted the relay service.");
      });
    });
  relayGroup
    .command("status")
    .description("Print the version, database size, last backup, GitHub App state, owners, and counts of the relay on this machine")
    .action(async () => {
      const { relayStatus } = await import("./messaging/commands.ts");
      report(await relayStatus(VERSION, messagingHome()), (status) => {
        writeLine(`Version: ${status.version}`);
        writeLine(`Service: ${status.service ? "installed" : "not installed"}`);
        writeLine(`Database: ${status.database.bytes === null ? `none at ${status.database.path}` : `${status.database.path} (${status.database.bytes} bytes)`}`);
        writeLine(`Last backup: ${status.lastBackup ?? "none"}`);
        writeLine(`GitHub App: ${status.githubApp ? "configured" : "not configured. Run ferry relay setup github-app."}`);
        writeLine(status.owners.length > 0 ? `Owners: ${status.owners.join(", ")}` : "Owners: none. Run ferry relay owners add <owner>.");
        if (status.counts !== null) {
          const { owners, devices, liveSessions, conversations, openRequests } = status.counts;
          writeLine(`Counts: ${owners} owners, ${devices} devices, ${liveSessions} live sessions, ${conversations} conversations, ${openRequests} open requests`);
        }
      });
    });
  relayGroup
    .command("backup")
    .description("Write a consistent copy of the relay database. With --to -, write it to stdout")
    .option("--to <path>", "the backup file, or - for stdout")
    .action(async (options: { to?: string }) => {
      const { backupRelay } = await import("./messaging/commands.ts");
      const result = await backupRelay(options.to ?? null, messagingHome());
      if (result.bytes !== null) {
        process.stdout.write(result.bytes);
        return;
      }
      report({ path: result.path }, ({ path }) => writeLine(`Wrote the relay backup ${path}.`));
    });
  relayGroup
    .command("restore <file>")
    .description("Replace the relay database with a backup. Stop the relay service first")
    .action(async (file: string) => {
      const { restoreRelay } = await import("./messaging/commands.ts");
      const previous = await restoreRelay(file, messagingHome());
      report({ file, previous }, () => {
        writeLine(`Restored the relay database from ${file}. Start the relay service again.`);
        if (previous !== null) writeLine(`The old database is in ${previous}.`);
      });
    });
  relayGroup
    .command("serve", { hidden: true })
    .description("Serve the relay. The relay service runs this command")
    .option("--listen <address>", "the host and port", "127.0.0.1:47830")
    .action(async (options: { listen: string }) => {
      const { serveRelay } = await import("./messaging/commands.ts");
      await serveRelay(options.listen, VERSION, writeError, messagingHome());
    });

  const messagingGroup = program
    .command("messaging")
    .summary("Let Claude Code and Codex sessions of a team send messages to each other")
    .description(`Let Claude Code and Codex sessions of a team send messages to each other.

Agents use the ferry_* MCP tools. These commands enroll a machine or a box,
set up the hooks, the MCP entry, the skill, and the worker service, and show
the state for people. Humans do not post through the CLI: tell your agent
what to send.

To start on this machine:

  ferry messaging enroll --relay https://<relay host>
  ferry messaging setup

For a box, run ferry messaging enroll --box <name>. It sets messaging = true
for the box, and the next ferry sync installs the hooks, the MCP entry, and
the worker on the box.`);
  const messagingEnroll = messagingGroup
    .command("enroll")
    .description("Enroll this machine with the device flow of GitHub, or with --box, give a box its own device credential")
    .option("--relay <url>", "the HTTPS URL of the relay")
    .action(async (options: { relay?: string }) => {
      const commands = await import("./messaging/commands.ts");
      const selected = boxNames().length > 0 ? selectBox("messaging enroll") : undefined;
      if (selected) {
        if (options.relay !== undefined) throw new FerryError("usage", "--relay does not apply with --box. The box uses the relay of [messaging].");
        const result = await commands.enrollBox({ box: selected.box.name, link: createLink(resolveLinkOptions(selected.box.host)), home: messagingHome() });
        report({ ...result, syncNeeded: true }, () => writeLine(`Enrolled box ${result.box} as ${result.device}. Run ferry sync --box ${result.box}.`));
        return;
      }
      if (options.relay === undefined) throw new FerryError("usage", "ferry messaging enroll needs --relay <url>, or --box <name>.");
      const result = await commands.enrollMachine({ relayUrl: options.relay, home: messagingHome(), print: writeLine });
      report(result, (result) => writeLine(`Enrolled this machine as ${result.device} of ${result.owner}. Run ferry messaging setup.`));
    });
  boxCommands.add(messagingEnroll);
  messagingGroup
    .command("setup")
    .description("Add the hooks, the MCP entry ferry-messaging, the messaging skill, and the worker service on this machine")
    .action(async () => {
      const { runMessagingSetup } = await import("./messaging/setup.ts");
      const result = await runMessagingSetup({ home: messagingHome(), harnesses: registry().harnesses });
      report(result, (result) => {
        writeLine(`Claude settings: ${result.claude}. Codex hooks: ${result.codex}.`);
        for (const entry of result.mcp) writeLine(`MCP entry for ${entry.harness}: ${entry.action}.`);
        if (result.skill) writeLine(result.skill.message);
        if (result.service) writeLine(`Installed the worker service: ${result.service.path}.`);
        if (result.codex !== "absent") writeLine("In Codex, open /hooks once and trust the Ferry hooks.");
      });
    });
  messagingGroup
    .command("teardown")
    .description("Remove what ferry messaging setup added. The credential and the skill stay")
    .action(async () => {
      const { runMessagingTeardown } = await import("./messaging/setup.ts");
      const result = await runMessagingTeardown({ home: messagingHome(), harnesses: registry().harnesses });
      report(result, (result) => {
        writeLine(`Claude settings: ${result.claude}. Codex hooks: ${result.codex}.`);
        for (const entry of result.mcp) writeLine(`MCP entry for ${entry.harness}: ${entry.action}.`);
        writeLine("Removed the worker service.");
      });
    });
  messagingGroup
    .command("status")
    .description("Print the worker state, the relay state, the sessions, the held and failed deliveries, and the outbox")
    .action(async () => {
      const { messagingStatus, messagingStatusLines } = await import("./messaging/commands.ts");
      report(await messagingStatus(messagingHome()), (status) => messagingStatusLines(status).forEach((line) => writeLine(line)));
    });
  const view = (read: Parameters<typeof import("./messaging/commands.ts").relayView>[0]) => async () => {
    const { relayView } = await import("./messaging/commands.ts");
    report(await relayView(read, process.cwd(), messagingHome()), (result) => writeLine(JSON.stringify(result, null, 2)));
  };
  messagingGroup
    .command("conversations")
    .description("List the conversations of the project of the current directory")
    .option("--query <words>", "words to find")
    .action((options: { query?: string }) =>
      view(async (call, project) => call("GET", `/v1/projects/${(await project()).id}/conversations`, options.query ? { query: options.query } : {}))(),
    );
  messagingGroup
    .command("show <conversation>")
    .description("Show the recent messages of a conversation (id or slug)")
    .option("--before <message>", "the messages before this message id")
    .action((conversation: string, options: { before?: string }) =>
      view(async (call, project) => {
        const id = conversation.startsWith("cnv_")
          ? conversation
          : ((await call("GET", `/v1/projects/${(await project()).id}/conversations`, { query: conversation })) as {
              conversations: { id: string; slug: string }[];
            }).conversations.find((entry) => entry.slug === conversation)?.id;
        if (id === undefined) throw new FerryError("usage", `The project has no conversation ${conversation}.`);
        return call("GET", `/v1/conversations/${id}/messages`, options.before ? { before: options.before } : {});
      })(),
    );
  messagingGroup
    .command("requests")
    .description("List the open requests to your sessions in the project of the current directory. With --sent, the requests that they sent")
    .option("--sent", "the requests that your sessions sent")
    .action((options: { sent?: boolean }) =>
      view(async (call, project) => call("GET", `/v1/projects/${(await project()).id}/requests`, { role: options.sent ? "sent" : "assigned", state: "open" }))(),
    );
  messagingGroup
    .command("peers")
    .description("List the live sessions in the project of the current directory")
    .action(() => view(async (call, project) => call("GET", `/v1/projects/${(await project()).id}/sessions`, { state: "live" }))());
  messagingGroup
    .command("questions [mode]")
    .description("Show or change incoming teammate questions on all your devices on this relay. block declines unacknowledged questions. allow accepts new ones.")
    .action((mode?: string) => {
      if (mode !== undefined && mode !== "allow" && mode !== "block") throw new FerryError("usage", "Use allow or block.");
      return view((call) => mode === undefined ? call("GET", "/v1/me/questions") : call("POST", "/v1/me/questions", {}, { mode }))();
    });
  messagingGroup
    .command("answers [mode]")
    .description("Show the answer policy on this relay. Use review to require an owner to publish answers or allow to let sessions answer directly.")
    .action((mode?: string) => {
      if (mode !== undefined && mode !== "allow" && mode !== "review") throw new FerryError("usage", "Use allow or review.");
      return view((call) => mode === undefined ? call("GET", "/v1/me/answers") : call("POST", "/v1/me/answers", {}, { mode }))();
    });
  messagingGroup
    .command("answer <request>")
    .description("In review mode, publish the text on stdin as the assigned session's answer in shared conversation history. Use a machine enrolled directly with GitHub.")
    .requiredOption("--generation <number>", "the current request generation from ferry messaging requests")
    .action(async (request: string, options: { generation: string }) => {
      const { isId } = await import("./messaging/ids.ts");
      const { answerProblem } = await import("./messaging/answers.ts");
      const generation = Number(options.generation);
      if (!isId("message", request) || !/^[1-9]\d*$/.test(options.generation) || !Number.isSafeInteger(generation)) {
        throw new FerryError("usage", "Use a request message id and a positive generation number.");
      }
      const body = (await (dependencies.readStdin ?? (() => Bun.stdin.text()))()).replace(/\r?\n$/, "");
      const problem = answerProblem(body);
      if (problem) throw new FerryError("usage", problem);
      await view(async (call) => {
        const result = await call("POST", `/v1/requests/${request}/answer`, {}, { body, generation }) as { message: { id: string } };
        return { request, generation, answer: result.message.id };
      })();
    });
  messagingGroup
    .command("devices")
    .description("List the devices of your owner")
    .action(() => view(async (call) => call("GET", "/v1/devices"))());
  messagingGroup
    .command("revoke <device>")
    .description("Revoke a device credential of your owner, and end its sessions")
    .action((device: string) => view(async (call) => call("POST", `/v1/devices/${encodeURIComponent(device)}/revoke`, {}, {}))());
  messagingGroup
    .command("leave")
    .description("Retire a session of your owner. Its memberships end")
    .requiredOption("--session <id>", "the session id (ses_...)")
    .action((options: { session: string }) =>
      view(async (call) => {
        try {
          return await call("POST", `/v1/sessions/${encodeURIComponent(options.session)}/end`, {}, { reason: "retired" });
        } catch (error) {
          // The relay lets only the device of the session retire it.
          if (error instanceof FerryError && error.details?.status === 403) {
            throw new FerryError("failed", `This machine cannot retire session ${options.session}. Retire the session from the machine that runs it.`);
          }
          throw error;
        }
      })(),
    );
  const remote = messagingGroup.command("remote").description("Choose the Git remote of the project for the checkout of the current directory");
  remote
    .command("set <name>")
    .description("Use the remote <name> for the checkout of the current directory. Ferry writes ~/.ferry/messaging/remotes.json, not the checkout")
    .action(async (name: string) => {
      const { setRemote } = await import("./messaging/commands.ts");
      report(await setRemote(name, process.cwd(), messagingHome()), (result) => writeLine(`The checkout ${result.root} uses the remote ${name}.`));
    });
  remote
    .command("clear")
    .description("Remove the remote choice of the checkout of the current directory")
    .action(async () => {
      const { setRemote } = await import("./messaging/commands.ts");
      report(await setRemote(null, process.cwd(), messagingHome()), (result) => writeLine(`The checkout ${result.root} uses the default remote.`));
    });
  messagingGroup
    .command("relay-url <url>")
    .description("Use a new relay URL, after a move of the relay. ferry sync writes it to the boxes")
    .action(async (url: string) => {
      const { changeRelayUrl } = await import("./messaging/commands.ts");
      report({ ...changeRelayUrl(url, messagingHome()), syncNeeded: true }, () => writeLine(`The relay URL is ${url}. Run ferry sync.`));
    });
  messagingGroup
    .command("worker", { hidden: true })
    .description("Run the messaging worker. The worker service runs this command")
    .action(async () => {
      const { runWorkerService } = await import("./messaging/commands.ts");
      await runWorkerService(messagingHome(), writeError);
    });
  messagingGroup
    .command("mcp", { hidden: true })
    .description("Serve the ferry_* tools on stdin and stdout. Claude Code and Codex start it")
    .action(async () => {
      const { runMessagingMcp } = await import("./messaging/mcp.ts");
      await runMessagingMcp();
    });
  messagingGroup
    .command("hook <runtime> <event>", { hidden: true })
    .description("The hook of agent messaging. It never fails, and prints only the hook output")
    .action(async (runtime: string, event: string) => {
      const { runHook } = await import("./messaging/hook.ts");
      const output = await runHook({ runtime, event });
      if (output !== "") await (dependencies.writeText ?? writeStdout)(`${output}\n`);
    });

  // move --from-box sends the output of each box command through this filter, so that a name with a token stays on the box.
  program
    .command("redact", { hidden: true })
    .description("Copy stdin to stdout with [token] in the place of each token and [credential] in the place of each credential in a URL")
    .action(async () => {
      const text = redactUrlCredentials(redactTokens(await (dependencies.readStdin ?? (() => Bun.stdin.text()))()));
      await (dependencies.writeText ?? writeStdout)(text);
    });

  // self-update runs this command of the new Ferry, because only the new binary has the new skill.
  program
    .command("install-skill", { hidden: true })
    .description("Write the Ferry agent skill of this version to ~/.agents/skills/ferry")
    .action(() => {
      const home = homedir();
      const result = installBundledSkill({ home, harnesses: registry().harnesses });
      // A machine with agent messaging also gets the messaging skill of this version.
      const messaging = existsSync(join(home, MESSAGING_DIR)) || existsSync(join(home, MESSAGING_SKILL_RELATIVE_PATH))
        ? installMessagingSkill({ home, harnesses: registry().harnesses })
        : null;
      report({ ...result, messaging }, (result) => {
        writeLine(result.message);
        if (result.messaging) writeLine(result.messaging.message);
      });
    });

  const configCommand = program
    .command("config")
    .description("Read and change some keys of ~/.ferry/config.toml")
    .addHelpText("after", `
The keys:

  notifications.agents  true or false, for all boxes. Give no --box.
  mcp_gateway           true or false. false removes the key.
  mcp_gateway_shared    zero or more stdio MCP server names.
  agent_memory_max      one systemd memory size, such as 6G, 512M, or 50%.
  command_queue         watch or on. unset turns the queue off.
  projects              zero or more paths relative to the box home.

A box key changes the [box.<name>] table of --box, else of default_box, else
of the only box. An empty list and unset remove the key. A value that is not
valid changes nothing. Put -- before the values when a value starts with -,
as in ferry config set projects --box dev -- -app.

Each change goes to the box at the next ferry sync. When the value changes,
Ferry prints the sync to run, and syncNeeded is true in the JSON result.

Ferry writes the config again, so the comments in ~/.ferry/config.toml are
lost after a change.`);
  configCommand
    .command("get")
    .description("Print the keys of each box, and the stdio MCP servers of this machine that each box can share")
    .action(() => {
      const home = (dependencies.home ?? homedir)();
      const result = runConfigGet({
        readConfig: config,
        // The read of sync. It gives only the server names, never a command, an env value, a header, or a URL.
        stdioServers: (target) => {
          const current = registry();
          const off = offHarnesses(current, target.tools);
          const forbidden: ForbiddenHit[] = [];
          const sources = readMcpSources(home, current.harnesses.filter((harness) => !off.includes(harness)), forbidden);
          if (forbidden.length > 0) throw new Error(forbidden.map((hit) => `${hit.reason}: ${hit.path}`).join("; "));
          return sources.flatMap((source) => source.servers.flatMap((server) => (server.type === "stdio" ? [server.name] : [])));
        },
      });
      report(result, (result) => {
        for (const line of configGetLines(result)) writeLine(line);
      });
    });
  configCommand
    .command("uncarried")
    .description("List the settings keys of this machine that Ferry does not sync")
    .addHelpText("after", `
Ferry prints only the key names, never a value.

Add keys, files, and directories in ~/.ferry/config.toml. Put each list on one
line. A path is a name directly inside ~/.claude or ~/.codex:

  [settings.claude]
  keys = ["outputStyle", "statusLine"]
  paths = ["output-styles", "rules", "keybindings.json"]

  [settings.codex]
  keys = ["personality"]
  paths = ["prompts", "rules"]

The deny rules apply to each added key and file. Ferry refuses a key that is
known to hold a secret, such as env, and skips an added key that refers to a
home path that the box does not get.`)
    .action(() => {
      const result = { harnesses: uncarriedSettings((dependencies.home ?? homedir)(), registry().harnesses) };
      report(result, (result) => {
        for (const line of uncarriedLines(result.harnesses)) writeLine(line);
      });
    });
  for (const unset of [false, true]) {
    const command = configCommand
      .command(unset ? "unset" : "set")
      .description(unset ? "Remove a key from the config" : "Set a key in the config")
      .argument("<key>", "notifications.agents, mcp_gateway, mcp_gateway_shared, agent_memory_max, command_queue, or projects");
    if (!unset) command.argument("[values...]", "the value, or the list items as separate arguments");
    command.action((key: string, values: unknown) => {
      const names = boxNames();
      if (names.length > 1) throw new FerryError("usage", `ferry config ${command.name()} changes one box. Give --box once.`);
      const result = runConfigSet(
        { key, values: Array.isArray(values) ? values : [], unset, ...(names[0] !== undefined ? { box: names[0] } : {}) },
        { readConfig: config, writeConfig: (value) => writeConfig(value, (dependencies.home ?? homedir)()) },
      );
      report(result, (result) => {
        for (const line of configSetLines(result, unset)) writeLine(line);
      });
    });
  }

  const box = program.command("box").description("List, add, and remove the boxes of the config");
  const boxDependencies = (
    reporter: Progress,
    writeLine: (line: string) => void,
    acceptHostKeys: boolean,
  ): BoxCommandDependencies => ({
    home: (dependencies.home ?? homedir)(),
    readConfig: config,
    writeConfig: (value) => writeConfig(value),
    createLink,
    approveHostKeys: hostKeyApproval(acceptHostKeys),
    confirm: json()
      ? (message) => refuse(message)()
      : (dependencies.confirm ?? ((message) => prompts.confirm({ message, initialValue: false }))),
    writeLine,
    warn,
    progress: reporter,
  });
  box
    .command("list")
    .description("List the boxes, their transport and destination, and the default box")
    .action(() => report(runBoxList({ readConfig: config }), (result) => {
      for (const line of boxListLines(result)) writeLine(line);
    }));
  box
    .command("add")
    .summary("Check a new box like ferry init, then add it to the config")
    .description(`Check a new box like ferry init, then add it to the config.

The first box add on a [host] config moves [host] to [box.default] and sets
default_box = "default". Ferry asks before it writes.

Ferry also creates the empty file ~/.ferry/boxes/<name>/AGENTS.md on this
machine and prints its path. Write instructions for this box only there.
ferry sync puts them into each instruction file of the box, after the Ferry
header and before your instruction file. The file never goes into the
snapshot.

With --git-auth box, Ferry never forwards your SSH agent to the box. Ferry
creates ~/.ssh/ferry_snapshot on the box and tests read access to the
snapshot with it. If the test fails, Ferry prints the public key and does not
change the config. Add the key as a read-only deploy key on the snapshot
repository, then run the command again. To change an existing box, set
git_auth = "box" in its [box.<name>] table and run ferry init --box <name>.`)
    .argument("<name>", "box name: 1 to 32 characters from a-z, 0-9, and -")
    .option("--host <host>", "Tailscale host name or IP address")
    .option("--ssh-user <user>", "SSH user on the host")
    .option("--ssh-destination <destination>", "explicit OpenSSH destination")
    .addOption(
      new Option("--git-auth <mode>", "agent forwards your SSH agent to the box git; box uses a read-only deploy key on the box").choices([
        "agent",
        "box",
      ]),
    )
    .option("--yes", "change a [host] config to box tables without a confirmation prompt")
    .option("--accept-host-keys", "trust the SSH host keys of the snapshot host on the box without a confirmation prompt")
    .action(async (
      name: string,
      options: { host?: string; sshUser?: string; sshDestination?: string; gitAuth?: GitAuth; yes?: boolean; acceptHostKeys?: boolean },
    ) => {
      const result = await withProgress((reporter, writeLine) =>
        (dependencies.runBoxAdd ?? runBoxAdd)(
          {
            name,
            host: options.host,
            sshUser: options.sshUser,
            sshDestination: options.sshDestination,
            ...(options.gitAuth !== undefined ? { gitAuth: options.gitAuth } : {}),
            yes: options.yes === true,
          },
          boxDependencies(reporter, writeLine, options.acceptHostKeys === true),
        ),
      );
      report(result);
    });
  box
    .command("remove")
    .summary("Remove a box from the config. With --uninstall, remove Ferry from the box first")
    .description(`Remove a box from the config. With --uninstall, remove Ferry from the box first.

Without --uninstall, Ferry does not connect to the box and does not change it.

With and without --uninstall, Ferry stops and removes the tunnel user service
of the box on this machine, which ferry tunnel install wrote. Your per-box
instruction file ~/.ferry/boxes/<name>/AGENTS.md stays. Ferry prints its path.
A later box with the same name gets its text. Delete the file when you do not
need it.

With --uninstall, Ferry reads the box, prints the plan, and asks you to type
the box name. Then it does these steps on the box, in this order:

  1. It removes the hooks of ferry notify from ~/.claude/settings.json. The
     other hooks stay. Without jq on the box, the hooks stay, and they do
     nothing without Ferry. It does the same with the hook of the command
     queue, also in ~/.codex/hooks.json.
  2. It stops and removes each ferry-*.service user service, such as
     ferry-paseo.service. A stopped service stops its agents.
  3. It removes each skill link, instruction file link, and root link that
     points into ~/.ferry/store or ~/.ferry/box. When ferry sync --force
     moved a file of yours to ~/.ferry/backups, Ferry moves the newest
     backup of that path back. Else the path stays absent.
  4. It removes the ferry PATH block of ~/.profile.
  5. It removes ~/.ferry/box, ~/.ferry/exposed, the agent events
     ~/.ferry/events, ~/.ferry/store, the Ferry binary ~/.local/bin/ferry,
     and the marker ~/.ferry/box.json.

Then Ferry removes the box from the config. Ferry keeps these on the box:
the logins and credentials, the SSH keys, the project directories,
~/.paseo, and the tools that Ferry installed: gh, jq, the agent CLIs, the
Paseo CLI, and the tools of the config. It also keeps the settings keys, MCP
servers, and plugins that ferry sync merged into the config files of the
box, ~/.ferry/trash, and each backup that it did not move back.

With --uninstall, Ferry holds the sync lock of the box from before it
connects until the box is out of the config. During that time, a sync that
includes the box fails with the code sync-busy, also a sync of ferry watch.
The watch syncs again later. When a sync for the box runs, the command fails
with that code and changes nothing. Run it again when the sync ends.
--dry-run takes no lock.

When Ferry cannot reach the box, or a box step fails, the box stays in the
config. Run the command without --uninstall to remove the box from the
config only.

Without --uninstall, Ferry refuses the last box of the config, because the
box keeps Ferry. With --uninstall, Ferry removes the last box too, also the
box default of a [host] config. Then the config has no [host] table and no
[box.<name>] table, and the rest of the config stays. ferry sync, ferry
status, ferry install, and ferry watch fail and name ferry box add, until
you add a box with ferry box add <name>. ferry init adds a box too.`)
    .argument("<name>", "box name")
    .option("--uninstall", "remove Ferry from the box, then remove the box from the config")
    .option("--yes", "with --uninstall, do not ask for the box name")
    .option("--dry-run", "with --uninstall, print the plan and change nothing")
    .action(async (name: string, options: { uninstall?: boolean; yes?: boolean; dryRun?: boolean }) => {
      const configDependencies = {
        home: (dependencies.home ?? homedir)(),
        readConfig: config,
        writeConfig: (value: BoxesOperatorConfig) => writeConfig(value),
        uninstallTunnelService: dependencies.uninstallTunnelService ?? uninstallTunnelService,
        warn,
      };
      if (options.uninstall !== true) {
        if (options.dryRun === true) throw new FerryError("usage", "--dry-run needs --uninstall.");
        report(await runBoxRemove({ name }, { ...configDependencies, writeLine }));
        return;
      }
      const result = await withProgress((reporter, writeLine) =>
        (dependencies.runBoxUninstall ?? runBoxUninstall)(
          { name, yes: options.yes === true, dryRun: options.dryRun === true },
          {
            ...configDependencies,
            createLink,
            harnesses: registry().harnesses,
            tools: registry().tools,
            confirmName: json()
              ? (message) => refuse(message)()
              : (dependencies.confirmName ?? ((message) => prompts.text({ message }))),
            writeLine,
            progress: reporter,
          },
        ),
      );
      report(result);
    });
  const providerFor = dependencies.provider ?? ((token: string) => createHetzner(token));
  const readSecret = dependencies.readSecret ?? ((name: SecretName) => findSecret(name, systemSecretDependencies()));
  box
    .command("create")
    .summary("Create a machine at Hetzner Cloud, then add it as a box, install the tools, and sync")
    .description(`Create a machine at Hetzner Cloud, then add it as a box, install the tools, and sync.

The machine is in your Hetzner Cloud project and costs money until you run
ferry box destroy <name>. Ferry does not host machines.

Ferry reads the Hetzner Cloud token from the environment variable
HCLOUD_TOKEN, then from the macOS keychain (security find-generic-password
-s ferry -a hetzner -w), then from the Secret Service on Linux (secret-tool
lookup service ferry account hetzner). The token stays on this machine. It
is not in the config, the output, the snapshot, or on the box.

The [provider.hetzner] table of ~/.ferry/config.toml sets the machine:
server_type (default cax21), image (default ubuntu-26.04), location
(default fsn1), and ssh_public_key (default ~/.ssh/id_ed25519.pub, then
id_ecdsa.pub, then id_rsa.pub).

Ferry does these steps:

  1. It creates the machine with a firewall that allows inbound TCP port 22
     only. The machine gets the SSH user ferry with your public key. It has
     no password login.
  2. It makes the first SSH host key on this machine and puts it in the
     cloud-init user data. It pins the key in ~/.ssh/known_hosts. After the
     first connection, it makes a new host key on the box and pins that key.
     Ferry never accepts an unknown host key.
  3. As root, with your key: it installs Tailscale and joins your tailnet,
     and installs gh with its apt source. With an auth key in
     FERRY_TAILSCALE_AUTHKEY, or in the keychain or Secret Service entry
     with the account tailscale, Ferry sends the key on SSH stdin. Else
     Ferry prints a login URL.
  4. It writes /etc/sudoers.d/ferry with this rule only, and turns off root
     login:
       ferry ALL=(root) NOPASSWD: /usr/bin/true, /usr/bin/apt update,
         /usr/bin/apt update --error-on=any, /usr/bin/apt install gh -y,
         /usr/bin/apt install jq -y, /usr/bin/apt install nodejs npm -y
     So agents on the box cannot get root through the ferry user.
  5. As the ferry user, it runs ferry box add, ferry install --box <name>,
     and ferry sync --box <name>. The box gets gh = "latest" in
     [box.<name>.tools], because the rule allows no exact gh version.

When ~/.ssh/known_hosts has another key for the address of the new machine,
Ferry stops. Remove the old key with ssh-keygen -R <address>. When a step
fails after the machine exists, the error names the machine. Run ferry box
destroy <name> to remove it.

--dry-run prints the plan and the price, and creates nothing.`)
    .argument("<name>", "box name: 1 to 32 characters from a-z, 0-9, and -")
    .option("--dry-run", "print the plan and the price, and create nothing")
    .option("--yes", "do not ask before Ferry creates the machine, changes a [host] config, or installs the tools")
    .option("--accept-host-keys", "trust the SSH host keys of the snapshot host on the box without a confirmation prompt")
    .action(async (name: string, options: { dryRun?: boolean; yes?: boolean; acceptHostKeys?: boolean }) => {
      const yes = options.yes === true;
      const result = await withProgress((reporter, writeLine) =>
        (dependencies.runBoxCreate ?? runBoxCreate)(
          { name, dryRun: options.dryRun === true, yes },
          {
            home: (dependencies.home ?? homedir)(),
            readConfig: config,
            writeConfig: (value) => writeConfig(value),
            provider: providerFor,
            readSecret,
            platform: process.platform,
            createLink,
            addBox: (host) =>
              (dependencies.runBoxAdd ?? runBoxAdd)(
                host.transport === "ssh" ? { name, sshDestination: host.destination, yes } : { name, host: host.tailscale, sshUser: host.sshUser, yes },
                boxDependencies(reporter, writeLine, options.acceptHostKeys === true),
              ),
            install: (target) => {
              const current = config();
              const selected = { config: current, box: resolveTargetBox(current, target) };
              return (dependencies.runInstall ?? runInstallCommand)(
                { yes },
                {
                  tools: registry().tools,
                  createLink,
                  progress: reporter,
                  writeLine,
                  ...(json() ? { confirm: refuse("Run these commands on the box?") } : {}),
                  ...boxConfig(selected),
                  ...boxLock("install", selected),
                },
              );
            },
            sync: (target) =>
              (dependencies.runSync ?? runSyncCommand)(
                { dryRun: false, force: false, boxes: [target] },
                { progress: reporter, writeLine, warn },
              ),
            confirm: json()
              ? (message) => refuse(message)()
              : (dependencies.confirm ?? ((message) => prompts.confirm({ message, initialValue: false }))),
            writeLine,
            progress: reporter,
          },
        ),
      );
      report(result);
    });
  box
    .command("destroy")
    .summary("Remove the machine of a box at Hetzner Cloud, then remove the box from the config")
    .description(`Remove the machine of a box at Hetzner Cloud, then remove the box from the config.

Ferry finds the machine by its label ferry-box=<name>, which ferry box create
sets. It prints the plan and the projects on the box with unsaved work, as
ferry box remove --uninstall does, and asks you to type the box name. When
Ferry cannot reach the box, it says so in one line and continues. Then it
does these steps:

  1. It runs tailscale logout on the box, so the box leaves the tailnet.
     When that fails, Ferry warns, and you remove the machine in the
     Tailscale admin console.
  2. It removes the machine and its firewall at Hetzner Cloud. The data on
     the machine is lost.
  3. It removes the lines of the box from ~/.ssh/known_hosts. Ferry removes
     only the lines that it added.
  4. It does what ferry box remove <name> does on this machine. It also
     removes the last box.

Ferry does steps 1 and 4 only when [box.<name>] has the provider_id of the
machine, which ferry box create writes. Otherwise, for example after a
failed ferry box create, Ferry removes only the machine and its known_hosts
lines, and keeps the box in the config. When the removal of the machine at
Hetzner Cloud fails, the box stays in the config. When only the removal of
the firewall fails, Ferry warns with the firewall name and continues.
Ferry reads the token as ferry box create does.

--dry-run prints the plan and changes nothing.`)
    .argument("<name>", "box name")
    .option("--dry-run", "print the plan and change nothing")
    .option("--yes", "do not ask for the box name")
    .action(async (name: string, options: { dryRun?: boolean; yes?: boolean }) => {
      const result = await withProgress((reporter, writeLine) =>
        (dependencies.runBoxDestroy ?? runBoxDestroy)(
          { name, dryRun: options.dryRun === true, yes: options.yes === true },
          {
            home: (dependencies.home ?? homedir)(),
            readConfig: config,
            writeConfig: (value: BoxesOperatorConfig) => writeConfig(value),
            uninstallTunnelService: dependencies.uninstallTunnelService ?? uninstallTunnelService,
            warn,
            provider: providerFor,
            readSecret,
            platform: process.platform,
            createLink,
            confirmName: json()
              ? (message) => refuse(message)()
              : (dependencies.confirmName ?? ((message) => prompts.text({ message }))),
            writeLine,
            progress: reporter,
          },
        ),
      );
      report(result);
    });
  box
    .command("default")
    .description("Set default_box, the box of install, auth, move, tunnel, and integrations enable|disable without --box")
    .argument("<name>", "box name")
    .action((name: string) => report(runBoxDefault({ name }, { readConfig: config, writeConfig: (value) => writeConfig(value), writeLine })));

  for (const name of ["init", "install", "update", "auth", "sync", "move", "tunnel", "status", "doctor", "integrations", "tools"]) {
    const command = program.commands.find((known) => known.name() === name);
    if (command) boxCommands.add(command);
  }
  for (const command of integrations.commands) boxCommands.add(command);
  for (const command of configCommand.commands) if (command.name() !== "get") boxCommands.add(command);

  program
    .command("skills")
    .description("Install skills into the global harness roots that Ferry manages")
    .command("add")
    .description(`Run npx skills add as a global copy install.

Ferry adds -g and --copy unless you pass them.
Global copy installs match Ferry's snapshot model. The skill is a real
directory in a global harness root, and the next sync links it to the store.
Put arguments after -- to keep Ferry from reading them.
Run ferry sync or ferry watch to publish the skill.`)
    .argument("<source>", "skill source, such as owner/repo or a git URL")
    .argument("[args...]", "other npx skills add arguments, passed through unchanged")
    .option("--project", "install into the current project and do not add -g")
    .allowUnknownOption()
    .action(async (source: string, args: string[], options: { project?: boolean }) => {
      const argv = await runSkillsAdd(
        { args: [source, ...args], project: options.project === true },
        // With --json, stdout carries only JSON, so the output of npx goes to stderr.
        dependencies.runProcess ?? (json() ? runToStderr : undefined),
      );
      report({ argv });
    });
  const addJsonHelp = (command: Command) => {
    const result = JSON_RESULTS[commandPath(command)];
    if (result !== undefined) command.addHelpText("after", `\nWith --json: ${result}.`);
    command.commands.forEach(addJsonHelp);
  };
  program.commands.forEach(addJsonHelp);
  return { program, state };
}

export async function runCli(
  args: readonly string[],
  dependencies: CliDependencies = {},
  runtime: CliRuntime = {},
): Promise<void> {
  const { program, state } = createProgram(dependencies);
  try {
    await program.parseAsync([...args], { from: "user" });
  } catch (error) {
    // Commander ends --help and --version with an error whose exit code is 0.
    if (error instanceof CommanderError && error.exitCode === 0) return;
    if (state.json()) {
      state.printError(error, args);
    } else if (!(error instanceof InstallAuthCommandError) && !(error instanceof CommanderError)) {
      // Commander wrote its own error. InstallAuthCommandError wrote its line.
      (runtime.renderError ?? renderError)(errorMessage(error));
    }
    (runtime.setExitCode ?? setExitCode)(
      error instanceof SkillsAddError || error instanceof CommanderError ? error.exitCode : 1,
    );
  }
}

if (import.meta.main) await runCli(Bun.argv.slice(2));

/** Merge the operator's config entries into the builtin registry. */
function resolveRegistry(config: PartialOperatorConfig): Registry {
  const registry = loadRegistry(config);
  if (!registry.ok) {
    throw new Error(
      `ferry refused the registry: ${registry.problems.map((problem) => problem.reason).join("; ")}`,
    );
  }
  return registry;
}

async function promptForInit(
  missing: readonly InitField[],
  current: InitInput,
): Promise<Pick<InitInput, InitField>> {
  prompts.intro("ferry init");
  const result: { [Field in InitField]?: string } = {};
  const fields = await resolvePromptFields(missing, current);

  for (const field of fields) {
    result[field] = await askText(field, current[field]);
  }
  return result;
}

async function resolvePromptFields(
  missing: readonly InitField[],
  current: InitInput,
): Promise<readonly InitField[]> {
  const needsFreshTarget =
    (missing.includes("host") || missing.includes("sshUser")) &&
    !current.host &&
    !current.sshUser &&
    !current.sshDestination;
  if (!needsFreshTarget) return missing.filter((field) => field !== "sshDestination");

  const transport = await prompts.select({
    message: "How should Ferry reach the box?",
    options: [
      { value: "tailscale", label: "Tailscale host" },
      { value: "ssh", label: "SSH only, no Tailscale" },
    ],
  });
  if (prompts.isCancel(transport)) {
    prompts.cancel("Init cancelled.");
    throw new Error("init cancelled");
  }
  if (transport === "ssh") {
    return missing.includes("snapshotUrl") ? ["sshDestination", "snapshotUrl"] : ["sshDestination"];
  }
  return missing.filter((field) => field !== "sshDestination");
}

async function askText(field: InitField, initialValue?: string): Promise<string> {
  const answer = await prompts.text({
    message: promptMessage(field),
    initialValue,
    validate: (value) =>
      !value || value.trim() === "" ? "This value is required." : undefined,
  });
  if (prompts.isCancel(answer)) {
    prompts.cancel("Init cancelled.");
    throw new Error("init cancelled");
  }
  return answer;
}

async function approveHostKeys(request: SnapshotHostKeyApproval): Promise<boolean> {
  prompts.note(
    request.keys
      .map((key) => `${key.algorithm} ${key.fingerprint}`)
      .join("\n"),
    `SSH host keys for ${request.host}`,
  );
  const accepted = await prompts.confirm({
    message: `Trust these SSH host keys for ${request.host} on the box?`,
  });
  if (prompts.isCancel(accepted)) {
    prompts.cancel("Init cancelled.");
    throw new Error("init cancelled");
  }
  return accepted;
}

async function confirmUninstall(): Promise<boolean> {
  const accepted = await prompts.confirm({
    message: "Remove Ferry's local state and restore the paths changed by init?",
  });
  return accepted === true;
}

function promptMessage(field: InitField): string {
  switch (field) {
    case "host":
      return "Tailscale host name or IP";
    case "sshUser":
      return "SSH user";
    case "sshDestination":
      return "SSH destination, such as user@box.example";
    case "snapshotUrl":
      return "Private snapshot git URL";
  }
}

function reportInit(result: InitResult, writeLine: (line: string) => void): void {
  for (const leftover of result.leftovers) {
    writeLine(`Leftover: ${leftover.path} (${leftover.reason})`);
  }
  if (result.dryRun) {
    const plan = result.plan;
    const contents = [`${plan.skills.length} ${plan.skills.length === 1 ? "skill" : "skills"}`, ...plan.instructions].join(", ");
    writeLine("Init plan (no changes will be made):");
    writeLine(`Operator: ${plan.operator}`);
    writeLine(`Box: ${plan.box}`);
    writeLine(`Probe: SSH connection to ${plan.box}`);
    writeLine(`Snapshot: Clone or open ${plan.gitRemote} at ${plan.localCheckout}`);
    writeLine(`Publish: ${contents} to ${plan.gitRemote}`);
    writeLine(`Config: Write ${plan.configPath}`);
    writeLine("Convert: Back up live managed paths, then create these links:");
    for (const link of plan.links) {
      writeLine(`Link (${link.harness}): ${link.path} -> ${link.target}`);
    }
    for (const line of denyListLines()) writeLine(line);
    return;
  }
  writeLine(result.published ? "Snapshot seed published." : "Snapshot already matches the seed.");
  writeLine(result.skill.message);
}

/** The shape of `result` for `ferry sync --json`: one entry for each selected box, also when some boxes failed. */
function syncResult(result: Pick<SyncResult, "dryRun" | "published" | "boxes">) {
  return {
    dryRun: result.dryRun,
    published: result.published,
    boxes: result.boxes.map((box) => ({
      name: box.name,
      ok: box.failure === undefined,
      ...(box.failure ? { step: box.failure.step, error: errorInfo(box.failure.error) } : {}),
      ...(box.skipped === undefined ? {} : { skipped: box.skipped }),
      plan: box.plan,
      applyPlan: box.applyPlan ?? null,
      discarded: box.discarded ?? [],
    })),
  };
}

/** The command path of `args`, for a usage error before a command runs. */
function commandOf(program: Command, args: readonly string[]): string {
  const names: string[] = [];
  let current = program;
  for (const arg of args) {
    if (arg === "--") break;
    const next = current.commands.find((command) => command.name() === arg);
    if (!next) continue;
    names.push(arg);
    current = next;
  }
  return names.join(" ");
}

/** Read one line from stdin, such as the code that the browser shows after a login. */
async function readStdinLine(): Promise<string> {
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    text += decoder.decode(chunk, { stream: true });
    const end = text.indexOf("\n");
    if (end !== -1) return text.slice(0, end);
  }
  if (text.trim() === "") {
    throw new FerryError("missing-values", "The login needs the code that the browser shows. Ferry read no line from stdin.", {
      hint: "Write the code as one line on stdin.",
    });
  }
  return text;
}

/** Run a command with the stdout of the command on stderr, and return its exit code. */
async function runToStderr(argv: readonly string[]): Promise<number> {
  return Bun.spawn([...argv], { stdin: "inherit", stdout: 2, stderr: "inherit" }).exited;
}

function commandPath(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent) names.unshift(current.name());
  return names.join(" ");
}

/**
 * True for a release build that finds `~/.ferry/box.json`. A development
 * build ignores the marker, so a checkout on a box runs each command, and so
 * do its tests.
 */
export function isBoxMode(version = VERSION, home = homedir()): boolean {
  return isReleaseVersion(version) && existsSync(join(home, BOX_MARKER));
}

function isInteractive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

function renderError(message: string): void {
  prompts.log.error(message);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "Ferry failed.";
}

function setExitCode(code: number): void {
  process.exitCode = code;
}
