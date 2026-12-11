import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  boxListLines,
  runBoxAdd,
  runBoxDefault,
  runBoxList,
  runBoxRemove,
  type BoxCommandDependencies,
  type BoxRemoveDependencies,
} from "../src/box.ts";
import { readConfig, writeConfig, type BoxesOperatorConfig } from "../src/config.ts";
import type { LinkOptions } from "../src/link.ts";
import { noProgress } from "../src/progress.ts";
import { tunnelServicePath, uninstallTunnelService } from "../src/tunnel-service.ts";
import { recordProgress } from "./fake-progress.ts";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const HOST_CONFIG = [
  "version = 1",
  'publisher = "operator"',
  'snapshot_url = "snapshot.git"',
  "",
  "[host]",
  'transport = "ssh"',
  'destination = "dev@box-a.example"',
  "",
  "[integrations]",
  "paseo = true",
  "",
].join("\n");

const BOXES_CONFIG = [
  "version = 1",
  'publisher = "operator"',
  'snapshot_url = "snapshot.git"',
  'default_box = "a"',
  "",
  "[box.a]",
  'transport = "ssh"',
  'destination = "dev@box-a.example"',
  "",
  "[box.b]",
  'tailscale = "box-b"',
  'ssh_user = "dev"',
  "",
].join("\n");

function makeHome(config?: string): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ferry-box-")));
  homes.push(home);
  if (config !== undefined) {
    const path = join(home, ".ferry/config.toml");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, config);
  }
  return home;
}

function dependencies(home: string, overrides: Partial<BoxCommandDependencies> = {}) {
  const lines: string[] = [];
  const links: LinkOptions[] = [];
  const commands: string[] = [];
  const confirms: string[] = [];
  const deps: BoxCommandDependencies = {
    home,
    readConfig: () => readConfig(home),
    writeConfig: (config: BoxesOperatorConfig) => writeConfig(config, home),
    createLink: (options) => {
      links.push(options);
      return {
        async run(command) {
          commands.push(command);
          const stdout = command.includes("ssh-keygen -F") ? "trusted\n" : "";
          return { ok: true, address: "100.64.0.9", stdout, stderr: "" };
        },
      };
    },
    checkAgent: async () => ({ ok: true }),
    approveHostKeys: async () => true,
    confirm: async (message) => {
      confirms.push(message);
      return true;
    },
    writeLine: (line) => lines.push(line),
    progress: noProgress,
    ...overrides,
  };
  return { deps, lines, links, commands, confirms };
}

function configText(home: string): string {
  return readFileSync(join(home, ".ferry/config.toml"), "utf8");
}

describe("ferry box list", () => {
  test("lists a [host] config as one box named default, marked as the default", () => {
    const { deps, lines } = dependencies(makeHome(HOST_CONFIG));

    lines.push(...boxListLines(runBoxList(deps)));

    expect(lines).toEqual([
      "Box      Transport  Destination        Default",
      "default  ssh        dev@box-a.example  yes",
    ]);
  });

  test("lists each box in config order and marks default_box", () => {
    const { deps, lines } = dependencies(makeHome(BOXES_CONFIG));

    expect(runBoxList(deps)).toEqual({
      boxes: [
        { name: "a", transport: "ssh", destination: "dev@box-a.example", default: true },
        { name: "b", transport: "tailscale", destination: "dev@box-b", default: false },
      ],
    });

    lines.push(...boxListLines(runBoxList(deps)));

    expect(lines).toEqual([
      "Box  Transport  Destination        Default",
      "a    ssh        dev@box-a.example  yes",
      "b    tailscale  dev@box-b",
    ]);
  });

  test("marks no box when there is more than one box and no default_box", () => {
    const { deps, lines } = dependencies(makeHome(BOXES_CONFIG.replace('default_box = "a"\n', "")));

    lines.push(...boxListLines(runBoxList(deps)));

    expect(lines.slice(1)).toEqual(["a    ssh        dev@box-a.example", "b    tailscale  dev@box-b"]);
  });

  test("tells the operator to run ferry init when there is no config", () => {
    const { deps } = dependencies(makeHome());

    expect(() => runBoxList(deps)).toThrow("Run ferry init");
  });
});

/** The config after `ferry box remove --uninstall` of the last box. */
const NO_BOX_CONFIG = HOST_CONFIG.replace('[host]\ntransport = "ssh"\ndestination = "dev@box-a.example"\n\n', "");

describe("a config without a box", () => {
  test("box list has no box and names ferry box add", () => {
    const { deps } = dependencies(makeHome(NO_BOX_CONFIG));

    const result = runBoxList(deps);

    expect(result).toEqual({ boxes: [] });
    expect(boxListLines(result)).toEqual(["The config has no box. Add a box with ferry box add <name>."]);
  });

  test("box add adds the first box without a question, and keeps the rest of the config", async () => {
    const home = makeHome(NO_BOX_CONFIG);
    const { deps, confirms } = dependencies(home);

    const result = await runBoxAdd({ name: "lab", sshDestination: "dev@box-b.example", yes: false }, deps);

    expect(result).toMatchObject({ name: "lab", migrated: false });
    expect(confirms).toEqual([]);
    expect(configText(home)).toBe(
      NO_BOX_CONFIG + ["", "[box.lab]", 'transport = "ssh"', 'destination = "dev@box-b.example"', ""].join("\n"),
    );
    expect(runBoxList(deps).boxes).toEqual([{ name: "lab", transport: "ssh", destination: "dev@box-b.example", default: true }]);
  });

  test("box remove and box default name ferry box add", async () => {
    const home = makeHome(NO_BOX_CONFIG);

    expect(() => runBoxDefault({ name: "a" }, dependencies(home).deps)).toThrow("Ferry config has no box. Add a box with ferry box add <name>.");
    await expect(
      runBoxRemove({ name: "a" }, { ...dependencies(home).deps, uninstallTunnelService: async () => {} }),
    ).rejects.toThrow("Ferry config has no box. Add a box with ferry box add <name>.");
  });
});

describe("ferry box add", () => {
  test("checks the new box like init, then adds its table and keeps the other boxes", async () => {
    const home = makeHome(BOXES_CONFIG);
    const { deps, links, commands, lines, confirms } = dependencies(home);

    const result = await runBoxAdd({ name: "c", sshDestination: "dev@box-c.example", yes: false }, deps);

    const instructionFile = join(home, ".ferry/boxes/c/AGENTS.md");
    expect(result).toEqual({ name: "c", transport: "ssh", destination: "dev@box-c.example", gitAuth: "agent", migrated: false, instructionFile });
    expect(links).toEqual([{ destination: "dev@box-c.example" }]);
    expect(commands).toEqual(["true"]);
    expect(confirms).toEqual([]);
    expect(readConfig(home)?.boxes?.map((box) => box.name)).toEqual(["a", "b", "c"]);
    expect(readConfig(home)?.boxes?.[2]).toEqual({ name: "c", host: { transport: "ssh", destination: "dev@box-c.example" } });
    expect(readConfig(home)?.defaultBox).toBe("a");
    expect(lines).toEqual([
      "Add box c: ssh dev@box-c.example",
      "Added box c.",
      `Instructions for this box only: ${instructionFile}. Ferry puts its text into each instruction file of the box, after the Ferry header and before your instruction file.`,
    ]);
    expect(readFileSync(instructionFile, "utf8")).toBe("");
  });

  test("keeps a per-box instruction file that is there already", async () => {
    const home = makeHome(BOXES_CONFIG);
    const instructionFile = join(home, ".ferry/boxes/c/AGENTS.md");
    mkdirSync(dirname(instructionFile), { recursive: true });
    writeFileSync(instructionFile, "Use the GPU here.\n");

    await runBoxAdd({ name: "c", sshDestination: "dev@box-c.example", yes: false }, dependencies(home).deps);

    expect(readFileSync(instructionFile, "utf8")).toBe("Use the GPU here.\n");
  });

  test("adds a Tailscale box", async () => {
    const home = makeHome(BOXES_CONFIG);
    const { deps, links } = dependencies(home);

    await runBoxAdd({ name: "c", host: "box-c", sshUser: "dev", yes: false }, deps);

    expect(links).toEqual([{ host: "box-c", user: "dev" }]);
    expect(readConfig(home)?.boxes?.[2]).toEqual({ name: "c", host: { tailscale: "box-c", sshUser: "dev" } });
  });

  test("runs the agent, host key, and snapshot access checks of init for an SSH snapshot", async () => {
    const home = makeHome(BOXES_CONFIG.replace("snapshot.git", "git@github.com:you/ferry-snapshot.git"));
    const progress = recordProgress();
    const { deps, commands } = dependencies(home, { progress });

    await runBoxAdd({ name: "c", sshDestination: "dev@box-c.example", yes: true }, deps);

    expect(commands).toHaveLength(3);
    expect(commands[0]).toContain("ssh-add -l");
    expect(commands[1]).toContain("ssh-keygen -F 'github.com'");
    expect(commands[2]).toBe("git ls-remote 'git@github.com:you/ferry-snapshot.git' HEAD");
    expect(progress.events).toContain("skip:Trusting the SSH host keys of github.com on the box");
  });

  test("writes nothing when the new box cannot be reached", async () => {
    const home = makeHome(BOXES_CONFIG);
    const before = configText(home);
    const { deps } = dependencies(home, {
      createLink: () => ({
        async run() {
          return { ok: false, error: { origin: "network", code: "host-offline", message: "box-c is offline" } };
        },
      }),
    });

    await expect(runBoxAdd({ name: "c", sshDestination: "dev@box-c.example", yes: true }, deps)).rejects.toThrow(
      "box-c is offline",
    );
    expect(configText(home)).toBe(before);
    expect(existsSync(join(home, ".ferry/boxes"))).toBe(false);
  });

  test("refuses an invalid name, a known name, and bad transport flags before it connects", async () => {
    const home = makeHome(BOXES_CONFIG);
    const { deps, links } = dependencies(home);

    await expect(runBoxAdd({ name: "Box", sshDestination: "dev@x.example", yes: true }, deps)).rejects.toThrow(
      "invalid box name Box",
    );
    await expect(runBoxAdd({ name: "all", sshDestination: "dev@x.example", yes: true }, deps)).rejects.toThrow(
      "invalid box name all",
    );
    await expect(runBoxAdd({ name: "b", sshDestination: "dev@x.example", yes: true }, deps)).rejects.toThrow(
      "box b is already in the config",
    );
    await expect(runBoxAdd({ name: "c", yes: true }, deps)).rejects.toThrow(
      "--ssh-destination <destination>, or --host <host> with --ssh-user <user>",
    );
    await expect(runBoxAdd({ name: "c", host: "box-c", yes: true }, deps)).rejects.toThrow(
      "--ssh-destination <destination>, or --host <host> with --ssh-user <user>",
    );
    await expect(
      runBoxAdd({ name: "c", host: "box-c", sshUser: "dev", sshDestination: "dev@x.example", yes: true }, deps),
    ).rejects.toThrow("--ssh-destination cannot be combined with --host or --ssh-user");
    expect(links).toEqual([]);
  });

  test("tells the operator to run ferry init when there is no config", async () => {
    const { deps } = dependencies(makeHome());

    await expect(runBoxAdd({ name: "c", sshDestination: "dev@box-c.example", yes: true }, deps)).rejects.toThrow(
      "Run ferry init",
    );
  });

  describe("migration of a [host] config", () => {
    test("shows the change, asks, then writes [box.default], the new box, and default_box", async () => {
      const home = makeHome(HOST_CONFIG);
      const progress = recordProgress();
      const { deps, lines, confirms } = dependencies(home, { progress });

      await runBoxAdd({ name: "b", host: "box-b", sshUser: "dev", yes: false }, deps);

      expect(lines).toEqual([
        "Add box b: tailscale dev@box-b",
        "The config has a [host] table. Ferry moves it to [box.default], adds [box.b], and sets default_box = \"default\".",
        "install, auth, move, tunnel, and integrations enable|disable still use the old host when you give no --box.",
        "Added box b.",
        `Instructions for this box only: ${join(home, ".ferry/boxes/b/AGENTS.md")}. Ferry puts its text into each instruction file of the box, after the Ferry header and before your instruction file.`,
      ]);
      expect(confirms).toEqual(["Change the config and add box b?"]);
      expect(progress.events.indexOf("pause")).toBeLessThan(progress.events.indexOf("start:Connecting to the box"));
      expect(readConfig(home)).toEqual({
        version: 1,
        publisher: "operator",
        snapshotUrl: "snapshot.git",
        defaultBox: "default",
        integrations: { paseo: true },
        boxes: [
          { name: "default", host: { transport: "ssh", destination: "dev@box-a.example" } },
          { name: "b", host: { tailscale: "box-b", sshUser: "dev" } },
        ],
      });
      expect(configText(home)).not.toContain("[host]");
    });

    test("--yes writes without the question", async () => {
      const home = makeHome(HOST_CONFIG);
      const { deps, confirms } = dependencies(home);

      const result = await runBoxAdd({ name: "b", sshDestination: "dev@box-b.example", yes: true }, deps);

      expect(result?.migrated).toBe(true);
      expect(confirms).toEqual([]);
      expect(readConfig(home)?.defaultBox).toBe("default");
    });

    test("a refused question connects to nothing and writes nothing", async () => {
      const home = makeHome(HOST_CONFIG);
      const { deps, links, lines } = dependencies(home, { confirm: async () => false });

      await runBoxAdd({ name: "b", sshDestination: "dev@box-b.example", yes: false }, deps);

      expect(links).toEqual([]);
      expect(configText(home)).toBe(HOST_CONFIG);
      expect(lines.at(-1)).toBe("Box add cancelled.");
    });

    test("refuses the name default, which the old host gets", async () => {
      const home = makeHome(HOST_CONFIG);
      const { deps } = dependencies(home);

      await expect(runBoxAdd({ name: "default", sshDestination: "dev@box-b.example", yes: true }, deps)).rejects.toThrow(
        "box default is already in the config",
      );
    });
  });
});

describe("ferry box add --git-auth box", () => {
  const SSH_CONFIG = BOXES_CONFIG.replace('snapshot_url = "snapshot.git"', 'snapshot_url = "git@github.com:you/ferry-snapshot.git"');
  const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample ferry-snapshot";

  function deployKeyBox(home: string, readable: boolean) {
    const calls: { command: string; options: unknown }[] = [];
    const result = dependencies(home, {
      checkAgent: async () => {
        throw new Error("a git_auth = box box needs no operator agent");
      },
      createLink: () => ({
        async run(command, options) {
          calls.push({ command, options });
          if (command.includes("ssh-keygen -q")) return { ok: true, address: "box-c", stdout: `${PUBLIC_KEY}\n`, stderr: "" };
          if (command.includes("ssh-keygen -F")) return { ok: true, address: "box-c", stdout: "trusted\n", stderr: "" };
          if (command.includes("ls-remote") && !readable) {
            return { ok: false, error: { origin: "box", code: "command-failed", message: "git@github.com: Permission denied (publickey)." } };
          }
          return { ok: true, address: "box-c", stdout: "", stderr: "" };
        },
      }),
    });
    return { ...result, calls };
  }

  test("makes the deploy key on the box, reads the snapshot with it, and writes git_auth", async () => {
    const home = makeHome(SSH_CONFIG);
    const { deps, calls } = deployKeyBox(home, true);

    await runBoxAdd({ name: "c", sshDestination: "dev@box-c.example", gitAuth: "box", yes: false }, deps);

    expect(calls.every((call) => call.options === undefined)).toBe(true);
    expect(calls[0]?.command).toContain(
      `ssh-keygen -q -t ed25519 -N '' -C ferry-snapshot -f "$HOME/.ssh/ferry_snapshot"`,
    );
    expect(calls[0]?.command).toContain('[ -f "$HOME/.ssh/ferry_snapshot" ] ||');
    expect(calls.at(-1)?.command).toBe(
      "git -c core.sshCommand='ssh -i ~/.ssh/ferry_snapshot -o IdentitiesOnly=yes' ls-remote 'git@github.com:you/ferry-snapshot.git' HEAD",
    );
    expect(configText(home)).toContain('[box.c]\ntransport = "ssh"\ndestination = "dev@box-c.example"\ngit_auth = "box"\n');
  });

  test("prints the public key and the deploy key step when the box cannot read the snapshot", async () => {
    const home = makeHome(SSH_CONFIG);
    const { deps } = deployKeyBox(home, false);

    await expect(
      runBoxAdd({ name: "c", sshDestination: "dev@box-c.example", gitAuth: "box", yes: false }, deps),
    ).rejects.toThrow(
      "box: could not read git@github.com:you/ferry-snapshot.git with the box deploy key ~/.ssh/ferry_snapshot: git@github.com: Permission denied (publickey).\n" +
        "Add this public key as a read-only deploy key on the snapshot repository. Do not give it write access. Then run the command again.\n" +
        PUBLIC_KEY,
    );
    expect(configText(home)).toBe(SSH_CONFIG);
  });

  test("refuses a snapshot URL that is not SSH", async () => {
    const home = makeHome(BOXES_CONFIG.replace('"snapshot.git"', '"https://github.com/you/ferry-snapshot.git"'));
    const { deps, calls } = deployKeyBox(home, true);

    await expect(
      runBoxAdd({ name: "c", sshDestination: "dev@box-c.example", gitAuth: "box", yes: false }, deps),
    ).rejects.toThrow('git_auth = "box" needs an SSH snapshot URL');
    expect(calls).toEqual([]);
  });
});

describe("ferry box remove", () => {
  /** The dependencies of a removal. The service manager commands go to `commands` and do not run. */
  function removal(home: string, overrides: Partial<BoxRemoveDependencies> = {}) {
    const lines: string[] = [];
    const warnings: string[] = [];
    const commands: string[][] = [];
    const deps: BoxRemoveDependencies = {
      home,
      readConfig: () => readConfig(home),
      writeConfig: (config: BoxesOperatorConfig) => writeConfig(config, home),
      uninstallTunnelService: (input) =>
        uninstallTunnelService({ ...input, uid: 501 }, {
          run: async (command) => {
            commands.push([...command]);
            return { ok: true, stderr: "" };
          },
        }),
      writeLine: (line) => lines.push(line),
      warn: (line) => warnings.push(line),
      ...overrides,
    };
    return { deps, lines, warnings, commands };
  }

  function tunnelService(home: string, box: string): string {
    const path = tunnelServicePath(box, home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "service\n");
    return path;
  }

  test("removes the table and does not connect to the box", async () => {
    const home = makeHome(BOXES_CONFIG.replace('default_box = "a"\n', "") + "[box.c]\ntransport = \"ssh\"\ndestination = \"dev@box-c.example\"\n");
    const { deps, lines, commands } = removal(home);

    expect(await runBoxRemove({ name: "b" }, deps)).toEqual({ name: "b", defaultBoxRemoved: false, tunnelService: null, instructionFile: null });

    expect(readConfig(home)?.boxes?.map((box) => box.name)).toEqual(["a", "c"]);
    expect(lines).toEqual(["Removed box b from the config. Ferry did not change the box."]);
    expect(commands).toEqual([]);
  });

  test("stops and removes the tunnel service of the box, and names the instruction file that stays", async () => {
    const home = makeHome(BOXES_CONFIG);
    const service = tunnelService(home, "b");
    const other = tunnelService(home, "a");
    const instructionFile = join(home, ".ferry/boxes/b/AGENTS.md");
    mkdirSync(dirname(instructionFile), { recursive: true });
    writeFileSync(instructionFile, "This box runs the staging database.\n");
    const { deps, lines, commands } = removal(home);

    expect(await runBoxRemove({ name: "b" }, deps)).toEqual({ name: "b", defaultBoxRemoved: false, tunnelService: service, instructionFile });

    expect(existsSync(service)).toBe(false);
    expect(existsSync(other)).toBe(true);
    // launchd or systemd stops the service of box b only.
    expect(commands.length).toBeGreaterThan(0);
    expect(commands[0]?.join(" ")).toMatch(/ferry[-.]tunnel[-.]b\b/);
    expect(readFileSync(instructionFile, "utf8")).toBe("This box runs the staging database.\n");
    expect(readConfig(home)?.boxes?.map((box) => box.name)).toEqual(["a"]);
    expect(lines).toEqual([
      `Removed the tunnel service ${service} from this machine.`,
      "Removed box b from the config. Ferry did not change the box.",
      `The instruction file ${instructionFile} stays on this machine, because it is your text. A later box with the name b gets it. Delete the file when you do not need it.`,
    ]);
  });

  test("warns when the tunnel service does not go, and removes the box from the config", async () => {
    const home = makeHome(BOXES_CONFIG);
    const service = tunnelService(home, "b");
    const { deps, lines, warnings } = removal(home, {
      uninstallTunnelService: async () => {
        throw new Error("systemctl failed: Failed to connect to bus");
      },
    });

    await runBoxRemove({ name: "b" }, deps);

    expect(readConfig(home)?.boxes?.map((box) => box.name)).toEqual(["a"]);
    expect(warnings).toEqual([
      `Warning: Ferry could not remove the tunnel service of box b: systemctl failed: Failed to connect to bus. Look at ${service}.`,
    ]);
    expect(lines).toEqual([...warnings, "Removed box b from the config. Ferry did not change the box."]);
  });

  test("warns and removes default_box when it named the removed box", async () => {
    const home = makeHome(BOXES_CONFIG);
    const { deps, lines, warnings } = removal(home);

    expect(await runBoxRemove({ name: "a" }, deps)).toMatchObject({ name: "a", defaultBoxRemoved: true });

    expect(readConfig(home)?.defaultBox).toBeUndefined();
    expect(readConfig(home)?.boxes?.map((box) => box.name)).toEqual(["b"]);
    expect(lines).toEqual([
      "Removed box a from the config. Ferry did not change the box.",
      "Warning: box a was the default_box. Ferry removed default_box. Set a new one with ferry box default <name>.",
    ]);
    expect(warnings).toEqual(lines.slice(1));
  });

  test("refuses the last box, and keeps its tunnel service", async () => {
    const oneBox = makeHome(BOXES_CONFIG.replace('default_box = "a"\n', "").split("[box.b]")[0]);
    const service = tunnelService(oneBox, "a");
    await expect(runBoxRemove({ name: "a" }, removal(oneBox).deps)).rejects.toThrow(
      "box a is the last box. Ferry needs one box at least. Add another box first. To remove Ferry from the box and the box from the config, run ferry box remove a --uninstall.",
    );
    expect(existsSync(service)).toBe(true);

    const host = makeHome(HOST_CONFIG);
    await expect(runBoxRemove({ name: "default" }, removal(host).deps)).rejects.toThrow("box default is the last box");
    expect(configText(host)).toBe(HOST_CONFIG);
  });

  test("refuses an unknown box", async () => {
    const { deps } = removal(makeHome(BOXES_CONFIG));

    await expect(runBoxRemove({ name: "c" }, deps)).rejects.toThrow("unknown box c. Known boxes: a, b.");
  });
});

describe("ferry box default", () => {
  test("sets default_box", () => {
    const home = makeHome(BOXES_CONFIG);
    const { deps, lines } = dependencies(home);

    expect(runBoxDefault({ name: "b" }, deps)).toEqual({ defaultBox: "b" });

    expect(readConfig(home)?.defaultBox).toBe("b");
    expect(lines).toEqual(['Set default_box = "b".']);
  });

  test("refuses an unknown box", () => {
    const { deps } = dependencies(makeHome(BOXES_CONFIG));

    expect(() => runBoxDefault({ name: "c" }, deps)).toThrow("unknown box c. Known boxes: a, b.");
  });

  test("refuses a [host] config, which has one box only", () => {
    const home = makeHome(HOST_CONFIG);
    const { deps } = dependencies(home);

    expect(() => runBoxDefault({ name: "default" }, deps)).toThrow("Add a box with ferry box add first.");
    expect(configText(home)).toBe(HOST_CONFIG);
  });
});
