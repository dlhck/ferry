import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { readSeed, type Seed } from "../src/manifest.ts";
import { BUILTIN_HARNESSES } from "../src/registry/builtin.ts";
import {
  StoreRefusal,
  openStore,
  type GitInvocation,
  type GitResult,
  type GitRunner,
} from "../src/store.ts";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "ferry-store-"));
  homes.push(home);
  return home;
}

function seed(body = "Use small commits.\n"): Seed {
  return {
    ok: true,
    skills: [
      {
        name: "tdd",
        files: [{ path: "SKILL.md", bytes: Buffer.from(body), executable: false }],
      },
    ],
    instructions: [{ path: "AGENTS.md", bytes: Buffer.from("Keep changes surgical.\n") }],
    roots: [],
    settings: [],
    mcp: [],
    identity: `seed-${body}`,
    leftovers: [],
    storeUpdates: [],
  };
}

/** The ferry.json a store of the builtin harnesses holds. */
const expectedMetadata = {
  schemaVersion: 2,
  managedHarnesses: [
    {
      id: "agents",
      name: "Shared agents",
      skillRoot: ".agents/skills",
      instructionFile: "AGENTS.md",
    },
    {
      id: "claude",
      name: "Claude",
      skillRoot: ".claude/skills",
      instructionFile: ".claude/CLAUDE.md",
      extraRoots: [".claude/agents", ".claude/commands", ".claude/hooks"],
      settings: {
        file: ".claude/settings.json",
        format: "json",
        keys: [
          "enabledPlugins",
          "extraKnownMarketplaces",
          "permissions",
          "hooks",
          "attribution",
          "includeCoAuthoredBy",
          "model",
          "alwaysThinkingEnabled",
          "autoCompactWindow",
          "modelSettings",
          "autoMemoryEnabled",
        ],
      },
    },
    {
      id: "codex",
      name: "Codex",
      skillRoot: ".codex/skills",
      ownSkills: false,
      instructionFile: ".codex/AGENTS.md",
      settings: {
        file: ".codex/config.toml",
        format: "toml",
        keys: [
          "model",
          "model_reasoning_effort",
          "model_reasoning_summary",
          "model_verbosity",
          "features",
          "web_search",
          "memories",
        ],
      },
    },
    {
      id: "pi",
      name: "Pi",
      skillRoot: ".pi/agent/skills",
      ownSkills: false,
      instructionFile: ".pi/agent/AGENTS.md",
      settings: {
        file: ".pi/agent/settings.json",
        format: "json",
        keys: [
          "defaultProvider",
          "defaultModel",
          "defaultThinkingLevel",
          "enabledModels",
          "thinkingBudgets",
          "enableSkillCommands",
        ],
      },
    },
    {
      id: "cursor",
      name: "Cursor Agent",
      skillRoot: ".cursor/skills",
      ownSkills: false,
      settings: {
        file: ".cursor/cli-config.json",
        format: "json",
        keys: ["model", "maxMode", "hasChangedDefaultModel", "attribution"],
      },
    },
  ],
};

function expectedFiles(value = seed()): Map<string, Uint8Array> {
  return new Map([
    ...value.instructions.map((file) => [file.path, file.bytes] as [string, Uint8Array]),
    ["ferry.json", Buffer.from(`${JSON.stringify(expectedMetadata, null, 2)}\n`)],
    ["skills/tdd/SKILL.md", value.skills[0]?.files[0]?.bytes ?? new Uint8Array()],
  ]);
}

class FakeGit implements GitRunner {
  readonly invocations: GitInvocation[] = [];
  readonly commits: Array<{ authorName: string; authorEmail: string }> = [];
  remoteFiles: Map<string, Uint8Array>;
  remoteTip: string | null;
  localFiles = new Map<string, Uint8Array>();
  localTip: string | null = null;
  checkout = "";

  constructor(
    remoteFiles: Map<string, Uint8Array> = new Map(),
    readonly identity: { name?: string; email?: string } = {
      name: "Ferry Operator",
      email: "operator@example.com",
    },
  ) {
    this.remoteFiles = cloneFiles(remoteFiles);
    this.remoteTip = remoteFiles.size > 0 ? "remote-1" : null;
  }

  async run(invocation: GitInvocation): Promise<GitResult> {
    this.invocations.push(invocation);
    const args = [...invocation.args];

    if (args[0] === "clone") {
      this.checkout = args.at(-1) ?? "";
      mkdirSync(join(this.checkout, ".git"), { recursive: true });
      writeFiles(this.checkout, this.remoteFiles);
      this.localFiles = cloneFiles(this.remoteFiles);
      this.localTip = this.remoteTip;
      return ok();
    }
    if (args[0] === "remote" && args[1] === "get-url") return textResult("snapshot.git\n");
    if (args[0] === "config") {
      const value = args.at(-1) === "user.name" ? this.identity.name : this.identity.email;
      return value ? textResult(`${value}\n`) : fail();
    }
    if (args[0] === "ls-tree") return textResult([...this.remoteFiles.keys()].sort().join("\n") + "\n");
    if (args[0] === "show") {
      const path = args.at(-1)?.split(":", 2)[1] ?? "";
      const bytes = this.remoteFiles.get(path);
      return bytes ? { status: 0, stdout: bytes, stderr: new Uint8Array() } : fail();
    }
    if (args[0] === "add" || args[0] === "rm") return ok();
    if (args[0] === "diff") {
      return sameFiles(readManagedFiles(this.checkout), this.localFiles) ? ok() : fail(1);
    }
    if (args.includes("commit")) {
      const name = args.find((arg) => arg.startsWith("user.name="))?.slice("user.name=".length) ?? "";
      const email = args.find((arg) => arg.startsWith("user.email="))?.slice("user.email=".length) ?? "";
      this.commits.push({ authorName: name, authorEmail: email });
      this.localFiles = readManagedFiles(this.checkout);
      this.localTip = `local-${this.commits.length}`;
      return ok();
    }
    if (args[0] === "push") {
      this.remoteFiles = cloneFiles(this.localFiles);
      this.remoteTip = this.localTip;
      return ok();
    }
    if (args[0] === "fetch") return ok();
    if (args[0] === "ls-remote") {
      return this.remoteTip ? textResult(`${this.remoteTip}\tHEAD\n`) : fail(2);
    }
    if (args[0] === "rev-parse") {
      const ref = args.at(-1);
      const tip = ref === "FETCH_HEAD" ? this.remoteTip : this.localTip;
      return tip ? textResult(`${tip}\n`) : fail();
    }
    return fail(2, `unexpected git command: ${args.join(" ")}`);
  }
}

describe("store publish", () => {
  test("publishes the managed layout with the configured git identity", async () => {
    const home = makeHome();
    const git = new FakeGit();
    const value = seed();
    const store = await openStore("snapshot.git", value, { git, home, harnesses: BUILTIN_HARNESSES });

    const result = await store.publish(value);

    expect(result).toEqual({ published: true, tip: "local-1" });
    expect(git.remoteFiles).toEqual(expectedFiles(value));
    expect(git.commits).toEqual([
      { authorName: "Ferry Operator", authorEmail: "operator@example.com" },
    ]);
    expect(JSON.parse(readFileSync(join(home, ".ferry/store/ferry.json"), "utf8"))).toEqual(
      expectedMetadata,
    );
  });

  test("fetches the published tip and reports matching local, remote, and box tips", async () => {
    const git = new FakeGit();
    const value = seed();
    const store = await openStore("snapshot.git", value, { git, home: makeHome(), harnesses: BUILTIN_HARNESSES });
    const published = await store.publish(value);

    expect(await store.fetchTip()).toBe(published.tip);
    expect(await store.compareTips(published.tip)).toEqual({
      local: published.tip,
      remote: published.tip,
      box: published.tip,
      localMatchesRemote: true,
      remoteMatchesBox: true,
      allMatch: true,
    });
  });

  test("inspects local and remote tips without fetching or changing refs", async () => {
    const git = new FakeGit();
    const value = seed();
    const store = await openStore("snapshot.git", value, {
      git,
      home: makeHome(),
      harnesses: BUILTIN_HARNESSES,
    });
    await store.publish(value);
    git.localTip = "local-2";
    const before = git.invocations.length;

    expect(await store.inspectTips("box-1")).toEqual({
      local: "local-2",
      remote: "local-1",
      box: "box-1",
      localMatchesRemote: false,
      remoteMatchesBox: false,
      allMatch: false,
    });
    expect(git.invocations.slice(before).map((invocation) => invocation.args)).toEqual([
      ["rev-parse", "--verify", "HEAD"],
      ["ls-remote", "--exit-code", "origin", "HEAD"],
    ]);
  });

  test("refuses a fresh clone whose remote bytes differ from the seed", async () => {
    const git = new FakeGit(new Map([["skills/tdd/SKILL.md", Buffer.from("remote version\n")]]));

    await expect(openStore("snapshot.git", seed(), { git, home: makeHome(), harnesses: BUILTIN_HARNESSES })).rejects.toMatchObject({
      code: "remote-clash",
      paths: expect.arrayContaining(["AGENTS.md", "ferry.json", "skills/tdd/SKILL.md"]),
    });
  });

  test("refuses publish when git user.name is missing", async () => {
    const git = new FakeGit(new Map(), { email: "operator@example.com" });
    const value = seed();
    const store = await openStore("snapshot.git", value, { git, home: makeHome(), harnesses: BUILTIN_HARNESSES });

    await expect(store.publish(value)).rejects.toBeInstanceOf(StoreRefusal);
    await expect(store.publish(value)).rejects.toMatchObject({ code: "missing-git-identity" });
    expect(git.commits).toHaveLength(0);
  });

  test("refuses publish when git user.email is missing", async () => {
    const git = new FakeGit(new Map(), { name: "Ferry Operator" });
    const value = seed();
    const store = await openStore("snapshot.git", value, { git, home: makeHome(), harnesses: BUILTIN_HARNESSES });

    await expect(store.publish(value)).rejects.toMatchObject({ code: "missing-git-identity" });
    expect(git.commits).toHaveLength(0);
  });

  test.each([
    ["cannot be read", "{ not json", "unreadable-store"],
    [
      "records the older schema",
      JSON.stringify({ schemaVersion: 1, managedHarnesses: ["agents", "claude"] }),
      "schema-mismatch",
    ],
    [
      "records a schema from a later ferry",
      JSON.stringify({ schemaVersion: 99, managedHarnesses: [] }),
      "schema-mismatch",
    ],
  ])("refuses a checkout whose store metadata %s", async (_label, body, code) => {
    const home = makeHome();
    const checkout = join(home, ".ferry", "store");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    writeFileSync(join(checkout, "ferry.json"), body);

    await expect(
      openStore("snapshot.git", seed(), {
        git: new FakeGit(),
        home,
        harnesses: BUILTIN_HARNESSES,
      }),
    ).rejects.toMatchObject({ code });
  });

  test("publishing identical bytes twice creates no second commit and never uses force", async () => {
    const git = new FakeGit();
    const value = seed();
    const store = await openStore("snapshot.git", value, { git, home: makeHome(), harnesses: BUILTIN_HARNESSES });

    expect(await store.publish(value)).toEqual({ published: true, tip: "local-1" });
    expect(await store.publish(value)).toEqual({ published: false, tip: "local-1" });
    expect(git.commits).toHaveLength(1);
    expect(git.invocations.flatMap((invocation) => invocation.args)).not.toContain("--force");
    expect(git.invocations.flatMap((invocation) => invocation.args)).not.toContain("-f");
  });

  test("a publish drops the Codex system skills an older snapshot carried", async () => {
    const git = new FakeGit();
    const home = makeHome();
    const old: Seed = {
      ...seed(),
      skills: [...seed().skills, { name: ".system", files: [{ path: "SKILL.md", bytes: Buffer.from("old"), executable: false }] }],
    };
    const store = await openStore("snapshot.git", old, { git, home, harnesses: BUILTIN_HARNESSES });
    await store.publish(old);
    expect(git.remoteFiles.has("skills/.system/SKILL.md")).toBe(true);
    mkdirSync(join(home, ".codex", "skills", ".system"), { recursive: true });
    writeFileSync(join(home, ".codex", "skills", ".system", "SKILL.md"), "new");
    mkdirSync(join(home, ".agents", "skills", "tdd"), { recursive: true });
    writeFileSync(join(home, ".agents", "skills", "tdd", "SKILL.md"), "Use small commits.\n");
    const current = readSeed(home, BUILTIN_HARNESSES);
    if (!current.ok) throw new Error("expected a seed");

    await store.publish(current);

    expect([...git.remoteFiles.keys()].filter((path) => path.startsWith("skills/"))).toEqual([
      "skills/tdd/SKILL.md",
    ]);
  });
});

describe("store layout of Claude subagents and commands", () => {
  test("publishes each root under roots/ and drops a file removed from the seed", async () => {
    const git = new FakeGit();
    const home = makeHome();
    const value: Seed = {
      ...seed(),
      roots: [
        {
          path: ".claude/agents",
          files: [
            { path: "reviewer.md", bytes: Buffer.from("review agent"), executable: false },
            { path: "old.md", bytes: Buffer.from("old agent"), executable: false },
          ],
        },
        { path: ".claude/commands", files: [] },
      ],
    };
    const store = await openStore("snapshot.git", value, { git, home, harnesses: BUILTIN_HARNESSES });
    await store.publish(value);

    expect(Buffer.from(git.remoteFiles.get("roots/.claude/agents/reviewer.md") ?? []).toString()).toBe(
      "review agent",
    );
    // Git tracks no empty directory, but the local checkout keeps it for a linked root.
    expect(readdirSync(join(home, ".ferry", "store", "roots", ".claude", "commands"))).toEqual([]);

    const trimmed: Seed = {
      ...value,
      roots: [{ path: ".claude/agents", files: [{ path: "reviewer.md", bytes: Buffer.from("review agent"), executable: false }] }],
    };
    await store.publish(trimmed);

    expect([...git.remoteFiles.keys()].filter((path) => path.startsWith("roots/"))).toEqual([
      "roots/.claude/agents/reviewer.md",
    ]);
    expect(git.invocations.find((invocation) => invocation.args[0] === "add")?.args).toContain("roots");
  });
});

function ok(): GitResult {
  return { status: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
}

function fail(status = 1, message = ""): GitResult {
  return { status, stdout: new Uint8Array(), stderr: Buffer.from(message) };
}

function textResult(value: string): GitResult {
  return { status: 0, stdout: Buffer.from(value), stderr: new Uint8Array() };
}

function cloneFiles(files: Map<string, Uint8Array>): Map<string, Uint8Array> {
  return new Map([...files].map(([path, bytes]) => [path, Uint8Array.from(bytes)]));
}

function writeFiles(root: string, files: Map<string, Uint8Array>): void {
  for (const [path, bytes] of files) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
}

function readManagedFiles(root: string): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const path of ["AGENTS.md", "ferry.json"]) {
    try {
      files.set(path, readFileSync(join(root, path)));
    } catch {}
  }
  for (const directory of ["skills", "roots", "settings"]) {
    try {
      walk(join(root, directory), root, files);
    } catch {}
  }
  return files;
}

function walk(dir: string, root: string, files: Map<string, Uint8Array>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, root, files);
    else if (entry.isFile()) files.set(relative(root, path), readFileSync(path));
  }
}

function sameFiles(a: Map<string, Uint8Array>, b: Map<string, Uint8Array>): boolean {
  if (a.size !== b.size) return false;
  for (const [path, bytes] of a) {
    const other = b.get(path);
    if (!other || !Buffer.from(bytes).equals(Buffer.from(other))) return false;
  }
  return true;
}

describe("store layout of carried settings keys", () => {
  test("env and apiKeyHelper never enter a commit; permissions and hooks do", async () => {
    const home = mkdtempSync(join(tmpdir(), "ferry-store-home-"));
    homes.push(home);
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        env: { API_TOKEN: "env-secret-value" },
        apiKeyHelper: "/usr/local/bin/print-key",
        permissions: { allow: ["Bash(git status)"] },
        hooks: { Stop: [{ hooks: [{ type: "command", command: "notify" }] }] },
        enabledPlugins: { "review@team": true },
        extraKnownMarketplaces: {
          team: { source: { source: "github", repo: "example/claude-plugins" } },
        },
      }),
    );
    const value = readSeed(home, BUILTIN_HARNESSES);
    if (!value.ok) throw new Error("expected a seed");
    const git = new FakeGit();
    const store = await openStore("snapshot.git", value, { git, home, harnesses: BUILTIN_HARNESSES });

    await store.publish(value);

    expect(JSON.parse(Buffer.from(git.remoteFiles.get("settings/claude.json") ?? []).toString())).toEqual({
      enabledPlugins: { "review@team": true },
      extraKnownMarketplaces: {
        team: { source: { source: "github", repo: "example/claude-plugins" } },
      },
      permissions: { allow: ["Bash(git status)"] },
      hooks: { Stop: [{ hooks: [{ type: "command", command: "notify" }] }] },
    });
    expect([...git.remoteFiles.keys()].some((path) => path.endsWith("settings.json"))).toBe(false);
    for (const [path, bytes] of git.remoteFiles) {
      if (path === "ferry.json") continue;
      const text = Buffer.from(bytes).toString();
      for (const secret of ["env", "apiKeyHelper", "env-secret-value", "print-key"]) {
        expect(text).not.toContain(secret);
      }
    }
    expect(git.invocations.find((invocation) => invocation.args[0] === "add")?.args).toContain(
      "settings",
    );
  });
});

describe("store file modes", () => {
  /** Run git with no user or system config, so the test does not depend on the machine. */
  function realGit(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  }

  function treeMode(checkout: string, path: string): string {
    return realGit(checkout, "ls-tree", "HEAD", "--", path).split(/\s/, 1)[0] ?? "";
  }

  function executable(path: string): boolean {
    return (statSync(path).mode & 0o111) !== 0;
  }

  test("keeps the executable bit in the store, the snapshot tree, and the box checkout", async () => {
    const root = makeHome();
    const home = join(root, "home");
    const remote = join(root, "snapshot.git");
    const box = join(root, "box");
    realGit(root, "init", "--quiet", "--bare", remote);

    const skill = join(home, ".agents", "skills", "runner");
    mkdirSync(join(skill, "scripts"), { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "Run the script.\n");
    writeFileSync(join(skill, "scripts", "run.sh"), "#!/bin/sh\necho run\n", { mode: 0o755 });
    chmodSync(join(skill, "scripts", "run.sh"), 0o755);

    const first = readSeed(home, BUILTIN_HARNESSES);
    if (!first.ok) throw new Error("expected a seed");
    const store = await openStore(remote, first, { home, harnesses: BUILTIN_HARNESSES });
    realGit(store.path, "config", "user.name", "Ferry Operator");
    realGit(store.path, "config", "user.email", "operator@example.com");
    realGit(store.path, "config", "commit.gpgsign", "false");

    expect((await store.publish(first)).published).toBe(true);
    const script = join(store.path, "skills", "runner", "scripts", "run.sh");
    expect(executable(script)).toBe(true);
    expect(executable(join(store.path, "skills", "runner", "SKILL.md"))).toBe(false);
    expect(treeMode(store.path, "skills/runner/scripts/run.sh")).toBe("100755");
    expect(treeMode(store.path, "skills/runner/SKILL.md")).toBe("100644");

    realGit(root, "clone", "--quiet", remote, box);
    expect(executable(join(box, "skills", "runner", "scripts", "run.sh"))).toBe(true);

    chmodSync(join(skill, "scripts", "run.sh"), 0o644);
    const second = readSeed(home, BUILTIN_HARNESSES);
    if (!second.ok) throw new Error("expected a seed");
    expect(second.identity).not.toBe(first.identity);

    expect((await store.publish(second)).published).toBe(true);
    expect(executable(script)).toBe(false);
    expect(treeMode(store.path, "skills/runner/scripts/run.sh")).toBe("100644");

    realGit(box, "fetch", "--quiet");
    realGit(box, "reset", "--quiet", "--hard", "@{upstream}");
    expect(executable(join(box, "skills", "runner", "scripts", "run.sh"))).toBe(false);
  });

  test("keeps each instruction file at its own path, and drops AGENTS.md when the home no longer has it", async () => {
    const root = makeHome();
    const home = join(root, "home");
    const remote = join(root, "snapshot.git");
    realGit(root, "init", "--quiet", "--bare", remote);
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, "AGENTS.md"), "shared\n");
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "claude\n");

    const first = readSeed(home, BUILTIN_HARNESSES);
    if (!first.ok) throw new Error("expected a seed");
    const store = await openStore(remote, first, { home, harnesses: BUILTIN_HARNESSES });
    realGit(store.path, "config", "user.name", "Ferry Operator");
    realGit(store.path, "config", "user.email", "operator@example.com");
    expect((await store.publish(first)).published).toBe(true);
    const tracked = () => realGit(store.path, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter((path) => !path.startsWith("skills/") && path !== "ferry.json" && path !== "");
    expect(tracked()).toEqual(["AGENTS.md", "instructions/.claude/CLAUDE.md"]);
    expect(realGit(store.path, "show", "HEAD:instructions/.claude/CLAUDE.md")).toBe("claude\n");

    rmSync(join(home, "AGENTS.md"));
    const second = readSeed(home, BUILTIN_HARNESSES);
    if (!second.ok) throw new Error("expected a seed");
    expect((await store.publish(second)).published).toBe(true);
    expect(tracked()).toEqual(["instructions/.claude/CLAUDE.md"]);
  });

  test("carries a Claude hook script to the box checkout, and the script runs there", async () => {
    const root = makeHome();
    const home = join(root, "home");
    const remote = join(root, "snapshot.git");
    const box = join(root, "box");
    realGit(root, "init", "--quiet", "--bare", remote);

    mkdirSync(join(home, ".claude", "hooks"), { recursive: true });
    writeFileSync(join(home, ".claude", "hooks", "format.sh"), "#!/bin/sh\necho formatted\n", { mode: 0o755 });
    chmodSync(join(home, ".claude", "hooks", "format.sh"), 0o755);
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "~/.claude/hooks/format.sh" }] }] } }),
    );

    const seed = readSeed(home, BUILTIN_HARNESSES);
    if (!seed.ok) throw new Error("expected a seed");
    expect(seed.leftovers).toEqual([]);
    const store = await openStore(remote, seed, { home, harnesses: BUILTIN_HARNESSES });
    realGit(store.path, "config", "user.name", "Ferry Operator");
    realGit(store.path, "config", "user.email", "operator@example.com");
    realGit(store.path, "config", "commit.gpgsign", "false");
    expect((await store.publish(seed)).published).toBe(true);
    expect(treeMode(store.path, "roots/.claude/hooks/format.sh")).toBe("100755");

    realGit(root, "clone", "--quiet", remote, box);
    const script = join(box, "roots", ".claude", "hooks", "format.sh");
    expect(executable(script)).toBe(true);
    expect(Bun.spawnSync([script]).stdout.toString()).toBe("formatted\n");
  });
});
