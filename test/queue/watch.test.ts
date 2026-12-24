import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { psLines, runPs } from "../../src/ps.ts";
import { commandHash } from "../../src/queue/label.ts";
import { ProcessReader } from "../../src/queue/processes.ts";
import type { Sample, SampledCommand } from "../../src/queue/scheduler.ts";
import {
  DISABLE_QUEUE_COMMAND, enableQueueCommand, parseDays, parseQueueState, QUEUE_STATE_COMMAND, queueReportLines, RESTART_QUEUE_COMMAND, runQueueReport,
} from "../../src/queue/service.ts";
import { QueueStore, readHistory, runQueueWatch } from "../../src/queue/watch.ts";
import { BUILTIN_HARNESSES } from "../../src/registry/builtin.ts";

const roots: string[] = [];
function temporary(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ferry-queue-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Entry = { ppid: number; args: string[]; env?: string[]; cwd?: string; start?: number; cpu?: number; memory?: number };

/** A `/proc` with the given processes. The uid is the user of the test. */
function proc(processes: Record<number, Entry>): string {
  const root = temporary();
  writeFileSync(join(root, "stat"), "cpu 1 2 3\nbtime 1000\n");
  writeFileSync(join(root, "meminfo"), "MemTotal:  1000 kB\nMemAvailable:  600 kB\n");
  mkdirSync(join(root, "pressure"));
  writeFileSync(join(root, "pressure", "cpu"), "some avg10=12.50 avg60=1.00 avg300=1.00 total=1\n");
  for (const [pid, entry] of Object.entries(processes)) {
    const directory = join(root, pid);
    mkdirSync(directory);
    const fields = ["S", entry.ppid, ...Array(9).fill(0), entry.cpu ?? 0, 0, 0, 0, 20, 0, 1, 0, entry.start ?? 100, 0];
    writeFileSync(join(directory, "stat"), `${pid} (na) me) ${fields.join(" ")}\n`);
    writeFileSync(join(directory, "cmdline"), entry.args.map((arg) => `${arg}\0`).join(""));
    writeFileSync(join(directory, "environ"), (entry.env ?? []).map((value) => `${value}\0`).join(""));
    writeFileSync(join(directory, "status"), `Name:\tx\nRssAnon:\t${entry.memory ?? 0} kB\nRssFile:\t999 kB\nRssShmem:\t1 kB\n`);
    symlinkSync(entry.cwd ?? "/", join(directory, "cwd"));
  }
  return root;
}

const claudeShell = (command: string) => ["/bin/bash", "-c", `source /home/user/.claude/shell-snapshots/x.sh && eval '${command.replaceAll("'", `'"'"'`)}' < /dev/null && pwd -P >| /tmp/cwd`];

describe("ProcessReader", () => {
  test("finds the Claude commands with the memory and CPU time of their children, and no hook or MCP server", () => {
    const root = proc({
      10: { ppid: 1, args: ["claude", "--output-format", "stream-json"] },
      11: { ppid: 10, args: claudeShell("echo 'a' && bun test"), start: 200, cpu: 5, memory: 100 },
      12: { ppid: 11, args: ["bun", "test"], cpu: 20, memory: 300 },
      13: { ppid: 10, args: ["/bin/sh", "-c", "some-hook"] },
      14: { ppid: 10, args: ["node", "mcp-server.js"] },
      20: { ppid: 1, args: claudeShell("bun test") },
    });
    const sample = new ProcessReader(BUILTIN_HARNESSES, root).sample(5);

    expect(sample).toMatchObject({ now: 5, totalKiB: 1000, availableKiB: 600, cpuPressure: 12.5 });
    expect(sample.commands).toEqual([
      { id: "11:200", harness: "claude", agentPid: 10, label: "bun test", hash: commandHash("echo a && bun test"), project: "/", startedAt: 1_002_000, cpuMs: 250, memoryKiB: 402 },
    ]);
  });

  test("finds the Codex commands by their tool call, with a shell, without a shell, and in the sandbox", () => {
    const env = (id: string) => ["PATH=/bin", `CODEX_TOOL_CALL_ID=${id}`];
    const root = proc({
      10: { ppid: 1, args: ["/opt/codex", "app-server"] },
      11: { ppid: 10, args: ["/bin/bash", "-lc", "bun test | tail"], env: env("a") },
      12: { ppid: 10, args: ["cargo", "build"], env: env("b") },
      13: { ppid: 10, args: ["codex-linux-sandbox", "--sandbox-policy-cwd", "/x", "--", "/bin/bash", "-lc", "tsc --noEmit"], env: env("c") },
      14: { ppid: 10, args: ["sh", "-c", "mcp-server"], env: ["PATH=/bin"] },
      // With a snapshot of the login shell, the command is at the end of a setup script.
      15: { ppid: 10, args: ["codex-linux-sandbox", "--", "/bin/bash", "-c", `__CODEX_SNAPSHOT_OVERRIDE_SET_0="\${A+x}"\nbuiltin unset A\n\nexec '/bin/bash' -c 'make x; echo '"'"'a'"'"''`], env: env("e") },
      // Codex in a Claude command: only the command of the outer agent counts.
      30: { ppid: 1, args: ["claude"] },
      31: { ppid: 30, args: claudeShell("codex exec x") },
      32: { ppid: 31, args: ["codex", "exec", "x"] },
      33: { ppid: 32, args: ["sleep", "1"], env: env("d") },
    });

    expect(new ProcessReader(BUILTIN_HARNESSES, root).sample(0).commands.map((command) => `${command.harness}: ${command.label}`).sort()).toEqual([
      "claude: codex", "codex: bun test", "codex: cargo build", "codex: make x", "codex: tsc",
    ]);
    expect(new ProcessReader(BUILTIN_HARNESSES, root).sample(0).commands.map((command) => command.hash)).toContain(commandHash("make x; echo 'a'"));
  });

  test("a linked worktree has the project of its main checkout", () => {
    const home = temporary();
    mkdirSync(join(home, "app", ".git", "worktrees", "one"), { recursive: true });
    mkdirSync(join(home, "trees", "one", "src"), { recursive: true });
    writeFileSync(join(home, "trees", "one", ".git"), `gitdir: ${home}/app/.git/worktrees/one\n`);
    const root = proc({
      10: { ppid: 1, args: ["claude"] },
      11: { ppid: 10, args: claudeShell("ls"), cwd: join(home, "trees", "one", "src") },
      12: { ppid: 10, args: claudeShell("ls"), cwd: join(home, "app") },
    });

    expect(new ProcessReader(BUILTIN_HARNESSES, root).sample(0).commands.map((command) => command.project)).toEqual([join(home, "app"), join(home, "app")]);
  });
});

const GIB = 1024 * 1024;
const command = (id: string, over: Partial<SampledCommand> = {}): SampledCommand => ({
  id, harness: "claude", agentPid: 1, project: "/home/user/app", label: "bun test", hash: "h", startedAt: 0, cpuMs: 4000, memoryKiB: GIB, ...over,
});

/** Run the service over the given samples, one for each second, then stop it. */
async function watch(home: string, samples: readonly (readonly SampledCommand[])[], look: (state: string, index: number) => void = () => {}) {
  const controller = new AbortController();
  const state = join(home, "ferry-command-queue.json");
  let index = 0;
  await runQueueWatch({
    home, runtimeDir: home, signal: controller.signal, intervalMs: 0, now: () => index * 1000, log: (line) => { throw new Error(line); },
    sample: (now): Sample => {
      if (index > 0) look(readFileSync(state, "utf8"), index - 1);
      const commands = samples[index] ?? [];
      index += 1;
      if (index >= samples.length) controller.abort();
      return { now, cpus: 4, totalKiB: 40 * GIB, availableKiB: 30 * GIB, cpuPressure: 1, commands };
    },
  });
  return state;
}

describe("runQueueWatch", () => {
  test("writes the live decisions and records each command that ended, with files only for the user", async () => {
    const home = temporary();
    const both = [command("a"), command("b", { startedAt: 1, agentPid: 2, label: "tsc" })];
    const states: { commands: { label: string; state: string; reason: string | null }[] }[] = [];
    const state = await watch(home, [both, both, [both[1]!], [], []], (text) => states.push(JSON.parse(text)));

    expect(states[0]!.commands.map((entry) => [entry.label, entry.state, entry.reason])).toEqual([["bun test", "running", null], ["tsc", "would-wait", "cpu"]]);
    expect(states[2]!.commands.map((entry) => [entry.label, entry.state])).toEqual([["tsc", "running"]]);
    // A stopped service leaves no old state.
    expect(existsSync(state)).toBe(false);
    expect(statSync(join(home, ".ferry/queue")).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, ".ferry/queue/history.sqlite")).mode & 0o777).toBe(0o600);
    expect(readHistory(home, 0)).toMatchObject({
      runs: 2, heavy: 2, held: { runs: 1, longestSeconds: 2 },
      commands: [{ label: "tsc", held: 1, waitSeconds: 2, peakKiB: GIB }, { label: "bun test", held: 0, waitSeconds: 0 }],
    });
  });

  test("the usual need comes from the runs of the same command in the same project, and old runs go", () => {
    const store = new QueueStore(temporary());
    const tracked = { ...command("a"), peakKiB: 5, heavy: true, expected: { runs: 0, peakKiB: 0, cores: 0, seconds: 0 }, held: null, firstHeld: null, waitMs: 0, slowed: false, paused: false };
    store.record({ ...tracked, peakKiB: 9 }, 2000);
    store.record({ ...tracked, startedAt: 10_000 }, 14_000);
    store.record({ ...tracked, project: "/other", peakKiB: 99 }, 2000);

    expect(store.usual(command("x"))).toEqual({ runs: 2, peakKiB: 9, cores: 1, seconds: 2 });
    // A large run with a name that different commands share says nothing about a small one.
    for (const label of ["python3", "other"]) {
      store.record({ ...tracked, label }, 2000);
      expect(store.usual(command("x", { label, hash: "other" }))).toBeNull();
    }
    expect(store.usual(command("x", { label: "ls", hash: "other" }))).toBeNull();
    store.prune(30 * 24 * 60 * 60_000 + 5000);
    expect(store.usual(command("x"))?.runs).toBe(1);
    store.close();
  });

  test("after three runs of exactly this command, its own history counts, and the text is not in the files", () => {
    const home = temporary();
    const store = new QueueStore(home);
    const tracked = { ...command("a", { label: "wrapper" }), peakKiB: 9, heavy: true, expected: { runs: 0, peakKiB: 0, cores: 0, seconds: 0 }, held: null, firstHeld: null, waitMs: 0, slowed: false, paused: false };
    const small = command("x", { label: "wrapper", hash: commandHash("wrapper status") });
    store.record(tracked, 2000);
    for (let run = 1; run <= 3; run += 1) {
      expect(store.usual(small)?.peakKiB).toBe(9);
      store.record({ ...tracked, ...small, peakKiB: 1 }, 2000);
    }
    expect(store.usual(small)).toMatchObject({ runs: 3, peakKiB: 1 });
    // The exact history also works for a name without a shared one.
    expect(store.usual({ ...small, label: "other" })?.runs).toBe(3);
    store.close();
    expect(new QueueStore(home).usual(small)?.peakKiB).toBe(1);
    expect(statSync(join(home, ".ferry/queue/secret")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(home, ".ferry/queue/history.sqlite")).includes(small.hash)).toBe(false);
  });

  test("a history with only one of the new columns gets the other one", () => {
    const home = temporary();
    new QueueStore(home).close();
    const db = new Database(join(home, ".ferry/queue/history.sqlite"));
    db.run("DROP INDEX runs_exact");
    db.run("ALTER TABLE runs DROP COLUMN key");
    db.close();
    expect(readHistory(home, 0)).toMatchObject({ runs: 0 });
  });

  test("a history of 0.14.0 gets the new columns, and the numbers of the two modes do not mix", () => {
    const home = temporary();
    mkdirSync(join(home, ".ferry/queue"), { recursive: true });
    const old = new Database(join(home, ".ferry/queue/history.sqlite"));
    old.run(`CREATE TABLE runs (started_at INTEGER NOT NULL, harness TEXT NOT NULL, project TEXT, label TEXT NOT NULL, duration_ms INTEGER NOT NULL,
      cpu_ms INTEGER NOT NULL, peak_kib INTEGER NOT NULL, heavy INTEGER NOT NULL, held TEXT, wait_ms INTEGER NOT NULL, slowed INTEGER NOT NULL, paused INTEGER NOT NULL)`);
    old.run("INSERT INTO runs VALUES (1, 'claude', '/p', 'tsc', 1000, 1000, 5, 1, 'cpu', 9000, 0, 0)");
    old.close();
    expect(readHistory(home, 0)).toMatchObject({ mode: "watch", runs: 1, held: { runs: 1 } });

    const store = new QueueStore(home);
    store.record({ ...command("a", { startedAt: 5000 }), peakKiB: 5, heavy: true, expected: { runs: 0, peakKiB: 0, cores: 0, seconds: 0 }, held: null, firstHeld: null, waitMs: 0, slowed: false, paused: false }, 6000, "on");
    store.close();
    expect(readHistory(home, 0)).toMatchObject({ mode: "on", runs: 1, held: { runs: 0 } });
  });

  test("a box without a history gives null, and the read creates no file", () => {
    const home = temporary();
    expect(readHistory(home, 0)).toBeNull();
    expect(existsSync(join(home, ".ferry"))).toBe(false);
  });
});

/** A box home with a fake systemctl and a fake Ferry. */
function box(help: string | null = "Usage: ferry queue-watch [options]") {
  const home = temporary();
  const bin = join(home, "bin");
  mkdirSync(bin);
  const calls = join(home, "systemctl.log");
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n`);
  chmodSync(join(bin, "systemctl"), 0o755);
  if (help !== null) {
    mkdirSync(join(home, ".ferry"));
    writeFileSync(join(home, ".ferry", "box.json"), "{}\n");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(join(home, ".local", "bin", "ferry"), `#!/bin/sh\necho '${help}'\n`);
    chmodSync(join(home, ".local", "bin", "ferry"), 0o755);
  }
  const run = (script: string) => {
    rmSync(calls, { force: true });
    const result = Bun.spawnSync(["sh", "-c", script], { env: { HOME: home, XDG_RUNTIME_DIR: home, PATH: `${bin}:/usr/bin:/bin` } });
    return { status: result.exitCode, stdout: result.stdout.toString().trim(), calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
  };
  return { home, run, unit: join(home, ".config/systemd/user/ferry-command-queue.service") };
}

describe("the box service", () => {
  test("a sync installs the unit, a second sync does not restart it, and the removal deletes the history", () => {
    const { home, run, unit } = box();
    const enable = enableQueueCommand(home, []);

    expect(run(enable)).toMatchObject({ status: 0, stdout: "running" });
    expect(readFileSync(unit, "utf8")).toContain(`ExecStart="${home}/.local/bin/ferry" queue-watch\n`);
    expect(run(enable).calls).toEqual(["--user enable --now ferry-command-queue.service", "--user is-active --quiet ferry-command-queue.service"]);
    expect(run(RESTART_QUEUE_COMMAND).calls).toEqual(["--user try-restart ferry-command-queue.service"]);

    mkdirSync(join(home, ".ferry/queue"));
    expect(run(DISABLE_QUEUE_COMMAND)).toMatchObject({ status: 0, stdout: "removed" });
    expect([unit, join(home, ".ferry/queue")].map(existsSync)).toEqual([false, false]);
    expect(run(DISABLE_QUEUE_COMMAND)).toEqual({ status: 0, stdout: "", calls: [] });
    expect(run(RESTART_QUEUE_COMMAND)).toEqual({ status: 0, stdout: "", calls: [] });
  });

  test("the mode on starts the service with --hold and adds the Codex hook, and the mode watch and the removal take the hook away", () => {
    const { home, run, unit } = box("Usage: ferry queue-watch [options] --hold");
    const hooks = join(home, ".codex/hooks.json");
    const enable = (mode: "on" | "watch") => run(enableQueueCommand(home, [], mode, hooks));

    expect(enable("on")).toMatchObject({ status: 0, stdout: "running" });
    expect(readFileSync(unit, "utf8")).toContain("queue-watch --hold\n");
    expect(readFileSync(hooks, "utf8")).toContain("/hold/codex/");
    expect(enable("watch").calls).toContain("--user restart ferry-command-queue.service");
    expect(JSON.parse(readFileSync(hooks, "utf8"))).toEqual({});

    enable("on");
    expect(run(DISABLE_QUEUE_COMMAND)).toMatchObject({ status: 0, stdout: "removed" });
    expect(JSON.parse(readFileSync(hooks, "utf8"))).toEqual({});
  });

  test("a Ferry with only the watch-only mode does not get the mode on", () => {
    const { home, run, unit } = box();
    expect(run(enableQueueCommand(home, [], "on"))).toEqual({ status: 0, stdout: "old", calls: [] });
    expect(existsSync(unit)).toBe(false);
  });

  test("a box without Ferry, or with an old Ferry, gets no unit", () => {
    for (const [help, answer] of [[null, "missing"], ["Usage: ferry [options] [command]", "old"]] as const) {
      const { home, run, unit } = box(help);
      expect(run(enableQueueCommand(home, []))).toEqual({ status: 0, stdout: answer, calls: [] });
      expect(existsSync(unit)).toBe(false);
    }
  });
});

describe("the reports", () => {
  const live = {
    schemaVersion: 1, mode: "watch", updatedAt: "2026-01-02T12:00:00.000Z", cpus: 4, cpuPressure: 3, memory: { totalKiB: 10, availableKiB: 5 }, overloaded: false,
    commands: [{ harness: "claude", agentPid: 7, project: "/home/user/app", label: "bun test", startedAt: "2026-01-02T11:59:00.000Z", memoryKiB: 2048, cores: 1.5, heavy: true, state: "would-wait", reason: "cpu", waitSeconds: 12 }],
    unmanaged: [] as string[],
  };
  const config = (queue: boolean) => ({
    version: 1 as const,
    boxes: [{ name: "a", host: { transport: "ssh" as const, destination: "user@box-a.example" }, ...(queue ? { commandQueue: "watch" as const } : {}) }],
  });

  test("ferry ps reads the state file of the box, and only with command_queue", async () => {
    const { home, run } = box();
    writeFileSync(join(home, "ferry-command-queue.json"), JSON.stringify(live));
    const commands: string[] = [];
    const ps = (queue: boolean, stdout: string) => runPs([], {
      harnesses: [], readConfig: () => config(queue),
      createLink: () => ({ run: async (command) => (commands.push(command), { ok: true, address: "a", stdout, stderr: "" }) }),
    });

    const on = await ps(true, run(QUEUE_STATE_COMMAND).stdout);
    expect(on.boxes[0]!.queue).toEqual(live as never);
    expect(psLines(on).join("\n")).toContain("would wait for cpu (12 s)");
    const holding = { ...live, mode: "on", unmanaged: ["codex"], commands: [{ ...live.commands[0], state: "waiting" }] };
    const text = psLines(await ps(true, `queue 1 ${JSON.stringify(holding)}`)).join("\n");
    expect(text).toContain("Command queue: 0 running, 1 waiting");
    expect(text).toContain("waits for cpu (12 s)");
    expect(text).toContain("Open /hooks in Codex on the box");
    expect((await ps(false, "")).boxes[0]).not.toHaveProperty("queue");
    expect(commands.map((command) => command.includes(QUEUE_STATE_COMMAND))).toEqual([true, true, false]);
    expect(psLines(await ps(true, "")).at(-1)).toContain("ferry-command-queue.service does not run");
  });

  test("an old state counts as a stopped service, and a token of the box does not reach the report", () => {
    expect(parseQueueState(`queue 31 ${JSON.stringify(live)}`)).toBeNull();
    expect(parseQueueState("queue 1 {broken}")).toBeNull();
    const token = `ghp_${"a".repeat(36)}`;
    const text = JSON.stringify(parseQueueState(`queue 1 ${JSON.stringify({ ...live, extra: token, commands: [{ ...live.commands[0], label: token }] })}`));
    expect(text).not.toContain(token);
  });

  test("ferry queue shows the history, and the reason for a box without one", async () => {
    const history = { mode: "watch", since: "x", runs: 9, heavy: 3, held: { runs: 2, medianSeconds: 5, longestSeconds: 40 }, slowed: 1, paused: 0, commands: [{ label: "tsc", project: "/p", runs: 4, held: 2, waitSeconds: 45, medianSeconds: 12.5, peakKiB: 3 * GIB, cores: 2.1 }] };
    const report = async (queue: boolean, stdout: string) =>
      queueReportLines(await runQueueReport([], 7, { readConfig: () => config(queue), createLink: () => ({ run: async () => ({ ok: true, address: "a", stdout, stderr: "" }) }) })).join("\n");

    const text = await report(true, JSON.stringify({ ok: true, result: { history } }));
    expect(text).toContain("The queue would hold 2, for 5 s in the median and 40 s at most.");
    expect(await report(true, JSON.stringify({ ok: true, result: { history: { ...history, mode: "on" } } }))).toContain("The queue held 2,");
    expect(text).toMatch(/tsc +4 +2 +45 s +12.5 s +3 GiB +2.1 +\/p/);
    expect(await report(false, "")).toContain("ferry config set command_queue watch --box a");
    expect(await report(true, "old\n")).toContain("ferry update --box a");
    expect(await report(true, "garbage")).toContain("cannot read");
    expect(() => parseDays("31")).toThrow("from 1 to 30");
  });
});
