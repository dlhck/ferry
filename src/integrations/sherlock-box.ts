/**
 * The box part of the Sherlock integration. It installs the Sherlock binary at
 * the version of this machine, and carries the connections that
 * `sherlock_box_connections` names. Ferry reads the Sherlock config of this
 * machine and never writes it. A credential never leaves this machine: a
 * `$keychain` reference becomes an `$env` reference, and `ferry auth sherlock`
 * asks for the value and writes it to `~/.config/sherlock/.env` on the box.
 */

import { readFileSync } from "node:fs";
import { jqEditScript, jqReadScript, quoteShell, record as object } from "../box-settings.ts";
import { FerryError, linkFailure } from "../errors.ts";
import { carriedContentHits, isSecretKey, isSecretValue } from "../manifest.ts";
import { step } from "../progress.ts";
import { safeRun, validateValue } from "../secrets.ts";
import { parsePortSpecs } from "../tunnel.ts";
import type { IntegrationBoxPart, IntegrationIssue, IntegrationLink, LocalVersion } from "./types.ts";

export type SherlockBoxDependencies = {
  /** The version of `sherlock` on this machine, or null. */
  readonly localVersion: () => Promise<string | null>;
  /** The Sherlock user config of this machine. */
  readonly configFile: () => string;
  /** The connections of `ferry sherlock add`, with the tunnel command of each one. */
  readonly ferryTunnels: () => readonly { readonly name: string; readonly box: string; readonly target: string; readonly command: string }[];
  /** Asks for a value without echo. Null when the operator cancels. */
  readonly askPassword: (message: string) => Promise<string | null>;
  readonly interactive: () => boolean;
};

type Definition = Record<string, unknown>;

const RELEASES = "https://github.com/michaelbromley/sherlock/releases/download";
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The files on the box, relative to the home. A box command starts in the home directory. */
const BIN = ".local/bin/sherlock";
const CONFIG = ".config/sherlock/config.json";
const ENV_FILE = ".config/sherlock/.env";
/** The names of the connections that Ferry put in the Sherlock config of the box. */
const RECORD = ".ferry/sherlock-connections.json";
/** The fields that can hold a credential reference. */
const REFERENCE_FIELDS = ["password", "url", "host", "username"] as const;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1_000;
const BOX_TIMEOUT_MS = 30_000;
const NO_JQ = "jq is not on the box, so Ferry cannot edit the Sherlock config there. Run ferry update, then try again.";
const KEEP_ENV = `Ferry keeps ~/${ENV_FILE} on the box. It holds the values of ferry auth sherlock.`;

const CONFIG_VALID = 'type == "object" and ((.connections // {}) | type == "object")';
const RECORD_VALID = 'type == "object"';

/**
 * The definitions of the connections `names` for the box `box`. It throws for a
 * connection that holds a secret or that cannot work on the box. The error
 * names the connection and the rule, never the value.
 */
export function carriedConnections(
  names: readonly string[],
  box: string,
  dependencies: Pick<SherlockBoxDependencies, "configFile" | "ferryTunnels">,
): Readonly<Record<string, Definition>> {
  if (names.length === 0) return {};
  const path = dependencies.configFile();
  let connections: Record<string, unknown>;
  try {
    connections = object(object(JSON.parse(readFileSync(path, "utf8"))).connections);
  } catch {
    throw new FerryError("failed", `Ferry cannot read the Sherlock config ${path} as JSON.`);
  }
  const variables = new Map<string, string>();
  return Object.fromEntries(
    names.map((name) => {
      if (!Object.hasOwn(connections, name)) {
        throw new FerryError("failed", `sherlock_box_connections names ${name}, but ${path} has no such connection.`);
      }
      const definition = carriedConnection(name, object(connections[name]), box, dependencies);
      for (const field of REFERENCE_FIELDS) {
        const from = object(object(connections[name])[field]);
        if (!("$keychain" in from)) continue;
        const variable = variableName(name, field);
        const other = variables.get(variable);
        if (other !== undefined) throw refusal(name, `it needs the same variable ${variable} as ${other}. Rename one of them`);
        variables.set(variable, name);
      }
      return [name, definition];
    }),
  );
}

function carriedConnection(
  name: string,
  source: Definition,
  box: string,
  dependencies: Pick<SherlockBoxDependencies, "ferryTunnels">,
): Definition {
  // The project directory is a path of this machine.
  const { directory: _directory, ...definition } = structuredClone(source);
  if (definition.type === "sqlite" || definition.filename !== undefined || definition.path !== undefined) {
    throw refusal(name, "it reads a SQLite file of this machine");
  }
  for (const field of REFERENCE_FIELDS) {
    const value = definition[field];
    if (value === undefined) continue;
    if (typeof value === "string") {
      if (field === "password" && value !== "") {
        throw refusal(name, "it has a plaintext password. Store the password in the keychain with sherlock manage");
      }
      if (field === "url") checkUrl(name, value);
      continue;
    }
    const reference = object(value);
    if ("$keychain" in reference) definition[field] = { $env: variableName(name, field) };
    else if (typeof reference.$env === "string" && ENV_NAME.test(reference.$env)) definition[field] = { $env: reference.$env };
    else throw refusal(name, `its ${field} is not a valid credential reference`);
  }
  if (definition.tunnel !== undefined) carryTunnel(name, definition, box, dependencies);
  if (carriedContentHits("connection.json", Buffer.from(JSON.stringify(definition))).length > 0) {
    throw refusal(name, "it holds a value that looks like a secret");
  }
  return definition;
}

function checkUrl(name: string, value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refusal(name, "Ferry cannot read its URL");
  }
  if (url.protocol === "sqlite:" || url.protocol === "file:") throw refusal(name, "it reads a SQLite file of this machine");
  if (url.password !== "" || [...url.searchParams].some(([key, param]) => isSecretKey(key) && param !== "")) {
    throw refusal(name, "it has a secret in its URL. Store the URL in the keychain, or use separate fields");
  }
}

/**
 * Check the tunnel. A tunnel of `ferry sherlock add` through this same box
 * becomes a direct connection, because the box reaches the target itself.
 */
function carryTunnel(
  name: string,
  definition: Definition,
  box: string,
  dependencies: Pick<SherlockBoxDependencies, "ferryTunnels">,
): void {
  // The CLI config directory of a tunnel provider is a path of this machine.
  const { configDir: _configDir, ...tunnel } = object(definition.tunnel);
  definition.tunnel = tunnel;
  if (tunnel.command === undefined) return;
  if (typeof tunnel.command !== "string") throw refusal(name, "its tunnel command is not a string");
  const { command } = tunnel;
  const own = dependencies.ferryTunnels().find((entry) => entry.name === name && entry.command === command && entry.box === box);
  if (own && definition.url === undefined) {
    const [port] = parsePortSpecs([own.target]);
    definition.host = port!.remoteHost ?? "127.0.0.1";
    definition.port = port!.remotePort;
    delete definition.tunnel;
    return;
  }
  if (/^\s*ferry\s/.test(command)) {
    throw refusal(name, `its tunnel runs ferry tunnel, which works only on this machine. Ferry carries such a connection only when ferry sherlock add made it for box ${box}`);
  }
  if (holdsSecret(command)) throw refusal(name, "its tunnel command looks like it holds a secret");
}

/** Apply the secret rules to a shell command, to each word of it, and to the word after a flag such as `--token`. */
function holdsSecret(command: string): boolean {
  const words = command.split(/\s+/).filter((word) => word !== "");
  return (
    carriedContentHits(".env", Buffer.from([command, ...words].join("\n"))).length > 0 ||
    /:\/\/[^\s/@]*:[^\s/@]+@/.test(command) ||
    /\bsshpass\s+-p/.test(command) ||
    words.some((word, index) => {
      const next = words[index + 1];
      return /^--?[\w-]+$/.test(word) && isSecretKey(word) && next !== undefined && !next.startsWith("-") && isSecretValue(next);
    })
  );
}

function refusal(name: string, reason: string): FerryError {
  return new FerryError("refused", `Ferry refused to carry the Sherlock connection ${name}: ${reason}.`);
}

/** `SHERLOCK_<NAME>_<FIELD>`. Sherlock reads this variable also without a reference, except for a name with a dot. */
function variableName(name: string, field: string): string {
  return `SHERLOCK_${name}_${field}`.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/**
 * The box script that downloads the binary. The first output word is the
 * result. With `replaceOnly`, it changes nothing on a box without Sherlock.
 */
export function installScript(version: string, replaceOnly = false): string {
  return [
    `f="$HOME/${BIN}"; t="$f.ferry-tmp"`,
    ...(replaceOnly ? [`[ -x "$f" ] || { echo absent; exit 0; }`] : []),
    `[ -x "$f" ] && [ "$("$f" --version 2>/dev/null)" = ${version} ] && { echo current; exit 0; }`,
    'case "$(uname -s)/$(uname -m)" in',
    "  Linux/x86_64) p=linux-x64 ;;",
    "  Linux/aarch64|Linux/arm64) p=linux-arm64 ;;",
    '  *) echo "no-binary $(uname -s)-$(uname -m)"; exit 0 ;;',
    "esac",
    `mkdir -p "$HOME/.local/bin" || exit 1`,
    `trap 'rm -f "$t"' EXIT`,
    `code=$(curl -sSL -o "$t" -w '%{http_code}' "${RELEASES}/v${version}/sherlock-$p" 2>/dev/null) || code=failed`,
    'if [ "$code" = 404 ]; then echo "no-binary $p"; exit 0; fi',
    'if [ "$code" != 200 ]; then echo download-failed; exit 0; fi',
    `chmod 755 "$t" && [ "$("$t" --version 2>/dev/null)" = ${version} ] || { echo broken; exit 0; }`,
    'mv -f "$t" "$f" && echo installed',
  ].join("\n");
}

async function install(link: IntegrationLink, version: string, replaceOnly = false): Promise<string> {
  const output = (await boxRun(link, installScript(version, replaceOnly), INSTALL_TIMEOUT_MS)).trim();
  const [state, platform] = output.split(" ");
  switch (state) {
    case "installed":
      return `Installed Sherlock ${version} on the box.`;
    case "current":
      return `Sherlock ${version} is current on the box.`;
    case "absent":
      return "Sherlock is not on the box. Run ferry integrations enable sherlock to install it.";
    case "no-binary":
      throw new FerryError(
        "failed",
        `Sherlock ${version} has no binary for ${platform}. Sherlock has a linux-x64 binary, and from version 1.9.0 a linux-arm64 binary. ` +
          "Run sherlock update on this machine to get a later version.",
      );
    case "broken":
      throw new FerryError("failed", `The Sherlock ${version} binary does not run on the box.`);
    default:
      throw new FerryError("failed", `The download of Sherlock ${version} failed on the box. Check that the box has curl and can reach github.com.`);
  }
}

/** The connections that Ferry put on the box, or null without jq. */
async function readOwned(link: IntegrationLink): Promise<readonly string[] | null> {
  const output = await boxRun(link, jqReadScript(RECORD, "", ".connections // [] | .[] | strings"));
  if (output.trim() === "J") return null;
  if (output.trim() === "E") throw new FerryError("failed", `~/${RECORD} on the box is not valid.`);
  return output.split("\n").filter((name) => name !== "");
}

/** Replace the connections of Ferry on the box with `carried`. The other connections stay, and jq edits the file on the box. */
async function writeConnections(link: IntegrationLink, carried: Readonly<Record<string, Definition>>): Promise<readonly string[]> {
  const names = Object.keys(carried);
  const owned = await readOwned(link);
  if (owned === null) {
    if (names.length === 0) return [];
    throw new FerryError("failed", NO_JQ);
  }
  if (names.length === 0 && owned.length === 0) return [];

  const args = `--argjson new ${quoteShell(JSON.stringify(carried))} --argjson owned ${quoteShell(JSON.stringify(owned))}`;
  const clash = "(.connections // {}) as $c | $new | keys[] | select(. as $n | ($c | has($n)) and $c[$n] != $new[$n] and (any($owned[]; . == $n) | not))";
  const clashes = (await boxRun(link, jqReadScript(CONFIG, args, clash))).trim();
  if (clashes === "E") throw new FerryError("failed", `~/${CONFIG} on the box is not a valid Sherlock config.`);
  if (clashes !== "") {
    throw new FerryError(
      "refused",
      `The box has its own Sherlock connection ${clashes.split("\n").join(", ")}, with another definition. Rename or remove it on the box, or remove the name from sherlock_box_connections.`,
    );
  }
  await edit(link, CONFIG, args, CONFIG_VALID, ".connections = ((.connections // {} | with_entries(select(.key as $k | any($owned[]; . == $k) | not))) + $new)");
  await edit(link, RECORD, `--argjson names ${quoteShell(JSON.stringify(names))}`, RECORD_VALID, "{schemaVersion: 1, connections: $names}");
  const removed = owned.filter((name) => !names.includes(name));
  return [
    ...(names.length > 0 ? [`Sherlock connections on the box: ${names.join(", ")}.`] : []),
    ...(removed.length > 0 ? [`Removed from the box: ${removed.join(", ")}. ${KEEP_ENV}`] : []),
  ];
}

async function edit(link: IntegrationLink, path: string, args: string, valid: string, filter: string): Promise<void> {
  const state = (await boxRun(link, jqEditScript(path, args, valid, filter))).trim();
  if (state === "J") throw new FerryError("failed", NO_JQ);
  if (state !== "" && state !== "W") throw new FerryError("failed", `Ferry could not edit ~/${path} on the box.`);
}

type BoxState = {
  readonly version: string | null;
  readonly jq: boolean;
  readonly connections: readonly string[];
  /** The variables that a connection reads and that have no value on the box. */
  readonly variables: readonly { readonly connection: string; readonly name: string }[];
  /** The forwarding CLIs that a tunnel command starts and that are not on the box. */
  readonly clis: readonly { readonly connection: string; readonly name: string }[];
};

/**
 * Read the state of `names` on the box. The config and the values stay on the
 * box: the script prints only names, and only the first word of a tunnel
 * command after its variable assignments.
 */
export function stateScript(names: readonly string[]): string {
  const filter = [
    "(.connections // {}) as $c | $names[] | . as $n | $c[$n] | objects |",
    '"connection \\($n)",',
    `(.password, .url, .host, .username | objects | .["$env"] | strings | "env \\($n) \\(.)"),`,
    '(.tunnel | objects | .command | strings | [split(" ")[] | select(. != "" and (contains("=") | not))][0] | strings | "cli \\($n) \\(.)")',
  ].join(" ");
  return [
    'v=$(sherlock --version 2>/dev/null) && printf "version %s\\n" "$v"',
    "{",
    jqReadScript(CONFIG, `--argjson names ${quoteShell(JSON.stringify(names))}`, filter),
    "} | while read -r kind name value; do",
    '  case "$kind" in',
    '    J|E|connection) echo "$kind $name" ;;',
    "    env)",
    `      case "$value" in ''|[0-9]*|*[!A-Za-z0-9_]*) continue ;; esac`,
    `      grep -Eqs "^[[:space:]]*(export[[:space:]]+)?$value[[:space:]]*=" ${ENV_FILE} .ferry/secrets/current/agent.env || echo "env $name $value" ;;`,
    "    cli)",
    `      case "$value" in ''|-*|*[!A-Za-z0-9_./+-]*) continue ;; esac`,
    '      command -v "$value" >/dev/null 2>&1 || echo "cli $name $value" ;;',
    "  esac",
    "done",
    "true",
  ].join("\n");
}

async function readState(link: IntegrationLink, names: readonly string[]): Promise<BoxState> {
  const rows = (await boxRun(link, stateScript(names))).split("\n").map((line) => line.trim().split(" "));
  if (rows.some(([kind]) => kind === "E")) throw new FerryError("failed", `~/${CONFIG} on the box is not a valid Sherlock config.`);
  const pairs = (kind: string) => rows.filter(([first]) => first === kind).map(([, connection = "", name = ""]) => ({ connection, name }));
  const version = rows.find(([kind]) => kind === "version")?.[1] ?? "";
  return {
    version: VERSION.test(version) ? version : null,
    jq: !rows.some(([kind]) => kind === "J"),
    connections: pairs("connection").map((row) => row.connection),
    variables: pairs("env"),
    clis: pairs("cli"),
  };
}

/** What the operator must fix, so that Sherlock and the connections `names` work on the box. Agents also use Sherlock there without a carried connection. */
function issues(state: BoxState, names: readonly string[], box: string): IntegrationIssue[] {
  const enable = `ferry integrations enable sherlock --box ${box}`;
  if (state.version === null) {
    return [{ name: "sherlock", state: "missing", words: "not on the box", message: "Sherlock is not on the box.", command: enable }];
  }
  if (names.length === 0) return [];
  if (!state.jq) return [{ name: "sherlock", state: "check-failed", words: "jq not on the box", message: NO_JQ, command: `ferry update --box ${box}` }];
  const absent = names.filter((name) => !state.connections.includes(name));
  const valueless = [...new Set(state.variables.map((row) => row.connection))];
  return [
    ...absent.map((name) => ({
      name: `sherlock/${name}`,
      state: "missing",
      words: "not on the box",
      message: `The Sherlock connection ${name} is not on the box.`,
      command: enable,
    })),
    ...valueless.map((name) => ({
      name: `sherlock/${name}`,
      state: "value-missing",
      words: "value needed",
      message: `The Sherlock connection ${name} has no value for ${state.variables.filter((row) => row.connection === name).map((row) => row.name).join(", ")} on the box.`,
      command: `ferry auth sherlock --connection ${name} --box ${box}`,
    })),
    ...state.clis.map((row) => ({
      name: `sherlock/${row.connection}`,
      state: "cli-missing",
      words: `${row.name} not on the box`,
      message: `The tunnel of the Sherlock connection ${row.connection} needs ${row.name}, which is not on the box. Install it on the box.`,
      command: null,
    })),
  ];
}

const issueLine = (issue: IntegrationIssue) => (issue.command === null ? issue.message : `${issue.message} Run ${issue.command}.`);

export function createSherlockBoxPart(dependencies: SherlockBoxDependencies): IntegrationBoxPart {
  const localVersion = async (): Promise<string> => {
    const version = await dependencies.localVersion();
    if (version === null) throw new FerryError("failed", "Ferry could not read the version of sherlock on this machine. Run sherlock --version.");
    return version;
  };
  return {
    async localVersion(): Promise<LocalVersion> {
      const version = await dependencies.localVersion();
      return version === null ? { version: null, source: null } : { version, source: "sherlock --version" };
    },

    async plan(action, link, config, box = "default") {
      if (action === "disable" || action === "purge") {
        return [
          `Remove the connections that Ferry put in ~/${CONFIG} on the box.`,
          ...(action === "purge" ? [`Remove ~/${BIN} on the box.`] : []),
          KEEP_ENV,
        ];
      }
      if (action === "update") {
        const version = await dependencies.localVersion();
        if (version === null) return ["Sherlock is not on this machine. Ferry does not update it on the box."];
        const current = link === undefined ? null : (await readState(link, [])).version;
        if (current === null) return ["Sherlock is not on the box. Ferry does not install it."];
        return [current === version ? `Sherlock ${version} is current on the box.` : `Update Sherlock on the box from ${current} to ${version}.`];
      }
      const version = await localVersion();
      // The secret rules stop the command here, before the confirmation.
      const names = Object.keys(carriedConnections(config?.sherlock_box_connections ?? [], box, dependencies));
      return [
        `Local sherlock: ${version}`,
        "Box commands:",
        ...installScript(version).split("\n").map((line) => `  ${line}`),
        names.length === 0
          ? "Connections: none. Agents can query a database URL on the box. To carry connections, name them in sherlock_box_connections of [integrations] in ~/.ferry/config.toml."
          : `Connections for ~/${CONFIG} on the box, without credentials: ${names.join(", ")}`,
      ];
    },

    async enable(link, progress, config, box = "default") {
      const names = config?.sherlock_box_connections ?? [];
      const carried = carriedConnections(names, box, dependencies);
      const version = await localVersion();
      const installed = await step(progress, `Installing Sherlock ${version} on the box`, () => install(link, version));
      const written = await step(progress, "Writing the Sherlock connections on the box", () => writeConnections(link, carried));
      const open = names.length === 0 ? [] : issues(await readState(link, names), names, box);
      return [installed, ...written, ...open.map(issueLine)];
    },

    async disable(link, progress, { purge }) {
      const lines = await step(progress, "Removing the Sherlock connections on the box", () => writeConnections(link, {}));
      const files = [RECORD, ...(purge ? [BIN] : [])];
      await boxRun(link, `rm -f ${files.map(quoteShell).join(" ")}`);
      return [...lines, ...(purge ? [`Removed ~/${BIN} on the box.`] : [])];
    },

    async update(link, progress) {
      const version = await dependencies.localVersion();
      if (version === null) return ["Sherlock is not on this machine. Ferry did not update it on the box."];
      return [await step(progress, `Updating Sherlock to ${version} on the box`, () => install(link, version, true))];
    },

    async health(link, config, box = "default") {
      const names = config?.sherlock_box_connections ?? [];
      const state = await readState(link, names);
      const open = issues(state, names, box);
      return {
        lines: [
          `Version: ${state.version ?? "not on the box"}`,
          ...names.map((name) => `${name}  ${open.find((issue) => issue.name === `sherlock/${name}`)?.words ?? (state.version !== null && state.jq ? "ready" : "unknown")}`),
        ],
        warnings: open.map(issueLine),
        json: {
          version: state.version,
          connections: names.map((name) => ({
            name,
            present: state.connections.includes(name),
            missingVariables: state.variables.filter((row) => row.connection === name).map((row) => row.name),
            missingCli: state.clis.find((row) => row.connection === name)?.name ?? null,
          })),
        },
      };
    },

    async brief(link, config, box) {
      const names = config.sherlock_box_connections ?? [];
      return issues(await readState(link, names), names, box);
    },

    connectSteps: () => [],

    /** Ask for each value that the connection reads from a variable, and write the values to `~/.config/sherlock/.env` on the box. */
    async auth(link, name, box) {
      if (!dependencies.interactive()) {
        throw new FerryError("usage", "ferry auth sherlock asks for a value without echo, so it needs a terminal and no --json.");
      }
      const filter = [
        '(.connections // {})[$name] | if type != "object" then "absent" else "present",',
        '(if .url != null then "has-url" else empty end),',
        `(.password, .url, .host, .username | objects | .["$env"] | strings) end`,
      ].join(" ");
      const output = (await boxRun(link, jqReadScript(CONFIG, `--arg name ${quoteShell(name)}`, filter))).trim();
      if (output === "J") throw new FerryError("failed", NO_JQ);
      const [presence, ...rest] = output.split("\n");
      if (presence !== "present") {
        throw new FerryError(
          "failed",
          `The Sherlock connection ${name} is not on box ${box}. Add it to sherlock_box_connections, then run ferry integrations enable sherlock --box ${box}.`,
        );
      }
      const hasUrl = rest[0] === "has-url";
      const variables = [...new Set(hasUrl ? rest.slice(1) : rest)].filter((variable) => ENV_NAME.test(variable));
      // Without a reference, Sherlock reads the password from its conventional variable.
      if (variables.length === 0 && !hasUrl && !name.includes(".")) variables.push(variableName(name, "password"));
      if (variables.length === 0) throw new FerryError("failed", `The Sherlock connection ${name} on box ${box} reads no value from a variable.`);

      const lines: string[] = [];
      for (const variable of variables) {
        const value = await dependencies.askPassword(`Value of ${variable} for ${name} on box ${box}`);
        if (value === null) return null;
        if (value === "") throw new FerryError("usage", `The value of ${variable} is empty. Ferry changed nothing.`);
        validateValue(value);
        // Sherlock removes one pair of quotes and reads the text between them as it is.
        lines.push(`${variable}="${value}"\n`);
      }
      const state = await safeRun(link, WRITE_ENV, { input: Buffer.from(lines.join("")), timeoutMs: BOX_TIMEOUT_MS });
      if (state.trim() !== "updated") throw new FerryError("box-command-failed", `Ferry could not write ~/${ENV_FILE} on the box.`);
      return { variables };
    },
  };
}

/** Replace the variables of stdin in the env file, and keep its other lines. The old file never leaves the box. */
const WRITE_ENV = [
  "set +x; umask 077",
  `f=${ENV_FILE}; mkdir -p .config/sherlock && t=$(mktemp "$f.XXXXXX") || exit 1`,
  `trap 'rm -f "$t"' EXIT`,
  'old="$f"; [ -f "$old" ] || old=/dev/null',
  `LC_ALL=C awk ${quoteShell(`
function key(line, at) {
  sub(/^[ \\t]+/, "", line); sub(/^export[ \\t]+/, "", line)
  at = index(line, "="); line = substr(line, 1, at ? at - 1 : 0)
  sub(/[ \\t]+$/, "", line); return line
}
new { selected[key($0)] = $0; next }
!(key($0) in selected) { print }
END { for (name in selected) print selected[name] }`)} new=1 - new=0 "$old" > "$t" && chmod 600 "$t" && mv -f "$t" "$f" && echo updated`,
].join("\n");

async function boxRun(link: IntegrationLink, command: string, timeoutMs = BOX_TIMEOUT_MS): Promise<string> {
  const result = await link.run(command, { timeoutMs });
  if (!result.ok) throw linkFailure(result.error);
  return result.stdout;
}
