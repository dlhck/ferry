/** Read and write operator-only Ferry configuration. */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { IntegrationId } from "./integrations/types.ts";
import type { LinkOptions } from "./link.ts";
import { BUILTIN_TOOLS } from "./registry/builtin.ts";
import type { ToolPolicy } from "./registry/types.ts";

export const CONFIG_RELATIVE_PATH = ".ferry/config.toml";

export type OperatorConfig = {
  readonly version: 1;
  readonly publisher: string;
  readonly snapshotUrl: string;
  readonly host: OperatorHostConfig;
  readonly harness?: readonly unknown[];
  readonly update?: UpdateConfig;
  readonly status?: StatusLimitsConfig;
  readonly integrations?: IntegrationsConfig;
  readonly tools?: ToolsConfig;
  readonly settings?: SettingsConfig;
  readonly provider?: ProviderConfig;
  readonly notifications?: NotificationsConfig;
  readonly messaging?: MessagingConfig;
};

/** A complete config with `[box.<name>]` tables instead of `[host]`. */
export type BoxesOperatorConfig = Omit<OperatorConfig, "host"> & {
  readonly defaultBox?: string;
  readonly boxes: readonly BoxConfig[];
};

/** A `[box.<name>]` table, with its `[box.<name>.integrations]` and `[box.<name>.tools]` overrides. */
export type BoxConfig = {
  readonly name: string;
  readonly host: OperatorHostConfig;
  /** How the box git reads the snapshot remote. A missing key means `"agent"`. */
  readonly gitAuth?: GitAuth;
  /** The git project directories on the box, relative to the box home. `ferry status` reports their unsaved work. */
  readonly projects?: readonly string[];
  /** The systemd `MemoryMax` of each agent that the Paseo daemon starts on the box. A missing key means no limit. */
  readonly agentMemoryMax?: string;
  /** `"on"` holds heavy agent commands until the box has room. `"watch"` only records which ones it would hold (`command_queue`). A missing key means off. */
  readonly commandQueue?: "watch" | "on";
  /** True when Ferry runs the MCP gateway on the box (`mcp_gateway = true`). A missing key means no gateway. */
  readonly mcpGateway?: true;
  /** The carried stdio MCP servers that the gateway runs as one process for all agents of the box (`mcp_gateway_shared`). */
  readonly mcpGatewayShared?: readonly string[];
  /** True when sync sets up agent messaging on the box (`messaging = true`). A missing key means off. */
  readonly messaging?: true;
  /** True when the box also runs the team relay of agent messaging (`relay = true`). A missing key means off. */
  readonly relay?: true;
  /** The id of the machine at the provider, for a box of `ferry box create` (`provider_id`). */
  readonly providerId?: string;
  readonly integrations?: IntegrationsConfig;
  /**
   * Policies by tool id. A policy replaces the `[tools]` policy or the `version` of a `[tools.<id>]` table.
   * `"off"` is valid only for a built-in tool.
   */
  readonly tools?: { readonly [id: string]: ToolPolicy };
};

/**
 * `"agent"` forwards the operator SSH agent to the box git commands.
 * `"box"` forwards no agent. The box reads the snapshot remote with its own
 * read-only deploy key.
 */
export type GitAuth = "agent" | "box";

/** A box name goes into flags, lock file names, JSON, and output prefixes, so the characters stay few. */
const BOX_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * A systemd memory size for `MemoryMax`: a number with a K, M, G, T, P, or E
 * suffix (base 1024), or a percentage of the physical memory. A number without
 * a suffix is bytes for systemd, so the key does not accept it. Zero and
 * `infinity` are not limits, so the key does not accept them either.
 */
const MEMORY_SIZE = /^(?:[1-9]\d*(?:\.\d+)?[KMGTPE]|(?:[1-9]\d?(?:\.\d+)?|100)%)$/;
/** The smallest size with a suffix. An agent does not start with less memory. */
const MIN_MEMORY_MIB = 256;

/** The rule of `agent_memory_max`, for an error message. */
export const MEMORY_LIMIT_RULE = `a systemd memory size with a K, M, G, or T suffix of at least ${MIN_MEMORY_MIB}M, such as "6G" or "512M", or a percentage, such as "50%"`;

/** True for a size of MEMORY_SIZE that is at least MIN_MEMORY_MIB, or a percentage. */
export function isMemoryLimit(value: string): boolean {
  if (!MEMORY_SIZE.test(value)) return false;
  if (value.endsWith("%")) return true;
  const mib = Number.parseFloat(value) * 1024 ** ("KMGTPE".indexOf(value.at(-1)!) - 1);
  return mib >= MIN_MEMORY_MIB;
}

/** True for a name that a `[box.<name>]` table can use. The name `all` is reserved. */
export function isBoxName(name: string): boolean {
  return BOX_NAME.test(name) && name !== "all";
}

/**
 * The `[tools]` table, by tool id. A string sets the policy of a builtin tool,
 * which can be `"off"`. A `[tools.<id>]` table defines a tool. A tool without a policy uses the
 * default of its kind.
 */
export type ToolsConfig = { readonly [id: string]: ToolPolicy | ToolDefinition };

/**
 * A tool that the operator defines in a `[tools.<id>]` table. `version` is the
 * policy. `local` and `box` print the version on this machine and on the box.
 * `latest` prints the newest version on this machine, for the `latest` policy.
 * `install` and `update` run on the box, and `update` defaults to `install`.
 * `path` holds directories relative to the home for the box `PATH`, and
 * `depends` names the tools to install first. `auth_status` passes on the box
 * when the tool is logged in, `auth_login` starts a login that prints a URL,
 * and `auth_hosts` names the hosts that URL may have. A login needs all three.
 */
export type ToolDefinition = {
  readonly version?: ToolPolicy;
  readonly local: string;
  readonly box?: string;
  readonly latest?: string;
  readonly install: string;
  readonly update?: string;
  readonly path?: readonly string[];
  readonly depends?: readonly string[];
  readonly auth_status?: string;
  readonly auth_login?: string;
  readonly auth_hosts?: readonly string[];
};

/**
 * The `[settings.<harness>]` tables, by harness id. `keys` names more
 * top-level keys of the settings file to carry. `paths` names more files and
 * directories to carry, directly inside the harness directory, such as `rules`
 * for `~/.claude/rules`. The registry checks the harness, the keys, and the paths.
 */
export type SettingsConfig = {
  readonly [harness: string]: { readonly keys?: readonly string[]; readonly paths?: readonly string[] };
};

/** The policy that the config sets for a tool, or undefined for the default of its kind. */
export function toolPolicy(tools: ToolsConfig | undefined, id: string): ToolPolicy | undefined {
  const entry = tools?.[id];
  return typeof entry === "string" ? entry : entry?.version;
}

/** Paseo, its relay, and the carry of its auto-archive switch are off unless their keys are true. */
export type IntegrationsConfig = {
  readonly paseo?: boolean;
  readonly paseo_relay?: boolean;
  readonly paseo_auto_archive?: boolean;
  readonly sherlock?: boolean;
  /** The names of the local Sherlock connections that `integrations enable sherlock` carries to the box. */
  readonly sherlock_box_connections?: readonly string[];
};

/**
 * The `[provider.<id>]` tables of `ferry box create`. A missing key uses the
 * default of the provider. The provider token is never in the config.
 */
export type ProviderConfig = { readonly hetzner?: HetznerConfig };

/**
 * `[provider.hetzner]`: the server type, image, and location of a new box,
 * and the path of the public SSH key that Ferry puts on the box.
 */
export type HetznerConfig = {
  readonly serverType?: string;
  readonly image?: string;
  readonly location?: string;
  readonly sshPublicKey?: string;
};

/** TOML key to parsed property for the `[provider.hetzner]` table. */
const HETZNER_KEYS = {
  server_type: "serverType",
  image: "image",
  location: "location",
  ssh_public_key: "sshPublicKey",
} as const;

/**
 * `[notifications]`. With `agents = true`, sync puts the Claude `Stop` and
 * `Notification` hooks that run `ferry notify` into the Claude settings of
 * each box. The settings of this machine do not change.
 */
export type NotificationsConfig = { readonly agents?: boolean };

/**
 * `[messaging]`. `relay` is the URL of the team relay of agent messaging.
 * `ferry messaging enroll --relay <url>` writes it, and sync writes it to each
 * box with `messaging = true`.
 */
export type MessagingConfig = { readonly relay?: string };

/**
 * True for a relay URL: `https://` with a host, or `http://` only for a
 * loopback host, so that a bearer credential never crosses a network without
 * TLS. The URL has no user, password, query, or fragment.
 */
export function isRelayUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.hostname === "") return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

/** `watch` turns on the daily tool update in `ferry watch`. */
export type UpdateConfig = { readonly watch?: boolean };

/**
 * The `[status]` limits of `ferry status --brief`. It reports a box when the
 * free disk of its home file system is below both `diskFreePercent` and
 * `diskFreeGiB`, or its available memory is below `memoryAvailablePercent`.
 * A limit of 0 turns its part of the check off.
 */
export type StatusLimitsConfig = {
  readonly diskFreePercent?: number;
  readonly diskFreeGiB?: number;
  readonly memoryAvailablePercent?: number;
};

/** TOML key to parsed property for the `[status]` table. */
const STATUS_KEYS = {
  disk_free_percent: "diskFreePercent",
  disk_free_gib: "diskFreeGiB",
  memory_available_percent: "memoryAvailablePercent",
} as const;

export type OperatorHostConfig =
  | {
      readonly transport?: "tailscale";
      readonly tailscale: string;
      readonly sshUser: string;
    }
  | {
      readonly transport: "ssh";
      readonly destination: string;
    };

export type PartialOperatorConfig = {
  readonly version?: 1;
  readonly publisher?: string;
  readonly snapshotUrl?: string;
  /** The box of a single-target command without `--box`. Only a config with `[box.<name>]` tables has it. */
  readonly defaultBox?: string;
  /** The `[box.<name>]` tables in config order. A config with boxes has no `host`. */
  readonly boxes?: readonly BoxConfig[];
  readonly host?: {
    readonly transport?: "tailscale" | "ssh";
    readonly tailscale?: string;
    readonly sshUser?: string;
    readonly destination?: string;
  };
  readonly harness?: readonly unknown[];
  readonly update?: UpdateConfig;
  readonly status?: StatusLimitsConfig;
  readonly integrations?: IntegrationsConfig;
  readonly tools?: ToolsConfig;
  readonly settings?: SettingsConfig;
  readonly provider?: ProviderConfig;
  readonly notifications?: NotificationsConfig;
  readonly messaging?: MessagingConfig;
};

/** TOML key to parsed property for each `[[harness]]` entry. */
const HARNESS_KEYS = {
  id: "id",
  name: "name",
  skill_root: "skillRoot",
  instruction_file: "instructionFile",
} as const;

const SECTION_KEYS: Record<string, readonly string[]> = {
  "": ["version", "publisher", "snapshot_url", "default_box"],
  "[host]": ["transport", "tailscale", "ssh_user", "destination"],
  "[[harness]]": Object.keys(HARNESS_KEYS),
  "[update]": ["watch"],
  "[status]": Object.keys(STATUS_KEYS),
  "[integrations]": ["paseo", "paseo_relay", "paseo_auto_archive", "sherlock", "sherlock_box_connections"],
  "[tools]": BUILTIN_TOOLS.map((tool) => tool.id),
  "[provider.hetzner]": Object.keys(HETZNER_KEYS),
  "[notifications]": ["agents"],
  "[messaging]": ["relay"],
};

/** The keys of a `[tools.<id>]` table, in the order that writeConfig writes them. */
const TOOL_KEYS = [
  "version",
  "local",
  "box",
  "latest",
  "install",
  "update",
  "path",
  "depends",
  "auth_status",
  "auth_login",
  "auth_hosts",
] as const;
/** The keys of a tool login. A tool table has all of them or none. */
const TOOL_AUTH_KEYS = ["auth_status", "auth_login", "auth_hosts"] as const;

/** An exact version, such as 1.4.2 or 2026.09.15-d2fe57e. It goes into box commands, so the characters stay few. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export class ConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigError";
  }
}

/** There is no config, or it is not complete. The operator runs `ferry init`. */
export class ConfigMissingError extends ConfigError {}

export function configPath(home = homedir()): string {
  return join(home, CONFIG_RELATIVE_PATH);
}

export function readConfig(home = homedir()): PartialOperatorConfig | null {
  const path = configPath(home);
  if (!existsSync(path)) return null;

  const config: {
    version?: 1;
    publisher?: string;
    snapshotUrl?: string;
    defaultBox?: string;
    host: {
      transport?: "tailscale" | "ssh";
      tailscale?: string;
      sshUser?: string;
      destination?: string;
    };
    harness: Record<string, string>[];
    update?: { watch?: boolean };
    status?: Record<string, number>;
    integrations?: IntegrationsConfig;
    tools?: Record<string, ToolPolicy | Record<string, unknown>>;
    settings?: Record<string, { keys?: string[]; paths?: string[] }>;
    provider?: { hetzner?: Record<string, string> };
    notifications?: NotificationsConfig;
    messaging?: MessagingConfig;
  } = { host: {}, harness: [] };
  let section = "";
  let harness: Record<string, string> | null = null;
  let tool: Record<string, unknown> | null = null;
  let settings: { keys?: string[]; paths?: string[] } | null = null;
  const definitions: [string, Record<string, unknown>][] = [];
  const boxes: ParsedBox[] = [];
  const boxTables = new Set<string>();
  let box: { entry: ParsedBox; part: BoxPart } | null = null;
  let hasHost = false;

  for (const sourceLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = sourceLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) settings = null;
    if (line === "[host]") {
      section = "[host]";
      harness = null;
      tool = null;
      box = null;
      hasHost = true;
      continue;
    }
    if (line === "[update]" || line === "[status]" || line === "[integrations]" || line === "[tools]" || line === "[provider.hetzner]" || line === "[notifications]" || line === "[messaging]") {
      section = line;
      harness = null;
      tool = null;
      box = null;
      continue;
    }
    if (line === "[[harness]]") {
      section = "[[harness]]";
      harness = {};
      tool = null;
      box = null;
      config.harness.push(harness);
      continue;
    }
    const boxHeader = /^\[box\.([^.\]]*)(?:\.([^\]]*))?\]$/.exec(line);
    if (boxHeader) {
      const [, name = "", part] = boxHeader;
      if (!isBoxName(name)) {
        throw new ConfigError(
          `invalid box name ${name} in ${path}. Use 1 to 32 characters from a-z, 0-9, and -, with no - at the start. The name all is reserved.`,
        );
      }
      if (part !== undefined && part !== "integrations" && part !== "tools") {
        throw new ConfigError(`unknown table ${line} in ${path}. A box has [box.${name}], [box.${name}.integrations], and [box.${name}.tools].`);
      }
      if (boxTables.has(line)) throw new ConfigError(`duplicate table ${line} in ${path}`);
      boxTables.add(line);
      let entry = boxes.find((known) => known.name === name);
      if (!entry) {
        entry = { name, host: {} };
        boxes.push(entry);
      }
      section = line;
      harness = null;
      tool = null;
      box = { entry, part: part ?? "host" };
      continue;
    }
    const toolHeader = /^\[tools\.([A-Za-z0-9_-]+)\]$/.exec(line);
    if (toolHeader) {
      const id = toolHeader[1] ?? "";
      if (config.tools?.[id] !== undefined) throw new ConfigError(`duplicate tool ${id} in [tools] of ${path}`);
      section = line;
      harness = null;
      box = null;
      tool = {};
      config.tools = { ...config.tools, [id]: tool };
      definitions.push([section, tool]);
      continue;
    }

    const settingsHeader = /^\[settings\.([A-Za-z0-9_-]+)\]$/.exec(line);
    if (settingsHeader) {
      const id = settingsHeader[1] ?? "";
      if (config.settings?.[id] !== undefined) throw new ConfigError(`duplicate table ${line} in ${path}`);
      section = line;
      harness = null;
      tool = null;
      box = null;
      settings = {};
      config.settings = { ...config.settings, [id]: settings };
      continue;
    }

    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!match) throw new ConfigError(`unsupported line ${line} in ${path}`);
    const [, key = "", encoded = ""] = match;
    if (settings) {
      if (key !== "keys" && key !== "paths") {
        throw new ConfigError(`unknown key ${key} in ${section} of ${path}. Known keys: keys, paths`);
      }
      const list = parseJson(encoded);
      if (!Array.isArray(list) || list.some((item) => typeof item !== "string" || item === "")) {
        throw new ConfigError(
          `invalid value for ${key} in ${section} of ${path}. Use a list of strings on one line, such as ${key === "keys" ? '["outputStyle"]' : '["rules"]'}.`,
        );
      }
      settings[key] = list;
      continue;
    }
    if (tool) {
      readToolKey(tool, key, encoded, section, path);
      continue;
    }
    if (box) {
      readBoxKey(box.entry, box.part, key, encoded, section, path);
      continue;
    }
    if (section === "[tools]" && !SECTION_KEYS[section]?.includes(key)) {
      throw new ConfigError(
        `unknown tool ${key} in [tools] of ${path}. Known tools: ${SECTION_KEYS["[tools]"]?.join(", ")}. ` +
          `To define a tool, add a [tools.${key}] table.`,
      );
    }
    if (!SECTION_KEYS[section]?.includes(key)) {
      throw new ConfigError(`unknown key ${key} in ${section || "the top level"} of ${path}`);
    }
    if (key === "version") {
      if (section !== "" || encoded !== "1") throw new ConfigError(`unsupported config at ${path}`);
      config.version = 1;
      continue;
    }
    if (section === "[status]") {
      const value = /^\d+(?:\.\d+)?$/.test(encoded) ? Number(encoded) : NaN;
      const percent = key.endsWith("_percent");
      if (!(value >= 0) || (percent && value > 100)) {
        throw new ConfigError(`invalid value for ${key} in [status] of ${path}. Use a number${percent ? " from 0 to 100" : " of 0 or more"}.`);
      }
      config.status = { ...config.status, [STATUS_KEYS[key as keyof typeof STATUS_KEYS]]: value };
      continue;
    }
    if (section === "[integrations]") {
      config.integrations = { ...config.integrations, [key]: integrationValue(key, encoded, section, path) };
      continue;
    }
    if (section === "[update]" || section === "[notifications]") {
      if (encoded !== "true" && encoded !== "false") {
        throw new ConfigError(`invalid boolean for ${key} in ${section} of ${path}`);
      }
      if (section === "[update]") config.update = { watch: encoded === "true" };
      else config.notifications = { agents: encoded === "true" };
      continue;
    }

    if (section === "[tools]") {
      if (config.tools?.[key] !== undefined) throw new ConfigError(`duplicate tool ${key} in [tools] of ${path}`);
      config.tools = { ...config.tools, [key]: parsePolicy(encoded, `${key} in [tools]`, path, true) };
      continue;
    }

    const value = parseString(encoded, path);
    if (section === "[messaging]") {
      if (!isRelayUrl(value)) {
        throw new ConfigError(`invalid relay in [messaging] of ${path}. Use an https:// URL, such as "https://ferry-relay.example.ts.net:8443", or an http:// URL of a loopback host.`);
      }
      config.messaging = { relay: value };
      continue;
    }
    if (section === "[provider.hetzner]") {
      if (value.trim() === "") throw new ConfigError(`empty value for ${key} in [provider.hetzner] of ${path}`);
      const property = HETZNER_KEYS[key as keyof typeof HETZNER_KEYS];
      config.provider = { hetzner: { ...config.provider?.hetzner, [property]: value } };
      continue;
    }
    if (section === "" && key === "publisher") config.publisher = value;
    else if (section === "" && key === "snapshot_url") config.snapshotUrl = value;
    else if (section === "" && key === "default_box") config.defaultBox = value;
    else if (section === "[host]" && key === "transport") {
      if (value !== "tailscale" && value !== "ssh") {
        throw new ConfigError(`unsupported host transport in ${path}`);
      }
      config.host.transport = value;
    } else if (section === "[host]" && key === "tailscale") config.host.tailscale = value;
    else if (section === "[host]" && key === "ssh_user") config.host.sshUser = value;
    else if (section === "[host]" && key === "destination") config.host.destination = value;
    else if (harness) harness[HARNESS_KEYS[key as keyof typeof HARNESS_KEYS]] = value;
  }

  for (const [table, definition] of definitions) {
    for (const key of ["local", "install"]) {
      if (definition[key] === undefined) {
        throw new ConfigError(`missing ${key} in ${table} of ${path}. A tool table needs local and install.`);
      }
    }
    if (TOOL_AUTH_KEYS.some((key) => definition[key] !== undefined)) {
      const missing = TOOL_AUTH_KEYS.find((key) => definition[key] === undefined);
      if (missing !== undefined) {
        throw new ConfigError(`missing ${missing} in ${table} of ${path}. A login needs auth_status, auth_login, and auth_hosts.`);
      }
    }
  }

  if (hasHost && boxes.length > 0) {
    throw new ConfigError(`${path} has both [host] and [box.${boxes[0]?.name}]. Move [host] to a [box.<name>] table.`);
  }
  const names = boxes.map((entry) => entry.name);
  if (config.defaultBox !== undefined && boxes.length === 0) {
    throw new ConfigError(`default_box in ${path} needs [box.<name>] tables. A [host] config has one box only.`);
  }
  if (config.defaultBox !== undefined && !names.includes(config.defaultBox)) {
    throw new ConfigError(`default_box ${config.defaultBox} in ${path} names no box. Known boxes: ${names.join(", ")}.`);
  }
  const toolIds = [...new Set([...BUILTIN_TOOLS.map((known) => known.id), ...Object.keys(config.tools ?? {})])];
  const completeBoxes = boxes.map((entry): BoxConfig => {
    const host = completeHostConfig(entry.host);
    if (!host) {
      throw new ConfigError(
        `box ${entry.name} in ${path} is not complete. [box.${entry.name}] needs transport = "ssh" with destination, or tailscale and ssh_user.`,
      );
    }
    const unknown = Object.keys(entry.tools ?? {}).find((id) => !toolIds.includes(id));
    if (unknown !== undefined) {
      throw new ConfigError(`unknown tool ${unknown} in [box.${entry.name}.tools] of ${path}. Known tools: ${toolIds.join(", ")}.`);
    }
    const defined = Object.entries(entry.tools ?? {}).find(
      ([id, policy]) => policy === "off" && !BUILTIN_TOOLS.some((known) => known.id === id),
    );
    if (defined !== undefined) {
      throw new ConfigError(
        `invalid policy for ${defined[0]} in [box.${entry.name}.tools] of ${path}. "off" is only for a built-in tool. To remove the tool, delete its [tools.${defined[0]}] table.`,
      );
    }
    return {
      name: entry.name,
      host,
      ...(entry.gitAuth ? { gitAuth: entry.gitAuth } : {}),
      ...(entry.projects ? { projects: entry.projects } : {}),
      ...(entry.agentMemoryMax ? { agentMemoryMax: entry.agentMemoryMax } : {}),
      ...(entry.commandQueue ? { commandQueue: entry.commandQueue } : {}),
      ...(entry.mcpGateway ? { mcpGateway: true as const } : {}),
      ...(entry.mcpGatewayShared ? { mcpGatewayShared: entry.mcpGatewayShared } : {}),
      ...(entry.messaging ? { messaging: true as const } : {}),
      ...(entry.relay ? { relay: true as const } : {}),
      ...(entry.providerId ? { providerId: entry.providerId } : {}),
      ...(entry.integrations ? { integrations: entry.integrations } : {}),
      ...(entry.tools ? { tools: entry.tools } : {}),
    };
  });

  if (config.harness.length === 0) delete (config as { harness?: unknown }).harness;
  if (completeBoxes.length > 0) {
    delete (config as { host?: unknown }).host;
    return { ...config, boxes: completeBoxes } as PartialOperatorConfig;
  }
  return config as PartialOperatorConfig;
}

type BoxPart = "host" | "integrations" | "tools";

type ParsedBox = {
  name: string;
  host: { transport?: "tailscale" | "ssh"; tailscale?: string; sshUser?: string; destination?: string };
  gitAuth?: GitAuth;
  projects?: string[];
  agentMemoryMax?: string;
  commandQueue?: "watch" | "on";
  mcpGateway?: boolean;
  mcpGatewayShared?: string[];
  messaging?: boolean;
  relay?: boolean;
  providerId?: string;
  integrations?: IntegrationsConfig;
  tools?: Record<string, ToolPolicy>;
};

/** Read one key of a `[box.<name>]`, `[box.<name>.integrations]`, or `[box.<name>.tools]` table. */
function readBoxKey(entry: ParsedBox, part: BoxPart, key: string, encoded: string, section: string, path: string): void {
  if (part === "tools") {
    if (entry.tools?.[key] !== undefined) throw new ConfigError(`duplicate tool ${key} in ${section} of ${path}`);
    entry.tools = { ...entry.tools, [key]: parsePolicy(encoded, `${key} in ${section}`, path, true) };
    return;
  }
  if (part === "host" && key === "git_auth") {
    const value = tomlString(encoded);
    if (value !== "agent" && value !== "box") throw new ConfigError(`invalid git_auth in ${section} of ${path}. Use "agent" or "box".`);
    entry.gitAuth = value;
    return;
  }
  if (part === "host" && key === "projects") {
    const list = parseJson(encoded);
    if (!Array.isArray(list) || !list.every(isHomeRelative)) {
      throw new ConfigError(`invalid projects in ${section} of ${path}. Use a list of paths relative to the box home, such as ["code/app"].`);
    }
    entry.projects = list;
    return;
  }
  if (part === "host" && key === "agent_memory_max") {
    const value = tomlString(encoded);
    if (value === undefined || !isMemoryLimit(value)) {
      throw new ConfigError(
        `invalid agent_memory_max in ${section} of ${path}. Use ${MEMORY_LIMIT_RULE}.`,
      );
    }
    entry.agentMemoryMax = value;
    return;
  }
  if (part === "host" && key === "command_queue") {
    const mode = tomlString(encoded);
    if (mode !== "watch" && mode !== "on") throw new ConfigError(`invalid command_queue in ${section} of ${path}. Use "watch" or "on", or remove the key.`);
    entry.commandQueue = mode;
    return;
  }
  if (part === "host" && key === "mcp_gateway") {
    if (encoded !== "true" && encoded !== "false") throw new ConfigError(`invalid mcp_gateway in ${section} of ${path}. Use true or false.`);
    entry.mcpGateway = encoded === "true";
    return;
  }
  if (part === "host" && key === "mcp_gateway_shared") {
    const list = parseJson(encoded);
    if (!Array.isArray(list) || !list.every(isServerName)) {
      throw new ConfigError(`invalid mcp_gateway_shared in ${section} of ${path}. Use a list of stdio MCP server names, such as ["context7"].`);
    }
    entry.mcpGatewayShared = list;
    return;
  }
  if (part === "host" && (key === "messaging" || key === "relay")) {
    if (encoded !== "true" && encoded !== "false") throw new ConfigError(`invalid ${key} in ${section} of ${path}. Use true or false.`);
    entry[key] = encoded === "true";
    return;
  }
  if (part === "host" && key === "provider_id") {
    const value = tomlString(encoded);
    if (value === undefined || value === "") throw new ConfigError(`invalid provider_id in ${section} of ${path}. Use the machine id as a string.`);
    entry.providerId = value;
    return;
  }
  if (!SECTION_KEYS[part === "host" ? "[host]" : "[integrations]"]?.includes(key)) {
    throw new ConfigError(`unknown key ${key} in ${section} of ${path}`);
  }
  if (part === "integrations") {
    entry.integrations = { ...entry.integrations, [key]: integrationValue(key, encoded, section, path) };
    return;
  }
  const value = parseString(encoded, path);
  if (key === "transport") {
    if (value !== "tailscale" && value !== "ssh") throw new ConfigError(`unsupported transport in ${section} of ${path}`);
    entry.host.transport = value;
  } else if (key === "ssh_user") entry.host.sshUser = value;
  else if (key === "tailscale") entry.host.tailscale = value;
  else entry.host.destination = value;
}

/** The value of one key of `[integrations]` or `[box.<name>.integrations]`. */
function integrationValue(key: string, encoded: string, section: string, path: string): boolean | string[] {
  if (key === "sherlock_box_connections") {
    const list = parseJson(encoded);
    if (!Array.isArray(list) || !list.every((name) => typeof name === "string" && /^[A-Za-z0-9_.-]+$/.test(name) && !(name in {}))) {
      throw new ConfigError(`invalid ${key} in ${section} of ${path}. Use a list of Sherlock connection names, such as ["staging"].`);
    }
    return [...new Set(list as string[])];
  }
  if (encoded !== "true" && encoded !== "false") throw new ConfigError(`invalid boolean for ${key} in ${section} of ${path}`);
  return encoded === "true";
}

/** A path below the home: not empty, not absolute, no `~`, no `..`, and no control character. */
export function isHomeRelative(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    !value.startsWith("/") &&
    !value.startsWith("~") &&
    !value.split("/").includes("..") &&
    !/[\u0000-\u001f]/.test(value)
  );
}

/** A name in `mcp_gateway_shared`: a string that is not empty. */
export function isServerName(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** Read one key of a `[tools.<id>]` table. Each error names the table and the key. */
function readToolKey(tool: Record<string, unknown>, key: string, encoded: string, section: string, path: string): void {
  if (!(TOOL_KEYS as readonly string[]).includes(key)) {
    throw new ConfigError(`unknown key ${key} in ${section} of ${path}. Known keys: ${TOOL_KEYS.join(", ")}`);
  }
  if (key === "version") {
    tool.version = parsePolicy(encoded, `version in ${section}`, path, false);
    return;
  }
  if (key === "path" || key === "depends" || key === "auth_hosts") {
    const list = parseJson(encoded);
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string" || item === "")) {
      const example = key === "auth_hosts" ? '["northflank.com"]' : '[".local/bin"]';
      throw new ConfigError(`invalid value for ${key} in ${section} of ${path}. Use a list of strings, such as ${example}.`);
    }
    tool[key] = list;
    return;
  }
  const value = tomlString(encoded);
  if (!value) throw new ConfigError(`invalid value for ${key} in ${section} of ${path}. Use a string.`);
  // A `{...}` after `$` is a shell expansion, not a placeholder.
  const allowed = key === "install" || key === "update" ? ["{version}"] : [];
  for (const [token] of value.matchAll(/(?<!\$)\{[^{}]*\}/g)) {
    if (!allowed.includes(token)) {
      throw new ConfigError(
        `unknown placeholder ${token} in ${key} of ${section} of ${path}. {version} in install and update is the only placeholder.`,
      );
    }
  }
  tool[key] = value;
}

/** `off` is valid only where the key can name a built-in tool: `[tools]` and `[box.<name>.tools]`. */
function parsePolicy(encoded: string, label: string, path: string, allowOff: boolean): ToolPolicy {
  const policy = /^"[^"]*"$/.test(encoded) ? parseString(encoded, path) : "";
  if (policy === "off") {
    if (allowOff) return policy;
    throw new ConfigError(`invalid policy for ${label} of ${path}. "off" is only for a built-in tool. To remove the tool, delete its table.`);
  }
  if (policy !== "operator" && policy !== "latest" && !EXACT_VERSION.test(policy)) {
    throw new ConfigError(
      `invalid policy for ${label} of ${path}. Use "operator", "latest", ${allowOff ? '"off", ' : ""}or an exact version such as 1.4.2.`,
    );
  }
  return policy;
}

export function writeConfig(config: OperatorConfig | BoxesOperatorConfig, home = homedir()): void {
  const path = configPath(home);
  const temporaryPath = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    temporaryPath,
    [
      `version = ${config.version}`,
      `publisher = ${JSON.stringify(config.publisher)}`,
      `snapshot_url = ${JSON.stringify(config.snapshotUrl)}`,
      ...("boxes" in config && config.defaultBox !== undefined ? [`default_box = ${JSON.stringify(config.defaultBox)}`] : []),
      "",
      ...("host" in config ? ["[host]", ...hostLines(config.host), ""] : []),
      ...(config.harness ?? []).flatMap((entry) => [
        "[[harness]]",
        ...Object.entries(HARNESS_KEYS).flatMap(([key, property]) => {
          const value = (entry as Record<string, unknown>)[property];
          return typeof value === "string" ? [`${key} = ${JSON.stringify(value)}`] : [];
        }),
        "",
      ]),
      ...(config.update?.watch !== undefined
        ? ["[update]", `watch = ${config.update.watch}`, ""]
        : []),
      ...statusLines(config.status),
      ...integrationLines(config.integrations, "integrations"),
      ...toolLines(config.tools ?? {}),
      ...Object.entries(config.settings ?? {}).flatMap(([id, { keys, paths }]) => [
        `[settings.${id}]`,
        ...(keys ? [`keys = ${JSON.stringify(keys)}`] : []),
        ...(paths ? [`paths = ${JSON.stringify(paths)}`] : []),
        "",
      ]),
      ...hetznerLines(config.provider?.hetzner),
      ...(config.notifications?.agents !== undefined ? ["[notifications]", `agents = ${config.notifications.agents}`, ""] : []),
      ...(config.messaging?.relay !== undefined ? ["[messaging]", `relay = ${JSON.stringify(config.messaging.relay)}`, ""] : []),
      ...("boxes" in config ? config.boxes.flatMap(boxLines) : []),
    ].join("\n"),
    { mode: 0o600 },
  );
  renameSync(temporaryPath, path);
}

function statusLines(config: StatusLimitsConfig | undefined): string[] {
  const lines = Object.entries(STATUS_KEYS).flatMap(([key, property]) =>
    config?.[property] === undefined ? [] : [`${key} = ${config[property]}`],
  );
  return lines.length === 0 ? [] : ["[status]", ...lines, ""];
}

function hetznerLines(config: HetznerConfig | undefined): string[] {
  const lines = Object.entries(HETZNER_KEYS).flatMap(([key, property]) =>
    config?.[property] === undefined ? [] : [`${key} = ${JSON.stringify(config[property])}`],
  );
  return lines.length === 0 ? [] : ["[provider.hetzner]", ...lines, ""];
}

function integrationLines(config: IntegrationsConfig | undefined, table: string): string[] {
  const lines = Object.entries(config ?? {}).flatMap(([key, value]) => value === undefined ? [] : [`${key} = ${JSON.stringify(value)}`]);
  return lines.length === 0 ? [] : [`[${table}]`, ...lines, ""];
}

function hostLines(host: OperatorHostConfig): string[] {
  return host.transport === "ssh"
    ? ['transport = "ssh"', `destination = ${JSON.stringify(host.destination)}`]
    : [`tailscale = ${JSON.stringify(host.tailscale)}`, `ssh_user = ${JSON.stringify(host.sshUser)}`];
}

/** One `[box.<name>]` table, then its overrides. An override table without keys is not written. */
function boxLines(box: BoxConfig): string[] {
  const tools = Object.entries(box.tools ?? {});
  return [
    `[box.${box.name}]`,
    ...hostLines(box.host),
    ...(box.gitAuth !== undefined ? [`git_auth = ${JSON.stringify(box.gitAuth)}`] : []),
    ...(box.projects !== undefined ? [`projects = ${JSON.stringify(box.projects)}`] : []),
    ...(box.agentMemoryMax !== undefined ? [`agent_memory_max = ${JSON.stringify(box.agentMemoryMax)}`] : []),
    ...(box.commandQueue !== undefined ? [`command_queue = ${JSON.stringify(box.commandQueue)}`] : []),
    ...(box.mcpGateway ? ["mcp_gateway = true"] : []),
    ...(box.mcpGatewayShared !== undefined ? [`mcp_gateway_shared = ${JSON.stringify(box.mcpGatewayShared)}`] : []),
    ...(box.messaging ? ["messaging = true"] : []),
    ...(box.relay ? ["relay = true"] : []),
    ...(box.providerId !== undefined ? [`provider_id = ${JSON.stringify(box.providerId)}`] : []),
    "",
    ...integrationLines(box.integrations, `box.${box.name}.integrations`),
    ...(tools.length > 0
      ? [`[box.${box.name}.tools]`, ...tools.map(([id, policy]) => `${id} = ${JSON.stringify(policy)}`), ""]
      : []),
  ];
}

/** The `[tools]` policies first, then one `[tools.<id>]` table for each defined tool. */
function toolLines(tools: ToolsConfig): string[] {
  const entries = Object.entries(tools);
  const policies = entries.filter(([, entry]) => typeof entry === "string");
  const definitions = entries.flatMap(([id, entry]) => (typeof entry === "string" ? [] : [[id, entry] as const]));
  return [
    ...(policies.length > 0
      ? ["[tools]", ...policies.map(([id, policy]) => `${id} = ${JSON.stringify(policy)}`), ""]
      : []),
    ...definitions.flatMap(([id, definition]) => [
      `[tools.${id}]`,
      ...TOOL_KEYS.flatMap((key) => (definition[key] === undefined ? [] : [`${key} = ${JSON.stringify(definition[key])}`])),
      "",
    ]),
  ];
}

/** The config with these box tables and this `default_box`. The rest of the config stays. The config must be complete. */
export function withBoxes(
  config: PartialOperatorConfig | null,
  boxes: readonly BoxConfig[],
  defaultBox: string | undefined,
): BoxesOperatorConfig {
  if (config?.version !== 1 || config.publisher === undefined || config.snapshotUrl === undefined) {
    throw new ConfigMissingError("Ferry config is not complete. Run ferry init.");
  }
  const { host: _host, boxes: _boxes, defaultBox: _defaultBox, ...rest } = config;
  return {
    ...rest,
    version: 1,
    publisher: config.publisher,
    snapshotUrl: config.snapshotUrl,
    ...(defaultBox !== undefined ? { defaultBox } : {}),
    boxes,
  };
}

/**
 * Set one integration key and keep the rest of the config. The config must be
 * complete. With `box`, the key goes into `[box.<box>.integrations]` of a
 * config with box tables. Else it goes into `[integrations]`.
 */
export function setIntegration(id: IntegrationId, enabled: boolean, home = homedir(), box?: string): void {
  const config = readConfig(home);
  if (box !== undefined && config?.boxes) {
    const boxes = config.boxes.map((entry) =>
      entry.name === box ? { ...entry, integrations: { ...entry.integrations, [id]: enabled } } : entry,
    );
    writeConfig(withBoxes(config, boxes, config.defaultBox), home);
    return;
  }
  const host = completeHostConfig(config?.host);
  const target = config?.boxes ? { boxes: config.boxes } : host ? { host } : null;
  if (config?.version !== 1 || config.publisher === undefined || config.snapshotUrl === undefined || target === null) {
    throw new ConfigMissingError(`Ferry config at ${configPath(home)} is not complete. Run ferry init.`);
  }
  const { host: _host, boxes: _boxes, ...rest } = config;
  writeConfig(
    {
      ...rest,
      version: 1,
      publisher: config.publisher,
      snapshotUrl: config.snapshotUrl,
      ...target,
      integrations: { ...config.integrations, [id]: enabled },
    },
    home,
  );
}

/** Set `relay` of `[messaging]` and keep the rest of the config. The config must be complete. */
export function setMessagingRelay(relay: string, home = homedir()): void {
  const config = readConfig(home);
  const host = completeHostConfig(config?.host);
  const target = config?.boxes ? { boxes: config.boxes, ...(config.defaultBox !== undefined ? { defaultBox: config.defaultBox } : {}) } : host ? { host } : null;
  if (config?.version !== 1 || config.publisher === undefined || config.snapshotUrl === undefined || target === null) {
    throw new ConfigMissingError(`Ferry config at ${configPath(home)} is not complete. Run ferry init.`);
  }
  const { host: _host, boxes: _boxes, defaultBox: _defaultBox, ...rest } = config;
  writeConfig({ ...rest, version: 1, publisher: config.publisher, snapshotUrl: config.snapshotUrl, ...target, messaging: { ...config.messaging, relay } }, home);
}

/**
 * Set the box key `messaging` or `relay` of `[box.<box>]` to true, or remove
 * it. The config must have box tables. Returns true when the key changed.
 */
export function setBoxMessagingKey(box: string, key: "messaging" | "relay", on: boolean, home = homedir()): boolean {
  const config = readConfig(home);
  if (!config?.boxes) {
    throw new ConfigError(`The config has one [host] box, and ${key} needs a [box.<name>] table. Add a box with ferry box add <name> first.`);
  }
  const current = config.boxes.find((entry) => entry.name === box);
  if (!current) throw new ConfigError(`The config has no box ${box}.`);
  if ((current[key] === true) === on) return false;
  const { [key]: _key, ...rest } = current;
  const boxes = config.boxes.map((entry) => (entry === current ? { ...rest, ...(on ? { [key]: true as const } : {}) } : entry));
  writeConfig(withBoxes(config, boxes, config.defaultBox), home);
  return true;
}

export function resolveLinkOptions(host: OperatorHostConfig): LinkOptions;
export function resolveLinkOptions(
  host: PartialOperatorConfig["host"],
): LinkOptions | null;
export function resolveLinkOptions(
  host: PartialOperatorConfig["host"],
): LinkOptions | null {
  const complete = completeHostConfig(host);
  if (!complete) return null;
  if (complete.transport === "ssh") return { destination: complete.destination };
  return { host: complete.tailscale, user: complete.sshUser };
}

export function completeHostConfig(
  host: PartialOperatorConfig["host"],
): OperatorHostConfig | null {
  if (host?.transport === "ssh") {
    return nonempty(host.destination)
      ? { transport: "ssh", destination: host.destination.trim() }
      : null;
  }
  if (!nonempty(host?.tailscale) || !nonempty(host.sshUser)) return null;
  return { tailscale: host.tailscale.trim(), sshUser: host.sshUser.trim() };
}

function parseString(encoded: string, path: string): string {
  const value = tomlString(encoded);
  if (value !== undefined) return value;
  throw new ConfigError(`invalid string in ${path}`);
}

/**
 * A basic string in double quotes, or a literal string in single quotes. A
 * literal string keeps backslashes and double quotes, which suits shell commands.
 */
function tomlString(encoded: string): string | undefined {
  if (/^'[^'\n]*'$/.test(encoded)) return encoded.slice(1, -1);
  const value = parseJson(encoded);
  return typeof value === "string" ? value : undefined;
}

function parseJson(encoded: string): unknown {
  try {
    return JSON.parse(encoded);
  } catch {
    return undefined;
  }
}

function nonempty(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}
