/** The `[settings.<harness>]` tables of the config, from the config file to the box. */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCli } from "../src/cli.ts";
import { configPath, readConfig, writeConfig, type OperatorConfig, type SettingsConfig } from "../src/config.ts";
import type { LinkResult, RunOptions } from "../src/link.ts";
import { readSeed } from "../src/manifest.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { runRevert } from "../src/revert.ts";
import { runSync, type SyncResult } from "../src/sync.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ferry-settings-config-")));
  roots.push(root);
  return root;
}

function write(home: string, path: string, body: string, mode = 0o644): void {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), body, { mode });
}

const read = (home: string, path: string) => readFileSync(join(home, path), "utf8");
const json = (home: string, path: string) => JSON.parse(read(home, path)) as Record<string, unknown>;
const isLink = (home: string, path: string) => lstatSync(join(home, path)).isSymbolicLink();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

/** An operator home with a store, and a box home where each box command runs in a local shell. */
function machines() {
  const root = makeRoot();
  const home = join(root, "operator");
  const box = join(root, "box home");
  const remote = join(root, "remote.git");
  mkdirSync(join(home, ".ferry"), { recursive: true });
  mkdirSync(box);
  git(root, "init", "--quiet", "--bare", remote);
  git(root, "clone", "--quiet", remote, join(home, ".ferry", "store"));
  for (const [key, value] of [["user.name", "Ferry Test"], ["user.email", "operator@example.com"], ["commit.gpgsign", "false"]] as const) {
    git(join(home, ".ferry", "store"), "config", key, value);
  }
  const link = {
    async run(command: string, options?: RunOptions): Promise<LinkResult> {
      const child = Bun.spawn(["sh", "-c", command], {
        cwd: box,
        env: { ...Bun.env, HOME: box },
        stdin: options?.input === undefined ? "ignore" : new Blob([options.input.slice() as Uint8Array<ArrayBuffer>]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (status !== 0) return { ok: false, error: { code: "command-failed", origin: "box", message: stderr } };
      return { ok: true, address: "box", stdout, stderr };
    },
  };
  const configure = (settings?: SettingsConfig, tools?: OperatorConfig["tools"]) =>
    writeConfig(
      {
        version: 1,
        publisher: "operator-machine",
        snapshotUrl: remote,
        host: { transport: "ssh", destination: "user@box.example" },
        ...(settings ? { settings } : {}),
        ...(tools ? { tools } : {}),
      },
      home,
    );
  const lines: string[] = [];
  const dependencies = { publisher: () => "operator-machine", createLink: () => link, writeLine: (line: string) => void lines.push(line) };
  const sync = (input: { dryRun?: boolean; force?: boolean } = {}) => {
    lines.length = 0;
    return runSync({ home, ...input }, dependencies);
  };
  return { home, box, configure, sync, lines, dependencies, store: join(home, ".ferry", "store") };
}

function problems(settings: SettingsConfig): string[] {
  const result = loadRegistry({ settings });
  return result.ok ? [] : result.problems.map((problem) => problem.code);
}

/** The seed or the refusal of a home whose config has these tables. */
function seedOf(home: string, settings: SettingsConfig) {
  const registry = loadRegistry({ settings });
  if (!registry.ok) throw new Error(JSON.stringify(registry.problems));
  return readSeed(home, registry.harnesses);
}

describe("the [settings.<harness>] tables", () => {
  test("stay the same through a read and a write of the config", () => {
    const { home, configure } = machines();
    const settings = { claude: { keys: ["outputStyle"], paths: ["rules"] }, codex: { keys: ["personality"] } };
    configure(settings);
    expect(readConfig(home)?.settings).toEqual(settings);
  });

  test.each([
    ["an unknown key", '[settings.claude]\nkey = ["a"]', "unknown key key in [settings.claude]"],
    ["a value that is not a list", '[settings.claude]\nkeys = "a"', "invalid value for keys in [settings.claude]"],
    ["a second table", "[settings.claude]\n[settings.claude]", "duplicate table [settings.claude]"],
  ])("refuse %s", (_label, text, message) => {
    const home = makeRoot();
    write(home, ".ferry/config.toml", `version = 1\n${text}\n`);
    expect(() => readConfig(home)).toThrow(message);
    expect(existsSync(configPath(home))).toBe(true);
  });

  test("refuse a harness without support, a secret key, and a path that Ferry must not carry", () => {
    expect(problems({ cursor: { keys: ["authInfo"] } })).toEqual(["invalid-entry"]);
    expect(problems({ other: {} })).toEqual(["invalid-entry"]);
    expect(problems({ claude: { keys: ["env", "apiKeyHelper"] }, codex: { keys: ["model_providers", "mcp_servers"] } })).toEqual(
      Array(4).fill("refused-key"),
    );
    expect(problems({ codex: { keys: ["tui.theme"] } })).toEqual(["invalid-entry"]);
    expect(problems({ claude: { paths: ["../.ssh", "a/b", "/etc", "..", "."] } })).toEqual(Array(5).fill("unsafe-path"));
    expect(problems({ claude: { paths: ["projects", "Projects", "credentials.json"] }, codex: { paths: ["auth.json", "sessions"] } })).toEqual(
      Array(5).fill("denied-path"),
    );
    expect(problems({ claude: { paths: ["skills", "CLAUDE.md"] }, codex: { paths: ["config.toml"] } })).toEqual(Array(3).fill("path-collision"));
  });

  test("accept an entry that Ferry already carries, so a config stays valid after an update", () => {
    expect(problems({ claude: { keys: ["autoMemoryEnabled"], paths: ["agents"] } })).toEqual([]);
  });
});

describe("added settings and the deny rules", () => {
  test.each([
    ["a token", { custom: { note: `ghp_${"a1B2".repeat(9)}` } }],
    ["a secret field", { custom: { clientSecret: "value-never-printed" } }],
    ["a request header", { custom: { http_headers: { "X-Auth": "value-never-printed" } } }],
    ["a URL with a credential", { custom: ["https://user:value-never-printed@host.example/x"] }],
  ])("%s in an added key refuses the seed without the value", (_label, settings) => {
    const home = makeRoot();
    write(home, ".claude/settings.json", JSON.stringify(settings));
    const seed = seedOf(home, { claude: { keys: ["custom"] } });
    expect(seed.ok).toBe(false);
    expect(JSON.stringify(seed)).not.toContain("value-never-printed");
    expect(JSON.stringify(seed)).not.toContain("ghp_");
    // Without the table, the key does not leave the machine, so it stops nothing.
    expect(seedOf(home, {}).ok).toBe(true);
  });

  test("a home path outside the managed set leaves out the key, and a carried script passes", () => {
    const home = makeRoot();
    write(home, ".claude/statusline.sh", "#!/bin/sh\n", 0o755);
    write(home, ".claude/settings.json", JSON.stringify({ outputStyle: "x", statusLine: { type: "command", command: "bash ~/.claude/statusline.sh" } }));

    const without = seedOf(home, { claude: { keys: ["statusLine", "outputStyle"] } });
    if (!without.ok) throw new Error("expected a seed");
    expect(JSON.parse(Buffer.from(without.settings[0]!.bytes).toString())).toEqual({ outputStyle: "x" });
    expect(without.leftovers).toEqual([expect.objectContaining({ code: "settings-path", reason: expect.stringContaining("statusLine") })]);

    const carried = seedOf(home, { claude: { keys: ["statusLine"], paths: ["statusline.sh"] } });
    if (!carried.ok) throw new Error("expected a seed");
    expect(JSON.parse(Buffer.from(carried.settings[0]!.bytes).toString())).toHaveProperty("statusLine");
    expect(carried.leftovers).toEqual([]);
  });

  test("a secret in an added file or directory refuses the seed", () => {
    const home = makeRoot();
    write(home, ".claude/keybindings.json", JSON.stringify({ apiKey: "value-never-printed" }));
    write(home, ".codex/rules/.env", "A=b");
    const seed = seedOf(home, { claude: { paths: ["keybindings.json"] }, codex: { paths: ["rules"] } });
    if (seed.ok) throw new Error("expected a refusal");
    expect(seed.forbidden.map((hit) => hit.code)).toEqual(["secret-field", "dotenv"]);
  });

  test("an added path that links outside the store refuses the seed before a publish", () => {
    const home = makeRoot();
    write(home, "dotfiles/rules/a.md", "a");
    mkdirSync(join(home, ".claude"));
    symlinkSync(join(home, "dotfiles/rules"), join(home, ".claude/rules"));
    const seed = seedOf(home, { claude: { paths: ["rules"] } });
    if (seed.ok) throw new Error("expected a refusal");
    expect(seed.forbidden.map((hit) => hit.code)).toEqual(["outside-link"]);
  });
});

describe("ferry sync with [settings.<harness>] tables", () => {
  const tables = {
    claude: { keys: ["outputStyle"], paths: ["output-styles", "keybindings.json"] },
    codex: { keys: ["personality", "tui"], paths: ["prompts"] },
  };

  function prepared() {
    const setup = machines();
    write(setup.home, ".agents/skills/tdd/SKILL.md", "tdd\n");
    write(setup.home, ".claude/settings.json", JSON.stringify({ autoMemoryEnabled: false, outputStyle: "terse", theme: "dark" }));
    write(setup.home, ".codex/config.toml", 'personality = "calm"\nsandbox_mode = "x"\n\n[memories]\nenabled = false\n\n[tui]\nstatus = ["a", "b"]\n');
    write(setup.home, ".claude/output-styles/terse.md", "short\n");
    write(setup.home, ".claude/keybindings.json", '{"bindings":[]}\n');
    write(setup.home, ".codex/prompts/run.sh", "#!/bin/sh\n", 0o755);
    write(setup.box, ".claude/settings.json", '{"theme":"light"}');
    write(setup.box, ".codex/config.toml", '# box comment\nsandbox_mode = "box"\n');
    setup.configure(tables);
    return setup;
  }

  test("the memory settings, the added keys, and the added paths reach the box, and a second sync changes nothing", async () => {
    const { home, box, sync } = prepared();
    await sync();

    expect(json(box, ".claude/settings.json")).toEqual({ theme: "light", autoMemoryEnabled: false, outputStyle: "terse" });
    expect(Bun.TOML.parse(read(box, ".codex/config.toml"))).toEqual({
      sandbox_mode: "box",
      personality: "calm",
      memories: { enabled: false },
      tui: { status: ["a", "b"] },
    });
    expect(read(box, ".codex/config.toml")).toContain("# box comment");
    for (const machine of [home, box]) {
      expect(read(machine, ".claude/output-styles/terse.md")).toBe("short\n");
      expect(read(machine, ".claude/keybindings.json")).toBe('{"bindings":[]}\n');
      expect(statSync(join(machine, ".codex/prompts/run.sh")).mode & 0o100).toBe(0o100);
      for (const path of [".claude/output-styles", ".claude/keybindings.json", ".codex/prompts"]) expect(isLink(machine, path)).toBe(true);
    }

    const again = await sync();
    expect(again.published).toBe(false);
    expect(again.applyPlan?.actions).toEqual([]);
  });

  test("a dry run shows the added keys and files and writes nothing", async () => {
    const { box, sync, lines, store } = prepared();
    const result = await sync({ dryRun: true });
    expect(result.plan.addedSettings).toEqual([
      { harness: "claude", keys: ["outputStyle"], files: [".claude/output-styles/terse.md", ".claude/keybindings.json"] },
      { harness: "codex", keys: ["personality", "tui"], files: [".codex/prompts/run.sh"] },
    ]);
    expect(lines.join("\n")).toContain("Added by [settings.claude]: keys outputStyle; files ~/.claude/output-styles/terse.md, ~/.claude/keybindings.json");
    expect(existsSync(join(store, "roots"))).toBe(false);
    expect(existsSync(join(box, ".ferry"))).toBe(false);
  });

  test("after the tables go away, this machine keeps its files, and the box keeps the values and loses only the broken links", async () => {
    const { home, box, configure, sync, store } = prepared();
    await sync();
    symlinkSync(join(box, "gone"), join(box, ".claude", "own-link"));
    configure();
    await sync();

    expect(existsSync(join(store, "roots", ".claude"))).toBe(false);
    for (const path of [".claude/output-styles", ".claude/keybindings.json", ".codex/prompts"]) {
      expect(isLink(home, path)).toBe(false);
      expect(lstatSync(join(box, path), { throwIfNoEntry: false })).toBeUndefined();
    }
    expect(read(home, ".claude/output-styles/terse.md")).toBe("short\n");
    expect(read(home, ".claude/keybindings.json")).toBe('{"bindings":[]}\n');
    expect(statSync(join(home, ".codex/prompts/run.sh")).mode & 0o100).toBe(0o100);
    expect(json(box, ".claude/settings.json").outputStyle).toBe("terse");
    // A broken link that Ferry did not make stays.
    expect(isLink(box, ".claude/own-link")).toBe(true);
  });

  test("an agent that is off on each box does not take the files of this machine", async () => {
    const { home, configure, sync } = prepared();
    write(home, ".claude/agents/reviewer.md", "review\n");
    await sync();
    configure(tables, { claude: "off" });
    await sync();
    expect(read(home, ".claude/output-styles/terse.md")).toBe("short\n");
    expect(read(home, ".claude/agents/reviewer.md")).toBe("review\n");
  });

  test("a revert of the commit that added the tables keeps the local values and files", async () => {
    const { home, configure, sync, store, dependencies } = prepared();
    configure();
    await sync();
    configure(tables);
    await sync();

    const result = await runRevert(
      { home, commit: git(store, "rev-parse", "HEAD") },
      { ...dependencies, runSync: async () => ({ dryRun: false, published: false, boxes: [] }) as unknown as SyncResult },
    );

    expect(result.settings).toEqual([]);
    expect(json(home, ".claude/settings.json").outputStyle).toBe("terse");
    expect(read(home, ".claude/output-styles/terse.md")).toBe("short\n");
    expect(read(home, ".claude/keybindings.json")).toBe('{"bindings":[]}\n');
  });
});

describe("ferry config uncarried", () => {
  test("lists the key names and no value", async () => {
    const { home, configure } = machines();
    configure({ claude: { keys: ["outputStyle"] } });
    const token = `ghp_${"a1B2".repeat(9)}`;
    write(home, ".claude/settings.json", JSON.stringify({ model: "m", outputStyle: "x", theme: "value-never-printed", env: { A: "value-never-printed" }, [token]: 1 }));
    write(home, ".codex/config.toml", 'personality = "value-never-printed"\n[mcp_servers.a]\ncommand = "a"\n[projects."/home/user/app"]\ntrust_level = "trusted"\n');
    const run = async (args: string[]) => {
      const out: string[] = [];
      await runCli(args, { home: () => home, readConfig: () => readConfig(home), writeLine: (line) => out.push(line), isInteractive: () => false });
      return out.join("\n");
    };

    const output = await run(["--json", "config", "uncarried"]);
    expect(JSON.parse(output).result).toEqual({
      harnesses: [
        { harness: "claude", file: ".claude/settings.json", addable: ["theme"], refused: ["env"], hidden: 1 },
        { harness: "codex", file: ".codex/config.toml", addable: ["personality"], refused: ["projects"], hidden: 0 },
      ],
    });
    const text = await run(["config", "uncarried"]);
    expect(text).toContain("Add them with keys in [settings.claude]: theme");
    for (const secret of ["value-never-printed", token, "/home/user/app"]) expect(output + text).not.toContain(secret);
  });
});
