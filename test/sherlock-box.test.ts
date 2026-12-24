import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readConfig, writeConfig, type OperatorConfig } from "../src/config.ts";
import { runIntegrationCommand } from "../src/integrations/command.ts";
import { createSherlock, type SherlockDependencies } from "../src/integrations/sherlock.ts";
import { carriedConnections } from "../src/integrations/sherlock-box.ts";
import type { IntegrationLink } from "../src/integrations/types.ts";
import { noProgress } from "../src/progress.ts";
import { composeBriefStatus, type BoxStatusDependencies } from "../src/status.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SECRET = "s3cret-example";
const TUNNEL = "ferry tunnel --box lab db.example:5433:{{port}}";
/** The box scripts edit JSON with a real jq. */
const withJq = test.skipIf(Bun.which("jq") === null);

function write(path: string, text: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

/** An operator home with Sherlock connections, and a box home where `sh` runs the box commands. */
function setup(options: { connections?: Record<string, unknown>; machine?: string; http?: string; passwords?: (string | null)[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ferry-sherlock-box-"));
  roots.push(root);
  const home = join(root, "operator");
  const box = join(root, "box");
  const bin = join(root, "bin");
  mkdirSync(box);
  const configFile = join(home, ".config/sherlock/config.json");
  write(configFile, JSON.stringify({ version: "2.0", connections: options.connections ?? {} }));
  const scripts = {
    uname: `[ "$1" = -s ] && echo Linux || echo ${options.machine ?? "x86_64"}`,
    curl: `echo "$6" >> "${root}/downloads"; printf '#!/bin/sh\\necho 2.0.0\\n' > "$3"; printf ${options.http ?? "200"}`,
  };
  for (const [name, body] of Object.entries(scripts)) write(join(bin, name), `#!/bin/sh\n${body}\n`, 0o755);

  const commands: string[] = [];
  const outputs: string[] = [];
  const link: IntegrationLink = {
    async run(command, run) {
      commands.push(command);
      const child = Bun.spawn(["sh", "-c", command], {
        cwd: box,
        env: { HOME: box, PATH: `${box}/.local/bin:${bin}:${process.env.PATH}` },
        stdin: run?.input ?? "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      outputs.push(stdout, stderr);
      if (exit !== 0) return { ok: false, error: { code: "command-failed", origin: "box", message: `exit ${exit}` } };
      return { ok: true, address: "box.example", stdout, stderr };
    },
  };
  const passwords = [...(options.passwords ?? [])];
  const asked: string[] = [];
  const dependencies: Partial<SherlockDependencies> = {
    which: () => "/usr/local/bin/sherlock",
    runSherlock: async () => ({ exitCode: 0, stdout: "2.0.0\n", stderr: "" }),
    home: () => home,
    configFile: () => configFile,
    interactive: () => true,
    askPassword: async (message) => {
      asked.push(message);
      return passwords.shift() ?? null;
    },
  };
  const sherlock = createSherlock(dependencies);
  const boxConfig = () => JSON.parse(readFileSync(join(box, ".config/sherlock/config.json"), "utf8"));
  return { root, home, box, bin, configFile, link, commands, outputs, asked, sherlock, part: sherlock.box, boxConfig };
}

function carry(connection: Record<string, unknown>, record?: { box: string; target: string; command: string }) {
  const { configFile } = setup({ connections: { staging: connection } });
  return carriedConnections(["staging"], "lab", {
    configFile: () => configFile,
    ferryTunnels: () => (record ? [{ name: "staging", ...record }] : []),
  }).staging;
}

describe("the connections that Ferry carries", () => {
  test("rewrites each keychain reference to a variable, and drops the paths of this machine", () => {
    expect(
      carry({
        type: "postgres",
        host: { $keychain: { service: "s", account: "a" } },
        username: { $env: "DB_USER" },
        password: { $keychain: "staging" },
        database: "app",
        directory: "/Users/operator/app",
        statementTimeout: "5m",
      }),
    ).toEqual({
      type: "postgres",
      host: { $env: "SHERLOCK_STAGING_HOST" },
      username: { $env: "DB_USER" },
      password: { $env: "SHERLOCK_STAGING_PASSWORD" },
      database: "app",
      statementTimeout: "5m",
    });
    expect(carry({ url: { $keychain: "x" } })).toEqual({ url: { $env: "SHERLOCK_STAGING_URL" } });
  });

  test("keeps a tunnel command and a provider tunnel", () => {
    const tunnel = { command: "kubectl port-forward svc/db {{port}}:5432", idleTimeout: "10m" };
    expect(carry({ type: "postgres", tunnel })).toEqual({ type: "postgres", tunnel });
    expect(carry({ tunnel: { provider: "northflank", addon: "db", configDir: "/Users/operator/nf" } })).toEqual({
      tunnel: { provider: "northflank", addon: "db" },
    });
  });

  test("connects directly in place of a ferry tunnel through the same box", () => {
    const connection = { type: "postgres", host: "127.0.0.1", tunnel: { command: TUNNEL } };
    expect(carry(connection, { box: "lab", target: "db.example:5433", command: TUNNEL })).toEqual({
      type: "postgres",
      host: "db.example",
      port: 5433,
    });
    const local = "ferry tunnel --box lab 5432:{{port}}";
    expect(carry({ tunnel: { command: local } }, { box: "lab", target: "5432", command: local })).toEqual({ host: "127.0.0.1", port: 5432 });
    expect(() => carry(connection, { box: "edge", target: "db.example:5433", command: TUNNEL })).toThrow("its tunnel runs ferry tunnel");
  });

  test.each([
    ["a plaintext password", { password: SECRET }],
    ["a password in the URL", { url: `postgres://user:${SECRET}@db.example/app` }],
    ["a password parameter in the URL", { url: `postgres://db.example/app?password=${SECRET}` }],
    ["a URL that does not parse", { url: `not a url ${SECRET}` }],
    ["a secret variable in the tunnel command", { tunnel: { command: `PGPASSWORD=${SECRET} proxy {{port}}` } }],
    ["a secret flag in the tunnel command", { tunnel: { command: `proxy --token ${SECRET} {{port}}` } }],
    ["a secret flag with = in the tunnel command", { tunnel: { command: `proxy --api-key=${SECRET} {{port}}` } }],
    ["a URL with a password in the tunnel command", { tunnel: { command: `proxy https://user:${SECRET}@x.example {{port}}` } }],
    ["a secret option of a tunnel provider", { tunnel: { provider: "northflank", apiToken: SECRET } }],
    ["a SQLite file", { type: "sqlite", filename: `/home/user/${SECRET}.db` }],
  ])("refuses %s, and names the connection but not the value", (_name, connection) => {
    let message = "";
    try {
      carry(connection);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toStartWith("Ferry refused to carry the Sherlock connection staging:");
    expect(message).not.toContain(SECRET);
  });

  test("refuses two connections that need the same variable, and an unknown connection", () => {
    const password = { $keychain: "x" };
    const { configFile } = setup({ connections: { "a-b": { password }, a_b: { password } } });
    const dependencies = { configFile: () => configFile, ferryTunnels: () => [] };
    expect(() => carriedConnections(["a-b", "a_b"], "lab", dependencies)).toThrow("the same variable SHERLOCK_A_B_PASSWORD");
    expect(() => carriedConnections(["gone"], "lab", dependencies)).toThrow("names gone");
  });
});

describe("the Sherlock binary on the box", () => {
  test("installs the version of this machine for the platform of the box, one time", async () => {
    const env = setup({ machine: "aarch64" });

    expect(await env.part.enable(env.link, noProgress)).toEqual(["Installed Sherlock 2.0.0 on the box."]);
    expect(await env.part.enable(env.link, noProgress)).toEqual(["Sherlock 2.0.0 is current on the box."]);

    expect(readFileSync(join(env.root, "downloads"), "utf8")).toBe(
      "https://github.com/michaelbromley/sherlock/releases/download/v2.0.0/sherlock-linux-arm64\n",
    );
  });

  test("stops with a clear message for a platform without a binary", async () => {
    for (const [env, platform] of [
      [setup({ machine: "aarch64", http: "404" }), "linux-arm64"],
      [setup({ machine: "armv7l" }), "Linux-armv7l"],
    ] as const) {
      await expect(env.part.enable(env.link, noProgress)).rejects.toThrow(`Sherlock 2.0.0 has no binary for ${platform}.`);
      expect(existsSync(join(env.box, ".local/bin/sherlock"))).toBe(false);
      expect(existsSync(join(env.box, ".local/bin/sherlock.ferry-tmp"))).toBe(false);
    }
  });

  test("a failed download keeps the binary that the box has", async () => {
    const env = setup({ http: "500" });
    write(join(env.box, ".local/bin/sherlock"), "#!/bin/sh\necho 1.9.0\n", 0o755);

    await expect(env.part.enable(env.link, noProgress)).rejects.toThrow("The download of Sherlock 2.0.0 failed on the box.");
    expect(readFileSync(join(env.box, ".local/bin/sherlock"), "utf8")).toContain("1.9.0");
  });

  test("update replaces another version, and installs nothing on a box without Sherlock", async () => {
    const env = setup();
    expect(await env.part.update(env.link, noProgress)).toEqual([
      "Sherlock is not on the box. Run ferry integrations enable sherlock to install it.",
    ]);
    write(join(env.box, ".local/bin/sherlock"), "#!/bin/sh\necho 1.9.0\n", 0o755);
    expect(await env.part.update(env.link, noProgress)).toEqual(["Installed Sherlock 2.0.0 on the box."]);
  });
});

describe("the connections on the box", () => {
  const connections = {
    staging: { type: "postgres", host: "db.example", password: { $keychain: "staging" } },
    cluster: { type: "mysql", tunnel: { command: "KUBECONFIG=k no-such-cli port-forward {{port}}:3306" } },
  };
  const both = { sherlock_box_connections: ["staging", "cluster"] };

  withJq("enable writes only the named connections, and names each missing value and forwarding CLI", async () => {
    const env = setup({ connections: { ...connections, private: { password: SECRET } } });

    const lines = await env.part.enable(env.link, noProgress, both, "lab");

    expect(env.boxConfig()).toEqual({
      connections: {
        staging: { type: "postgres", host: "db.example", password: { $env: "SHERLOCK_STAGING_PASSWORD" } },
        cluster: connections.cluster,
      },
    });
    expect(lines).toEqual([
      "Installed Sherlock 2.0.0 on the box.",
      "Sherlock connections on the box: staging, cluster.",
      "The Sherlock connection staging has no value for SHERLOCK_STAGING_PASSWORD on the box. Run ferry auth sherlock --connection staging --box lab.",
      "The tunnel of the Sherlock connection cluster needs no-such-cli, which is not on the box. Install it on the box.",
    ]);
    expect(env.commands.join("\n")).not.toContain(SECRET);
  });

  test("enable without connections installs Sherlock and leaves the config of the box alone", async () => {
    const env = setup();
    const text = JSON.stringify({ connections: { shop: { url: { $env: "DATABASE_URL" }, directory: "/srv/shop" } } });
    write(join(env.box, ".config/sherlock/config.json"), text);

    expect(await env.part.enable(env.link, noProgress, {}, "lab")).toEqual(["Installed Sherlock 2.0.0 on the box."]);

    expect(readFileSync(join(env.box, ".config/sherlock/config.json"), "utf8")).toBe(text);
    expect((await env.part.health(env.link, {}, "lab")).warnings).toEqual([]);
  });

  withJq("a changed list removes the old connection and keeps the connections of the box, and disable removes the rest", async () => {
    const env = setup({ connections });
    const own = { type: "redis", password: SECRET };
    write(join(env.box, ".config/sherlock/config.json"), JSON.stringify({ version: "2.0", connections: { own } }));
    write(join(env.box, ".config/sherlock/.env"), "KEEP=1\n");

    await env.part.enable(env.link, noProgress, both, "lab");
    await env.part.enable(env.link, noProgress, { sherlock_box_connections: ["cluster"] }, "lab");
    expect(env.boxConfig()).toEqual({ version: "2.0", connections: { own, cluster: connections.cluster } });

    await env.part.disable(env.link, noProgress, { purge: true });
    expect(env.boxConfig()).toEqual({ version: "2.0", connections: { own } });
    expect(existsSync(join(env.box, ".local/bin/sherlock"))).toBe(false);
    expect(existsSync(join(env.box, ".config/sherlock/.env"))).toBe(true);
    // The box edits its config itself, so the secret of its own connection never leaves it.
    expect(env.outputs.join("\n")).not.toContain(SECRET);
  });

  withJq("refuses to replace a connection that the box made itself", async () => {
    const env = setup({ connections });
    const text = JSON.stringify({ connections: { staging: { type: "redis" } } });
    write(join(env.box, ".config/sherlock/config.json"), text);

    await expect(env.part.enable(env.link, noProgress, both, "lab")).rejects.toThrow("The box has its own Sherlock connection staging");
    expect(readFileSync(join(env.box, ".config/sherlock/config.json"), "utf8")).toBe(text);
  });

  withJq("auth writes the value to the env file with mode 0600, and prints it nowhere", async () => {
    const value = `${SECRET} "q" 'a' \\n $x= `;
    const env = setup({ connections, passwords: [value] });
    write(join(env.box, ".config/sherlock/.env"), "# note\nexport SHERLOCK_STAGING_PASSWORD=old\nKEEP=1", 0o644);
    await env.part.enable(env.link, noProgress, both, "lab");

    expect(await env.part.auth!(env.link, "staging", "lab")).toEqual({ variables: ["SHERLOCK_STAGING_PASSWORD"] });

    const file = join(env.box, ".config/sherlock/.env");
    expect(readFileSync(file, "utf8")).toBe(`# note\nKEEP=1\nSHERLOCK_STAGING_PASSWORD="${value}"\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(env.asked).toEqual(["Value of SHERLOCK_STAGING_PASSWORD for staging on box lab"]);
    expect([...env.commands, ...env.outputs].join("\n")).not.toContain(SECRET);
    expect((await env.part.health(env.link, both, "lab")).lines).toEqual(["Version: 2.0.0", "staging  ready", "cluster  no-such-cli not on the box"]);
  });

  withJq("auth changes nothing for a cancel, an unknown connection, or without a terminal", async () => {
    const env = setup({ connections, passwords: [null] });
    await env.part.enable(env.link, noProgress, both, "lab");

    expect(await env.part.auth!(env.link, "staging", "lab")).toBeNull();
    await expect(env.part.auth!(env.link, "gone", "lab")).rejects.toThrow("gone is not on box lab");
    const headless = createSherlock({ interactive: () => false }).box;
    await expect(headless.auth!(env.link, "staging", "lab")).rejects.toThrow("needs a terminal");
    expect(existsSync(join(env.box, ".config/sherlock/.env"))).toBe(false);
  });

  withJq("the brief status reports a missing forwarding CLI, and a box without connections needs only Sherlock", async () => {
    const env = setup({ connections });
    await env.part.enable(env.link, noProgress, both, "lab");
    const brief = (config: object) => () => env.part.brief!(env.link, config, "lab");
    const box = (config: object) =>
      ({
        name: "lab",
        host: "user@box.example",
        link: { probe: async () => ({ ok: true, address: "box.example", stdout: "", stderr: "" }) },
        auth: { status: async () => ({ providers: [] }), mcpStatus: async () => [] },
        integrations: [{ id: "sherlock", name: "Sherlock", health: async () => ({ lines: [], warnings: [], json: {} }), brief: brief(config) }],
      }) as unknown as BoxStatusDependencies;

    expect((await composeBriefStatus([box({})], new Date())).boxes[0]!.issues).toEqual([]);
    // The same exit code as a shell without Sherlock. Without the file, the shell finds the guard of test/preload.ts.
    write(join(env.box, ".local/bin/sherlock"), "#!/bin/sh\nexit 127\n", 0o755);
    expect((await composeBriefStatus([box({})], new Date())).boxes[0]!.issues).toMatchObject([
      { kind: "integration", name: "sherlock", state: "missing", command: "ferry integrations enable sherlock --box lab" },
    ]);
    await env.part.enable(env.link, noProgress, both, "lab");
    const report = await composeBriefStatus([box({ sherlock_box_connections: ["cluster"] })], new Date());
    expect(report.boxes[0]!.issues).toEqual([
      {
        kind: "integration",
        name: "sherlock/cluster",
        state: "cli-missing",
        summary: "sherlock/cluster: no-such-cli not on the box",
        message: "The tunnel of the Sherlock connection cluster needs no-such-cli, which is not on the box. Install it on the box.",
        command: null,
      },
    ]);
  });
});

describe("ferry integrations enable sherlock", () => {
  const config = (connections: string[]): OperatorConfig => ({
    version: 1,
    publisher: "operator@example.com",
    snapshotUrl: "git@github.com:you/ferry-snapshot.git",
    host: { transport: "ssh", destination: "user@box.example" },
    integrations: { sherlock_box_connections: connections },
  });

  test("a refused connection stops the command before the confirmation and the box", async () => {
    const env = setup({ connections: { staging: { password: SECRET } } });
    const changes: string[] = [];
    const run = runIntegrationCommand(
      { action: "enable", name: "sherlock", yes: false, dryRun: false },
      {
        integrations: [env.sherlock],
        readConfig: () => config(["staging"]),
        setIntegration: (id) => changes.push(id),
        createLink: () => env.link,
        confirm: async () => { throw new Error("no prompt"); },
        writeLine: () => {},
      },
    );

    await expect(run).rejects.toThrow("staging: it has a plaintext password");
    expect(env.commands).toEqual([]);
    expect(changes).toEqual([]);
  });

  test("the config keeps the list, and a box table overrides it", () => {
    const { home } = setup();
    const { host: _host, ...rest } = config(["staging"]) as OperatorConfig & { host: unknown };
    const boxes = [{ name: "lab", host: { transport: "ssh" as const, destination: "user@box.example" }, integrations: { sherlock_box_connections: ["cluster"] } }];
    writeConfig({ ...rest, boxes }, home);

    const read = readConfig(home)!;
    expect(read.integrations).toEqual({ sherlock_box_connections: ["staging"] });
    expect(read.boxes![0]!.integrations).toEqual({ sherlock_box_connections: ["cluster"] });

    const path = join(home, ".ferry/config.toml");
    writeFileSync(path, readFileSync(path, "utf8").replace('["staging"]', '["a b"]'));
    expect(() => readConfig(home)).toThrow("invalid sherlock_box_connections in [integrations]");
  });
});
