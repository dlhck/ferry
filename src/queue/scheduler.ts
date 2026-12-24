/**
 * The policy of the command queue (#328), without I/O. In watch-only mode,
 * the service gives it one sample each second, and it records which commands
 * the queue would hold, slow down, or pause. It changes no process.
 *
 * A held command runs in watch-only mode. The policy takes the memory of a
 * held command out of the sample, as if the command did not run yet.
 */

/** What a command usually needs, from its last runs. */
export type Usual = { readonly runs: number; readonly peakKiB: number; readonly cores: number; readonly seconds: number };

export type SampledCommand = {
  /** The pid and the start time, so a pid that the kernel uses again is a new command. */
  readonly id: string;
  readonly harness: string;
  readonly agentPid: number;
  readonly project: string | null;
  readonly label: string;
  readonly startedAt: number;
  readonly cpuMs: number;
  readonly memoryKiB: number;
};

export type Sample = {
  readonly now: number;
  readonly cpus: number;
  readonly totalKiB: number;
  readonly availableKiB: number;
  /** `some avg10` of /proc/pressure/cpu, or null when the kernel does not report it. */
  readonly cpuPressure: number | null;
  readonly commands: readonly SampledCommand[];
};

export type HoldReason = "cpu" | "memory";

export type TrackedCommand = SampledCommand & {
  readonly peakKiB: number;
  /** Heavy commands take part in the queue. All other commands start immediately. */
  readonly heavy: boolean;
  readonly expected: Usual;
  /** Why the queue would hold the command now, or null. */
  readonly held: HoldReason | null;
  /** The first reason of the hold, or null for a command that would start immediately. */
  readonly firstHeld: HoldReason | null;
  /** How long the queue would have held the command, up to now. */
  readonly waitMs: number;
  readonly slowed: boolean;
  readonly paused: boolean;
};

export type QueueState = {
  readonly commands: readonly TrackedCommand[];
  /** The time when the box became overloaded, or null. */
  readonly overloadedSince: number | null;
};

export const EMPTY_STATE: QueueState = { commands: [], overloadedSince: null };

/** A command starts after this time, also on a full box. It is below the shortest background limit of the harnesses. */
export const MAX_WAIT_MS = 5 * 60_000;
/** The history decides after this number of runs. Before that, the label decides. */
const KNOWN_RUNS = 3;
const HEAVY_PEAK_KIB = 2 * 1024 * 1024;
const HEAVY_CORES = 2;
/** The part of the memory that stays free. */
const RESERVE = 0.1;
const OVERLOAD_PRESSURE = 80;
const SLOW_AFTER_MS = 10_000;
const PAUSE_AFTER_MS = 30_000;

const HEAVY_WORDS =
  /(^|[ :._-])(tests?|vitest|jest|pytest|playwright|cypress|e2e|tsc|typecheck|type-check|build|compile|webpack|turbo|nx|gradle|gradlew|mvn|cargo|chromium|chrome)($|[ :._-])/;
/** A dev server or a watcher runs until someone stops it, so the queue never holds or pauses it. */
const LONG_RUNNING = /(^|[ :._-])(dev|serve|start|watch|preview|storybook)$/;

export function heavyLabel(label: string): boolean {
  return HEAVY_WORDS.test(label) && !LONG_RUNNING.test(label);
}

/** Decide from the history if a command is heavy, and what it needs. */
export function classify(label: string, history: Usual | null, cpus: number): { readonly heavy: boolean; readonly expected: Usual } {
  if (history !== null && history.runs >= KNOWN_RUNS) {
    const heavy = !LONG_RUNNING.test(label) && (history.peakKiB >= HEAVY_PEAK_KIB || history.cores >= HEAVY_CORES);
    return { heavy, expected: history };
  }
  return { heavy: heavyLabel(label), expected: { runs: history?.runs ?? 0, peakKiB: HEAVY_PEAK_KIB, cores: Math.min(4, cpus), seconds: 60 } };
}

/**
 * Apply one sample. `ended` has the commands that the sample no longer has.
 * `history` gives the usual need of a command that the state does not have yet.
 */
export function step(
  state: QueueState,
  sample: Sample,
  history: (command: SampledCommand) => Usual | null,
): { readonly state: QueueState; readonly ended: readonly TrackedCommand[] } {
  const before = new Map(state.commands.map((command) => [command.id, command]));
  const present = new Set(sample.commands.map((command) => command.id));
  const ended = state.commands.filter((command) => !present.has(command.id));

  const fresh = new Set<string>();
  const commands = sample.commands.map((command): TrackedCommand => {
    const old = before.get(command.id);
    // The CPU time falls when a child ends and its parent does not wait for it, so the highest value counts.
    if (old) return { ...old, ...command, cpuMs: Math.max(old.cpuMs, command.cpuMs), peakKiB: Math.max(old.peakKiB, command.memoryKiB) };
    fresh.add(command.id);
    const { heavy, expected } = classify(command.label, history(command), sample.cpus);
    return { ...command, peakKiB: command.memoryKiB, heavy, expected, held: null, firstHeld: null, waitMs: 0, slowed: false, paused: false };
  });

  const waiting = (command: TrackedCommand) => fresh.has(command.id) || command.held !== null;
  const heavy = commands.filter((command) => command.heavy);
  const running = heavy.filter((command) => !waiting(command));
  const queue = heavy.filter(waiting);
  const decided = new Map<string, TrackedCommand>();
  // Agents take turns: the agent with the fewest running heavy commands is first, then the shortest command, then the oldest.
  while (queue.length > 0) {
    const turns = (command: TrackedCommand) => running.filter((other) => other.agentPid === command.agentPid).length;
    queue.sort((a, b) => turns(a) - turns(b) || a.expected.seconds - b.expected.seconds || a.startedAt - b.startedAt);
    const next = queue.shift()!;
    const waitMs = fresh.has(next.id) ? 0 : sample.now - next.startedAt;
    const reason = waitMs >= MAX_WAIT_MS ? null : blocked(next, running, [next, ...queue, ...[...decided.values()].filter((other) => other.held !== null)], sample);
    decided.set(next.id, { ...next, held: reason, firstHeld: next.firstHeld ?? reason, waitMs });
    if (reason === null) running.push(next);
  }

  const reserve = sample.totalKiB * RESERVE;
  const overloaded = (sample.cpuPressure ?? 0) >= OVERLOAD_PRESSURE || sample.availableKiB < reserve;
  const overloadedSince = overloaded ? (state.overloadedSince ?? sample.now) : null;
  const overloadMs = overloadedSince === null ? 0 : sample.now - overloadedSince;
  const slow = overloadMs >= SLOW_AFTER_MS;
  // Only the newest heavy command, and never the only one.
  const newest = overloadMs >= PAUSE_AFTER_MS && running.length > 1 ? running.reduce((a, b) => (b.startedAt > a.startedAt ? b : a)).id : null;
  const runningIds = new Set(running.map((command) => command.id));
  return {
    state: {
      overloadedSince,
      commands: commands.map((command) => {
        const next = decided.get(command.id) ?? command;
        return { ...next, slowed: next.slowed || (slow && runningIds.has(next.id)), paused: next.paused || next.id === newest };
      }),
    },
    ended,
  };
}

/** Why `command` cannot start next to the `running` heavy commands, or null. `held` has all commands that do not run yet, with `command`. */
function blocked(command: TrackedCommand, running: readonly TrackedCommand[], held: readonly TrackedCommand[], sample: Sample): HoldReason | null {
  const available = sample.availableKiB + held.reduce((sum, other) => sum + other.memoryKiB, 0);
  const growth = running.reduce((sum, other) => sum + Math.max(0, other.expected.peakKiB - other.memoryKiB), 0);
  if (available - growth - command.expected.peakKiB < sample.totalKiB * RESERVE) return "memory";
  // One heavy command can always use the CPUs, also when it needs more than the box has.
  const cores = running.reduce((sum, other) => sum + other.expected.cores, 0);
  return running.length > 0 && cores + command.expected.cores > sample.cpus ? "cpu" : null;
}
