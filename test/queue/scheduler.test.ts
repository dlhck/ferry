import { describe, expect, test } from "bun:test";
import { classify, EMPTY_STATE, MAX_WAIT_MS, step, type QueueState, type Sample, type SampledCommand, type Usual } from "../../src/queue/scheduler.ts";

const GIB = 1024 * 1024;

function command(id: string, over: Partial<SampledCommand> = {}): SampledCommand {
  return { id, harness: "claude", agentPid: 1, project: "/home/user/app", label: "bun test", hash: "h", startedAt: 0, cpuMs: 0, memoryKiB: 0, ...over };
}
function sample(now: number, commands: SampledCommand[], over: Partial<Sample> = {}): Sample {
  return { now, cpus: 8, totalKiB: 40 * GIB, availableKiB: 30 * GIB, cpuPressure: 0, commands, ...over };
}
const usual = (over: Partial<Usual>): Usual => ({ runs: 5, peakKiB: GIB, cores: 4, seconds: 60, ...over });
/** Run the samples and give the reason of each held command. */
function run(samples: readonly Sample[], history: (command: SampledCommand) => Usual | null = () => usual({})) {
  let state: QueueState = EMPTY_STATE;
  for (const entry of samples) state = step(state, entry, history).state;
  return { state, held: Object.fromEntries(state.commands.flatMap((entry) => (entry.held ? [[entry.id, entry.held]] : []))) };
}

describe("command queue policy", () => {
  test("a command above the CPU capacity waits, and starts when a running command ends", () => {
    const three = [command("a"), command("b", { startedAt: 1 }), command("c", { startedAt: 2 })];
    expect(run([sample(1000, three)]).held).toEqual({ c: "cpu" });

    const after = run([sample(1000, three), sample(9002, three.slice(1))]);
    expect(after.held).toEqual({});
    expect(after.state.commands.at(-1)).toMatchObject({ id: "c", firstHeld: "cpu", waitMs: 9000 });
  });

  test("a command waits when its usual peak and the growth of the running commands do not leave the reserve", () => {
    const history = () => usual({ peakKiB: 10 * GIB, cores: 1 });
    // 24 GiB free, 10 GiB for the first command, 10 GiB for the second: only 4 GiB is left, and it equals the reserve.
    const two = [command("a"), command("b", { startedAt: 1 })];
    expect(run([sample(1000, two, { availableKiB: 24 * GIB })], history).held).toEqual({});
    expect(run([sample(1000, two, { availableKiB: 23 * GIB })], history).held).toEqual({ b: "memory" });
  });

  test("the memory of a held command counts as free, because the command would not run yet", () => {
    const history = (entry: SampledCommand) => usual({ peakKiB: 10 * GIB, cores: entry.id === "a" ? 8 : 1 });
    const order = (entry: SampledCommand) => ({ ...history(entry), cores: entry.id === "a" ? 7 : 1, seconds: { a: 1, c: 2 }[entry.id] ?? 60 });
    const other = command("c", { agentPid: 3, memoryKiB: 10 * GIB });
    const first = [command("a", { startedAt: 0 }), other, command("b", { agentPid: 2, startedAt: 1 })];
    const grown = [other, command("b", { agentPid: 2, startedAt: 1, memoryKiB: 9 * GIB })];
    expect(run([sample(1000, first)], order).held).toEqual({ b: "cpu" });
    // The first command ends: b holds 9 GiB of the 5 + 9 GiB, and needs 10 GiB with a reserve of 4 GiB.
    expect(run([sample(1000, first), sample(2000, grown, { availableKiB: 5 * GIB })], order).held).toEqual({});
    expect(run([sample(1000, first), sample(2000, grown, { availableKiB: 4 * GIB })], order).held).toEqual({ b: "memory" });
  });

  test("agents take turns, so one agent with many commands does not block another", () => {
    const many = [0, 1, 2, 3].map((index) => command(`a${index}`, { startedAt: index }));
    expect(run([sample(1000, [...many, command("b", { agentPid: 2, startedAt: 10 })])]).held).toEqual({ a1: "cpu", a2: "cpu", a3: "cpu" });
  });

  test("a short command starts before a long one", () => {
    const history = (entry: SampledCommand) => usual({ cores: 8, seconds: entry.id === "long" ? 600 : 5 });
    expect(run([sample(1000, [command("long"), command("short", { startedAt: 1 })])], history).held).toEqual({ long: "cpu" });
  });

  test("each command starts after the maximum wait", () => {
    const commands = [command("a"), command("b", { startedAt: 1 }), command("c", { startedAt: 2 })];
    const { state, held } = run([sample(1000, commands), sample(MAX_WAIT_MS + 2, commands)]);
    expect(held).toEqual({});
    expect(state.commands[2]!.waitMs).toBe(MAX_WAIT_MS);
  });

  test("a command starts when no heavy command runs, because a wait would free nothing", () => {
    expect(run([sample(1000, [command("a")], { availableKiB: 0 })]).held).toEqual({});
  });

  test("in the mode on, only a request waits, and a command that runs already counts as running", () => {
    const on = (commands: SampledCommand[]) => sample(1000, commands, { mode: "on" });
    const two = [command("a"), command("b", { startedAt: 1 })];
    expect(run([on([...two, command("c", { startedAt: 2 })])]).held).toEqual({});
    expect(run([on([...two, command("c", { startedAt: 2, requested: true })])]).held).toEqual({ c: "cpu" });
  });

  test("a light command never waits, also on a full box", () => {
    expect(run([sample(1000, [command("a", { label: "git status" })], { availableKiB: 0 })], () => null).held).toEqual({});
  });

  test("the history decides after three runs, and the name before that", () => {
    expect(classify("bun test", usual({ runs: 3, peakKiB: 1000, cores: 0.5 }), 8).heavy).toBe(false);
    expect(classify("bun test", usual({ runs: 2, peakKiB: 1000, cores: 0.5 }), 8).heavy).toBe(true);
    expect(classify("bash check.sh", usual({ peakKiB: 3 * GIB }), 8).heavy).toBe(true);
    expect(classify("next dev", usual({ peakKiB: 3 * GIB }), 8).heavy).toBe(false);
  });

  test("an overload slows the heavy commands first, then pauses only the newest", () => {
    const commands = [command("old"), command("new", { startedAt: 5 }), command("light", { label: "ls", startedAt: 9 })];
    const history = (entry: SampledCommand) => (entry.label === "ls" ? null : usual({}));
    const at = (now: number) => sample(now, commands, { cpuPressure: 95 });
    const marks = (samples: Sample[]) => run(samples, history).state.commands.map((entry) => [entry.id, entry.slowed, entry.paused]);

    expect(marks([at(0), at(9_000)])).toEqual([["old", false, false], ["new", false, false], ["light", false, false]]);
    expect(marks([at(0), at(10_000)])).toEqual([["old", true, false], ["new", true, false], ["light", false, false]]);
    expect(marks([at(0), at(30_000)])).toEqual([["old", true, false], ["new", true, true], ["light", false, false]]);
    // A calm sample starts the count again.
    expect(marks([at(0), sample(5_000, commands), at(10_000)])[0]).toEqual(["old", false, false]);
  });

  test("a command that ended keeps its highest memory and CPU time", () => {
    const first = step(EMPTY_STATE, sample(0, [command("a", { memoryKiB: 500, cpuMs: 900 })]), () => null);
    const second = step(first.state, sample(1000, [command("a", { memoryKiB: 100, cpuMs: 200 })]), () => null);
    expect(step(second.state, sample(2000, []), () => null).ended).toMatchObject([{ id: "a", peakKiB: 500, cpuMs: 900 }]);
  });
});
