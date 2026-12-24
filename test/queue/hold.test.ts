import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addCodexQueueHookScript, queueHookCommand, removeQueueHookScript, SOCKET_FILE, withQueueHook } from "../../src/queue/hooks.ts";
import type { SampledCommand } from "../../src/queue/scheduler.ts";
import type { QueueLive } from "../../src/queue/service.ts";
import { readHistory, runQueueWatch } from "../../src/queue/watch.ts";
import { BUILTIN_HARNESSES } from "../../src/registry/builtin.ts";

const GIB = 1024 * 1024;
const roots: string[] = [];
const stops: (() => Promise<void>)[] = [];
function temporary(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ferry-hold-")));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const command = (id: string, over: Partial<SampledCommand> = {}): SampledCommand => ({
  id, harness: "claude", agentPid: 1, project: "/app", label: "bun test", hash: "h", startedAt: 0, cpuMs: 4000, memoryKiB: GIB, ...over,
});

async function until<T>(read: () => T | undefined | false | null): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const value = read();
    if (value) return value;
    await Bun.sleep(5);
  }
  throw new Error("the state did not come");
}

/** The service with a fake process list and a fake clock. A full box has 4 CPUs and one heavy command of agent 1. */
async function service(agent: { agentPid: number; nested: boolean } | null = { agentPid: 2, nested: false }) {
  const home = temporary();
  const box = { now: 1000, commands: [command("a")] as SampledCommand[], fail: false };
  const controller = new AbortController();
  const done = runQueueWatch({
    home, runtimeDir: home, signal: controller.signal, intervalMs: 5, now: () => box.now, log: () => {},
    hold: { agentOf: () => agent, projectOf: (cwd) => cwd },
    sample: (now) => {
      if (box.fail) throw new Error("no sample");
      return { now, cpus: 4, totalKiB: 40 * GIB, availableKiB: 30 * GIB, cpuPressure: 1, commands: box.commands };
    },
  });
  const stop = async () => {
    controller.abort();
    await done;
  };
  stops.push(stop);
  await until(() => existsSync(join(home, SOCKET_FILE)) && existsSync(join(home, "ferry-command-queue.json")));
  const live = (): QueueLive => JSON.parse(readFileSync(join(home, "ferry-command-queue.json"), "utf8"));
  return { home, box, stop, live };
}

/** Run the hook as a harness does. */
function hook(home: string, text: string, harness: "claude" | "codex" = "claude") {
  const child = Bun.spawn(["sh", "-c", queueHookCommand(harness)], {
    env: { PATH: process.env.PATH, XDG_RUNTIME_DIR: home },
    stdin: new Blob([JSON.stringify({ cwd: "/app", tool_name: "Bash", tool_input: { command: text } })]),
    stdout: "pipe", stderr: "pipe",
  });
  return { child, result: Promise.all([new Response(child.stdout).text(), child.exited]).then(([stdout, status]) => ({ stdout, status })) };
}
const waiting = (live: () => QueueLive) => until(() => live().commands.find((entry) => entry.state === "waiting"));

describe("the hold of a command", () => {
  test("a heavy command waits until the box has room, and the agent and the history get the wait", async () => {
    const { home, box, live } = await service();
    const held = hook(home, "bun test --secret-argument");

    expect(await waiting(live)).toMatchObject({ harness: "claude", agentPid: 2, project: "/app", label: "bun test", reason: "cpu" });
    expect(JSON.stringify(live())).not.toContain("secret-argument");
    box.now = 41_000;
    box.commands = [];
    const { stdout, status } = await held.result;
    expect(status).toBe(0);
    const { hookSpecificOutput: output } = JSON.parse(stdout);
    expect(output.additionalContext).toContain("Ferry held this command for 40 s");
    // Without a decision, the permission rules of the user apply as before.
    expect(Object.keys(output)).toEqual(["hookEventName", "additionalContext"]);

    box.commands = [command("b", { agentPid: 2, startedAt: 41_100 })];
    await until(() => live().commands.length === 1 && live().commands[0]!.memoryKiB === GIB);
    expect(live()).toMatchObject({ mode: "on", unmanaged: [], commands: [{ state: "running", waitSeconds: 40 }] });
    box.now = 50_000;
    box.commands = [];
    await until(() => live().commands.length === 0);
    expect(readHistory(home, 0)).toMatchObject({ mode: "on", runs: 2, held: { runs: 1, longestSeconds: 40 } });
  });

  test("a light command, a command of a nested agent, and a call outside an agent start immediately", async () => {
    const answer = { stdout: "", status: 0 };
    expect(await hook((await service()).home, "git status").result).toEqual(answer);
    expect(await hook((await service({ agentPid: 2, nested: true })).home, "bun test").result).toEqual(answer);
    expect(await hook((await service(null)).home, "bun test").result).toEqual(answer);
  });

  test("an admitted command keeps its place until it starts, and gives it back when it never starts", async () => {
    const { home, box, live } = await service();
    box.commands = [];
    await until(() => live().commands.length === 0);
    expect((await hook(home, "bun test").result).stdout).toBe("");
    const next = hook(home, "tsc", "codex");
    expect(await waiting(live)).toMatchObject({ harness: "codex", label: "tsc" });
    box.now += 16_000;
    expect((await next.result).status).toBe(0);
  });

  test("a hook that the user stops leaves the queue", async () => {
    const { home, live } = await service();
    const held = hook(home, "bun test");
    await waiting(live);
    // curl is a child of the shell, so end the group of both.
    Bun.spawnSync(["pkill", "-P", String(held.child.pid)]);
    expect((await held.result).status).toBe(0);
    await until(() => live().commands.every((entry) => entry.state !== "waiting"));
  });

  test("a stopped service, a failed sample, and a missing service let the command start", async () => {
    const first = await service();
    const held = hook(first.home, "bun test");
    await waiting(first.live);
    await first.stop();
    expect((await held.result).status).toBe(0);
    expect(existsSync(join(first.home, SOCKET_FILE))).toBe(false);
    expect(await hook(first.home, "bun test").result).toEqual({ stdout: "", status: 0 });

    const second = await service();
    const other = hook(second.home, "bun test");
    await waiting(second.live);
    second.box.fail = true;
    expect(await other.result).toEqual({ stdout: "", status: 0 });
  });

  test("an agent that sends no request is reported", async () => {
    const { box, live } = await service();
    box.commands = [command("c", { harness: "codex", agentPid: 9, startedAt: 2000 })];
    await until(() => live().unmanaged.length === 1);
    expect(live().unmanaged).toEqual(["codex"]);
  });

  test("an agent whose nested agent sends a request is not reported", async () => {
    const { home, box, live } = await service({ agentPid: 9, nested: true });
    await hook(home, "bun test").result;
    box.commands = [command("c", { agentPid: 9, startedAt: 2000 })];
    await until(() => live().commands[0]?.agentPid === 9);
    expect(live().unmanaged).toEqual([]);
  });
});

describe("the hooks in the settings", () => {
  const own = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "own" }] }] };

  test("the Claude hook goes after the hooks of the user, and only into existing settings", () => {
    const settings = [{ harness: "claude", bytes: Buffer.from(JSON.stringify({ model: "opus", hooks: own })) }];
    const result = JSON.parse(Buffer.from(withQueueHook(settings, BUILTIN_HARNESSES)![0]!.bytes).toString());
    expect(result.model).toBe("opus");
    expect(result.hooks.PreToolUse).toHaveLength(2);
    expect(result.hooks.PreToolUse[1].hooks[0].command).toBe(queueHookCommand("claude"));
    expect(withQueueHook([], BUILTIN_HARNESSES)).toBeNull();
  });

  test("the Codex hook is in the file one time, and the removal keeps the other hooks", () => {
    const path = join(temporary(), ".codex/hooks.json");
    const run = (script: string) => Bun.spawnSync(["sh", "-c", script]).stdout.toString();
    mkdirSync(join(path, ".."));
    writeFileSync(path, JSON.stringify({ hooks: own }));

    expect(run(addCodexQueueHookScript(path))).toBe("W\n");
    expect(run(addCodexQueueHookScript(path))).toBe("");
    expect(JSON.parse(readFileSync(path, "utf8")).hooks.PreToolUse).toHaveLength(2);
    expect(run(removeQueueHookScript(path, "codex"))).toBe("W\n");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ hooks: own });
  });
});
