/**
 * The service of the command queue on a box (#328). Each second it reads the
 * shell commands of the agents and lets the policy decide. It writes the live
 * state to a file in the runtime directory, which is in memory, and one row
 * for each command that ended to `~/.ferry/queue/history.sqlite`. It changes
 * no process.
 *
 * With `hold`, it also answers the hooks of the agents on a socket. A hook
 * waits for the answer, so a command starts only after it. Each failure gives
 * an answer or closes the socket, and then the command starts.
 */

import { Database } from "bun:sqlite";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactTokens, redactUrlCredentials } from "../manifest.ts";
import { replaceControlCharacters } from "../progress.ts";
import { SOCKET_FILE } from "./hooks.ts";
import { commandHash, commandLabel, identifies } from "./label.ts";
import { classify, EMPTY_STATE, KNOWN_RUNS, step, type QueueState, type Sample, type SampledCommand, type TrackedCommand, type Usual } from "./scheduler.ts";
import { QUEUE_DIR, STATE_FILE, type QueueCommand, type QueueHistory, type QueueLive, type QueueMode } from "./service.ts";

const INTERVAL_MS = 1000;
const KEEP_MS = 30 * 24 * 60 * 60_000;
/** The runs that say what a command usually needs. */
const LAST_RUNS = 20;
/** A command starts immediately after its answer. A command that waits for an approval of the user frees its place after this time. */
const START_MS = 15_000;
/** The agent gets a note about a longer wait, so that it does not take the wait for a slow command. */
const NOTE_MS = 5_000;

export class QueueStore {
  readonly #db: Database;
  readonly #secret: Buffer;

  constructor(home: string) {
    const directory = join(home, QUEUE_DIR);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const secret = join(directory, "secret");
    if (!existsSync(secret)) writeFileSync(secret, randomBytes(32), { mode: 0o600 });
    this.#secret = readFileSync(secret);
    const path = join(directory, "history.sqlite");
    this.#db = new Database(path);
    chmodSync(path, 0o600);
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("PRAGMA busy_timeout = 2000");
    this.#db.run(`CREATE TABLE IF NOT EXISTS runs (
      started_at INTEGER NOT NULL, harness TEXT NOT NULL, project TEXT, label TEXT NOT NULL,
      duration_ms INTEGER NOT NULL, cpu_ms INTEGER NOT NULL, peak_kib INTEGER NOT NULL, heavy INTEGER NOT NULL,
      held TEXT, wait_ms INTEGER NOT NULL, slowed INTEGER NOT NULL, paused INTEGER NOT NULL)`);
    // 0.14.0 made the table without these columns, and all its runs are of the watch-only mode.
    const columns = this.#db.query<{ name: string }, []>("PRAGMA table_info(runs)").all().map((column) => column.name);
    if (!columns.includes("live")) this.#db.run("ALTER TABLE runs ADD COLUMN live INTEGER NOT NULL DEFAULT 0");
    if (!columns.includes("key")) this.#db.run("ALTER TABLE runs ADD COLUMN key TEXT");
    this.#db.run("CREATE INDEX IF NOT EXISTS runs_key ON runs (label, project, started_at)");
    this.#db.run("CREATE INDEX IF NOT EXISTS runs_exact ON runs (key, project, started_at)");
    this.#db.run("CREATE INDEX IF NOT EXISTS runs_time ON runs (started_at)");
  }

  record(command: TrackedCommand, endedAt: number, mode: QueueMode = "watch"): void {
    this.#db
      .query("INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        Math.round(command.startedAt), command.harness, command.project, command.label,
        Math.max(0, Math.round(endedAt - command.startedAt)), Math.round(command.cpuMs), command.peakKiB, Number(command.heavy),
        command.firstHeld, Math.round(command.waitMs), Number(command.slowed), Number(command.paused), Number(mode === "on"), this.#key(command),
      );
  }

  /**
   * The highest memory peak and the medians of the last runs in this project.
   * After three runs of exactly this command, only these runs count. Before
   * that, all runs with its name count, but not for a name such as `python3`,
   * which different commands share.
   */
  usual(command: Pick<SampledCommand, "label" | "hash" | "project">): Usual | null {
    const exact = this.#usual("key", this.#key(command), command.project);
    if (exact !== null && exact.runs >= KNOWN_RUNS) return exact;
    return identifies(command.label) ? this.#usual("label", command.label, command.project) : null;
  }

  #usual(column: "key" | "label", value: string, project: string | null): Usual | null {
    const rows = this.#db
      .query<{ duration_ms: number; cpu_ms: number; peak_kib: number }, [string, string | null, number]>(
        `SELECT duration_ms, cpu_ms, peak_kib FROM runs WHERE ${column} = ? AND project IS ? ORDER BY started_at DESC LIMIT ?`,
      )
      .all(value, project, LAST_RUNS);
    if (rows.length === 0) return null;
    return {
      runs: rows.length,
      peakKiB: Math.max(...rows.map((row) => row.peak_kib)),
      cores: median(rows.map((row) => cores(row.cpu_ms, row.duration_ms))),
      seconds: median(rows.map((row) => row.duration_ms / 1000)),
    };
  }

  /** A plain hash of a short command can be guessed, so the history has a hash with a secret of this box. */
  #key(command: Pick<SampledCommand, "hash">): string {
    return createHmac("sha256", this.#secret).update(command.hash).digest("hex");
  }

  prune(now: number): void {
    this.#db.query("DELETE FROM runs WHERE started_at < ?").run(now - KEEP_MS);
  }

  /** The numbers since `since`, and the commands that would wait longest or use the most memory. */
  history(since: number, limit = 15): QueueHistory {
    type Row = { project: string | null; label: string; duration_ms: number; cpu_ms: number; peak_kib: number; heavy: number; held: string | null; wait_ms: number; slowed: number; paused: number; live: number };
    const all = this.#db.query<Row, [number]>("SELECT * FROM runs WHERE started_at >= ? ORDER BY started_at").all(since);
    // A run that the queue would hold is not a run that it held, so the two modes do not mix.
    const live = all.at(-1)?.live ?? 0;
    const rows = all.filter((row) => row.live === live);
    const held = rows.filter((row) => row.held !== null);
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const id = JSON.stringify([row.label, row.project]);
      groups.set(id, [...(groups.get(id) ?? []), row]);
    }
    const seconds = (list: readonly number[]) => Math.round(median(list) / 100) / 10;
    return {
      mode: live === 1 ? "on" : "watch",
      since: new Date(since).toISOString(),
      runs: rows.length,
      heavy: rows.filter((row) => row.heavy === 1).length,
      held: { runs: held.length, medianSeconds: seconds(held.map((row) => row.wait_ms)), longestSeconds: Math.round(Math.max(0, ...held.map((row) => row.wait_ms)) / 1000) },
      slowed: rows.filter((row) => row.slowed === 1).length,
      paused: rows.filter((row) => row.paused === 1).length,
      commands: [...groups.values()]
        .map((group) => ({
          label: group[0]!.label,
          project: printable(group[0]!.project),
          runs: group.length,
          held: group.filter((row) => row.held !== null).length,
          waitSeconds: Math.round(group.reduce((sum, row) => sum + row.wait_ms, 0) / 1000),
          medianSeconds: seconds(group.map((row) => row.duration_ms)),
          peakKiB: Math.max(...group.map((row) => row.peak_kib)),
          cores: Number(median(group.map((row) => cores(row.cpu_ms, row.duration_ms))).toFixed(1)),
        }))
        .sort((a, b) => b.waitSeconds - a.waitSeconds || b.peakKiB - a.peakKiB)
        .slice(0, limit),
    };
  }

  close(): void {
    this.#db.close();
  }
}

/** The history of the box, or null when the service did not write one yet. */
export function readHistory(home: string, since: number): QueueHistory | null {
  if (!existsSync(join(home, QUEUE_DIR, "history.sqlite"))) return null;
  const store = new QueueStore(home);
  try {
    return store.history(since);
  } finally {
    store.close();
  }
}

export type QueueWatchInput = {
  readonly home: string;
  readonly runtimeDir: string;
  readonly signal: AbortSignal;
  readonly sample: (now: number) => Sample;
  readonly log: (line: string) => void;
  readonly now?: () => number;
  readonly intervalMs?: number;
  /** Hold the commands of the hooks. Without it, the service only records. */
  readonly hold?: {
    /** The outermost agent of a process. */
    readonly agentOf: (pid: number) => { readonly agentPid: number; readonly nested: boolean } | null;
    readonly projectOf: (cwd: string) => string;
  };
};

/** A heavy command whose hook waits, or whose hook got its answer while the command did not appear in a sample yet. */
type Request = {
  readonly command: SampledCommand;
  readonly answer: (body: string) => void;
  admitted: { readonly at: number; readonly waited?: SampledCommand["waited"] } | null;
};

export async function runQueueWatch(input: QueueWatchInput): Promise<void> {
  const now = input.now ?? Date.now;
  const store = new QueueStore(input.home);
  const path = join(input.runtimeDir, STATE_FILE);
  const mode: QueueMode = input.hold ? "on" : "watch";
  const started = now();
  const requests = new Map<string, Request>();
  /** The agents that sent a request. The commands of the other agents do not go through the queue. */
  const managed = new Set<number>();
  let state: QueueState = EMPTY_STATE;
  let last = started;

  const tick = (time: number): void => {
    const read = input.sample(time);
    const known = new Set(state.commands.map((command) => command.id));
    const commands = read.commands.map((command): SampledCommand => {
      if (known.has(command.id)) return command;
      // The command of a request started, so the sampled command takes its place.
      for (const [id, request] of requests) {
        if (request.admitted === null || request.command.agentPid !== command.agentPid || request.command.label !== command.label) continue;
        requests.delete(id);
        return request.admitted.waited ? { ...command, waited: request.admitted.waited } : command;
      }
      return command;
    });
    for (const [id, request] of requests) if (request.admitted !== null && time - request.admitted.at > START_MS) requests.delete(id);

    const sample: Sample = { ...read, mode, commands: [...commands, ...[...requests.values()].map((request) => request.command)] };
    const next = step(state, sample, (command) => store.usual(command));
    state = next.state;
    for (const command of state.commands) {
      const request = requests.get(command.id);
      if (!request || request.admitted !== null || command.held !== null) continue;
      request.admitted = { at: time, ...(command.firstHeld ? { waited: { reason: command.firstHeld, ms: command.waitMs } } : {}) };
      request.answer(command.waitMs >= NOTE_MS ? note(command.waitMs) : "");
    }
    // A command that ended was in the last sample, so its end is between the two samples.
    for (const command of next.ended) if (!command.requested) store.record(command, (last + time) / 2, mode);
    const unmanaged = mode === "on" ? state.commands.filter((command) => !command.requested && command.startedAt > started && !managed.has(command.agentPid)) : [];
    writeState(path, live(state, sample, mode, [...new Set(unmanaged.map((command) => command.harness))].sort()));
    last = time;
  };

  const hold = async (request: globalThis.Request, { agentOf, projectOf }: NonNullable<QueueWatchInput["hold"]>): Promise<string> => {
    const [, harness, parent] = /^\/hold\/([a-z-]+)\/(\d+)$/.exec(new URL(request.url).pathname) ?? [];
    if (harness === undefined) return "";
    const body = (await request.json()) as { cwd?: unknown; tool_input?: { command?: unknown } };
    const text = body.tool_input?.command;
    const agent = agentOf(Number(parent));
    if (typeof text !== "string" || agent === null) return "";
    managed.add(agent.agentPid);
    // The command of the outer agent waits for this one, so a wait here could block both.
    if (agent.nested) return "";
    const time = now();
    const command: SampledCommand = {
      id: `request:${randomUUID()}`, harness, agentPid: agent.agentPid, project: typeof body.cwd === "string" ? projectOf(body.cwd) : null,
      label: commandLabel(text), hash: commandHash(text), startedAt: time, cpuMs: 0, memoryKiB: 0, requested: true,
    };
    if (!classify(command.label, store.usual(command), 1).heavy || request.signal.aborted) return "";
    return await new Promise<string>((resolve, reject) => {
      requests.set(command.id, { command, answer: resolve, admitted: null });
      // The user stopped the agent, or curl reached its limit.
      request.signal.addEventListener("abort", () => {
        if (requests.get(command.id)?.admitted === null) requests.delete(command.id);
        resolve("");
      });
      try {
        tick(time);
      } catch (cause) {
        requests.delete(command.id);
        reject(cause);
      }
    });
  };

  const socket = join(input.runtimeDir, SOCKET_FILE);
  let server: { stop(force: boolean): unknown } | null = null;
  let pruned = 0;
  let failed = false;
  try {
    if (input.hold) {
      const reader = input.hold;
      // A service that crashed leaves its socket.
      rmSync(socket, { force: true });
      server = Bun.serve({
        unix: socket,
        fetch: async (request, server) => {
          // A held request sends no data for minutes.
          server.timeout(request, 0);
          try {
            return new Response(await hold(request, reader));
          } catch {
            return new Response("");
          }
        },
      });
      chmodSync(socket, 0o600);
    }
    while (!input.signal.aborted) {
      const time = now();
      try {
        tick(time);
        if (time - pruned > 60 * 60_000) {
          store.prune(time);
          pruned = time;
        }
        failed = false;
      } catch (cause) {
        // One log line for a run of failures, so that a full disk does not fill the journal.
        if (!failed) input.log(`The command queue could not take a sample: ${cause instanceof Error ? cause.message : String(cause)}`);
        failed = true;
        // Without a sample, nothing can end a wait.
        for (const request of requests.values()) request.answer("");
        requests.clear();
      }
      await sleep(input.intervalMs ?? INTERVAL_MS, input.signal);
    }
  } finally {
    // The open hooks get no answer, so their commands start.
    server?.stop(true);
    rmSync(socket, { force: true });
    rmSync(path, { force: true });
    store.close();
  }
}

/** The hook output for a command that waited. Claude Code and Codex give the text to the agent. */
function note(waitMs: number): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: `Ferry held this command for ${Math.round(waitMs / 1000)} s before it started, because other heavy commands ran on this box. The command itself was not slow, and it needs no second run.`,
    },
  });
}

function live(state: QueueState, sample: Sample, mode: QueueMode, unmanaged: readonly string[]): QueueLive {
  return {
    schemaVersion: 1,
    mode,
    updatedAt: new Date(sample.now).toISOString(),
    cpus: sample.cpus,
    cpuPressure: sample.cpuPressure,
    memory: { totalKiB: sample.totalKiB, availableKiB: sample.availableKiB },
    overloaded: state.overloadedSince !== null,
    commands: [...state.commands]
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((command): QueueCommand => ({
        harness: command.harness,
        agentPid: command.agentPid,
        project: printable(command.project),
        label: command.label,
        startedAt: new Date(command.startedAt).toISOString(),
        memoryKiB: command.memoryKiB,
        cores: Number(cores(command.cpuMs, sample.now - command.startedAt).toFixed(1)),
        heavy: command.heavy,
        state: command.held !== null ? (command.requested ? "waiting" : "would-wait") : command.paused ? "would-pause" : command.slowed ? "would-slow" : "running",
        reason: command.held,
        waitSeconds: Math.round(command.waitMs / 1000),
      })),
    unmanaged,
  };
}

function writeState(path: string, value: QueueLive): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function printable(path: string | null): string | null {
  return path === null ? null : replaceControlCharacters(redactUrlCredentials(redactTokens(path)));
}

function cores(cpuMs: number, durationMs: number): number {
  return cpuMs / Math.max(durationMs, 1000);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)]!;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}
