/**
 * The command queue of a box with `command_queue` in `[box.<name>]`, from the
 * operator machine (#328). `watch` only records. `on` also holds commands.
 *
 * - Sync installs and starts `ferry-command-queue.service`, which runs the
 *   hidden command `ferry queue-watch`, with `--hold` for `on`. When the key
 *   goes off, sync removes the unit, `~/.ferry/queue`, and the hooks.
 * - `ferry ps` reads the live state file with its process probe.
 * - `ferry queue` reads the history with the hidden `ferry queue-history`.
 *
 * Only the harness id, the project path, the short name of a command, and
 * numbers leave the box. This module does not load SQLite.
 */

import { resolveBoxes } from "../boxes.ts";
import { quoteShell } from "../box-settings.ts";
import { readConfig, resolveLinkOptions, type PartialOperatorConfig } from "../config.ts";
import { FerryError } from "../errors.ts";
import type { LinkOptions, LinkResult, RunOptions } from "../link.ts";
import { redactTokens, redactUrlCredentials } from "../manifest.ts";
import { replaceControlCharacters } from "../progress.ts";
import { unitPath } from "../tools/path.ts";
import { systemdService, type UserService } from "../watch-service.ts";
import { CODEX_HOOKS_FILE } from "../messaging/hooks.ts";
import { addCodexQueueHookScript, removeQueueHookScript } from "./hooks.ts";

/** `watch` changes no process. `on` holds a heavy command before it starts. */
export type QueueMode = "watch" | "on";

/** The history of the queue, relative to the box home. */
export const QUEUE_DIR = ".ferry/queue";
/** The live state, in the runtime directory of the box user. */
export const STATE_FILE = "ferry-command-queue.json";
/** The service writes the state each second. An older state is from a service that hangs. */
const STALE_MS = 30_000;

export const QUEUE_SERVICE: UserService = {
  command: "queue-watch",
  label: "dev.ferry.command-queue",
  log: "ferry-command-queue.log",
  unit: "ferry-command-queue.service",
  description: "Ferry command queue",
  args: ["queue-watch"],
  restart: "on-failure",
};

export type QueueCommand = {
  readonly harness: string;
  readonly agentPid: number;
  readonly project: string | null;
  /** The short name of the command, such as `bun test`. */
  readonly label: string;
  readonly startedAt: string;
  readonly memoryKiB: number;
  /** The CPUs that the command used on average since its start. */
  readonly cores: number;
  readonly heavy: boolean;
  /**
   * `waiting` is a command that the queue holds. The `would-` states are what
   * the queue would do. A command in such a state runs.
   */
  readonly state: "running" | "waiting" | "would-wait" | "would-slow" | "would-pause";
  readonly reason: "cpu" | "memory" | null;
  /** How long the queue held the command. In watch-only mode, how long it would have held it. */
  readonly waitSeconds: number;
};

export type QueueLive = {
  readonly schemaVersion: 1;
  readonly mode: QueueMode;
  readonly updatedAt: string;
  readonly cpus: number;
  readonly cpuPressure: number | null;
  readonly memory: { readonly totalKiB: number; readonly availableKiB: number };
  readonly overloaded: boolean;
  readonly commands: readonly QueueCommand[];
  /** The harnesses with an agent whose commands do not go through the queue, for example because Codex has not trusted the hook. Always empty in watch-only mode. */
  readonly unmanaged: readonly string[];
};

export type QueueHistory = {
  /** The mode of the newest run. The numbers count only the runs of this mode. */
  readonly mode: QueueMode;
  readonly since: string;
  readonly runs: number;
  readonly heavy: number;
  readonly held: { readonly runs: number; readonly medianSeconds: number; readonly longestSeconds: number };
  readonly slowed: number;
  readonly paused: number;
  readonly commands: readonly {
    readonly label: string;
    readonly project: string | null;
    readonly runs: number;
    readonly held: number;
    readonly waitSeconds: number;
    readonly medianSeconds: number;
    readonly peakKiB: number;
    readonly cores: number;
  }[];
};

const BOX_FERRY = '"$HOME/.local/bin/ferry"';
const UNIT_FILE = `"$HOME/.config/systemd/user/${QUEUE_SERVICE.unit}"`;
/** An older Ferry prints the general help for an unknown command. */
const HAS_QUEUE = `${BOX_FERRY} queue-watch --help 2>/dev/null | grep -q '^Usage: ferry queue-watch'`;

type QueueLink = { run(command: string, options?: RunOptions): Promise<LinkResult> };

/** The Ferry of 0.14.0 has only the watch-only mode. */
const HAS_HOLD = `${BOX_FERRY} queue-watch --help 2>/dev/null | grep -q -- '--hold'`;

/**
 * Write the unit and start it. A changed unit restarts the service. Prints
 * `missing` without Ferry on the box, `old` when the Ferry of the box does
 * not have the mode, else `running` or `stopped`. With `codexHooks`, the mode
 * `on` adds the Codex hook to that file, and the mode `watch` removes it.
 * Before the state, it prints `no-curl` when the hooks cannot reach the
 * service, and `no-jq` or `hooks-failed` when it could not change the file.
 */
export function enableQueueCommand(remoteHome: string, pathDirs: readonly string[], mode: QueueMode = "watch", codexHooks: string | null = null): string {
  const service = mode === "on" ? { ...QUEUE_SERVICE, args: [...QUEUE_SERVICE.args, "--hold"] } : QUEUE_SERVICE;
  const unit = systemdService(service, [`${remoteHome}/.local/bin/ferry`], unitPath(pathDirs), undefined);
  const name = QUEUE_SERVICE.unit;
  return [
    `[ -f "$HOME/.ferry/box.json" ] && [ -x ${BOX_FERRY} ] || { echo missing; exit 0; }`,
    `${mode === "on" ? HAS_HOLD : HAS_QUEUE} || { echo old; exit 0; }`,
    ...(mode === "on" ? ["command -v curl >/dev/null 2>&1 || echo no-curl"] : []),
    ...(codexHooks === null
      ? []
      : [
          `o=$(sh -c ${quoteShell(mode === "on" ? addCodexQueueHookScript(codexHooks) : removeQueueHookScript(codexHooks, "codex"))})`,
          ...(mode === "on" ? ['case "$o" in J*) echo no-jq;; E*|S*) echo hooks-failed;; esac'] : []),
        ]),
    `u=${UNIT_FILE}`,
    'mkdir -p "${u%/*}" || exit 1',
    `printf '%s' ${quoteShell(unit)} > "$u.tmp" || exit 1`,
    'if cmp -s "$u.tmp" "$u"; then',
    '  rm -f "$u.tmp"',
    `  systemctl --user enable --now ${name} >/dev/null 2>&1 || exit 1`,
    "else",
    '  mv -f "$u.tmp" "$u" || exit 1',
    "  systemctl --user daemon-reload >/dev/null || exit 1",
    `  systemctl --user enable ${name} >/dev/null 2>&1 && systemctl --user restart ${name} >/dev/null || exit 1`,
    "fi",
    `systemctl --user is-active --quiet ${name} && echo running || echo stopped`,
  ].join("\n");
}

/** Stop and remove the unit, the history, and the Codex hook. The settings merge of sync removes the Claude hook. Prints `removed`, or nothing on a box without the queue. */
export const DISABLE_QUEUE_COMMAND = [
  `u=${UNIT_FILE}`,
  `d="$HOME/${QUEUE_DIR}"`,
  '[ -e "$u" ] || [ -e "$d" ] || exit 0',
  `[ ! -f "$HOME/${CODEX_HOOKS_FILE}" ] || (cd "$HOME" && sh -c ${quoteShell(removeQueueHookScript(CODEX_HOOKS_FILE, "codex"))}) >/dev/null 2>&1`,
  `systemctl --user disable --now ${QUEUE_SERVICE.unit} >/dev/null 2>&1`,
  'rm -f "$u" || exit 1',
  "systemctl --user daemon-reload >/dev/null 2>&1",
  'rm -rf "$d" || exit 1',
  "echo removed",
].join("\n");

/** `ferry update` runs it after it changes the Ferry of the box. A box without the unit has nothing to restart. */
export const RESTART_QUEUE_COMMAND = `{ [ ! -f ${UNIT_FILE} ] || systemctl --user try-restart ${QUEUE_SERVICE.unit}; }`;

export type QueueSyncState = "missing" | "old" | "running" | "stopped";

export async function enableQueue(
  link: QueueLink,
  remoteHome: string,
  pathDirs: readonly string[],
  mode: QueueMode,
  codexHooks: string | null,
): Promise<{ readonly state: QueueSyncState; readonly warnings: readonly string[] }> {
  const lines = (await output(link, enableQueueCommand(remoteHome, pathDirs, mode, codexHooks))).trim().split(/\r?\n/);
  const state = lines.pop();
  if (state !== "missing" && state !== "old" && state !== "running" && state !== "stopped") throw new Error("the box gave an unexpected answer");
  const warnings = {
    "no-curl": "curl is not on the box, so the queue holds no command. Install curl on the box.",
    "no-jq": "jq is not on the box, so Codex commands do not go through the queue. Install jq on the box, then run ferry sync.",
    "hooks-failed": "Ferry could not add the hook to ~/.codex/hooks.json on the box, so Codex commands do not go through the queue. Make sure that the file has valid JSON.",
  };
  return { state, warnings: Object.entries(warnings).flatMap(([code, text]) => (lines.includes(code) ? [text] : [])) };
}

/** True when the box had the queue. */
export async function disableQueue(link: QueueLink): Promise<boolean> {
  return (await output(link, DISABLE_QUEUE_COMMAND)).trim() === "removed";
}

async function output(link: QueueLink, command: string): Promise<string> {
  const result = await link.run(command);
  if (!result.ok) throw new Error(`${result.error.origin}/${result.error.code}: ${result.error.message}`);
  return result.stdout;
}

/** Prints one line, `queue <JSON>`, after the process lines of `ferry ps`. The age comes from the clock of the box. */
export const QUEUE_STATE_COMMAND = `queue_file="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/${STATE_FILE}"; if [ -f "$queue_file" ]; then printf 'queue %s %s\\n' "$(($(date +%s) - $(stat -c %Y "$queue_file")))" "$(cat "$queue_file")"; fi`;

/** The live state in the output of `ferry ps`, or null when the service does not run. */
export function parseQueueState(stdout: string): QueueLive | null {
  const match = /^queue (-?\d+) (\{.*\})$/m.exec(stdout);
  if (!match || Number(match[1]) * 1000 > STALE_MS) return null;
  let value: unknown;
  try {
    value = JSON.parse(match[2]!);
  } catch {
    return null;
  }
  if (!isRecord(value) || (value.mode !== "watch" && value.mode !== "on") || !isRecord(value.memory) || !Array.isArray(value.commands)) return null;
  const pressure = value.cpuPressure;
  return {
    schemaVersion: 1,
    mode: value.mode,
    updatedAt: text(value.updatedAt),
    cpus: number(value.cpus),
    cpuPressure: typeof pressure === "number" ? pressure : null,
    memory: { totalKiB: number(value.memory.totalKiB), availableKiB: number(value.memory.availableKiB) },
    overloaded: value.overloaded === true,
    commands: value.commands.filter(isRecord).map((command) => ({
      harness: text(command.harness),
      agentPid: number(command.agentPid),
      project: command.project === null ? null : text(command.project),
      label: text(command.label),
      startedAt: text(command.startedAt),
      memoryKiB: number(command.memoryKiB),
      cores: number(command.cores),
      heavy: command.heavy === true,
      state: command.state === "waiting" || command.state === "would-wait" || command.state === "would-slow" || command.state === "would-pause" ? command.state : "running",
      reason: command.reason === "cpu" || command.reason === "memory" ? command.reason : null,
      waitSeconds: number(command.waitSeconds),
    })),
    unmanaged: Array.isArray(value.unmanaged) ? value.unmanaged.map(text) : [],
  };
}

export type QueueReport = {
  readonly days: number;
  readonly boxes: readonly {
    readonly name: string;
    readonly online: boolean;
    /** Why Ferry has no history of the box, or null. */
    readonly error: string | null;
    readonly history: QueueHistory | null;
  }[];
};

export type QueueReportDependencies = {
  readonly readConfig: () => PartialOperatorConfig | null;
  readonly createLink: (options: LinkOptions) => QueueLink;
};

export function parseDays(value: string): number {
  const days = Number(value);
  if (!/^\d+$/.test(value) || days < 1 || days > 30) throw new FerryError("usage", `invalid --days ${value}. Use a number from 1 to 30.`);
  return days;
}

/** Read the history of each selected box. */
export async function runQueueReport(
  selection: readonly string[],
  days: number,
  dependencies: Pick<QueueReportDependencies, "createLink"> & Partial<QueueReportDependencies>,
): Promise<QueueReport> {
  const resolved = { readConfig, ...dependencies };
  const command = `if ${HAS_QUEUE}; then ${BOX_FERRY} --json queue-history --days ${days}; else echo old; fi`;
  return {
    days,
    boxes: await Promise.all(
      resolveBoxes(resolved.readConfig() ?? {}, selection).map(async (box) => {
        const base = { name: box.name, online: true, history: null };
        if (box.commandQueue === null) return { ...base, error: `the command queue is off. Run ferry config set command_queue watch --box ${box.name}, then ferry sync --box ${box.name}` };
        const result = await resolved.createLink(resolveLinkOptions(box.host)).run(command);
        if (!result.ok) return { ...base, online: false, error: result.error.message };
        if (result.stdout.trim() === "old") return { ...base, error: `the box has no Ferry with the command queue. Run ferry update --box ${box.name}` };
        const history = parseHistory(result.stdout);
        if (history === undefined) return { ...base, error: "the Ferry on the box gave an answer that this Ferry cannot read" };
        return history === null ? { ...base, error: "the service has no history yet" } : { ...base, error: null, history };
      }),
    ),
  };
}

/** Undefined when the answer is not valid. Null when the box has no history yet. */
function parseHistory(stdout: string): QueueHistory | null | undefined {
  let envelope: unknown;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(envelope) || envelope.ok !== true || !isRecord(envelope.result)) return undefined;
  const value = envelope.result.history;
  if (value === null) return null;
  if (!isRecord(value) || !isRecord(value.held) || !Array.isArray(value.commands)) return undefined;
  return {
    mode: value.mode === "on" ? "on" : "watch",
    since: text(value.since),
    runs: number(value.runs),
    heavy: number(value.heavy),
    held: { runs: number(value.held.runs), medianSeconds: number(value.held.medianSeconds), longestSeconds: number(value.held.longestSeconds) },
    slowed: number(value.slowed),
    paused: number(value.paused),
    commands: value.commands.filter(isRecord).map((command) => ({
      label: text(command.label),
      project: command.project === null ? null : text(command.project),
      runs: number(command.runs),
      held: number(command.held),
      waitSeconds: number(command.waitSeconds),
      medianSeconds: number(command.medianSeconds),
      peakKiB: number(command.peakKiB),
      cores: number(command.cores),
    })),
  };
}

export function queueReportLines(report: QueueReport): string[] {
  return report.boxes.flatMap((box) => {
    if (!box.online) return [`${box.name}: offline (${box.error ?? "unknown error"})`];
    if (box.history === null) return [`${box.name}: not available (${box.error ?? "unknown error"})`];
    const { mode, runs, heavy, held, slowed, paused, commands } = box.history;
    return [
      `${box.name} (${mode === "on" ? "queue on" : "watch only"}, last ${report.days} ${report.days === 1 ? "day" : "days"}): ${runs} commands, ${heavy} heavy`,
      `  The queue ${mode === "on" ? "held" : "would hold"} ${held.runs}, for ${held.medianSeconds} s in the median and ${held.longestSeconds} s at most.`,
      `  It would slow down ${slowed} and pause ${paused}.`,
      ...table([
        ["COMMAND", "RUNS", "HELD", "WAIT", "TIME", "PEAK", "CPUS", "PROJECT"],
        ...commands.map((command) => [
          command.label, String(command.runs), String(command.held), `${command.waitSeconds} s`, `${command.medianSeconds} s`,
          formatMemory(command.peakKiB), String(command.cores), command.project ?? "-",
        ]),
      ]),
    ];
  });
}

/** The counts of the queue in the brief status report. */
export type QueueSummary = {
  readonly mode: QueueMode;
  /** The commands that run. In watch-only mode, this includes the commands that would wait. */
  readonly running: number;
  readonly waiting: number;
  readonly longestWaitSeconds: number;
};

export function queueSummary(queue: QueueLive): QueueSummary {
  const waiting = queue.commands.filter((command) => command.state === "waiting" || command.state === "would-wait");
  return {
    mode: queue.mode,
    running: queue.commands.filter((command) => command.state !== "waiting").length,
    waiting: waiting.length,
    longestWaitSeconds: Math.max(0, ...waiting.map((command) => command.waitSeconds)),
  };
}

/** The queue part of a box in `ferry ps`. */
export function queueStateLines(queue: QueueLive | null): string[] {
  if (queue === null) return [`  Command queue: ${QUEUE_SERVICE.unit} does not run. Run ferry sync.`];
  const { mode, running, waiting } = queueSummary(queue);
  return [
    `  Command queue${mode === "on" ? "" : " (watch only)"}: ${running} running, ${waiting} ${mode === "on" ? "waiting" : "would wait"}${queue.overloaded ? ", the box is overloaded" : ""}`,
    ...queue.unmanaged.map((harness) => `  ${unmanagedText(harness)}`),
    ...(queue.commands.length === 0
      ? []
      : table([
          ["COMMAND", "HARNESS", "PID", "MEMORY", "CPUS", "QUEUE", "PROJECT"],
          ...queue.commands.map((command) => [
            command.label, command.harness, String(command.agentPid), formatMemory(command.memoryKiB), String(command.cores), decision(command, mode), command.project ?? "-",
          ]),
        ])),
  ];
}

/** Why the commands of a harness do not wait, and what to do. */
function unmanagedText(harness: string): string {
  return harness === "codex"
    ? "The commands of a Codex session do not go through the queue. Open /hooks in Codex on the box, trust the Ferry hook, and start the session again."
    : `The commands of a ${harness} session do not go through the queue. Start the session again to load the hook.`;
}

function decision(command: QueueCommand, mode: QueueMode): string {
  if (command.state === "waiting") return `waits for ${command.reason} (${command.waitSeconds} s)`;
  if (command.state === "would-wait") return `would wait for ${command.reason} (${command.waitSeconds} s)`;
  if (command.state === "would-pause") return "would pause";
  if (command.state === "would-slow") return "would slow down";
  if (command.waitSeconds === 0) return "-";
  return mode === "on" ? `waited ${command.waitSeconds} s` : `would start after ${command.waitSeconds} s`;
}

function table(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => `  ${row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join("  ")}`);
}

function formatMemory(kib: number): string {
  return kib >= 1024 * 1024 ? `${Number((kib / 1024 / 1024).toFixed(1))} GiB` : `${Math.round(kib / 1024)} MiB`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A text of the box, without control characters, tokens, and URL credentials. */
function text(value: unknown): string {
  return typeof value === "string" ? replaceControlCharacters(redactUrlCredentials(redactTokens(value))).slice(0, 4096) : "";
}
