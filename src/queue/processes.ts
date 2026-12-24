/**
 * Read the shell commands of the agents from `/proc`. A harness descriptor
 * says how to know a command of its harness: see `shellCommands`. This needs
 * no hook, so it works for each start of an agent, and it changes no process.
 */

import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { cpus } from "node:os";
import { basename, dirname, join } from "node:path";
import type { HarnessDescriptor } from "../registry/types.ts";
import { commandHash, commandLabel } from "./label.ts";
import type { Sample, SampledCommand } from "./scheduler.ts";

/** The clock ticks of /proc/<pid>/stat. Linux always reports 100 in one second to a program. */
const TICK_MS = 10;
const INTERPRETERS = ["node", "bun"];

type Process = {
  readonly pid: number;
  readonly ppid: number;
  readonly id: string;
  readonly name: string;
  readonly startTicks: number;
  readonly cpuMs: number;
};
type Identity = { readonly own: boolean; readonly args: readonly string[]; readonly harness: HarnessDescriptor | null };
type Known = { readonly label: string; readonly hash: string; readonly project: string | null } | null;

/** Reads samples. It keeps what it knows of each process, so that a sample reads each command line one time. */
export class ProcessReader {
  readonly #identities = new Map<string, Identity>();
  readonly #commands = new Map<string, Known>();
  readonly #uid: number;
  readonly #bootMs: number;

  constructor(
    private readonly harnesses: readonly HarnessDescriptor[],
    private readonly proc = "/proc",
    uid: number = process.getuid!(),
  ) {
    this.#uid = uid;
    this.#bootMs = Number(/^btime (\d+)$/m.exec(readFileSync(join(proc, "stat"), "utf8"))![1]) * 1000;
  }

  sample(now: number): Sample {
    const processes = this.#processes();
    const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
    const children = new Map<number, Process[]>();
    for (const entry of processes) {
      const list = children.get(entry.ppid);
      if (list) list.push(entry);
      else children.set(entry.ppid, [entry]);
    }
    const commands: SampledCommand[] = [];
    for (const agent of processes) {
      const harness = this.#identity(agent).harness;
      if (!harness?.shellCommands || this.#agentAbove(agent, byPid) !== null) continue;
      for (const child of children.get(agent.pid) ?? []) {
        const command = this.#command(child, agent, harness.shellCommands);
        if (command === null) continue;
        const tree = [child];
        for (let index = 0; index < tree.length; index += 1) tree.push(...(children.get(tree[index]!.pid) ?? []));
        commands.push({
          id: child.id,
          harness: harness.id,
          agentPid: agent.pid,
          ...command,
          startedAt: this.#bootMs + child.startTicks * TICK_MS,
          cpuMs: tree.reduce((sum, entry) => sum + entry.cpuMs, 0),
          memoryKiB: tree.reduce((sum, entry) => sum + this.#memory(entry.pid), 0),
        });
      }
    }
    const ids = new Set(processes.map(key));
    for (const map of [this.#identities, this.#commands]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);

    const memory = readFileSync(join(this.proc, "meminfo"), "utf8");
    const pressure = this.#text("pressure/cpu");
    return {
      now,
      cpus: cpus().length,
      totalKiB: field(memory, "MemTotal"),
      availableKiB: field(memory, "MemAvailable"),
      cpuPressure: pressure === null ? null : Number(/^some avg10=([\d.]+)/m.exec(pressure)?.[1] ?? 0),
      commands,
    };
  }

  /**
   * The outermost agent of the process `pid`, or null. `nested` is true for
   * an agent that runs in a command of another agent.
   */
  agentOf(pid: number): { readonly agentPid: number; readonly nested: boolean } | null {
    const byPid = new Map(this.#processes().map((entry) => [entry.pid, entry]));
    const start = byPid.get(pid);
    let agent = start === undefined ? null : this.#identity(start).harness !== null ? start : this.#agentAbove(start, byPid);
    if (agent === null) return null;
    let nested = false;
    for (let above = this.#agentAbove(agent, byPid); above !== null; above = this.#agentAbove(above, byPid)) {
      nested = true;
      agent = above;
    }
    return { agentPid: agent.pid, nested };
  }

  /** The nearest agent above a process, or null. */
  #agentAbove(entry: Process, byPid: ReadonlyMap<number, Process>): Process | null {
    for (let parent = byPid.get(entry.ppid), depth = 0; parent && depth < 100; parent = byPid.get(parent.ppid), depth += 1) {
      if (this.#identity(parent).harness !== null) return parent;
    }
    return null;
  }

  #processes(): Process[] {
    return readdirSync(this.proc).flatMap((name) => {
      const stat = /^\d+$/.test(name) ? this.#text(`${name}/stat`) : null;
      if (stat === null) return [];
      // The program name is in parentheses and can hold spaces and parentheses.
      const end = stat.lastIndexOf(")");
      const fields = stat.slice(end + 2).split(" ");
      const number = (index: number) => Number(fields[index]);
      return [{
        pid: Number(name),
        ppid: number(1),
        id: `${name}:${fields[19]}`,
        name: stat.slice(stat.indexOf("(") + 1, end),
        startTicks: number(19),
        // utime, stime, and the time of the children that ended: cutime and cstime.
        cpuMs: (number(11) + number(12) + number(13) + number(14)) * TICK_MS,
      }];
    });
  }

  #identity(entry: Process): Identity {
    const known = this.#identities.get(key(entry));
    if (known) return known;
    let own = false;
    try {
      own = statSync(join(this.proc, String(entry.pid))).uid === this.#uid;
    } catch {}
    const args = own ? this.#list(entry.pid, "cmdline") : [];
    const [first = "", second = ""] = args.map((arg) => basename(arg));
    const names = INTERPRETERS.includes(first) ? [first, second] : [first];
    const harness = this.harnesses.find((candidate) => candidate.processNames?.some((name) => names.includes(name))) ?? null;
    const identity = { own, args, harness };
    this.#identities.set(key(entry), identity);
    return identity;
  }

  #command(child: Process, agent: Process, rule: NonNullable<HarnessDescriptor["shellCommands"]>): Known {
    const known = this.#commands.get(key(child));
    if (known !== undefined) return known;
    const text = this.#commandText(child, agent, rule);
    const command = text === null ? null : { label: commandLabel(text), hash: commandHash(text), project: this.#cwd(child.pid) };
    this.#commands.set(key(child), command);
    return command;
  }

  #commandText(child: Process, agent: Process, rule: NonNullable<HarnessDescriptor["shellCommands"]>): string | null {
    const { args } = this.#identity(child);
    if ("text" in rule) {
      const text = new RegExp(rule.text).exec(args[2] ?? "")?.[1];
      return args.length !== 3 || args[1] !== "-c" || text === undefined ? null : unquote(text);
    }
    const value = (pid: number) => this.#list(pid, "environ").find((entry) => entry.startsWith(`${rule.env}=`));
    const own = value(child.pid);
    // An agent that runs in a command of another agent has the variable of that agent.
    if (own === undefined || own === value(agent.pid)) return null;
    // A sandbox program has the command after `--`.
    const start = args.indexOf("--") + 1;
    const command = args.slice(start);
    if (/^-l?c$/.test(command[1] ?? "") && command.length === 3) {
      const inner = rule.script === undefined ? undefined : new RegExp(rule.script).exec(command[2]!)?.[1];
      return inner === undefined ? command[2]! : unquote(inner);
    }
    return command.map((arg) => `'${arg.replaceAll("'", "")}'`).join(" ");
  }

  #cwd(pid: number): string | null {
    try {
      return projectOf(readlinkSync(join(this.proc, String(pid), "cwd")));
    } catch {
      return null;
    }
  }

  /** The memory that only this process has, and its shared memory. Mapped files do not count, because the kernel can drop them. */
  #memory(pid: number): number {
    const status = this.#text(`${pid}/status`) ?? "";
    return field(status, "RssAnon") + field(status, "RssShmem");
  }

  #list(pid: number, file: string): string[] {
    return (this.#text(`${pid}/${file}`) ?? "").split("\0").slice(0, -1);
  }

  /** A process can end during the read. */
  #text(path: string): string | null {
    try {
      return readFileSync(join(this.proc, path), "utf8");
    } catch {
      return null;
    }
  }
}

/** The main checkout of a working directory, so that all worktrees of a repository have one history. */
export function projectOf(cwd: string): string {
  for (let directory = cwd; ; directory = dirname(directory)) {
    const git = join(directory, ".git");
    try {
      if (statSync(git).isDirectory()) return directory;
      const target = /^gitdir: (.+)\/\.git\/worktrees\/[^/]+$/m.exec(readFileSync(git, "utf8"))?.[1];
      return target ?? directory;
    } catch {}
    if (directory === dirname(directory)) return cwd;
  }
}

/** The program name changes when a process starts another program with exec. Then Ferry reads its command line again. */
function key(entry: Process): string {
  return `${entry.id}:${entry.name}`;
}

function field(text: string, name: string): number {
  return Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0);
}

/** Remove the single quotes of a shell word. */
function unquote(text: string): string {
  return text.startsWith("'") && text.endsWith("'") ? text.slice(1, -1).replaceAll(`'"'"'`, "'").replaceAll("'\\''", "'") : text;
}
