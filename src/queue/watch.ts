/**
 * The watch-only service of the command queue on a box (#328). Each second it
 * reads the shell commands of the agents and lets the policy decide. It
 * writes the live state to a file in the runtime directory, which is in
 * memory, and one row for each command that ended to
 * `~/.ferry/queue/history.sqlite`. It changes no process.
 */

import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactTokens, redactUrlCredentials } from "../manifest.ts";
import { replaceControlCharacters } from "../progress.ts";
import { EMPTY_STATE, step, type QueueState, type Sample, type SampledCommand, type TrackedCommand, type Usual } from "./scheduler.ts";
import { QUEUE_DIR, STATE_FILE, type QueueCommand, type QueueHistory, type QueueLive } from "./service.ts";

const INTERVAL_MS = 1000;
const KEEP_MS = 30 * 24 * 60 * 60_000;
/** The runs that say what a command usually needs. */
const LAST_RUNS = 20;

export class QueueStore {
  readonly #db: Database;

  constructor(home: string) {
    const directory = join(home, QUEUE_DIR);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, "history.sqlite");
    this.#db = new Database(path);
    chmodSync(path, 0o600);
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("PRAGMA busy_timeout = 2000");
    this.#db.run(`CREATE TABLE IF NOT EXISTS runs (
      started_at INTEGER NOT NULL, harness TEXT NOT NULL, project TEXT, label TEXT NOT NULL,
      duration_ms INTEGER NOT NULL, cpu_ms INTEGER NOT NULL, peak_kib INTEGER NOT NULL, heavy INTEGER NOT NULL,
      held TEXT, wait_ms INTEGER NOT NULL, slowed INTEGER NOT NULL, paused INTEGER NOT NULL)`);
    this.#db.run("CREATE INDEX IF NOT EXISTS runs_key ON runs (label, project, started_at)");
    this.#db.run("CREATE INDEX IF NOT EXISTS runs_time ON runs (started_at)");
  }

  record(command: TrackedCommand, endedAt: number): void {
    this.#db
      .query("INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        Math.round(command.startedAt), command.harness, command.project, command.label,
        Math.max(0, Math.round(endedAt - command.startedAt)), Math.round(command.cpuMs), command.peakKiB, Number(command.heavy),
        command.firstHeld, Math.round(command.waitMs), Number(command.slowed), Number(command.paused),
      );
  }

  /** The highest memory peak and the medians of the last runs in this project. */
  usual(command: Pick<SampledCommand, "label" | "project">): Usual | null {
    const rows = this.#db
      .query<{ duration_ms: number; cpu_ms: number; peak_kib: number }, [string, string | null, number]>(
        "SELECT duration_ms, cpu_ms, peak_kib FROM runs WHERE label = ? AND project IS ? ORDER BY started_at DESC LIMIT ?",
      )
      .all(command.label, command.project, LAST_RUNS);
    if (rows.length === 0) return null;
    return {
      runs: rows.length,
      peakKiB: Math.max(...rows.map((row) => row.peak_kib)),
      cores: median(rows.map((row) => cores(row.cpu_ms, row.duration_ms))),
      seconds: median(rows.map((row) => row.duration_ms / 1000)),
    };
  }

  prune(now: number): void {
    this.#db.query("DELETE FROM runs WHERE started_at < ?").run(now - KEEP_MS);
  }

  /** The numbers since `since`, and the commands that would wait longest or use the most memory. */
  history(since: number, limit = 15): QueueHistory {
    type Row = { project: string | null; label: string; duration_ms: number; cpu_ms: number; peak_kib: number; heavy: number; held: string | null; wait_ms: number; slowed: number; paused: number };
    const rows = this.#db.query<Row, [number]>("SELECT * FROM runs WHERE started_at >= ?").all(since);
    const held = rows.filter((row) => row.held !== null);
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const id = JSON.stringify([row.label, row.project]);
      groups.set(id, [...(groups.get(id) ?? []), row]);
    }
    const seconds = (list: readonly number[]) => Math.round(median(list) / 100) / 10;
    return {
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
};

export async function runQueueWatch(input: QueueWatchInput): Promise<void> {
  const now = input.now ?? Date.now;
  const store = new QueueStore(input.home);
  const path = join(input.runtimeDir, STATE_FILE);
  let state: QueueState = EMPTY_STATE;
  let last = now();
  let pruned = 0;
  let failed = false;
  try {
    while (!input.signal.aborted) {
      const time = now();
      try {
        const sample = input.sample(time);
        const next = step(state, sample, (command) => store.usual(command));
        state = next.state;
        // A command that ended was in the last sample, so its end is between the two samples.
        for (const command of next.ended) store.record(command, (last + time) / 2);
        writeState(path, live(state, sample));
        if (time - pruned > 60 * 60_000) {
          store.prune(time);
          pruned = time;
        }
        last = time;
        failed = false;
      } catch (cause) {
        // One log line for a run of failures, so that a full disk does not fill the journal.
        if (!failed) input.log(`The command queue could not take a sample: ${cause instanceof Error ? cause.message : String(cause)}`);
        failed = true;
      }
      await sleep(input.intervalMs ?? INTERVAL_MS, input.signal);
    }
  } finally {
    rmSync(path, { force: true });
    store.close();
  }
}

function live(state: QueueState, sample: Sample): QueueLive {
  return {
    schemaVersion: 1,
    mode: "watch",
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
        state: command.held !== null ? "would-wait" : command.paused ? "would-pause" : command.slowed ? "would-slow" : "running",
        reason: command.held,
        waitSeconds: Math.round(command.waitMs / 1000),
      })),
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
