import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildProgram } from "../src/cli.ts";
import { readConfig } from "../src/config.ts";
import { InitRefusal, runInit, type InitDependencies } from "../src/init.ts";
import { instructionStorePath, type Seed } from "../src/manifest.ts";
import { BUILTIN_HARNESSES } from "../src/registry/builtin.ts";
import { fakeTerminal, recordProgress } from "./fake-progress.ts";

const homes: string[] = [];
const skillRoots = [".agents/skills", ".claude/skills"] as const;

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ferry-init-")));
  homes.push(home);
  return home;
}

function write(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function dependencies(home: string) {
  const calls = { opened: 0, published: 0, linked: 0 };
  const deps: InitDependencies = {
    publisher: () => "operator.test",
    checkAgent: async () => ({ ok: true }),
    createLink: () => ({
      async run(command) {
        calls.linked++;
        const stdout = command.includes("ssh-keygen -F") ? "trusted\n" : "";
        return { ok: true, address: "100.64.0.9", stdout, stderr: "" };
      },
    }),
    async openStore(_remote, seed) {
      calls.opened++;
      const path = join(home, ".ferry", "store");
      writeStore(path, seed);
      return {
        path,
        async publish(value) {
          calls.published++;
          writeStore(path, value);
          return { published: true, tip: "seed-tip" };
        },
      };
    },
  };
  return { calls, deps };
}

function writeStore(path: string, seed: Seed): void {
  mkdirSync(join(path, "skills"), { recursive: true });
  for (const skill of seed.skills) {
    for (const file of skill.files) writeFile(join(path, "skills", skill.name, file.path), file.bytes);
  }
  for (const file of seed.instructions) writeFile(join(path, instructionStorePath(file.path)), file.bytes);
}

function writeFile(path: string, body: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

describe("ferry init", () => {
  test("dry-run returns the machine plan without remote calls or filesystem writes", async () => {
    const home = makeHome();
    write(join(home, ".agents/skills/tdd/SKILL.md"), "test first\n");
    write(join(home, "AGENTS.md"), "Keep changes small.\n");
    write(join(home, ".claude/commands/ship.md"), "ship\n");
    mkdirSync(join(home, ".codex"));
    const before = realpathSync(join(home, ".agents/skills/tdd"));
    const { calls, deps } = dependencies(home);

    const result = await runInit(
      {
        home,
        harnesses: BUILTIN_HARNESSES,
        host: "builder.tailnet.ts.net",
        sshUser: "david",
        snapshotUrl: "git@example.test:ferry-store.git",
        dryRun: true,
      },
      deps,
    );

    expect(calls).toEqual({ opened: 0, published: 0, linked: 0 });
    expect(existsSync(join(home, ".ferry"))).toBe(false);
    expect(realpathSync(join(home, ".agents/skills/tdd"))).toBe(before);
    expect(result).toMatchObject({
      dryRun: true,
      plan: {
        operator: "operator.test",
        box: "david@builder.tailnet.ts.net",
        gitRemote: "git@example.test:ferry-store.git",
        localCheckout: join(home, ".ferry/store"),
        configPath: join(home, ".ferry/config.toml"),
        skills: ["tdd"],
        instructions: ["AGENTS.md"],
      },
    });
    if (!result.dryRun) throw new Error("expected a dry-run result");
    expect(result.plan.links).toContainEqual({
      harness: "Shared agents",
      path: join(home, ".agents/skills/tdd"),
      target: join(home, ".ferry/store/skills/tdd"),
    });
    expect(result.plan.links.some((link) => link.path.includes(".codex/skills"))).toBe(false);
    // The home has no CLAUDE.md, so init does not link one to AGENTS.md.
    expect(result.plan.links.some((link) => link.path === join(home, ".claude/CLAUDE.md"))).toBe(false);
    // Codex does not load ~/AGENTS.md, so its missing file links there.
    expect(result.plan.links).toContainEqual({
      harness: "Codex",
      path: join(home, ".codex/AGENTS.md"),
      target: join(home, ".ferry/store/AGENTS.md"),
    });
    expect(result.plan.links).toContainEqual({
      harness: "Claude",
      path: join(home, ".claude/commands"),
      target: join(home, ".ferry/store/roots/.claude/commands"),
    });
    expect(result.plan.links.some((link) => link.path.endsWith(".claude/agents"))).toBe(false);
  });

  test("seeds a fake store, probes the host, writes config outside it, and applies links", async () => {
    const home = makeHome();
    write(join(home, ".agents/skills/tdd/SKILL.md"), "test first\n");
    write(join(home, "AGENTS.md"), "Keep changes small.\n");
    write(join(home, ".agents/skills/not-a-skill.txt"), "left behind\n");
    const { calls, deps } = dependencies(home);

    const result = await runInit(
      {
        home,
        harnesses: BUILTIN_HARNESSES,
        host: "builder.tailnet.ts.net",
        sshUser: "david",
        snapshotUrl: "git@example.test:ferry-store.git",
      },
      deps,
    );

    expect(calls).toEqual({ opened: 1, published: 1, linked: 3 });
    expect(result.leftovers).toHaveLength(1);
    expect(readConfig(home)).toEqual({
      version: 1,
      publisher: "operator.test",
      snapshotUrl: "git@example.test:ferry-store.git",
      host: { tailscale: "builder.tailnet.ts.net", sshUser: "david" },
    });
    expect(existsSync(join(home, ".ferry/config.toml"))).toBe(true);
    expect(existsSync(join(home, ".ferry/store/config.toml"))).toBe(false);
    for (const root of skillRoots) {
      expect(realpathSync(join(home, root, "tdd"))).toBe(join(home, ".ferry/store/skills/tdd"));
    }
    expect(realpathSync(join(home, "AGENTS.md"))).toBe(join(home, ".ferry/store/AGENTS.md"));
    expect(existsSync(join(home, ".claude/CLAUDE.md"))).toBe(false);
  });

  test("a Manifest clash refuses before Link, Store, Apply, or config writes", async () => {
    const home = makeHome();
    write(join(home, ".claude/skills/tdd/SKILL.md"), "claude\n");
    write(join(home, ".codex/skills/tdd/SKILL.md"), "codex\n");
    const { calls, deps } = dependencies(home);

    await expect(
      runInit(
        { home, harnesses: BUILTIN_HARNESSES, host: "box", sshUser: "david", snapshotUrl: "snapshot.git" },
        deps,
      ),
    ).rejects.toMatchObject({ code: "manifest-refusal" });

    expect(calls).toEqual({ opened: 0, published: 0, linked: 0 });
    expect(existsSync(join(home, ".ferry"))).toBe(false);
  });

  test("an SSH snapshot refuses when the operator agent has no identities", async () => {
    const home = makeHome();
    const { calls, deps } = dependencies(home);

    await expect(
      runInit(
        {
          home,
          harnesses: BUILTIN_HARNESSES,
          sshDestination: "user@box.example",
          snapshotUrl: "git@github.com:operator/ferry-store.git",
        },
        {
          ...deps,
          checkAgent: async () => ({ ok: false, message: "The agent has no identities." }),
        },
      ),
    ).rejects.toEqual(
      new InitRefusal(
        "agent-refusal",
        "operator SSH agent is unavailable or has no identities: The agent has no identities. Run ssh-add before ferry init.",
      ),
    );

    expect(calls).toEqual({ opened: 0, published: 0, linked: 0 });
    expect(existsSync(join(home, ".ferry"))).toBe(false);
  });

  test("an SSH snapshot refuses when the box cannot use the forwarded agent", async () => {
    const home = makeHome();
    const { calls, deps } = dependencies(home);

    await expect(
      runInit(
        {
          home,
          harnesses: BUILTIN_HARNESSES,
          sshDestination: "user@box.example",
          snapshotUrl: "git@github.com:operator/ferry-store.git",
        },
        {
          ...deps,
          checkAgent: async () => ({ ok: true }),
          createLink: () => ({
            async run(command, options) {
              calls.linked++;
              expect(command).toContain("SSH_AUTH_SOCK");
              expect(options).toEqual({ agentForwarding: "git" });
              return {
                ok: false,
                error: {
                  code: "command-failed",
                  origin: "box",
                  message: "SSH agent forwarding is unavailable",
                },
              };
            },
          }),
        },
      ),
    ).rejects.toMatchObject({
      code: "agent-refusal",
      message: "box: SSH agent forwarding is unavailable",
    });

    expect(calls).toEqual({ opened: 0, published: 0, linked: 1 });
    expect(existsSync(join(home, ".ferry"))).toBe(false);
  });

  test("an untrusted Git host key requires operator approval", async () => {
    const home = makeHome();
    const { calls, deps } = dependencies(home);
    let linkCall = 0;
    let approval: unknown;

    await expect(
      runInit(
        {
          home,
          harnesses: BUILTIN_HARNESSES,
          sshDestination: "user@box.example",
          snapshotUrl: "git@github.com:operator/ferry-store.git",
        },
        {
          ...deps,
          checkAgent: async () => ({ ok: true }),
          approveHostKeys: async (request) => {
            approval = request;
            return false;
          },
          createLink: () => ({
            async run() {
              calls.linked++;
              linkCall++;
              if (linkCall === 1) {
                return { ok: true, address: "user@box.example", stdout: "identity\n", stderr: "" };
              }
              if (linkCall === 2) {
                return { ok: true, address: "user@box.example", stdout: "missing\n", stderr: "" };
              }
              return {
                ok: true,
                address: "user@box.example",
                stdout:
                  "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n",
                stderr: "",
              };
            },
          }),
        },
      ),
    ).rejects.toEqual(
      new InitRefusal("host-key-refusal", "operator did not trust the SSH host keys for github.com"),
    );

    expect(approval).toEqual({
      host: "github.com",
      keys: [
        {
          algorithm: "ssh-ed25519",
          fingerprint: "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
        },
      ],
    });
    expect(calls).toEqual({ opened: 0, published: 0, linked: 3 });
    expect(existsSync(join(home, ".ferry"))).toBe(false);
  });

  test("an approved Git host key is installed before repository access is verified", async () => {
    const home = makeHome();
    const { calls, deps } = dependencies(home);
    let linkCall = 0;
    let installed = false;
    let repositoryChecked = false;

    const result = await runInit(
      {
        home,
        harnesses: BUILTIN_HARNESSES,
        sshDestination: "user@box.example",
        snapshotUrl: "git@github.com:operator/ferry-store.git",
      },
      {
        ...deps,
        checkAgent: async () => ({ ok: true }),
        approveHostKeys: async () => true,
        createLink: () => ({
          async run(command, options) {
            calls.linked++;
            linkCall++;
            if (linkCall === 1) {
              return { ok: true, address: "user@box.example", stdout: "identity\n", stderr: "" };
            }
            if (linkCall === 2) {
              return { ok: true, address: "user@box.example", stdout: "missing\n", stderr: "" };
            }
            if (linkCall === 3) {
              return {
                ok: true,
                address: "user@box.example",
                stdout:
                  "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n",
                stderr: "",
              };
            }
            if (linkCall === 4) {
              expect(command).toContain("$HOME/.ssh/known_hosts");
              expect(command).toContain(
                "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
              );
              installed = true;
              return { ok: true, address: "user@box.example", stdout: "", stderr: "" };
            }
            expect(installed).toBe(true);
            expect(command).toBe(
              "git ls-remote 'git@github.com:operator/ferry-store.git' HEAD",
            );
            expect(options).toEqual({ agentForwarding: "git" });
            repositoryChecked = true;
            return { ok: true, address: "user@box.example", stdout: "tip\tHEAD\n", stderr: "" };
          },
        }),
      },
    );

    expect(repositoryChecked).toBe(true);
    expect(calls).toEqual({ opened: 1, published: 1, linked: 5 });
    expect(result).toMatchObject({ dryRun: false, published: true });
  });

  test("installs the bundled Ferry skill and publishes it with the seed", async () => {
    const home = makeHome();
    const { deps } = dependencies(home);
    let published: Seed | undefined;
    const result = await runInit(
      { home, harnesses: BUILTIN_HARNESSES, sshDestination: "user@box.example", snapshotUrl: "snapshot.git" },
      {
        ...deps,
        async openStore(_remote, _seed) {
          const path = join(home, ".ferry", "store");
          return {
            path,
            async publish(value) {
              published = value;
              writeStore(path, value);
              return { published: true, tip: "seed-tip" };
            },
          };
        },
      },
    );

    const bundled = readFileSync(join(import.meta.dir, "../skills/ferry/SKILL.md"), "utf8");
    expect(result.skill.action).toBe("installed");
    expect(readFileSync(join(home, ".agents/skills/ferry/SKILL.md"), "utf8")).toBe(bundled);
    expect(realpathSync(join(home, ".agents/skills/ferry"))).toBe(join(home, ".ferry/store/skills/ferry"));
    expect(published?.skills.map((skill) => skill.name)).toContain("ferry");
  });

  test("--no-skill does not install the skill", async () => {
    const home = makeHome();
    const { deps } = dependencies(home);
    const result = await runInit(
      { home, harnesses: BUILTIN_HARNESSES, sshDestination: "user@box.example", snapshotUrl: "snapshot.git", skill: false },
      deps,
    );

    expect(result.skill.action).toBe("off");
    expect(existsSync(join(home, ".agents/skills/ferry"))).toBe(false);
  });

  test("an SSH snapshot refuses when the forwarded identity cannot read the repository", async () => {
    const home = makeHome();
    const { calls, deps } = dependencies(home);
    let linkCall = 0;

    await expect(
      runInit(
        {
          home,
          harnesses: BUILTIN_HARNESSES,
          sshDestination: "user@box.example",
          snapshotUrl: "git@github.com:operator/ferry-store.git",
        },
        {
          ...deps,
          checkAgent: async () => ({ ok: true }),
          createLink: () => ({
            async run() {
              calls.linked++;
              linkCall++;
              if (linkCall === 1) {
                return { ok: true, address: "user@box.example", stdout: "identity\n", stderr: "" };
              }
              if (linkCall === 2) {
                return { ok: true, address: "user@box.example", stdout: "trusted\n", stderr: "" };
              }
              return {
                ok: false,
                error: {
                  code: "command-failed",
                  origin: "box",
                  message: "git@github.com: Permission denied (publickey).",
                },
              };
            },
          }),
        },
      ),
    ).rejects.toEqual(
      new InitRefusal(
        "snapshot-access-refusal",
        "box: could not read git@github.com:operator/ferry-store.git through the forwarded agent: git@github.com: Permission denied (publickey).",
      ),
    );

    expect(calls).toEqual({ opened: 0, published: 0, linked: 3 });
    expect(existsSync(join(home, ".ferry"))).toBe(false);
  });

  test("an https snapshot has no SSH host key step and no agent check", async () => {
    const home = makeHome();
    const { deps } = dependencies(home);
    const commands: string[] = [];

    await runInit(
      {
        home,
        harnesses: BUILTIN_HARNESSES,
        sshDestination: "user@box.example",
        snapshotUrl: "https://github.com/me/snap.git",
      },
      {
        ...deps,
        checkAgent: async () => ({ ok: false, message: "no agent" }),
        createLink: () => ({
          async run(command, options) {
            commands.push(command);
            expect(options).toBeUndefined();
            return { ok: true, address: "user@box.example", stdout: "", stderr: "" };
          },
        }),
      },
    );

    expect(commands).toEqual(["true"]);
  });

  test("an ssh:// snapshot reads the host keys of its host and port", async () => {
    const home = makeHome();
    const { deps } = dependencies(home);
    const commands: string[] = [];

    await runInit(
      {
        home,
        harnesses: BUILTIN_HARNESSES,
        sshDestination: "user@box.example",
        snapshotUrl: "ssh://git@git.example.com:2222/me/snap.git",
      },
      {
        ...deps,
        approveHostKeys: async () => true,
        createLink: () => ({
          async run(command) {
            commands.push(command);
            return { ok: true, address: "user@box.example", stdout: "", stderr: "" };
          },
        }),
      },
    ).catch(() => undefined);

    expect(commands[1]).toContain("ssh-keygen -F '[git.example.com]:2222'");
    expect(commands[2]).toBe("ssh-keyscan -T 10 -p 2222 'git.example.com' 2>/dev/null");
  });

  test("shows each init step and ends the host key step before the approval prompt", async () => {
    const home = makeHome();
    const { deps } = dependencies(home);
    const progress = recordProgress();
    let linkCall = 0;

    await runInit(
      {
        home,
        harnesses: BUILTIN_HARNESSES,
        sshDestination: "user@box.example",
        snapshotUrl: "git@github.com:operator/ferry-store.git",
      },
      {
        ...deps,
        progress,
        approveHostKeys: async () => {
          progress.events.push("prompt");
          return true;
        },
        createLink: () => ({
          async run() {
            linkCall++;
            const stdout =
              linkCall === 2
                ? "missing\n"
                : linkCall === 3
                  ? "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n"
                  : "";
            return { ok: true, address: "user@box.example", stdout, stderr: "" };
          },
        }),
      },
    );

    expect(progress.events).toEqual([
      "start:Reading the portable set",
      "done",
      "start:Checking the operator SSH agent",
      "done",
      "start:Connecting to the box",
      "done",
      "start:Reading the SSH host keys of github.com on the box",
      "done",
      "pause",
      "prompt",
      "start:Trusting the SSH host keys of github.com on the box",
      "done",
      "start:Checking access to the snapshot",
      "done",
      "start:Publishing the snapshot",
      "done",
      "start:Linking managed paths",
      "done",
    ]);
  });

  test("a second run keeps existing values and fills a missing value", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      "",
      "[host]",
      'tailscale = "box"',
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit({ home, harnesses: BUILTIN_HARNESSES, sshUser: "david" }, deps);

    expect(readConfig(home)).toEqual({
      version: 1,
      publisher: "first-operator",
      snapshotUrl: "snapshot.git",
      host: { tailscale: "box", sshUser: "david" },
    });
  });

  test("a second run keeps custom harness entries", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      "",
      "[host]",
      'tailscale = "box"',
      'ssh_user = "david"',
      "",
      "[[harness]]",
      'id = "opencode"',
      'name = "OpenCode"',
      'skill_root = ".config/opencode/skills"',
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit({ home, harnesses: BUILTIN_HARNESSES }, deps);

    expect(readConfig(home)?.harness).toEqual([
      { id: "opencode", name: "OpenCode", skillRoot: ".config/opencode/skills" },
    ]);
  });

  test("a second run keeps the watch update switch", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      "",
      "[host]",
      'tailscale = "box"',
      'ssh_user = "david"',
      "",
      "[update]",
      "watch = true",
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit({ home, harnesses: BUILTIN_HARNESSES }, deps);

    expect(readConfig(home)?.update).toEqual({ watch: true });
  });

  test("a second run keeps the [notifications] table", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      "",
      "[host]",
      'tailscale = "box"',
      'ssh_user = "david"',
      "",
      "[notifications]",
      "agents = true",
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit({ home, harnesses: BUILTIN_HARNESSES }, deps);

    expect(readConfig(home)?.notifications).toEqual({ agents: true });
  });

  test("a second run keeps the [provider.hetzner] table", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      "",
      "[host]",
      'tailscale = "box"',
      'ssh_user = "david"',
      "",
      "[provider.hetzner]",
      'server_type = "cax31"',
      'location = "nbg1"',
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit({ home, harnesses: BUILTIN_HARNESSES }, deps);

    expect(readConfig(home)?.provider).toEqual({ hetzner: { serverType: "cax31", location: "nbg1" } });
  });

  test("a second run keeps the [status] limits", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      "",
      "[host]",
      'tailscale = "box"',
      'ssh_user = "david"',
      "",
      "[status]",
      "disk_free_gib = 20",
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit({ home, harnesses: BUILTIN_HARNESSES }, deps);

    expect(readConfig(home)?.status).toEqual({ diskFreeGiB: 20 });
  });

  test("a second run keeps the [tools] table", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      "",
      "[host]",
      'tailscale = "box"',
      'ssh_user = "david"',
      "",
      "[tools]",
      'gh = "operator"',
      "",
      "[tools.bun]",
      'version = "1.4.2"',
      'local = "bun --version"',
      'install = "curl -fsSL https://bun.sh/install | bash -s bun-v{version}"',
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit({ home, harnesses: BUILTIN_HARNESSES }, deps);

    expect(readConfig(home)?.tools).toEqual({
      gh: "operator",
      bun: {
        version: "1.4.2",
        local: "bun --version",
        install: "curl -fsSL https://bun.sh/install | bash -s bun-v{version}",
      },
    });
  });

  test("a run on a config without a box adds the [host] table and keeps the rest of the config", async () => {
    const home = makeHome();
    const rest = [
      "[[harness]]",
      'id = "custom"',
      'skill_root = ".custom/skills"',
      "",
      "[update]",
      "watch = true",
      "",
      "[status]",
      "disk_free_gib = 20",
      "",
      "[integrations]",
      "paseo = true",
      "",
      "[tools]",
      'gh = "operator"',
      "",
      "[tools.bun]",
      'version = "1.4.2"',
      'local = "bun --version"',
      'install = "curl -fsSL https://bun.sh/install | bash -s bun-v{version}"',
      "",
    ];
    const shared = ["version = 1", 'publisher = "first-operator"', 'snapshot_url = "snapshot.git"', ""];
    write(join(home, ".ferry/config.toml"), [...shared, ...rest].join("\n"));
    const { deps } = dependencies(home);

    await runInit({ home, sshDestination: "user@box.example", harnesses: BUILTIN_HARNESSES }, deps);

    expect(readFileSync(join(home, ".ferry/config.toml"), "utf8")).toBe(
      [...shared, "[host]", 'transport = "ssh"', 'destination = "user@box.example"', "", ...rest].join("\n"),
    );
  });

  test("a second run keeps the integration switches", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      "",
      "[host]",
      'tailscale = "box"',
      'ssh_user = "david"',
      "",
      "[integrations]",
      "paseo = true",
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit({ home, harnesses: BUILTIN_HARNESSES }, deps);

    expect(readConfig(home)?.integrations).toEqual({ paseo: true });
  });

  for (const [label, section] of [
    ["no [integrations] section", []],
    ["paseo = false", ["[integrations]", "paseo = false", ""]],
  ] as const) {
    test(`init --dry-run prints nothing about Paseo with ${label}`, async () => {
      const home = makeHome();
      write(join(home, ".agents/skills/tdd/SKILL.md"), "test first\n");
      write(join(home, ".ferry/config.toml"), [
        "version = 1",
        'publisher = "operator.test"',
        'snapshot_url = "snapshot.git"',
        "",
        "[host]",
        'tailscale = "box"',
        'ssh_user = "david"',
        "",
        ...section,
      ].join("\n"));
      const { calls, deps } = dependencies(home);
      const lines: string[] = [];
      const terminal = fakeTerminal();

      await buildProgram({
        readConfig: () => readConfig(home),
        runInit: (input, cliDependencies) => runInit({ ...input, home }, { ...deps, ...cliDependencies }),
        writeLine: (line) => lines.push(line),
        createProgress: () => terminal.progress,
      }).parseAsync(["init", "--dry-run"], { from: "user" });

      const output = lines.join("\n");
      expect(calls).toEqual({ opened: 0, published: 0, linked: 0 });
      expect(output).toContain("Init plan (no changes will be made):");
      expect(terminal.table().join("\n")).toContain("Reading the portable set");
      expect(output).not.toMatch(/paseo/i);
      expect(terminal.writes.join("")).not.toMatch(/paseo/i);
    });
  }

  test("records and probes an explicit SSH destination", async () => {
    const home = makeHome();
    let target: unknown;
    const { deps } = dependencies(home);

    await runInit(
      {
        home,
        harnesses: BUILTIN_HARNESSES,
        sshDestination: "user@box.example",
        snapshotUrl: "snapshot.git",
      },
      {
        ...deps,
        createLink(value) {
          target = value;
          return {
            async run() {
              return { ok: true, address: "user@box.example", stdout: "", stderr: "" };
            },
          };
        },
      },
    );

    expect(target).toEqual({ destination: "user@box.example" });
    expect(readConfig(home)).toEqual({
      version: 1,
      publisher: "operator.test",
      snapshotUrl: "snapshot.git",
      host: { transport: "ssh", destination: "user@box.example" },
    });
  });

  test("a prompt can choose an SSH destination instead of Tailscale values", async () => {
    const home = makeHome();
    let target: unknown;
    const { deps } = dependencies(home);

    await runInit(
      { home, harnesses: BUILTIN_HARNESSES },
      {
        ...deps,
        prompt: async (missing) => {
          expect(missing).toEqual(["host", "sshUser", "snapshotUrl"]);
          return { sshDestination: "user@box.example", snapshotUrl: "snapshot.git" };
        },
        createLink(options) {
          target = options;
          return {
            async run() {
              return { ok: true, address: "user@box.example", stdout: "", stderr: "" };
            },
          };
        },
      },
    );

    expect(target).toEqual({ destination: "user@box.example" });
    expect(readConfig(home)?.host).toEqual({
      transport: "ssh",
      destination: "user@box.example",
    });
  });

  test("keeps an explicit SSH destination when the prompt fills the snapshot URL", async () => {
    const home = makeHome();
    let target: unknown;
    const { deps } = dependencies(home);

    await runInit(
      { home, harnesses: BUILTIN_HARNESSES, sshDestination: "user@box.example" },
      {
        ...deps,
        prompt: async (missing) => {
          expect(missing).toEqual(["snapshotUrl"]);
          return { snapshotUrl: "snapshot.git" };
        },
        createLink(options) {
          target = options;
          return {
            async run() {
              return { ok: true, address: "user@box.example", stdout: "", stderr: "" };
            },
          };
        },
      },
    );

    expect(target).toEqual({ destination: "user@box.example" });
    expect(readConfig(home)?.host).toEqual({
      transport: "ssh",
      destination: "user@box.example",
    });
  });

  test("keeps a saved SSH destination when the prompt fills missing config", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      "",
      "[host]",
      'transport = "ssh"',
      'destination = "user@box.example"',
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit(
      { home, harnesses: BUILTIN_HARNESSES },
      {
        ...deps,
        prompt: async (missing) => {
          expect(missing).toEqual(["snapshotUrl"]);
          return { snapshotUrl: "snapshot.git" };
        },
      },
    );

    expect(readConfig(home)).toEqual({
      version: 1,
      publisher: "first-operator",
      snapshotUrl: "snapshot.git",
      host: { transport: "ssh", destination: "user@box.example" },
    });
  });

  test("an explicit SSH destination replaces an existing Tailscale target", async () => {
    const home = makeHome();
    write(join(home, ".ferry/config.toml"), [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      "",
      "[host]",
      'tailscale = "old-box"',
      'ssh_user = "david"',
      "",
    ].join("\n"));
    const { deps } = dependencies(home);

    await runInit(
      { home, harnesses: BUILTIN_HARNESSES, sshDestination: "user@box.example" },
      deps,
    );

    expect(readConfig(home)?.host).toEqual({
      transport: "ssh",
      destination: "user@box.example",
    });
  });

  test("refuses mixed Tailscale and direct SSH input", async () => {
    const home = makeHome();
    const { deps } = dependencies(home);

    await expect(
      runInit(
        {
          home,
          harnesses: BUILTIN_HARNESSES,
          host: "box",
          sshUser: "david",
          sshDestination: "user@box.example",
          snapshotUrl: "snapshot.git",
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: "invalid-values" });
  });

  describe("with [box.<name>] tables", () => {
    const BOXES = [
      "version = 1",
      'publisher = "first-operator"',
      'snapshot_url = "snapshot.git"',
      'default_box = "b"',
      "",
      "[integrations]",
      "paseo = true",
      "",
      "[box.a]",
      'transport = "ssh"',
      'destination = "dev@box-a.example"',
      "",
      "[box.b]",
      'tailscale = "box-b"',
      'ssh_user = "dev"',
      "",
      "[box.b.integrations]",
      "paseo = false",
      "",
    ].join("\n");

    function boxesDependencies(home: string) {
      const targets: unknown[] = [];
      const { deps } = dependencies(home);
      return {
        targets,
        deps: {
          ...deps,
          createLink: (options) => {
            targets.push(options);
            return deps.createLink!(options);
          },
        } satisfies InitDependencies,
      };
    }

    test("a second run probes default_box and keeps the box tables and default_box", async () => {
      const home = makeHome();
      write(join(home, ".ferry/config.toml"), BOXES);
      const before = readConfig(home);
      const { deps, targets } = boxesDependencies(home);

      await runInit({ home, harnesses: BUILTIN_HARNESSES }, deps);

      expect(targets).toEqual([{ host: "box-b", user: "dev" }]);
      expect(readConfig(home)).toEqual(before);
    });

    test("--box selects the box to probe", async () => {
      const home = makeHome();
      write(join(home, ".ferry/config.toml"), BOXES);
      const { deps, targets } = boxesDependencies(home);

      const result = await runInit({ home, harnesses: BUILTIN_HARNESSES, box: "a", dryRun: true }, deps);
      await runInit({ home, harnesses: BUILTIN_HARNESSES, box: "a" }, deps);

      expect(result.plan.box).toBe("dev@box-a.example");
      expect(targets).toEqual([{ destination: "dev@box-a.example" }]);
    });

    test("checks a git_auth = box box with its deploy key and forwards no agent", async () => {
      const home = makeHome();
      write(
        join(home, ".ferry/config.toml"),
        BOXES.replace('"snapshot.git"', '"git@github.com:you/ferry-snapshot.git"').replace(
          'destination = "dev@box-a.example"',
          'destination = "dev@box-a.example"\ngit_auth = "box"',
        ),
      );
      const { deps } = dependencies(home);
      const calls: { command: string; options: unknown }[] = [];

      await runInit(
        { home, harnesses: BUILTIN_HARNESSES, box: "a" },
        {
          ...deps,
          checkAgent: async () => ({ ok: false, message: "no agent" }),
          createLink: () => ({
            async run(command, options) {
              calls.push({ command, options });
              const stdout = command.includes("ssh-keygen -F") ? "trusted\n" : "";
              return { ok: true, address: "box-a", stdout, stderr: "" };
            },
          }),
        },
      );

      expect(calls.every((call) => call.options === undefined)).toBe(true);
      expect(calls[0]?.command).toContain("ssh-keygen -q -t ed25519");
      expect(calls.at(-1)?.command).toContain("git -c core.sshCommand=");
      expect(readConfig(home)?.boxes?.[0]?.gitAuth).toBe("box");
    });

    test("refuses host flags and points to ferry box add", async () => {
      const home = makeHome();
      write(join(home, ".ferry/config.toml"), BOXES);
      const { deps } = boxesDependencies(home);

      await expect(
        runInit({ home, harnesses: BUILTIN_HARNESSES, sshDestination: "dev@box-c.example" }, deps),
      ).rejects.toThrow("Use ferry box add to add a box.");
    });

    test("asks for --box when there is more than one box and no default_box", async () => {
      const home = makeHome();
      write(join(home, ".ferry/config.toml"), BOXES.replace('default_box = "b"\n', ""));
      const { deps } = boxesDependencies(home);

      await expect(runInit({ home, harnesses: BUILTIN_HARNESSES }, deps)).rejects.toThrow("Add --box <name>");
    });

    test("--box with a [host] config is refused", async () => {
      const home = makeHome();
      write(join(home, ".ferry/config.toml"), 'version = 1\nsnapshot_url = "snapshot.git"\n\n[host]\ntailscale = "box"\nssh_user = "david"\n');
      const { deps } = boxesDependencies(home);

      await expect(runInit({ home, harnesses: BUILTIN_HARNESSES, box: "default" }, deps)).rejects.toThrow(
        "--box needs [box.<name>] tables in the config.",
      );
    });
  });

  test("refuses when Link cannot run Tailscale", async () => {
    const home = makeHome();
    const { deps } = dependencies(home);
    const linkDeps: InitDependencies = {
      ...deps,
      createLink: () => ({
        async run() {
          return {
            ok: false,
            error: {
              code: "tailscale-status-failed",
              origin: "operator",
              message: "could not run Tailscale",
            },
          };
        },
      }),
    };

    await expect(
      runInit(
        { home, harnesses: BUILTIN_HARNESSES, host: "box", sshUser: "david", snapshotUrl: "snapshot.git" },
        linkDeps,
      ),
    ).rejects.toMatchObject({ code: "link-refusal", message: "operator: could not run Tailscale" });
  });
});
