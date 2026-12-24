import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runBoxUninstall, type BoxUninstallDependencies } from "../src/box.ts";
import { hasNoBox, resolveBoxes } from "../src/boxes.ts";
import { boxUninstallLines, commitBoxUninstall, planBoxUninstall, removeNotifyHooks } from "../src/box-uninstall.ts";
import { readConfig, writeConfig, type BoxesOperatorConfig } from "../src/config.ts";
import type { Seed } from "../src/manifest.ts";
import { withNotifyHooks } from "../src/notify.ts";
import { errorInfo } from "../src/output.ts";
import { noProgress } from "../src/progress.ts";
import { BUILTIN_HARNESSES, BUILTIN_TOOLS } from "../src/registry/builtin.ts";
import { acquireBoxLock, runSync } from "../src/sync.ts";
import { profileBlockCommand } from "../src/tools/path.ts";
import { tunnelServicePath } from "../src/tunnel-service.ts";
import { recordProgress } from "./fake-progress.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const CONFIG = [
  "version = 1",
  'publisher = "operator"',
  'snapshot_url = "snapshot.git"',
  'default_box = "b"',
  "",
  "[box.a]",
  'transport = "ssh"',
  'destination = "user@box-a.example"',
  "",
  "[box.b]",
  'transport = "ssh"',
  'destination = "user@box.example"',
  "",
].join("\n");

/**
 * A fake box. Each Link command runs in `sh` in a temporary home, with a fake
 * `systemctl` that logs its arguments. With `systemctl: "fails"`, it exits with 1.
 */
function fakeBox(options: { readonly systemctl?: "fails" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ferry-box-uninstall-")));
  roots.push(root);
  const home = join(root, "home");
  const bin = join(root, "bin");
  const log = join(root, "systemctl.log");
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "systemctl"),
    `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\n${options.systemctl === "fails" ? "echo 'Failed to connect to bus' >&2\nexit 1\n" : ""}`,
  );
  chmodSync(join(bin, "systemctl"), 0o755);
  const commands: string[] = [];
  const link = {
    async run(command: string) {
      commands.push(command);
      const process = Bun.spawn(["/bin/sh", "-c", command], {
        cwd: home,
        env: { ...Bun.env, HOME: home, PATH: `${bin}:${Bun.env.PATH}` },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
      ]);
      return exitCode === 0
        ? ({ ok: true, address: "box", stdout, stderr } as const)
        : ({ ok: false, error: { code: "command-failed", origin: "box", message: stderr.trim() || `exit ${exitCode}` } } as const);
    },
  };
  const file = (path: string, text = "") => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  };
  const symlink = (path: string, target: string) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    symlinkSync(target, join(home, path));
  };
  return {
    home,
    link,
    commands,
    file,
    symlink,
    read: (path: string) => readFileSync(join(home, path), "utf8"),
    exists: (path: string) => existsSync(join(home, path)),
    isLink: (path: string) => lstatSync(join(home, path), { throwIfNoEntry: false })?.isSymbolicLink() === true,
    systemctl: () => readFileSync(log, "utf8").split("\n").filter((line) => line !== ""),
  };
}

const OLD = "20260101T000000Z";
const NEW = "20260202T000000Z";

/** A box after `ferry install`, `ferry integrations enable paseo`, and a forced sync, with files of the box user. */
async function ferryBox(options: { readonly systemctl?: "fails" } = {}) {
  const box = fakeBox(options);
  const { home, file, symlink } = box;
  // The Ferry files.
  file(".ferry/store/AGENTS.md", "shared\n");
  file(".ferry/store/skills/review/SKILL.md", "review\n");
  file(".ferry/store/roots/.claude/agents/planner.md", "planner\n");
  file(".ferry/box/AGENTS.md", "header\n\nshared\n");
  file(".ferry/box/identity.json", '{"name":"b","boxInstructions":false}\n');
  file(".ferry/box.json", '{"mode":"box","version":"1.0.0"}\n');
  file(".ferry/exposed/123.json", "{}\n");
  file(".local/bin/ferry", "binary\n");
  file(".config/systemd/user/ferry-paseo.service", "[Unit]\n");
  file(".config/systemd/user/paseo.service", "[Unit]\n");
  file(".profile", "export EDITOR=vi\n");
  expect((await box.link.run(profileBlockCommand([".local/bin"]))).ok).toBe(true);
  // The links of Apply. The skill links are absolute, as Apply writes them.
  symlink(".agents/skills/review", join(home, ".ferry/store/skills/review"));
  symlink(".claude/skills/review", join(home, ".ferry/store/skills/review"));
  symlink(".codex/skills/review", "../../.ferry/store/skills/review");
  symlink("AGENTS.md", join(home, ".ferry/box/AGENTS.md"));
  symlink(".claude/CLAUDE.md", join(home, ".ferry/box/AGENTS.md"));
  symlink(".codex/AGENTS.md", join(home, ".ferry/store/AGENTS.md"));
  symlink(".claude/agents", join(home, ".ferry/store/roots/.claude/agents"));
  // The backups of `ferry sync --force`, and the backup of `ferry adopt`.
  file(`.ferry/backups/${OLD}/claude/CLAUDE.md`, "first box file\n");
  file(`.ferry/backups/${NEW}/claude/CLAUDE.md`, "last box file\n");
  file(`.ferry/backups/${NEW}/claude/.claude/agents/own.md`, "own agent\n");
  file(`.ferry/backups/${NEW}/adopt/.claude/skills/made-here/SKILL.md`, "adopted\n");
  // The files of the box user.
  file(".claude/skills/own/SKILL.md", "own\n");
  symlink(".claude/skills/elsewhere", "/opt/skills/elsewhere");
  file(".claude/.credentials.json", "login\n");
  file(".claude/settings.json", '{"model":"opus"}\n');
  file(".codex/auth.json", "login\n");
  file(".config/gh/hosts.yml", "login\n");
  file(".ssh/ferry_snapshot", "key\n");
  file(".paseo/config.json", "{}\n");
  file(".local/bin/claude", "tool\n");
  file(".ferry/trash/project/file.txt", "moved\n");
  file("project/.git/HEAD", "ref\n");
  return box;
}

const KEPT = [
  ".claude/skills/own/SKILL.md",
  ".claude/.credentials.json",
  ".claude/settings.json",
  ".codex/auth.json",
  ".config/gh/hosts.yml",
  ".ssh/ferry_snapshot",
  ".paseo/config.json",
  ".local/bin/claude",
  ".config/systemd/user/paseo.service",
  ".ferry/trash/project/file.txt",
  "project/.git/HEAD",
];

describe("planBoxUninstall", () => {
  test("names the services, the Ferry links with their newest backup, the PATH block, and the Ferry files", async () => {
    const box = await ferryBox();

    const plan = await planBoxUninstall(BUILTIN_HARNESSES, box.link);

    expect(plan).toEqual({
      home: box.home,
      services: ["ferry-paseo.service"],
      links: [
        { path: ".agents/skills/review", link: join(box.home, ".ferry/store/skills/review"), backup: null },
        { path: ".claude/CLAUDE.md", link: join(box.home, ".ferry/box/AGENTS.md"), backup: `.ferry/backups/${NEW}/claude/CLAUDE.md` },
        { path: ".claude/agents", link: join(box.home, ".ferry/store/roots/.claude/agents"), backup: `.ferry/backups/${NEW}/claude/.claude/agents` },
        { path: ".claude/skills/review", link: join(box.home, ".ferry/store/skills/review"), backup: null },
        { path: ".codex/AGENTS.md", link: join(box.home, ".ferry/store/AGENTS.md"), backup: null },
        { path: ".codex/skills/review", link: "../../.ferry/store/skills/review", backup: null },
        { path: "AGENTS.md", link: join(box.home, ".ferry/box/AGENTS.md"), backup: null },
      ],
      notifyHooks: [],
      messagingHooks: [],
      queueHooks: [],
      profileBlock: true,
      paths: [".ferry/box", ".ferry/exposed", ".ferry/store", ".local/bin/ferry", ".ferry/box.json"],
      unsavedWork: { checked: 0, projects: [], unchecked: [] },
    });
    expect(boxUninstallLines(plan, "b")).toEqual([
      "Unsaved work: no projects to check. Add projects to [box.b], or move a project to the box with ferry move.",
      "Stop and remove the user services: ferry-paseo.service. A stopped service stops its agents.",
      "Remove the link ~/.agents/skills/review",
      `Remove the link ~/.claude/CLAUDE.md and move ~/.ferry/backups/${NEW}/claude/CLAUDE.md back`,
      `Remove the link ~/.claude/agents and move ~/.ferry/backups/${NEW}/claude/.claude/agents back`,
      "Remove the link ~/.claude/skills/review",
      "Remove the link ~/.codex/AGENTS.md",
      "Remove the link ~/.codex/skills/review",
      "Remove the link ~/AGENTS.md",
      "Remove the ferry PATH block of ~/.profile",
      "Remove ~/.ferry/box",
      "Remove ~/.ferry/exposed",
      "Remove ~/.ferry/store",
      "Remove ~/.local/bin/ferry",
      "Remove ~/.ferry/box.json",
      "Ferry keeps the logins and credentials, the project directories, the installed tools, ~/.paseo, and the values that ferry sync merged into the config files of the box.",
    ]);
    expect(box.systemctl()).toEqual([]);
    expect(box.exists(".ferry/store")).toBe(true);
  });

  test("plans nothing for a box without Ferry, and keeps a ferry binary that has no box marker", async () => {
    const box = fakeBox();
    box.file(".local/bin/ferry", "binary\n");
    box.file(".profile", "export EDITOR=vi\n");

    const plan = await planBoxUninstall(BUILTIN_HARNESSES, box.link);

    expect(plan).toEqual({ home: box.home, services: [], links: [], notifyHooks: [], messagingHooks: [], queueHooks: [], profileBlock: false, paths: [], unsavedWork: { checked: 0, projects: [], unchecked: [] } });
    expect(boxUninstallLines(plan, "b")[1]).toBe("The box has no Ferry files.");
    expect(await commitBoxUninstall(plan, box.link)).toEqual([]);
    expect(box.read(".local/bin/ferry")).toBe("binary\n");
    expect(box.read(".profile")).toBe("export EDITOR=vi\n");
  });

  test("refuses a box that is an operator machine too", async () => {
    const box = await ferryBox();
    box.file(".ferry/config.toml", "version = 1\n");

    const error = await planBoxUninstall(BUILTIN_HARNESSES, box.link).catch((error) => error);

    expect(error.message).toContain("The box has a Ferry operator config, ~/.ferry/config.toml");
    expect(errorInfo(error)).toMatchObject({ code: "refused", hint: "Run ferry uninstall on that machine." });
  });
});

describe("box uninstall with agent notifications", () => {
  const userHooks = {
    Stop: [{ hooks: [{ type: "command", command: "paseo hooks claude stop" }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "lint-hook" }] }],
  };

  async function notifyBox() {
    const box = await ferryBox();
    const [settings] = withNotifyHooks(
      [{ harness: "claude", bytes: Buffer.from(JSON.stringify({ model: "opus", hooks: userHooks })) }],
      BUILTIN_HARNESSES,
    )!;
    box.file(".claude/settings.json", `${JSON.stringify(JSON.parse(Buffer.from(settings!.bytes).toString()), null, 2)}\n`);
    box.file(".ferry/events/1789000000000-41.json", "{}\n");
    return box;
  }

  test("removes the hooks of ferry notify and the events, and keeps the other hooks", async () => {
    const box = await notifyBox();

    const plan = await planBoxUninstall(BUILTIN_HARNESSES, box.link);

    expect(plan.notifyHooks).toEqual([".claude/settings.json"]);
    expect(plan.paths).toContain(".ferry/events");
    const lines = boxUninstallLines(plan, "b");
    expect(lines).toContain("Remove the hooks of ferry notify from ~/.claude/settings.json, and keep the other hooks");
    expect(lines).toContain("Remove ~/.ferry/events");

    expect(await removeNotifyHooks(plan, box.link)).toEqual([]);
    await commitBoxUninstall(plan, box.link);

    expect(JSON.parse(box.read(".claude/settings.json"))).toEqual({ model: "opus", hooks: userHooks });
    expect(box.exists(".ferry/events")).toBe(false);
  });

  test("removes the Notification event, which has only the hook of Ferry", async () => {
    const box = await notifyBox();
    const plan = await planBoxUninstall(BUILTIN_HARNESSES, box.link);

    await removeNotifyHooks(plan, box.link);

    expect(Object.keys(JSON.parse(box.read(".claude/settings.json")).hooks).sort()).toEqual(["PreToolUse", "Stop"]);
  });

  test("plans no hook removal for settings without the hooks of Ferry", async () => {
    const box = await ferryBox();

    const plan = await planBoxUninstall(BUILTIN_HARNESSES, box.link);

    expect(plan.notifyHooks).toEqual([]);
    expect(box.read(".claude/settings.json")).toBe('{"model":"opus"}\n');
  });

  test("ferry box remove --uninstall removes the hooks before it removes Ferry", async () => {
    const box = await notifyBox();
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ferry-box-operator-")));
    roots.push(home);
    mkdirSync(join(home, ".ferry"));
    writeFileSync(join(home, ".ferry/config.toml"), CONFIG);

    await runBoxUninstall(
      { name: "b", yes: true, dryRun: false },
      {
        home,
        readConfig: () => readConfig(home),
        writeConfig: (config: BoxesOperatorConfig) => writeConfig(config, home),
        uninstallTunnelService: async () => {},
        createLink: () => box.link,
        harnesses: BUILTIN_HARNESSES,
        tools: BUILTIN_TOOLS,
        confirmName: async () => "b",
        writeLine: () => {},
        warn: () => {},
        progress: noProgress,
      },
    );

    expect(JSON.parse(box.read(".claude/settings.json")).hooks).toEqual(userHooks);
    expect(box.exists(".local/bin/ferry")).toBe(false);
  });
});

describe("box uninstall with the MCP gateway", () => {
  test("stops and removes the gateway unit and deletes the gateway directory with its logins", async () => {
    const box = await ferryBox();
    box.file(".config/systemd/user/ferry-mcp-gateway.service", "[Unit]\n");
    box.file(".ferry/mcp-gateway/servers.json", '{"servers":{}}\n');
    box.file(".ferry/mcp-gateway/client-key", "key\n");
    box.file(".ferry/mcp-gateway/tokens/linear.json", "{}\n");

    const plan = await planBoxUninstall(BUILTIN_HARNESSES, box.link);

    expect(plan.services).toEqual(["ferry-mcp-gateway.service", "ferry-paseo.service"]);
    expect(plan.paths).toEqual([".ferry/box", ".ferry/exposed", ".ferry/mcp-gateway", ".ferry/store", ".local/bin/ferry", ".ferry/box.json"]);
    expect(boxUninstallLines(plan, "b")).toContain("Remove ~/.ferry/mcp-gateway, with the logins of the MCP gateway");

    await commitBoxUninstall(plan, box.link);

    expect(box.systemctl()).toEqual([
      "--user disable --now ferry-mcp-gateway.service",
      "--user disable --now ferry-paseo.service",
      "--user daemon-reload",
    ]);
    expect(box.exists(".config/systemd/user/ferry-mcp-gateway.service")).toBe(false);
    expect(box.exists(".ferry/mcp-gateway")).toBe(false);
  });
});

describe("commitBoxUninstall", () => {
  test("removes Ferry and leaves no link into the store, and keeps the files of the box user", async () => {
    const box = await ferryBox();

    const remaining = await commitBoxUninstall(await planBoxUninstall(BUILTIN_HARNESSES, box.link), box.link);

    expect(box.systemctl()).toEqual(["--user disable --now ferry-paseo.service", "--user daemon-reload"]);
    expect(box.exists(".config/systemd/user/ferry-paseo.service")).toBe(false);
    for (const path of [".agents/skills/review", ".claude/skills/review", ".codex/skills/review", "AGENTS.md", ".codex/AGENTS.md"]) {
      expect(box.isLink(path)).toBe(false);
      expect(box.exists(path)).toBe(false);
    }
    // The newest backup comes back. The older backup and the adopt backup stay.
    expect(box.isLink(".claude/CLAUDE.md")).toBe(false);
    expect(box.read(".claude/CLAUDE.md")).toBe("last box file\n");
    expect(box.isLink(".claude/agents")).toBe(false);
    expect(box.read(".claude/agents/own.md")).toBe("own agent\n");
    expect(box.read(`.ferry/backups/${OLD}/claude/CLAUDE.md`)).toBe("first box file\n");
    expect(box.read(`.ferry/backups/${NEW}/adopt/.claude/skills/made-here/SKILL.md`)).toBe("adopted\n");
    expect(box.exists(`.ferry/backups/${NEW}/claude`)).toBe(false);
    expect(box.read(".profile")).toBe("export EDITOR=vi\n");
    for (const path of [".ferry/store", ".ferry/box", ".ferry/exposed", ".ferry/box.json", ".local/bin/ferry"]) {
      expect(box.exists(path)).toBe(false);
    }
    expect(box.isLink(".claude/skills/elsewhere")).toBe(true);
    for (const path of KEPT) expect(box.exists(path)).toBe(true);
    expect(remaining).toEqual(["backups", "trash"]);
  });

  test("removes ~/.ferry and a profile that has only the ferry block", async () => {
    const box = fakeBox();
    box.file(".ferry/store/skills/review/SKILL.md", "review\n");
    box.symlink(".claude/skills/review", join(box.home, ".ferry/store/skills/review"));
    box.file(`.ferry/backups/${NEW}/claude/review/SKILL.md`, "own review\n");
    await box.link.run(profileBlockCommand([".local/bin"]));

    const remaining = await commitBoxUninstall(await planBoxUninstall(BUILTIN_HARNESSES, box.link), box.link);

    expect(remaining).toEqual([]);
    expect(readdirSync(box.home).sort()).toEqual([".claude"]);
    expect(box.read(".claude/skills/review/SKILL.md")).toBe("own review\n");
    expect(box.systemctl()).toEqual([]);
  });

  test("keeps a link that changed after the plan", async () => {
    const box = await ferryBox();
    const plan = await planBoxUninstall(BUILTIN_HARNESSES, box.link);
    rmSync(join(box.home, ".claude/CLAUDE.md"));
    box.symlink(".claude/CLAUDE.md", "/opt/own/CLAUDE.md");

    await commitBoxUninstall(plan, box.link);

    expect(box.isLink(".claude/CLAUDE.md")).toBe(true);
    expect(box.read(`.ferry/backups/${NEW}/claude/CLAUDE.md`)).toBe("last box file\n");
  });

  test("a service that does not stop removes nothing", async () => {
    const box = await ferryBox({ systemctl: "fails" });
    const plan = await planBoxUninstall(BUILTIN_HARNESSES, box.link);

    const error = await commitBoxUninstall(plan, box.link).catch((error) => error);

    expect(error.message).toBe("box/command-failed: Failed to connect to bus");
    expect(errorInfo(error).code).toBe("box-command-failed");
    expect(box.exists(".config/systemd/user/ferry-paseo.service")).toBe(true);
    expect(box.isLink(".claude/CLAUDE.md")).toBe(true);
    expect(box.exists(".ferry/store/AGENTS.md")).toBe(true);
    expect(box.read(".profile")).toContain("ferry PATH");
  });
});

describe("ferry box remove --uninstall", () => {
  function operator(
    box: { readonly link: ReturnType<BoxUninstallDependencies["createLink"]> },
    overrides: Partial<BoxUninstallDependencies> = {},
    config = CONFIG,
  ) {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ferry-box-operator-")));
    roots.push(home);
    mkdirSync(join(home, ".ferry"));
    writeFileSync(join(home, ".ferry/config.toml"), config);
    const lines: string[] = [];
    const warnings: string[] = [];
    const links: unknown[] = [];
    const questions: string[] = [];
    const deps: BoxUninstallDependencies = {
      home,
      readConfig: () => readConfig(home),
      writeConfig: (config: BoxesOperatorConfig) => writeConfig(config, home),
      uninstallTunnelService: async ({ box }) => rmSync(tunnelServicePath(box, home)),
      createLink: (options) => {
        links.push(options);
        return box.link;
      },
      harnesses: BUILTIN_HARNESSES,
      tools: BUILTIN_TOOLS,
      confirmName: async (message) => {
        questions.push(message);
        return "b";
      },
      writeLine: (line) => lines.push(line),
      warn: (line) => warnings.push(line),
      progress: noProgress,
      ...overrides,
    };
    return { home, deps, lines, warnings, links, questions, boxes: () => readConfig(home)?.boxes?.map((entry) => entry.name), text: () => readFileSync(join(home, ".ferry/config.toml"), "utf8") };
  }

  const offline = {
    link: {
      async run() {
        return { ok: false, error: { origin: "network", code: "host-offline", message: "box.example is offline" } } as const;
      },
    },
  };

  test("prints the projects with unsaved work before it asks, and removes the move record", async () => {
    const box = await ferryBox();
    box.file("code/app/notes.txt", "draft\n");
    box.file("moved/api/notes.txt", "draft\n");
    Bun.spawnSync(["git", "init", "-q", "-b", "main", join(box.home, "code/app")]);
    Bun.spawnSync(["git", "init", "-q", "-b", "main", join(box.home, "moved/api")]);
    box.file(".ferry/projects", "moved/api\n");
    const config = CONFIG.replace('destination = "user@box.example"\n', 'destination = "user@box.example"\nprojects = ["code/app"]\n');
    const { deps, lines, questions } = operator(box, { confirmName: async (message) => (lines.push(`question: ${message}`), "b") }, config);

    const result = await runBoxUninstall({ name: "b", yes: false, dryRun: false }, deps);

    const asked = lines.indexOf("question: Type b to remove Ferry from the box.");
    const heading = lines.indexOf("Unsaved work: 2 of 2 projects, only on the box");
    expect(heading).toBeGreaterThan(-1);
    expect(heading).toBeLessThan(asked);
    expect(lines.slice(heading + 1, heading + 3)).toEqual(["  ~/code/app (main): 1 changed file", "  ~/moved/api (main): 1 changed file"]);
    expect(questions).toEqual([]);
    expect(result?.uninstall.plan.unsavedWork?.projects.map((project) => project.path)).toEqual(["code/app", "moved/api"]);
    expect(box.exists(".ferry/projects")).toBe(false);
    expect(box.exists("code/app/notes.txt")).toBe(true);
  });

  test("with the MCP gateway, changes the gateway entries back to direct entries and removes the stale ones before it removes the gateway", async () => {
    const KEY = "k".repeat(64);
    const GATEWAY = "http://127.0.0.1:47820/mcp/";
    const box = await ferryBox();
    const bin = join(dirname(box.home), "bin");
    const calls = join(dirname(box.home), "cli.log");
    // A claude that logs each call, and a codex without servers.
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(calls)}\n`, { mode: 0o755 });
    writeFileSync(join(bin, "codex"), "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o755 });
    box.file(".config/systemd/user/ferry-mcp-gateway.service", "[Unit]\n");
    box.file(".ferry/mcp-gateway/servers.json", JSON.stringify({ servers: { linear: { url: "https://mcp.linear.example/mcp" } } }));
    box.file(".ferry/mcp-gateway/client-key", `${KEY}\n`);
    const header = { Authorization: `Bearer ${KEY}` };
    box.file(".claude.json", JSON.stringify({ mcpServers: { linear: { type: "http", url: `${GATEWAY}linear`, headers: header } } }));
    box.file(
      ".cursor/mcp.json",
      JSON.stringify({
        mcpServers: {
          linear: { url: `${GATEWAY}linear`, headers: header },
          old: { url: `${GATEWAY}old`, headers: header },
          mine: { url: "https://mine.example/mcp" },
        },
      }),
    );
    const { deps, lines } = operator(box);

    await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps);

    expect(lines).toContain("Change each harness entry of the MCP gateway back to its direct entry, or remove it when the gateway does not have the server");
    expect(lines).toContain("Ferry changed claude MCP server linear on the box back to its direct entry.");
    expect(lines).toContain("Ferry changed cursor MCP server linear on the box back to its direct entry.");
    expect(lines).toContain("Ferry removed cursor MCP server old from the box. It pointed at the MCP gateway, and Ferry does not carry it.");
    expect(readFileSync(calls, "utf8").split("\n").filter(Boolean)).toEqual([
      "mcp remove --scope user linear",
      "mcp add --transport http --scope user linear https://mcp.linear.example/mcp",
    ]);
    expect(JSON.parse(box.read(".cursor/mcp.json"))).toEqual({
      mcpServers: { linear: { url: "https://mcp.linear.example/mcp" }, mine: { url: "https://mine.example/mcp" } },
    });
    // The entries change before the command that removes the gateway directory.
    const cleanup = box.commands.findIndex((command) => command.includes("127.0.0.1:47820"));
    const removal = box.commands.findIndex((command) => command.includes("rm -rf '.ferry/mcp-gateway'"));
    expect(cleanup).toBeGreaterThan(-1);
    expect(removal).toBeGreaterThan(cleanup);
    expect(box.exists(".ferry/mcp-gateway")).toBe(false);
    expect(JSON.stringify({ commands: box.commands, lines })).not.toContain(KEY);
  });

  test("with the MCP gateway, keeps Ferry and the gateway files on the box when a harness entry cannot change back", async () => {
    const KEY = "k".repeat(64);
    const SECRET = `ghp_${"s".repeat(36)}`;
    const box = await ferryBox();
    const bin = join(dirname(box.home), "bin");
    // A claude that cannot add the direct entry again, as with a timeout.
    writeFileSync(join(bin, "claude"), '#!/bin/sh\ncase "$2" in add-json) exit 1;; esac\n', { mode: 0o755 });
    writeFileSync(join(bin, "codex"), "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o755 });
    box.file(".config/systemd/user/ferry-mcp-gateway.service", "[Unit]\n");
    box.file(".ferry/mcp-gateway/servers.json", JSON.stringify({ servers: { github: { command: "github-mcp", args: [], env: { GITHUB_TOKEN: SECRET } } } }));
    box.file(".ferry/mcp-gateway/client-key", `${KEY}\n`);
    const header = { Authorization: `Bearer ${KEY}` };
    box.file(".claude.json", JSON.stringify({ mcpServers: { github: { type: "http", url: "http://127.0.0.1:47820/mcp/github", headers: header } } }));
    const { deps, lines, boxes } = operator(box);

    const error = await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps).catch((cause: Error) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toStartWith("Ferry could not change all MCP entries of the gateway on box b back. Ferry did not remove Ferry from the box.");
    expect(lines).toContain("could not change claude MCP server github on the box, which points at the MCP gateway");
    expect(JSON.parse(box.read(".ferry/mcp-gateway/servers.json")).servers.github.env).toEqual({ GITHUB_TOKEN: SECRET });
    expect(box.exists(".config/systemd/user/ferry-mcp-gateway.service")).toBe(true);
    expect(box.exists(".ferry/box.json")).toBe(true);
    expect(boxes()).toContain("b");
    for (const secret of [KEY, SECRET]) expect(JSON.stringify({ commands: box.commands, lines, error: String(error) })).not.toContain(secret);
  });

  test("asks for the box name after the plan, removes Ferry from the box, then removes the box from the config", async () => {
    const box = await ferryBox();
    const progress = recordProgress();
    const { deps, lines, warnings, links, questions, boxes } = operator(box, { progress });

    const result = await runBoxUninstall({ name: "b", yes: false, dryRun: false }, deps);

    expect(links).toEqual([{ destination: "user@box.example" }]);
    expect(questions).toEqual(["Type b to remove Ferry from the box."]);
    expect(progress.events.indexOf("pause")).toBeGreaterThan(progress.events.indexOf("start:Reading the box"));
    expect(progress.events.indexOf("pause")).toBeLessThan(progress.events.indexOf("start:Removing Ferry from the box"));
    expect(box.exists(".ferry/store")).toBe(false);
    expect(box.isLink("AGENTS.md")).toBe(false);
    expect(boxes()).toEqual(["a"]);
    expect(result).toMatchObject({ name: "b", defaultBoxRemoved: true, uninstall: { dryRun: false, remaining: ["backups", "trash"] } });
    expect(result?.uninstall.plan.services).toEqual(["ferry-paseo.service"]);
    expect(lines[0]).toBe("Remove Ferry from box b: ssh user@box.example");
    expect(lines.slice(-3)).toEqual([
      "Removed Ferry from box b. ~/.ferry stays on the box with: backups, trash.",
      "Removed box b from the config.",
      "Warning: box b was the default_box. Ferry removed default_box. Set a new one with ferry box default <name>.",
    ]);
    expect(warnings).toEqual(lines.slice(-1));
  });

  test("removes the tunnel service from the operator machine after the box, and keeps the instruction file", async () => {
    const box = await ferryBox();
    const { home, deps, lines } = operator(box);
    const service = tunnelServicePath("b", home);
    const instructionFile = join(home, ".ferry/boxes/b/AGENTS.md");
    for (const path of [service, instructionFile]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "text\n");
    }

    const dryRun = await runBoxUninstall({ name: "b", yes: true, dryRun: true }, deps);

    expect(dryRun).toMatchObject({ tunnelService: null, instructionFile });
    expect(lines.slice(-2)).toEqual([`On this machine: stop and remove the tunnel service ${service}`, "Dry run: Ferry made no changes."]);
    expect(existsSync(service)).toBe(true);

    const result = await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps);

    expect(result).toMatchObject({ name: "b", tunnelService: service, instructionFile });
    expect(existsSync(service)).toBe(false);
    expect(readFileSync(instructionFile, "utf8")).toBe("text\n");
    expect(lines.slice(-5)).toEqual([
      "Removed Ferry from box b. ~/.ferry stays on the box with: backups, trash.",
      `Removed the tunnel service ${service} from this machine.`,
      "Removed box b from the config.",
      "Warning: box b was the default_box. Ferry removed default_box. Set a new one with ferry box default <name>.",
      `The instruction file ${instructionFile} stays on this machine, because it is your text. A later box with the name b gets it. Delete the file when you do not need it.`,
    ]);
  });

  const seed: Seed = {
    ok: true,
    skills: [],
    instructions: [],
    roots: [],
    settings: [],
    mcp: [],
    identity: "seed-identity",
    leftovers: [],
    storeUpdates: [],
  };

  describe("the box lock", () => {
    /** A sync of box b, as the watch runs it. `events` gets each publish and each box command. */
    function syncBoxB(home: string, events: string[]) {
      return runSync(
        { home, boxes: ["b"] },
        {
          readConfig: () => readConfig(home) as never,
          publisher: () => "operator",
          readSeed: () => seed,
          createLink: () => ({
            run: async (command) => {
              events.push(`box: ${command}`);
              return { ok: true, address: "box", stdout: "/home/user\n", stderr: "" };
            },
          }),
          openStore: async () => ({
            path: join(home, ".ferry/store"),
            publish: async () => {
              events.push("publish");
              return { published: true, tip: "abc123" };
            },
          }),
          apply: async (input) => ({ checkout: input.checkout, targetHome: input.targetHome, actions: [], unmanaged: [], managed: { instructionFiles: [], skillRoots: [], roots: [] } }),
          adopt: () => {},
          writePlan: () => {},
          writeLine: () => {},
        },
      ).then(
        () => "synced",
        (error) => errorInfo(error).code,
      );
    }

    test("refuses a sync for the box from before the connection until the box is out of the config", async () => {
      const box = await ferryBox();
      const events: string[] = [];
      const during: string[] = [];
      const { home, boxes, deps } = operator(box);
      const observed: BoxUninstallDependencies = {
        ...deps,
        createLink: () => ({
          run: async (command) => {
            during.push(`box command: ${await syncBoxB(home, events)}`);
            return box.link.run(command);
          },
        }),
        confirmName: async () => {
          during.push(`question: ${await syncBoxB(home, events)}`);
          return "b";
        },
        writeConfig: (config) => {
          deps.writeConfig(config);
          during.push(`config written: boxes ${boxes()?.join(", ")}`);
        },
      };

      await runBoxUninstall({ name: "b", yes: false, dryRun: false }, observed);

      // The plan commands, the question, and the removal command: each sync stops before its publish and its box steps.
      expect(during).toEqual([
        "box command: sync-busy",
        "box command: sync-busy",
        "question: sync-busy",
        "box command: sync-busy",
        "config written: boxes a",
      ]);
      expect(events).toEqual([]);
      expect(box.isLink("AGENTS.md")).toBe(false);
      // After the removal, the lock is free, and the config has no box b for a sync.
      expect(readdirSync(join(home, ".ferry"))).toEqual(["config.toml"]);
      expect(await syncBoxB(home, events)).toBe("unknown-box");
      expect(events).toEqual([]);
    });

    test("a sync that waits in its publish does not connect to the box after the removal", async () => {
      const box = await ferryBox();
      const { home, deps, boxes } = operator(box);
      const events: string[] = [];
      const lines: string[] = [];
      let publishing = () => {};
      const inPublish = new Promise<void>((resolve) => {
        publishing = resolve;
      });
      let resume = () => {};
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      // The sync reads box b and finds no active sync. Then its publish waits, as a slow git push does.
      const sync = runSync(
        { home, boxes: ["b"] },
        {
          readConfig: () => readConfig(home) as never,
          publisher: () => "operator",
          readSeed: () => seed,
          createLink: () => ({
            run: async (command) => {
              events.push(`box: ${command}`);
              return { ok: true, address: "box", stdout: "/home/user\n", stderr: "" };
            },
          }),
          openStore: async () => ({
            path: join(home, ".ferry/store"),
            publish: async () => {
              publishing();
              await paused;
              return { published: true, tip: "abc123" };
            },
          }),
          apply: async (input) => ({ checkout: input.checkout, targetHome: input.targetHome, actions: [], unmanaged: [], managed: { instructionFiles: [], skillRoots: [], roots: [] } }),
          adopt: () => {},
          writePlan: () => {},
          writeLine: (line) => lines.push(line),
        },
      );
      await inPublish;

      await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps);
      expect(boxes()).toEqual(["a"]);
      resume();
      const result = await sync;

      expect(events).toEqual([]);
      expect(result.boxes).toEqual([expect.objectContaining({ name: "b", skipped: "box b left the config during the sync" })]);
      expect(result.boxes[0]?.failure).toBeUndefined();
      expect(lines).toContain("Warning: box b left the config during the sync. Ferry did not connect to it.");
      expect(box.exists(".ferry/store")).toBe(false);
      expect(readdirSync(join(home, ".ferry"))).toEqual(["config.toml"]);
    });

    test("fails and changes nothing while a sync holds the lock, and a dry run takes no lock", async () => {
      const box = await ferryBox();
      const { home, deps, links, text } = operator(box);
      const release = acquireBoxLock(home, { name: "b", host: { transport: "ssh", destination: "user@box.example" } }, "sync");

      const error = await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps).catch((error) => error);

      expect(error.message).toBe(`operator: ferry sync works on box b now (pid ${process.pid}). Wait for it to end, then try again.`);
      expect(errorInfo(error)).toMatchObject({
        code: "sync-busy",
        hint: "Wait for the other Ferry command to end, then run the command again.",
        details: { box: "b", owner: { pid: process.pid, command: "sync", earlierVersion: false, otherProgram: false } },
      });
      expect(links).toEqual([]);
      expect(text()).toBe(CONFIG);
      expect(await runBoxUninstall({ name: "b", yes: true, dryRun: true }, deps)).toMatchObject({ uninstall: { dryRun: true } });

      release();
      await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps);
      expect(box.exists(".ferry/store")).toBe(false);
    });

    test("frees the lock when the removal fails or the operator cancels", async () => {
      const failing = operator(await ferryBox({ systemctl: "fails" }));
      await expect(runBoxUninstall({ name: "b", yes: true, dryRun: false }, failing.deps)).rejects.toThrow("The box stays in the config");
      expect(readdirSync(join(failing.home, ".ferry"))).toEqual(["config.toml"]);

      const cancelled = operator(await ferryBox(), { confirmName: async () => "" });
      expect(await runBoxUninstall({ name: "b", yes: false, dryRun: false }, cancelled.deps)).toBeNull();
      expect(readdirSync(join(cancelled.home, ".ferry"))).toEqual(["config.toml"]);
    });
  });

  test("--yes asks nothing", async () => {
    const box = await ferryBox();
    const { deps, questions, boxes } = operator(box);

    await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps);

    expect(questions).toEqual([]);
    expect(box.exists(".ferry/store")).toBe(false);
    expect(boxes()).toEqual(["a"]);
  });

  test("another answer than the box name changes nothing", async () => {
    const box = await ferryBox();
    const { deps, lines, text } = operator(box, { confirmName: async () => "a" });

    expect(await runBoxUninstall({ name: "b", yes: false, dryRun: false }, deps)).toBeNull();

    expect(lines.at(-1)).toBe("Box remove cancelled.");
    expect(box.systemctl()).toEqual([]);
    expect(box.isLink("AGENTS.md")).toBe(true);
    expect(text()).toBe(CONFIG);
  });

  test("--dry-run prints the plan, asks nothing, and changes nothing", async () => {
    const box = await ferryBox();
    const { deps, lines, questions, text } = operator(box);

    const result = await runBoxUninstall({ name: "b", yes: false, dryRun: true }, deps);

    expect(result).toMatchObject({ name: "b", defaultBoxRemoved: false, uninstall: { dryRun: true, remaining: [] } });
    expect(lines).toContain("Remove ~/.ferry/store");
    expect(lines.at(-1)).toBe("Dry run: Ferry made no changes.");
    expect(questions).toEqual([]);
    expect(box.commands).toHaveLength(3);
    expect(box.exists(".ferry/store")).toBe(true);
    expect(box.isLink("AGENTS.md")).toBe(true);
    expect(text()).toBe(CONFIG);
  });

  test("a box that Ferry cannot reach stays in the config", async () => {
    const { deps, questions, text } = operator(offline);

    const error = await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps).catch((error) => error);

    expect(error.message).toBe(
      "Ferry could not read box b: network/host-offline: box.example is offline. Ferry changed nothing. To remove the box from the config only, run ferry box remove b.",
    );
    expect(errorInfo(error).code).toBe("box-offline");
    expect(questions).toEqual([]);
    expect(text()).toBe(CONFIG);
  });

  test("a box that is an operator machine too stays as it is, and stays in the config", async () => {
    const box = await ferryBox();
    box.file(".ferry/config.toml", "version = 1\n");
    const { deps, text } = operator(box);

    const error = await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps).catch((error) => error);

    expect(error.message).toStartWith("The box has a Ferry operator config, ~/.ferry/config.toml");
    expect(box.exists(".ferry/store")).toBe(true);
    expect(text()).toBe(CONFIG);
  });

  test("a failed box step keeps the box in the config", async () => {
    const box = await ferryBox({ systemctl: "fails" });
    const { deps, text } = operator(box);

    const error = await runBoxUninstall({ name: "b", yes: true, dryRun: false }, deps).catch((error) => error);

    expect(error.message).toBe(
      "Ferry could not remove Ferry from box b: box/command-failed: Failed to connect to bus. The box stays in the config. Correct the problem, then run the command again. To remove the box from the config only, run ferry box remove b.",
    );
    expect(errorInfo(error).code).toBe("box-command-failed");
    expect(box.exists(".ferry/store")).toBe(true);
    expect(text()).toBe(CONFIG);
  });

  test("refuses an unknown box before it connects", async () => {
    const unknown = operator(offline);
    await expect(runBoxUninstall({ name: "c", yes: true, dryRun: false }, unknown.deps)).rejects.toThrow("unknown box c. Known boxes: a, b.");
    expect(unknown.links).toEqual([]);
  });

  describe("the last box", () => {
    const SHARED = ["version = 1", 'publisher = "operator"', 'snapshot_url = "snapshot.git"', ""];
    const REST = ["[status]", "disk_free_gib = 20", "", "[integrations]", "paseo = true", "", "[tools]", 'gh = "operator"', ""];
    const ONE_BOX = [...SHARED.slice(0, 3), 'default_box = "b"', "", ...REST, "[box.b]", 'transport = "ssh"', 'destination = "user@box.example"', ""].join("\n");
    const HOST = [...SHARED, "[host]", 'transport = "ssh"', 'destination = "user@box.example"', "", ...REST].join("\n");
    const NO_BOX = [...SHARED, ...REST].join("\n");
    const LAST = (name: string) =>
      `Box ${name} is the last box. After the removal, the config has no box. Then ferry sync, ferry status, and ferry watch fail until you add a box with ferry box add <name>.`;
    const WARNING = "Warning: the config has no box now. ferry sync, ferry status, and ferry watch fail until you add a box with ferry box add <name>.";

    test("removes Ferry from the only box table, and the config has no box and keeps the rest", async () => {
      const box = await ferryBox();
      const { home, deps, lines, warnings, questions, text } = operator(box, {}, ONE_BOX);

      const result = await runBoxUninstall({ name: "b", yes: false, dryRun: false }, deps);

      expect(questions).toEqual(["Type b to remove Ferry from the box."]);
      expect(lines[0]).toBe(LAST("b"));
      expect(box.exists(".ferry/store")).toBe(false);
      for (const path of KEPT) expect(box.exists(path)).toBe(true);
      expect(result).toMatchObject({ name: "b", defaultBoxRemoved: true, uninstall: { dryRun: false } });
      expect(text()).toBe(NO_BOX);
      // One warning: a default_box has no use without a box.
      expect(warnings).toEqual([WARNING]);
      expect(lines.slice(-2)).toEqual(["Removed box b from the config.", WARNING]);
      expect(hasNoBox(readConfig(home))).toBe(true);
      expect(() => resolveBoxes(readConfig(home) ?? {})).toThrow("Ferry config has no box. Add a box with ferry box add <name>.");
    });

    test("removes Ferry from the box default of a [host] config, and removes only the [host] table", async () => {
      const box = await ferryBox();
      const { home, deps, links, warnings, text } = operator(box, {}, HOST);

      const result = await runBoxUninstall({ name: "default", yes: true, dryRun: false }, deps);

      expect(links).toEqual([{ destination: "user@box.example" }]);
      expect(box.exists(".ferry/store")).toBe(false);
      expect(result).toMatchObject({ name: "default", defaultBoxRemoved: false });
      expect(text()).toBe(NO_BOX);
      expect(warnings).toEqual([WARNING]);
      expect(readConfig(home)).toMatchObject({ status: { diskFreeGiB: 20 }, integrations: { paseo: true }, tools: { gh: "operator" } });
    });

    test("another answer than the box name, and --dry-run, change nothing", async () => {
      const box = await ferryBox();
      const cancelled = operator(box, { confirmName: async () => "yes" }, HOST);
      expect(await runBoxUninstall({ name: "default", yes: false, dryRun: false }, cancelled.deps)).toBeNull();
      expect(cancelled.questions).toEqual([]);
      expect(cancelled.text()).toBe(HOST);

      const dryRun = operator(box, {}, HOST);
      await runBoxUninstall({ name: "default", yes: false, dryRun: true }, dryRun.deps);
      expect(dryRun.lines[0]).toBe(LAST("default"));
      expect(dryRun.lines.at(-1)).toBe("Dry run: Ferry made no changes.");
      expect(dryRun.questions).toEqual([]);
      expect(dryRun.text()).toBe(HOST);
      expect(box.exists(".ferry/store")).toBe(true);
    });

    test("a box that Ferry cannot reach stays in the config", async () => {
      const { deps, text } = operator(offline, {}, HOST);

      const error = await runBoxUninstall({ name: "default", yes: true, dryRun: false }, deps).catch((error) => error);

      expect(errorInfo(error).code).toBe("box-offline");
      expect(text()).toBe(HOST);
    });

    test("ferry sync names ferry box add after the removal", async () => {
      const { home, deps } = operator(await ferryBox(), {}, HOST);
      await runBoxUninstall({ name: "default", yes: true, dryRun: false }, deps);

      const error = await runSync({ home }, { publisher: () => "operator", readSeed: () => seed }).catch((error) => error);

      expect(error.message).toBe("operator: Ferry config has no box. Add a box with ferry box add <name>.");
      expect(errorInfo(error).code).toBe("config-missing");
    });
  });
});
