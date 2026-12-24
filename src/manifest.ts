/**
 * Manifest decides what leaves the operator machine.
 *
 * Callers hand it a source home and the harness registry and get back a seed
 * (skill bodies, extra root files, and the instruction files) or a refusal
 * that names every clash and every forbidden hit. Callers pass harnesses, never
 * a path set: the union rule and the deny set live here, out of reach of any
 * registry entry.
 */

import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { GATEWAY_URL_PREFIX } from "./mcp-gateway/url.ts";
import { ownsSkills, type HarnessDescriptor } from "./registry/types.ts";

/** The shared instruction file, relative to the source home. */
const INSTRUCTION_FILE = "AGENTS.md";
/** The store copy of the shared instruction file, relative to the source home. */
const STORE_INSTRUCTIONS = ".ferry/store/AGENTS.md";

/**
 * The path of an instruction file in the store checkout. `~/AGENTS.md` stays
 * at the top, where the links of earlier Ferry versions point. Each other
 * file is below `instructions/`, at its path relative to the home.
 */
export function instructionStorePath(file: string): string {
  return file === INSTRUCTION_FILE ? INSTRUCTION_FILE : `instructions/${file}`;
}
/** The skills of the local store checkout, relative to the source home. */
const STORE_SKILLS = ".ferry/store/skills";
/** The extra roots of the local store checkout, relative to the source home. */
const STORE_ROOTS = ".ferry/store/roots";

type DenyVerdict = "refuse" | "skip";

/** Why ferry set something aside. The code is stable; the reason is for people. */
type Note = { readonly code: string; readonly reason: string };

type DenyRule = Note & { readonly verdict: DenyVerdict };

export type DenyRuleDescription = {
  readonly code: string;
  readonly description: string;
  readonly behavior: DenyVerdict;
};

/**
 * The version of the deny rules and of the session scan. Raise it with each
 * change to a deny rule, a name list, a token pattern, the secret-field rule,
 * or the session scan. `ferry scan` prints it, and Ferry refuses the check of
 * a box whose number is lower than this one, because older rules can pass a
 * file that this machine refuses.
 */
export const DENY_RULES_VERSION = 12;

const DENY_RULES = {
  dotenv: { code: "dotenv", reason: "environment file", verdict: "refuse" },
  credentials: { code: "credentials", reason: "vendor auth or credential file", verdict: "refuse" },
  "private-key": { code: "private-key", reason: "private key", verdict: "refuse" },
  token: { code: "token", reason: "host token, daemon key, or MCP token", verdict: "refuse" },
  "symlink-escape": {
    code: "symlink-escape",
    reason: "symlink that leaves the skill directory",
    verdict: "refuse",
  },
  "github-token": { code: "github-token", reason: "GitHub token in file content", verdict: "refuse" },
  "anthropic-key": {
    code: "anthropic-key",
    reason: "Anthropic API key in file content",
    verdict: "refuse",
  },
  "openai-key": { code: "openai-key", reason: "OpenAI API key in file content", verdict: "refuse" },
  "slack-token": { code: "slack-token", reason: "Slack token in file content", verdict: "refuse" },
  "aws-access-key": {
    code: "aws-access-key",
    reason: "AWS access key ID in file content",
    verdict: "refuse",
  },
  "ferry-credential": {
    code: "ferry-credential",
    reason: "Ferry messaging device credential in file content",
    verdict: "refuse",
  },
  "settings-credential": {
    code: "settings-credential",
    reason: "request headers in a carried settings key",
    verdict: "refuse",
  },
  "mcp-credential": {
    code: "mcp-credential",
    reason: "remote MCP server declaration with headers, environment values, arguments, or a credential",
    verdict: "refuse",
  },
  "mcp-argument": {
    code: "mcp-argument",
    reason: "stdio MCP server command or argument with a token, a secret, or a URL credential",
    verdict: "refuse",
  },
  "mcp-name": {
    code: "mcp-name",
    reason: "MCP server name with characters other than letters, digits, dot, underscore, and hyphen",
    verdict: "refuse",
  },
  "secret-field": {
    code: "secret-field",
    reason: "password or secret key with a value in a JSON, YAML, or TOML file",
    verdict: "refuse",
  },
  executable: {
    code: "executable",
    reason: "executable binary (ELF, Mach-O, or PE)",
    verdict: "refuse",
  },
  "hook-path": {
    code: "hook-path",
    reason: "hook entry that refers to a home path outside the managed set",
    verdict: "skip",
  },
  "settings-path": {
    code: "settings-path",
    reason: "added settings key that refers to a home path outside the managed set",
    verdict: "skip",
  },
  history: { code: "history", reason: "session history", verdict: "skip" },
  database: { code: "database", reason: "sqlite or other database file", verdict: "skip" },
  cache: { code: "cache", reason: "cache or build output", verdict: "skip" },
  settings: {
    code: "settings",
    reason: "whole harness settings file; only listed keys are carried",
    verdict: "skip",
  },
  "mcp-local": {
    code: "mcp-local",
    reason: "MCP server that is neither a remote HTTPS server nor a stdio command",
    verdict: "skip",
  },
  "mcp-path": {
    code: "mcp-path",
    reason: "stdio MCP server whose command or arguments refer to a path in the operator home",
    verdict: "skip",
  },
  "mcp-script": {
    code: "mcp-script",
    reason: "stdio MCP server that runs an inline shell or interpreter script, which Ferry cannot check",
    verdict: "skip",
  },
  "mcp-app-bundle": {
    code: "mcp-app-bundle",
    reason: "stdio MCP server whose command or arguments refer to a path in a macOS app bundle",
    verdict: "skip",
  },
} as const satisfies Record<string, DenyRule>;

/** Return Manifest's deny rules without scanning or writing the source home. */
export function denyRules(): readonly DenyRuleDescription[] {
  return Object.values(DENY_RULES).map((rule) => ({
    code: rule.code,
    description: rule.reason,
    behavior: rule.verdict,
  }));
}

/** Notes for entries no deny rule covers. */
const NOTES = {
  "not-a-directory": { code: "not-a-directory", reason: "not a skill directory" },
  "broken-link": { code: "broken-link", reason: "broken symlink" },
  "not-a-file": { code: "not-a-file", reason: "not a regular file" },
  "outside-link": {
    code: "outside-link",
    reason: "link that does not lead into ~/.ferry/store. Put the file or directory itself there, or remove it from paths in the config",
  },
  "ferry-backup": { code: "ferry-backup", reason: "Ferry backup directory" },
  "invalid-settings": { code: "invalid-settings", reason: "settings file that is not a JSON object" },
  "too-large": { code: "too-large", reason: "too large for Ferry to check" },
  changed: { code: "changed", reason: "file changed during the check" },
  unreadable: { code: "unreadable", reason: "Ferry cannot read the file" },
  "token-name": { code: "token-name", reason: "file or directory name with a token" },
} as const satisfies Record<string, Note>;

/** The bytes of one read of `readLimited`. */
const READ_CHUNK = 1024 * 1024;
const FERRY_BACKUP_NAME = /\.ferry-backup-\d{8}T\d{6}Z$/;
/**
 * Codex writes its bundled skills to this entry of its skill root and rewrites
 * them when it updates. Each machine gets its own copy from Codex, so Ferry
 * does not read, carry, or link this entry in any skill root.
 */
export const CODEX_SYSTEM_SKILLS = ".system";
const CREDENTIAL_NAMES = new Set([
  "credentials.json",
  ".credentials.json",
  "auth.json",
  ".auth.json",
  ".netrc",
  // The Paseo Hub login.
  "hub-credentials.json",
]);
const TOKEN_NAMES = new Set([
  "token.json",
  ".token",
  "daemon.key",
  "tailscaled.state",
  ".tailscaled.state",
  // The Paseo relay key pair.
  "daemon-keypair.json",
]);
const PRIVATE_KEY_NAMES = new Set(["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]);
const PRIVATE_KEY_EXTS = [".pem", ".key", ".p12", ".pfx"];
const HISTORY_NAMES = new Set(["history.jsonl", "history.json"]);
const DATABASE_EXTS = [".sqlite", ".sqlite3", ".db"];
const CACHE_DIRS = new Set([".git", "node_modules", ".cache", "__pycache__"]);
const SETTINGS_NAMES = new Set(["settings.json", "settings.local.json", "mcp.json", ".mcp.json"]);
const PRIVATE_KEY_HEADER = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
// A bare prefix in prose is not a token. Each pattern needs a token-length tail.
// Group 1 is the body after the prefix. A letter or a digit before the prefix
// makes it a part of a longer word. An underscore does not, so `MY_<token>` is
// a token. A word boundary is not the test, because `_` is a word character.
const TOKEN_PATTERNS = [
  [/(?<![A-Za-z0-9])gh[opsu]_([A-Za-z0-9]{30,})/g, DENY_RULES["github-token"]],
  [/(?<![A-Za-z0-9])github_pat_([A-Za-z0-9_]{40,})/g, DENY_RULES["github-token"]],
  [/(?<![A-Za-z0-9])sk-ant-([A-Za-z0-9_-]{20,})/g, DENY_RULES["anthropic-key"]],
  [/(?<![A-Za-z0-9])sk-proj-([A-Za-z0-9_-]{20,})/g, DENY_RULES["openai-key"]],
  [/(?<![A-Za-z0-9])xox[bp]-([A-Za-z0-9-]{20,})/g, DENY_RULES["slack-token"]],
  [/(?<![A-Za-z0-9])AKIA([0-9A-Z]{16})(?![A-Za-z0-9])/g, DENY_RULES["aws-access-key"]],
  // The device credential of Ferry messaging: `fmr_` and 32 random bytes in base64url.
  [/(?<![A-Za-z0-9])fmr_([A-Za-z0-9_-]{43,})/g, DENY_RULES["ferry-credential"]],
] as const satisfies readonly (readonly [RegExp, DenyRule])[];
/** The source of each token pattern without its guards for the text before and after the token. */
const TOKEN_SOURCES = TOKEN_PATTERNS.map(([pattern]) => pattern.source.replace("(?<![A-Za-z0-9])", "").replace("(?![A-Za-z0-9])", ""));
/**
 * A documentation placeholder, not a token: a body that is one character
 * (`x`, `X`, or `0`) repeated, or a body of only `x`/`X` with the `-`/`_`
 * separators of the vendor format, such as `xxxx-xxxx`. Other repeated
 * characters, such as `aaaa`, still count as a token.
 */
const PLACEHOLDER_BODY = /^(?:([xX0])\1*|[xX]+(?:[-_]+[xX]+)*)$/;
/**
 * Config keys that hold a password or secret. Ferry compares each key in lower
 * case with `-` and `_` removed, so `clientSecret` and `client-secret` match too.
 * A key matches when it is one of `SECRET_KEYS`, or when it contains one of
 * `SECRET_WORDS`, such as `secretKeyB64` or `OPENAI_API_KEY`. Only a string
 * value counts, so a number such as `maxTokens: 4096` in a parsed file passes.
 */
const SECRET_KEYS = new Set(["passwd"]);
const SECRET_WORDS = ["secret", "privatekey", "apikey", "password", "token"];
/** A key that a secret-field reason prints. */
const PRINTED_KEY = /^[\w.-]{1,64}$/;
const CONFIG_EXTS = { ".json": "json", ".yaml": "yaml", ".yml": "yaml", ".toml": "toml" } as const;
/**
 * A `key: value` or `key = value` line, for a config file that does not parse.
 * Group 1 is the key, group 2 the value. The match does not see a key in a
 * flow mapping such as `{ password: value }`, or a value on the next line.
 */
export const CONFIG_LINE = /^\s*(?:-\s+)?["']?([\w-]+)["']?\s*[:=]\s*(.*)$/;
/** Mach-O magic numbers, thin and universal, as the first four bytes of the file. */
const MACHO_MAGICS = new Set(["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "cafebabf"]);
/** A carried MCP server name reaches remote shell commands, so it may hold only these characters. */
const MCP_SERVER_NAME = /^[A-Za-z0-9._-]+$/;
/** Declaration keys that send headers or start a process. A remote server carries none of them. */
const MCP_CREDENTIAL_KEYS = [
  "headers",
  "headersHelper",
  "http_headers",
  "env_http_headers",
  "http_headers_helper",
  "bearer_token_env_var",
  "env",
  "env_vars",
  "args",
];
/** The keys that hold request headers in an added settings key. */
const HEADER_KEYS = ["headers", "http_headers", "env_http_headers"];
const SECRET_PARAMETER = /token|secret|credential|password|api.?key/i;
/** Words in a hook command that name a file under the home: `~/x`, `$HOME/x`, `${HOME}/x`. */
const HOME_REFERENCE = /^(?:~|\$HOME|\$\{HOME\})\/(.*)$/;
/** Shell quotes, operators, and `=` separate the words of a hook command. */
const COMMAND_SEPARATORS = /[\s"'`;|&()<>=]+/;
/** The home as a shell variable, `$HOME` or `${HOME}`, at any place in an argument. */
const HOME_VARIABLE = /\$\{?HOME\b/;
/**
 * A path in a macOS app bundle, `<name>.app/Contents/`, at any place in a
 * text. macOS does not compare the case of a path. It is a source, because
 * the box compares its own MCP entries with it in jq.
 */
export const APP_BUNDLE_PATH = "[^/]\\.app/Contents/";
/**
 * Whitespace and shell operators separate the words inside one MCP argument.
 * `&` and `=` stay, because they join the parameters of a URL and the parts of
 * a `key=value` word.
 */
const ARGUMENT_SEPARATORS = /[\s;|()<>]+/;
/** The text between a scheme and the authority of a URL. Each one in a text starts a URL, also inside another URL. */
const URL_START = "://";
/** The last character of a scheme. */
const SCHEME_END = /[a-z0-9+.-]/i;
/** The end of an HTTP scheme, also as `git+https`. A user without a password there is often a token. */
const HTTP_SCHEME_END = /https?$/i;
/** The first character after the authority of a URL. */
const AUTHORITY_END = /[/?#]/g;
/** A `key=value` parameter in the query or the fragment of a URL. A `?` also starts one, for a URL inside a value. */
const URL_PARAMETER = /[?&#]([^=&#?]+)=([^&#?]*)/g;
/** Shells and interpreters run a script argument that Ferry cannot check. */
export const SCRIPT_RUNNERS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "env", "node", "deno", "bun",
  "python", "python3", "perl", "ruby", "php", "lua", "pwsh", "powershell", "cmd", "osascript",
]);
/** A `+`, or a run of percent escapes in a URL, such as `%73` or `%C3%A9`. */
const URL_ESCAPES = /\+|(?:%[0-9a-f]{2})+/gi;
/** The rounds of decoding that Ferry reads. A word that still changes after them counts as a credential. */
const URL_DECODE_ROUNDS = 8;
/** A `data:` URL as a word or as the value of an option. An interpreter runs its text as a script. */
const DATA_URL = /(?:^|=)data:/i;

/** Option names of a shell or an interpreter. `short` holds the letters after one `-`, `long` the names after `--`. */
type OptionNames = { readonly short: string; readonly long: readonly string[] };

/**
 * The documented options of a shell or an interpreter that `startsInlineScript`
 * knows. `script` options take a script as text. `value` options take the next
 * word, or the rest of their word, as a value. `flag` options take nothing.
 * After an `end` option, the words belong to a module. The value of a `module`
 * option is a module name. `inline` names a subcommand that takes a script as
 * text. `pass` names a subcommand with its own options before the script file.
 */
type RunnerOptions = {
  readonly script: OptionNames;
  readonly value: OptionNames;
  readonly flag: OptionNames;
  readonly end?: string;
  readonly module?: string;
  readonly inline?: readonly string[];
  readonly pass?: readonly string[];
};

/** Read option names from a list. A name of one letter is a short option. */
function optionNames(list: string): OptionNames {
  const names = list.split(" ");
  return { short: names.filter((name) => name.length === 1).join(""), long: names.filter((name) => name.length > 1) };
}

function runnerOptions(
  script: string,
  value: string,
  flag: string,
  more: Pick<RunnerOptions, "end" | "module" | "inline" | "pass"> = {},
): RunnerOptions {
  return { script: optionNames(script), value: optionNames(value), flag: optionNames(flag), ...more };
}

const SHELL_OPTIONS = runnerOptions(
  "c command",
  "o O rcfile init-file",
  "a b d e f h i k l m n p q r s t u v x B C D E H P T V X login noprofile norc posix restricted verbose",
);
const NODE_OPTIONS = runnerOptions(
  "e p eval print",
  "r C require import loader experimental-loader conditions input-type env-file env-file-if-exists title inspect-port watch-path",
  "c i v h check interactive enable-source-maps experimental-strip-types experimental-transform-types expose-gc inspect no-deprecation no-warnings preserve-symlinks trace-deprecation trace-warnings watch",
);
const PACKAGE_RUNNER_OPTIONS = runnerOptions(
  "c call shell-mode",
  "p w package workspace cache userconfig registry prefix",
  "y q yes no quiet no-install",
  { pass: ["exec", "x", "dlx"] },
);
/**
 * The shells and interpreters that `runsInlineScript` knows, with their
 * options. It has each name of `SCRIPT_RUNNERS` except `cmd`, `pwsh`, and
 * `powershell`, which have their own option syntax.
 */
const RUNNER_OPTIONS: ReadonlyMap<string, RunnerOptions> = new Map([
  ...["sh", "bash", "zsh", "dash", "ash", "ksh", "csh", "tcsh"].map((name) => [name, SHELL_OPTIONS] as const),
  [
    "fish",
    runnerOptions(
      "c C command init-command",
      "d o f debug debug-output features profile profile-startup",
      "i l n N p P v h interactive login no-config no-execute private",
    ),
  ],
  ["env", runnerOptions("S split-string", "u C a unset chdir argv0", "i 0 v ignore-environment null debug")],
  ...["node", "nodejs", "tsx", "ts-node"].map((name) => [name, NODE_OPTIONS] as const),
  [
    "deno",
    runnerOptions(
      "eval",
      "c L config import-map lock cert location seed ext log-level",
      "A q r R W N E S I h V allow-all allow-net allow-read allow-write allow-env allow-run allow-sys allow-ffi allow-import quiet no-check no-lock no-prompt no-config no-remote no-npm cached-only",
      { inline: ["eval"], pass: ["run", "serve", "repl", "task"] },
    ),
  ],
  [
    "bun",
    runnerOptions(
      "e p eval print",
      "r c d l preload require import config cwd env-file define loader conditions port tsconfig-override",
      "b i h v bun watch hot smol silent no-install prefer-offline if-present",
      { inline: ["exec"], pass: ["run", "x"] },
    ),
  ],
  ...["python", "pypy"].map(
    (name) => [name, runnerOptions("c", "W X check-hash-based-pycs", "b B d E h i I O P q R s S u v V x", { end: "m" })] as const,
  ),
  ["perl", runnerOptions("e E", "I", "a c n p s S t T u U v w W X h", { module: "mM" })],
  [
    "ruby",
    runnerOptions("e", "r I C E encoding external-encoding internal-encoding", "a c d h l n p s S v w y yjit jit verbose debug"),
  ],
  [
    "php",
    runnerOptions(
      "r B R E run process-begin process-code process-end",
      "c d f F z S t php-ini define file process-file zend-extension server docroot",
      "a n e h H i l m q s v w C no-php-ini interactive",
    ),
  ],
  ["lua", runnerOptions("e", "l", "i v E W")],
  ["osascript", runnerOptions("e", "l s", "i")],
  ...["npx", "npm", "pnpm"].map((name) => [name, PACKAGE_RUNNER_OPTIONS] as const),
]);
/** The value of a Perl `-M` or `-m` option that is only a module name, such as `strict` or `POSIX=floor`. Other text runs as code. */
const PERL_MODULE = /^-?[\w:]+(?:=[\w:,]*)?$/;
/** A `cmd` option that takes a command as text: `/c`, `/k`, or `/r`, also with the command joined to it. */
const CMD_SCRIPT_OPTION = /^\/[ckr][^/]*$/i;
/** The PowerShell option for a script file, `-File`, and its short forms. */
const POWERSHELL_FILE_OPTION = /^f(?:i(?:le?)?)?$/;
/** PowerShell options that take the next word as a value. */
const POWERSHELL_VALUE_OPTION = /^(?:ex(?:ecutionpolicy)?|ep|w(?:indowstyle)?|wd|workingdirectory)$/;
/** PowerShell options that take a command as text. PowerShell also accepts their first letters, such as `-c` and `-enc`. */
const POWERSHELL_COMMAND_OPTIONS = ["command", "commandwithargs", "encodedcommand", "ec", "cwa"];
/** PowerShell options that take no value and run nothing. */
const POWERSHELL_FLAG_OPTION = /^(?:nop(?:rofile)?|nol(?:ogo)?|noni(?:nteractive)?|l(?:ogin)?|mta|sta)$/;

/**
 * A file whose path relative to its skill directory is `path`. `executable` is
 * the owner execute bit, the only mode bit git records.
 */
export type SeedFile = { readonly path: string; readonly bytes: Uint8Array; readonly executable: boolean };

export type SeedSkill = { readonly name: string; readonly files: readonly SeedFile[] };

/** One instruction file of a harness. `path` is relative to the home, such as `.claude/CLAUDE.md`. */
export type Instructions = { readonly path: string; readonly bytes: Uint8Array };

/**
 * One extra root, such as `.claude/agents`. `path` is relative to the home. A
 * root that is a single file, such as `.claude/keybindings.json`, has one file
 * with an empty path.
 */
export type SeedRoot = { readonly path: string; readonly files: readonly SeedFile[] };

/** The path of a file of an extra root, relative to the home. */
export function rootFilePath(root: SeedRoot, file: SeedFile): string {
  return posix.join(root.path, file.path);
}

/** True when the extra root is a single file. */
export function isFileRoot(root: SeedRoot): boolean {
  return root.files[0]?.path === "";
}

/** The carried keys of one harness settings file, as JSON. `harness` is the harness id. */
export type SeedSettings = { readonly harness: string; readonly bytes: Uint8Array };

/** One remote MCP server. Ferry carries nothing else from a declaration. */
export type RemoteMcpServer = { readonly name: string; readonly type: "http" | "sse"; readonly url: string };

/**
 * One stdio MCP server. `env` holds the names of its environment keys, never
 * their values. The box sets the values.
 */
export type StdioMcpServer = {
  readonly name: string;
  readonly type: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly string[];
};

export type McpServer = RemoteMcpServer | StdioMcpServer;

/**
 * The carried MCP servers one harness declares. `harness` is the harness id.
 * `appBundle` has the names of the stdio servers that Ferry skips because they
 * run from a macOS app bundle. Sync removes such an entry of an earlier sync
 * from the box.
 */
export type SeedMcp = { readonly harness: string; readonly servers: readonly McpServer[]; readonly appBundle?: readonly string[] };

/**
 * A stdio server that Ferry does not carry. `app-bundle`: it refers to a path
 * in a macOS app bundle, which a box does not have. `home-path`: it refers to a path
 * in the operator home. `inline-script`: it runs an inline shell or
 * interpreter script, which Ferry cannot check. `unknown-options`: it runs a
 * shell or an interpreter with options that Ferry cannot classify, so Ferry
 * cannot tell if it runs an inline script.
 */
export type NonPortableMcp = { readonly name: string; readonly reason: "app-bundle" | "home-path" | ScriptReason };

/** Why `scriptReason` skips a stdio server. */
type ScriptReason = "inline-script" | "unknown-options";

/**
 * Why Ferry does not carry a stdio server, and what the operator can change to
 * get it carried. `fix` is `null` when the operator can change nothing. The
 * `Skipped MCP server` line of a sync, the `not-portable` item of the brief
 * status, and the block of the full status all use these texts.
 */
export const MCP_SKIPS: Readonly<Record<NonPortableMcp["reason"], { readonly cause: string; readonly fix: string | null }>> = {
  "app-bundle": { cause: "runs from a macOS app bundle, which the box does not have", fix: null },
  "home-path": { cause: "refers to a path in your home", fix: "Use a command on the PATH or a path outside the home" },
  "inline-script": {
    cause: "runs an inline shell or interpreter script, which Ferry cannot check",
    fix: "Put the script in a file that Ferry carries, or run the server through a tool on the PATH",
  },
  "unknown-options": {
    cause: "runs a shell or interpreter with options that Ferry cannot classify",
    fix: "Remove the options that come before the script file, or run the server through a tool on the PATH",
  },
};

/** The reason of the `Skipped MCP server` line of a sync. */
function skipReason(name: string, reason: NonPortableMcp["reason"]): string {
  const { cause, fix } = MCP_SKIPS[reason];
  return `MCP server ${name} ${cause}${fix === null ? "" : `. ${fix}`}`;
}

/** The carried MCP servers of one harness, and its stdio servers that Ferry does not carry. */
export type McpSource = SeedMcp & { readonly nonPortable: readonly NonPortableMcp[] };

/** Something ferry found and did not import. Init prints these. */
export type Leftover = Note & { readonly path: string };

export type Seed = {
  readonly ok: true;
  readonly skills: readonly SeedSkill[];
  /** The instruction files that exist in the home, each one time. */
  readonly instructions: readonly Instructions[];
  /** The extra roots of the harnesses that exist in the home, empty ones too. */
  readonly roots: readonly SeedRoot[];
  /** The carried settings keys of each harness whose settings file exists. */
  readonly settings: readonly SeedSettings[];
  /** The carried MCP servers of each harness that declares at least one. */
  readonly mcp: readonly SeedMcp[];
  /** Content hash of the whole seed. Changes when any skill or byte changes. */
  readonly identity: string;
  readonly leftovers: readonly Leftover[];
  /** Skills that one harness root has as a newer real directory. Empty unless the caller asks. */
  readonly storeUpdates: readonly StoreUpdate[];
};

/**
 * One skill whose store copy the seed replaces with the real directory at
 * `path`. Only Sync asks for these, because only Sync checks that the store
 * copy has no unpublished changes before it publishes.
 */
export type StoreUpdate = { readonly name: string; readonly path: string };

/** One skill name found with different bytes in more than one harness. */
export type Clash = { readonly name: string; readonly paths: readonly string[] };

export type ForbiddenHit = Note & { readonly path: string };

export type Refusal = {
  readonly ok: false;
  readonly clashes: readonly Clash[];
  readonly forbidden: readonly ForbiddenHit[];
};

/**
 * Read the seed for `home`.
 *
 * Only the skill roots, extra roots, and instruction files of `harnesses` are
 * read. Project skill directories sit outside those roots, so they
 * are never seen.
 *
 * With `storeUpdates`, a skill is not a clash when exactly one directory is a
 * real directory in a harness root and every other root reaches the store copy
 * in `.ferry/store/skills`. The seed then carries the real directory and names
 * it in `storeUpdates`.
 */
export function readSeed(
  home: string,
  harnesses: readonly HarnessDescriptor[],
  options: { readonly storeUpdates?: boolean } = {},
): Seed | Refusal {
  const clashes: Clash[] = [];
  const storeUpdates: StoreUpdate[] = [];
  const forbidden: ForbiddenHit[] = [];
  const leftovers: Leftover[] = [];
  const occurrences = collectOccurrences(home, harnesses, leftovers);
  const skills: SeedSkill[] = [];

  for (const [name, found] of [...occurrences].sort(([a], [b]) => compare(a, b))) {
    // The same inode reached through two harnesses is one directory. Read it once.
    const distinct = new Map<string, Occurrence>();
    for (const occurrence of found) {
      if (!distinct.has(occurrence.inode)) distinct.set(occurrence.inode, occurrence);
    }

    const variants = new Map<string, SeedFile[]>();
    const byInode = new Map<string, SeedFile[]>();
    for (const occurrence of distinct.values()) {
      const scan = scanSkill(occurrence.path);
      forbidden.push(...scan.forbidden);
      leftovers.push(...scan.leftovers);
      byInode.set(occurrence.inode, scan.files);
      const key = contentKey(scan.files);
      if (!variants.has(key)) variants.set(key, scan.files);
    }

    if (variants.size > 1) {
      const update = options.storeUpdates ? storeUpdateSource(home, name, found) : null;
      if (!update) {
        clashes.push({ name, paths: found.map((o) => o.path).sort(compare) });
        continue;
      }
      storeUpdates.push({ name, path: update.path });
      skills.push({ name, files: byInode.get(update.inode) ?? [] });
      continue;
    }
    skills.push({ name, files: [...variants.values()][0] ?? [] });
  }

  const roots: SeedRoot[] = [];
  for (const path of harnesses.flatMap((harness) => harness.extraRoots ?? [])) {
    const root = join(home, path);
    let stat;
    try {
      stat = statSync(root);
    } catch {
      continue;
    }
    const added = harnesses.some((harness) => harness.added?.roots.includes(path));
    // Adopt cannot replace such a link, so refuse it before the publish.
    if (added && lstatSync(root).isSymbolicLink() && realPath(root) !== realPath(join(home, STORE_ROOTS, path))) {
      forbidden.push(note(root, NOTES["outside-link"]));
      continue;
    }
    if (added && stat.isFile()) {
      const bytes = readFileSync(root);
      const hits = carriedContentHits(root, bytes);
      forbidden.push(...hits);
      if (hits.length === 0) roots.push({ path, files: [{ path: "", bytes, executable: (stat.mode & 0o100) !== 0 }] });
      continue;
    }
    if (!stat.isDirectory()) {
      leftovers.push(note(root, NOTES["not-a-directory"]));
      continue;
    }
    const scan = scanSkill(root);
    forbidden.push(...scan.forbidden);
    leftovers.push(...scan.leftovers);
    roots.push({ path, files: scan.files });
  }

  const settings: SeedSettings[] = [];
  for (const harness of harnesses) {
    if (!harness.settings) continue;
    const carried = readSettings(home, harness.settings, harness.added?.keys ?? [], harnesses, forbidden, leftovers);
    if (carried) settings.push({ harness: harness.id, bytes: carried });
  }

  const mcp: SeedMcp[] = [];
  for (const harness of harnesses) {
    if (!harness.mcp) continue;
    const { servers, nonPortable } = readMcp(home, harness.mcp, forbidden, leftovers);
    const appBundle = nonPortable.filter((server) => server.reason === "app-bundle").map((server) => server.name);
    if (appBundle.length > 0) mcp.push({ harness: harness.id, servers, appBundle });
    else if (servers.length > 0) mcp.push({ harness: harness.id, servers });
  }

  const instructions = readInstructions(home, harnesses, leftovers);
  for (const file of instructions) forbidden.push(...contentHits(join(home, file.path), file.bytes));

  if (clashes.length > 0 || forbidden.length > 0) {
    return { ok: false, clashes, forbidden };
  }
  return {
    ok: true,
    skills,
    instructions,
    roots,
    settings,
    mcp,
    identity: identify(skills, instructions, roots, settings, mcp, harnesses),
    leftovers,
    storeUpdates,
  };
}

/** `link` is true when the root entry itself is a symlink. */
type Occurrence = { readonly path: string; readonly inode: string; readonly link: boolean };

/**
 * The one real directory that may replace the store copy of `name`, or `null`.
 * Every occurrence must be that directory or reach the store copy. A link to the
 * real directory is not allowed, because that root does not link into the store.
 */
function storeUpdateSource(home: string, name: string, found: readonly Occurrence[]): Occurrence | null {
  let stat;
  try {
    stat = statSync(join(home, STORE_SKILLS, name));
  } catch {
    return null;
  }
  const storeInode = `${stat.dev}:${stat.ino}`;
  const local = found.filter((occurrence) => occurrence.inode !== storeInode);
  const source = local[0];
  if (!source || local.some((occurrence) => occurrence.link || occurrence.inode !== source.inode)) {
    return null;
  }
  return source;
}

function collectOccurrences(
  home: string,
  harnesses: readonly HarnessDescriptor[],
  leftovers: Leftover[],
): Map<string, Occurrence[]> {
  const occurrences = new Map<string, Occurrence[]>();

  for (const harness of harnesses) {
    if (!harness.skillRoot) continue;
    const root = join(home, harness.skillRoot);
    let entries: Dirent[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries.sort(byName)) {
      if (entry.name === CODEX_SYSTEM_SKILLS) continue;
      const path = join(root, entry.name);
      let stat;
      try {
        stat = statSync(path);
      } catch {
        leftovers.push(note(path, NOTES["broken-link"]));
        continue;
      }
      if (!stat.isDirectory()) {
        leftovers.push(note(path, NOTES["not-a-directory"]));
        continue;
      }
      if (FERRY_BACKUP_NAME.test(entry.name)) {
        leftovers.push(note(path, NOTES["ferry-backup"]));
        continue;
      }
      const rule = denyRuleFor(entry.name, true);
      if (rule) {
        leftovers.push(note(path, rule));
        continue;
      }
      const found = occurrences.get(entry.name) ?? [];
      found.push({ path, inode: `${stat.dev}:${stat.ino}`, link: entry.isSymbolicLink() });
      occurrences.set(entry.name, found);
    }
  }
  return occurrences;
}

type Scan = { files: SeedFile[]; leftovers: Leftover[]; forbidden: ForbiddenHit[] };

/**
 * The carried files of one skill directory, and the hits of the deny rules in
 * it. The hit paths are absolute. With `maxBytes`, a larger file is not read
 * and is a leftover, and so is a file that grows past it during the read.
 *
 * `maxBytes` is for a scan whose result leaves the machine. Such a scan also
 * refuses an entry with a token in its name before it opens the entry, and
 * an entry that it cannot read, so that no error of the system names a file.
 */
export function scanSkill(skillDir: string, maxBytes?: number): Scan {
  const scan: Scan = { files: [], leftovers: [], forbidden: [] };
  walk(skillDir, skillDir, realpathSync(skillDir), new Set(), scan, maxBytes);
  scan.files.sort((a, b) => compare(a.path, b.path));
  return scan;
}

/**
 * The bytes of the file `path`, or null when it has more than `maxBytes`
 * bytes. The read stops there, so a file that grows cannot fill the memory.
 */
export function readLimited(path: string, maxBytes: number): Buffer | null {
  const file = openSync(path, "r");
  try {
    const chunks: Buffer[] = [];
    for (let length = 0; ; ) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK, maxBytes - length + 1));
      const read = readSync(file, chunk, 0, chunk.length, null);
      if (read === 0) return Buffer.concat(chunks);
      length += read;
      if (length > maxBytes) return null;
      chunks.push(chunk.subarray(0, read));
    }
  } finally {
    closeSync(file);
  }
}

function walk(root: string, dir: string, rootReal: string, seen: Set<string>, scan: Scan, maxBytes?: number): void {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort(byName)) {
    const path = join(dir, entry.name);
    if (maxBytes === undefined) {
      visit(root, entry, path, rootReal, seen, scan, maxBytes);
      continue;
    }
    // The name comes first: Ferry does not open an entry with a token in its name, so no error can print the name.
    if (holdsToken(entry.name)) {
      scan.forbidden.push(note(path, NOTES["token-name"]));
      continue;
    }
    try {
      visit(root, entry, path, rootReal, seen, scan, maxBytes);
    } catch {
      scan.forbidden.push(note(path, NOTES.unreadable));
    }
  }
}

/** Apply the rules to one entry of a skill directory. */
function visit(root: string, entry: Dirent, path: string, rootReal: string, seen: Set<string>, scan: Scan, maxBytes?: number): void {
  if (entry.isSymbolicLink()) {
    let target: string;
    try {
      target = realpathSync(path);
    } catch {
      scan.leftovers.push(note(path, NOTES["broken-link"]));
      return;
    }
    if (target !== rootReal && !target.startsWith(rootReal + sep)) {
      scan.forbidden.push(note(path, DENY_RULES["symlink-escape"]));
      return;
    }
  }

  const stat = statSync(path);
  const rule = denyRuleFor(entry.name, stat.isDirectory());
  if (rule) {
    if (rule.verdict === "refuse") scan.forbidden.push(note(path, rule));
    else scan.leftovers.push(note(path, rule));
    return;
  }

  if (stat.isDirectory()) {
    const real = realpathSync(path);
    if (seen.has(real)) return;
    seen.add(real);
    walk(root, path, rootReal, seen, scan, maxBytes);
    return;
  }
  if (!stat.isFile()) {
    scan.leftovers.push(note(path, NOTES["not-a-file"]));
    return;
  }

  if (maxBytes !== undefined && stat.size > maxBytes) {
    scan.leftovers.push(note(path, NOTES["too-large"]));
    return;
  }
  const bytes = maxBytes === undefined ? readFileSync(path) : readLimited(path, maxBytes);
  if (bytes === null) {
    scan.leftovers.push(note(path, NOTES.changed));
    return;
  }
  // A key renamed to notes.md is still a key. Read the header, not the name.
  if (PRIVATE_KEY_HEADER.test(bytes.subarray(0, 4096).toString("latin1"))) {
    scan.forbidden.push(note(path, DENY_RULES["private-key"]));
    return;
  }
  const hits = contentHits(path, bytes);
  if (hits.length > 0) {
    scan.forbidden.push(...hits);
    return;
  }
  scan.files.push({ path: relative(root, path), bytes, executable: (stat.mode & 0o100) !== 0 });
}

/** The forbidden hits of one file in a managed root, found from its bytes. */
function contentHits(path: string, bytes: Uint8Array): ForbiddenHit[] {
  if (isExecutable(bytes)) return [note(path, DENY_RULES.executable)];
  return [...tokenHits(path, bytes), ...secretFieldHits(path, bytes)];
}

/**
 * True when `bytes` start with an ELF, Mach-O, or PE header. A script with a
 * shebang is text and passes. `cafebabe` also starts a Java class file. A
 * universal Mach-O has its architecture count after the magic, and a class
 * file has its version there, which is 45 or more. Ferry refuses only the
 * universal Mach-O. A PE file needs the `PE\0\0` signature at the offset in
 * its MS-DOS header, so a text file that starts with `MZ` passes.
 */
function isExecutable(bytes: Uint8Array): boolean {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 8) return false;
  const magic = buffer.subarray(0, 4).toString("hex");
  if (magic === "7f454c46") return true;
  if (MACHO_MAGICS.has(magic)) return !magic.startsWith("cafeba") || buffer.readUInt32BE(4) < 45;
  if (buffer.subarray(0, 2).toString("latin1") !== "MZ" || buffer.length < 0x40) return false;
  const offset = buffer.readUInt32LE(0x3c);
  return buffer.subarray(offset, offset + 4).toString("latin1") === "PE\0\0";
}

/**
 * Name each secret key with a value in a JSON, YAML, or TOML file. The hit
 * names the key, never the value. An empty value and a placeholder value pass.
 * A file that does not parse is matched line by line with `CONFIG_LINE`.
 */
function secretFieldHits(path: string, bytes: Uint8Array): ForbiddenHit[] {
  const ext = Object.keys(CONFIG_EXTS).find((candidate) => path.toLowerCase().endsWith(candidate));
  if (!ext) return [];
  const text = Buffer.from(bytes).toString("utf8");
  const format = CONFIG_EXTS[ext as keyof typeof CONFIG_EXTS];
  let keys: string[];
  try {
    const parsed: unknown =
      format === "json" ? JSON.parse(text) : format === "yaml" ? Bun.YAML.parse(text) : Bun.TOML.parse(text);
    keys = secretKeys(parsed);
  } catch {
    keys = secretLineKeys(text);
  }
  return secretKeyHits(path, keys);
}

/** The secret keys with a value in the `key: value` or `key = value` lines of `text`. */
function secretLineKeys(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const match = line.match(CONFIG_LINE);
    if (!match || !isSecretKey(match[1]!)) return [];
    const value = match[2]!.trim().replace(/,$/, "").replace(/^(["'])(.*)\1$/, "$2");
    return isSecretValue(value) ? [match[1]!] : [];
  });
}

/**
 * A hit names its key only when the key matches `PRINTED_KEY` and has no
 * token in it. A key of a JSON object is free text and can hold a value.
 */
export function secretKeyHits(path: string, keys: readonly string[]): ForbiddenHit[] {
  const names = keys.map((key) => (PRINTED_KEY.test(key) && !holdsToken(key) ? `key ${key}` : "a key"));
  return [...new Set(names)].map((name) => ({
    path,
    code: DENY_RULES["secret-field"].code,
    reason: `${name} holds a password or secret`,
  }));
}

/** Every secret key under `value`, at any depth, whose value is a secret string. */
function secretKeys(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    !Array.isArray(value) && isSecretKey(key) && typeof child === "string" && isSecretValue(child)
      ? [key]
      : secretKeys(child),
  );
}

export function isSecretKey(key: string): boolean {
  const normal = key.toLowerCase().replace(/[-_]/g, "");
  return SECRET_KEYS.has(normal) || SECRET_WORDS.some((word) => normal.includes(word));
}

/** A non-empty string that is not a placeholder by the token placeholder rule. */
export function isSecretValue(value: string): boolean {
  return value !== "" && !PLACEHOLDER_BODY.test(value);
}

/**
 * The token patterns without a guard for the text before and after the token,
 * for a name, a key, or a line that Ferry prints or that leaves a box.
 */
const PRINTED_TOKEN_PATTERNS = TOKEN_SOURCES.map((source) => new RegExp(source, "g"));

/** True when a token pattern matches in `text`. Ferry does not print such a name, key, or id. */
export function holdsToken(text: string): boolean {
  return redactTokens(text) !== text;
}

/** The text that `redactTokens` puts in the place of a token. */
export const TOKEN_MARK = "[token]";

/** `text` with `TOKEN_MARK` in the place of each match of a token pattern. A placeholder stays. */
export function redactTokens(text: string): string {
  return PRINTED_TOKEN_PATTERNS.reduce(
    (redacted, pattern) => redacted.replace(pattern, (match, body: string) => (PLACEHOLDER_BODY.test(body) ? match : TOKEN_MARK)),
    text,
  );
}

/** The token patterns as one POSIX extended regular expression, for `grep -E` on a box. It has no guard. */
export const TOKEN_ERE = TOKEN_SOURCES.join("|");

/** A settings key name that Ferry can print, else null. A key is free text and can hold a token. */
export function printableKey(key: string): string | null {
  return PRINTED_KEY.test(key) && !holdsToken(key) ? key : null;
}

/** Name each token kind found in `bytes`. The hit never holds the token itself. */
export function tokenHits(path: string, bytes: Uint8Array): ForbiddenHit[] {
  const text = Buffer.from(bytes).toString("latin1");
  const hits = new Map<string, ForbiddenHit>();
  for (const [pattern, rule] of TOKEN_PATTERNS) {
    if (hits.has(rule.code)) continue;
    for (const match of text.matchAll(pattern)) {
      if (PLACEHOLDER_BODY.test(match[1]!)) continue;
      hits.set(rule.code, note(path, rule));
      break;
    }
  }
  return [...hits.values()];
}

/**
 * The refusal of a file outside a managed root, such as a local-only project
 * file, from its name alone. Only rules that refuse apply. With `allowEnv`,
 * an environment file passes this check and `carriedContentHits` checks it.
 */
export function carriedNameHit(
  path: string,
  options: { readonly allowEnv?: boolean } = {},
): ForbiddenHit | null {
  const rule = denyRuleFor(posix.basename(path), false);
  if (!rule || rule.verdict !== "refuse") return null;
  if (options.allowEnv && rule === DENY_RULES.dotenv) return null;
  return note(path, rule);
}

/**
 * The refusals of a file outside a managed root, from its bytes: a private key
 * header, then the rules of `contentHits`. An environment file also gets the
 * secret-field rule, line by line.
 */
export function carriedContentHits(path: string, bytes: Uint8Array): ForbiddenHit[] {
  if (PRIVATE_KEY_HEADER.test(Buffer.from(bytes.subarray(0, 4096)).toString("latin1"))) {
    return [note(path, DENY_RULES["private-key"])];
  }
  const hits = contentHits(path, bytes);
  if (hits.length > 0 || denyRuleFor(posix.basename(path), false) !== DENY_RULES.dotenv) return hits;
  return secretKeyHits(path, secretLineKeys(Buffer.from(bytes).toString("utf8")));
}

/**
 * Report the first segment of a relative path that a deny rule covers.
 *
 * The registry loader calls this so a harness entry cannot name a path the
 * deny set already refuses. The rules stay here; nothing can widen them.
 */
export function deniedSegment(
  path: string,
  leaf: "directory" | "file",
): (Note & { readonly segment: string }) | null {
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    const isDirectory = leaf === "directory" || index < segments.length - 1;
    const rule = denyRuleFor(segment, isDirectory);
    if (rule) return { segment, code: rule.code, reason: rule.reason };
  }
  return null;
}

function denyRuleFor(entryName: string, isDirectory: boolean): DenyRule | null {
  // A case-folding filesystem opens Credentials.json under either spelling.
  const name = entryName.toLowerCase();
  if (isDirectory) return CACHE_DIRS.has(name) ? DENY_RULES.cache : null;
  if (name === ".env" || name.startsWith(".env.")) return DENY_RULES.dotenv;
  if (CREDENTIAL_NAMES.has(name)) return DENY_RULES.credentials;
  if (TOKEN_NAMES.has(name)) return DENY_RULES.token;
  if (PRIVATE_KEY_NAMES.has(name)) return DENY_RULES["private-key"];
  if (PRIVATE_KEY_EXTS.some((ext) => name.endsWith(ext))) return DENY_RULES["private-key"];
  if (name === ".ds_store") return DENY_RULES.cache;
  if (DATABASE_EXTS.some((ext) => name.endsWith(ext))) return DENY_RULES.database;
  if (HISTORY_NAMES.has(name)) return DENY_RULES.history;
  if (SETTINGS_NAMES.has(name)) return DENY_RULES.settings;
  return null;
}

/**
 * Read only the listed keys from a JSON or TOML settings file. The file itself never
 * leaves the machine. `null` means the file is missing or refused. A hook entry
 * that refers to an unmanaged home path is left out and noted in `leftovers`,
 * and so is a key of `added`, the keys that the config added.
 */
function readSettings(
  home: string,
  settings: NonNullable<HarnessDescriptor["settings"]>,
  added: readonly string[],
  harnesses: readonly HarnessDescriptor[],
  forbidden: ForbiddenHit[],
  leftovers: Leftover[],
): Uint8Array | null {
  const path = join(home, settings.file);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = settings.format === "toml" ? Bun.TOML.parse(text) : JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    forbidden.push(note(path, NOTES["invalid-settings"]));
    return null;
  }

  const carried: Record<string, unknown> = {};
  for (const key of settings.keys) {
    if (Object.hasOwn(parsed, key)) carried[key] = (parsed as Record<string, unknown>)[key];
  }
  if (Object.hasOwn(carried, "hooks")) {
    carried.hooks = withoutUnmanagedHooks(path, carried.hooks, home, harnesses, leftovers);
  }
  // Ferry does not know the shape of an added key, so each text in it gets the secret and path rules.
  const secrets: ForbiddenHit[] = [];
  for (const key of added) {
    if (!Object.hasOwn(carried, key)) continue;
    const entry = { [key]: carried[key] };
    const texts = textsOf(entry);
    secrets.push(...secretKeyHits(path, secretKeys(entry)));
    if (texts.some(hasUrlCredential)) secrets.push({ ...note(path, DENY_RULES["secret-field"]), reason: `key ${key} holds a URL with a credential` });
    if (HEADER_KEYS.some((name) => hasKey(entry, name))) secrets.push(note(path, DENY_RULES["settings-credential"]));
    const words = [...new Set(texts.flatMap((text) => unmanagedWords(text, home, harnesses)))];
    if (words.length === 0) continue;
    delete carried[key];
    leftovers.push({
      path,
      code: DENY_RULES["settings-path"].code,
      reason: `key ${key} refers to ${redactTokens(words.join(", "))}, outside the managed set`,
    });
  }
  if (secrets.length > 0) {
    forbidden.push(...secrets);
    return null;
  }
  const bytes = Buffer.from(`${JSON.stringify(carried, null, 2)}\n`);
  // A marketplace or hook can send request headers, and a header can hold a credential.
  if (hasKey(carried, "headers")) {
    forbidden.push(note(path, DENY_RULES["settings-credential"]));
    return null;
  }
  const hits = [...tokenHits(path, bytes), ...hookPathHits(path, carried.hooks, home, harnesses)];
  if (hits.length > 0) {
    forbidden.push(...hits);
    return null;
  }
  return bytes;
}

/**
 * Read the MCP servers of each harness without the rest of the seed, for a
 * status check. A refused server is left out. `forbidden` gets the refusals,
 * which stop a sync.
 */
export function readMcpSources(home: string, harnesses: readonly HarnessDescriptor[], forbidden: ForbiddenHit[] = []): McpSource[] {
  const sources: McpSource[] = [];
  for (const harness of harnesses) {
    if (!harness.mcp) continue;
    const { servers, nonPortable } = readMcp(home, harness.mcp, forbidden, []);
    if (servers.length > 0 || nonPortable.length > 0) sources.push({ harness: harness.id, servers, nonPortable });
  }
  return sources;
}

/**
 * Read the remote and stdio MCP servers from the declared key of an MCP file.
 * The file never leaves the machine. A remote server keeps only its name,
 * type, and URL. A stdio server keeps its command, its arguments, and the
 * names of its environment keys, never their values. Another server, and a
 * stdio server that refers to a path in a macOS app bundle or in the home, or
 * runs an inline script, is noted in `leftovers`. A remote server with headers, environment values,
 * arguments, or a credential, and a stdio server with a token, a secret, or a
 * URL credential in its command or arguments, refuse the seed. An entry whose
 * URL starts with `GATEWAY_URL_PREFIX` points at the MCP gateway of a box, and
 * Ferry skips it. Ferry also skips the entry `ferry-messaging` of agent messaging.
 */
function readMcp(
  home: string,
  mcp: NonNullable<HarnessDescriptor["mcp"]>,
  forbidden: ForbiddenHit[],
  leftovers: Leftover[],
): { servers: McpServer[]; nonPortable: NonPortableMcp[] } {
  const servers: McpServer[] = [];
  const nonPortable: NonPortableMcp[] = [];
  const path = join(home, mcp.file);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { servers, nonPortable };
  }
  let parsed: unknown;
  try {
    parsed = mcp.format === "toml" ? Bun.TOML.parse(text) : JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!isRecord(parsed)) {
    forbidden.push(note(path, NOTES["invalid-settings"]));
    return { servers, nonPortable };
  }

  const declared = parsed[mcp.key];
  const entries = isRecord(declared) ? Object.entries(declared) : [];
  for (const [name, declaration] of entries.sort(([a], [b]) => compare(a, b))) {
    // An entry of the MCP gateway on a box. Sync writes it from a carried server, and it has the client key of the box.
    if (isRecord(declaration) && typeof declaration.url === "string" && declaration.url.startsWith(GATEWAY_URL_PREFIX)) continue;
    // The MCP entry of agent messaging (`MESSAGING_MCP_SERVER`). Sync writes it on a box with `messaging = true`, with the Ferry path of the box.
    if (name === "ferry-messaging") continue;
    const remote = isRecord(declaration) ? remoteServer(declaration) : null;
    const stdio = isRecord(declaration) && !remote ? stdioServer(declaration) : null;
    if (!remote && !stdio) {
      leftovers.push({
        path,
        code: DENY_RULES["mcp-local"].code,
        reason: `MCP server ${name} is neither a remote HTTPS server nor a stdio command`,
      });
      continue;
    }
    if (!MCP_SERVER_NAME.test(name)) {
      forbidden.push({
        path,
        code: DENY_RULES["mcp-name"].code,
        reason: "an MCP server name has characters other than letters, digits, dot, underscore, and hyphen",
      });
      continue;
    }
    if (stdio) {
      const words = [stdio.command, ...stdio.args];
      const parts = argumentParts(words);
      const rules = argumentRules(path, words, parts);
      if (rules.length > 0) {
        forbidden.push({
          path,
          code: DENY_RULES["mcp-argument"].code,
          reason: `MCP server ${name} has a command or argument that matches the ${rules.join(", ")} rule`,
        });
        continue;
      }
      // Before the home rule: a bundle in `~/Applications` is a bundle, and the operator has nothing to change.
      if (words.some((word) => new RegExp(APP_BUNDLE_PATH, "i").test(word))) {
        nonPortable.push({ name, reason: "app-bundle" });
        leftovers.push({
          path,
          code: DENY_RULES["mcp-app-bundle"].code,
          reason: skipReason(name, "app-bundle"),
        });
        continue;
      }
      if (refersToHome(words, home)) {
        nonPortable.push({ name, reason: "home-path" });
        leftovers.push({
          path,
          code: DENY_RULES["mcp-path"].code,
          reason: skipReason(name, "home-path"),
        });
        continue;
      }
      const script = scriptReason(words, parts);
      if (script) {
        nonPortable.push({ name, reason: script });
        leftovers.push({
          path,
          code: DENY_RULES["mcp-script"].code,
          reason: skipReason(name, script),
        });
        continue;
      }
      servers.push({ name, ...stdio });
      continue;
    }
    const url = new URL(remote!.url);
    const credential =
      MCP_CREDENTIAL_KEYS.some((key) => hasKey(declaration, key)) ||
      url.username !== "" ||
      url.password !== "" ||
      [...url.searchParams.keys()].some((key) => SECRET_PARAMETER.test(key)) ||
      tokenHits(path, Buffer.from(JSON.stringify(declaration))).length > 0;
    if (credential) {
      forbidden.push({
        path,
        code: DENY_RULES["mcp-credential"].code,
        reason: `MCP server ${name} has headers, environment values, arguments, or a credential`,
      });
      continue;
    }
    servers.push({ name, ...remote! });
  }
  return { servers, nonPortable };
}

/**
 * The command, arguments, and environment key names of a stdio declaration,
 * else `null`. Codex lists forwarded keys in `env_vars`; they count as keys too.
 */
function stdioServer(declaration: Record<string, unknown>): Omit<StdioMcpServer, "name"> | null {
  const { type, url, command, args = [], env = {}, env_vars: envVars = [] } = declaration;
  if ((type !== undefined && type !== "stdio") || url !== undefined) return null;
  if (typeof command !== "string" || command === "") return null;
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === "string")) return null;
  if (!isRecord(env) || !Array.isArray(envVars) || !envVars.every((key): key is string => typeof key === "string")) return null;
  const keys = [...new Set([...Object.keys(env), ...envVars])].sort(compare);
  return { type: "stdio", command, args, env: keys };
}

/**
 * The words inside each argument of a stdio command, without shell quotes. An
 * argument can hold more words, such as the script of `sh -c`.
 */
function argumentParts(words: readonly string[]): string[] {
  return words.flatMap((word) => {
    const parts = word.replace(/["'`]/g, "").split(ARGUMENT_SEPARATORS).filter((part) => part !== "");
    return parts.length > 0 ? parts : [word];
  });
}

/**
 * The names of the secret rules that the words of a stdio command match: a
 * token pattern, `url-credential` for a URL with a user, a password, or a
 * secret parameter, or a secret key with a value as `--key=value`,
 * `key=value`, or `--key value`. `parts` are the words inside the arguments.
 * The names never hold the value.
 */
function argumentRules(path: string, words: readonly string[], parts: readonly string[]): string[] {
  const rules = new Set(tokenHits(path, Buffer.from(words.join("\n"))).map((hit) => hit.code));
  // An argument as it is can hold a password with a separator, as in `scheme://user:pa;ss@host`.
  if ([...words, ...parts].some(hasUrlCredential)) rules.add("url-credential");
  parts.forEach((word, index) => {
    const pair = word.match(/^-{0,2}([\w-]+)=(.*)$/);
    const flag = word.match(/^--?([\w-]+)$/);
    const next = parts[index + 1];
    if (
      (pair && isSecretKey(pair[1]!) && isSecretValue(pair[2]!)) ||
      (flag && isSecretKey(flag[1]!) && next !== undefined && !next.startsWith("-") && isSecretValue(next))
    ) {
      rules.add(DENY_RULES["secret-field"].code);
    }
  });
  return [...rules];
}

/** The start and the end of a part of a text. The end is the offset after the last character. */
type Span = readonly [number, number];

/**
 * A word after some rounds of decoding. `start[i]` and `end[i]` give the span
 * in the word that character `i` comes from. Without them, the text is the
 * word itself.
 */
type UrlReading = { readonly text: string; readonly start?: Int32Array; readonly end?: Int32Array };

/**
 * The reading after one more round of decoding, else `null` when the round
 * changes nothing. A round decodes `+` to a space and each valid percent
 * escape, so `pa%73sword` reads as `password`, and `pa%2573sword` does after
 * two rounds. A malformed escape such as `%zz` stays as text, and the escapes
 * around it still decode, so it cannot hide a key.
 */
function decodedReading(reading: UrlReading): UrlReading | null {
  const { text } = reading;
  let start: Int32Array | undefined;
  let end: Int32Array | undefined;
  const pieces: string[] = [];
  let length = 0;
  let from = 0;
  const keep = (to: number): void => {
    for (let at = from; at < to; at++, length++) {
      start![length] = reading.start ? reading.start[at]! : at;
      end![length] = reading.end ? reading.end[at]! : at + 1;
    }
    pieces.push(text.slice(from, to));
  };
  for (const match of text.matchAll(URL_ESCAPES)) {
    const run = match[0];
    start ??= new Int32Array(text.length);
    end ??= new Int32Array(text.length);
    keep(match.index);
    from = match.index + run.length;
    const decoded = run === "+" ? " " : Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8");
    // A run of ASCII escapes gives one character for each escape. Else each character stands for the whole run.
    const exact = decoded.length * 3 === run.length;
    for (let index = 0; index < decoded.length; index++, length++) {
      const first = exact ? match.index + 3 * index : match.index;
      const last = exact ? first + 2 : from - 1;
      start[length] = reading.start ? reading.start[first]! : first;
      end[length] = reading.end ? reading.end[last]! : last + 1;
    }
    pieces.push(decoded);
  }
  if (start === undefined || end === undefined) return null;
  keep(text.length);
  return { text: pieces.join(""), start: start.subarray(0, length), end: end.subarray(0, length) };
}

/**
 * The spans of a word that hold a credential of a URL in one reading. Each
 * `://` after a scheme starts a URL, also in the path, the query, or the
 * fragment of another URL, so a URL inside a URL gets the same rules:
 *
 * - The user and the password before the host, when the password is a secret.
 * - The user without a password in an HTTP URL, because it can be a token, as
 *   in `https://<token>@host`. In another scheme it is a login name, as in
 *   `ssh://git@host` or `postgresql://alice@host`.
 * - The value of a secret key in the query or the fragment, at any place after
 *   the first `://`.
 *
 * A placeholder value is not a secret.
 */
function readingCredentialSpans(reading: UrlReading): Span[] {
  const { text } = reading;
  const span = (from: number, to: number): Span => [reading.start ? reading.start[from]! : from, reading.end ? reading.end[to - 1]! : to];
  const spans: Span[] = [];
  const first = text.indexOf(URL_START);
  for (let at = first; at >= 0; at = text.indexOf(URL_START, at + URL_START.length)) {
    if (at === 0 || !SCHEME_END.test(text[at - 1]!)) continue;
    const from = at + URL_START.length;
    AUTHORITY_END.lastIndex = from;
    const authority = text.slice(from, AUTHORITY_END.exec(text)?.index ?? text.length);
    const login = authority.slice(0, Math.max(authority.lastIndexOf("@"), 0));
    const colon = login.indexOf(":");
    const user = colon < 0 ? login : login.slice(0, colon);
    const password = colon < 0 ? "" : login.slice(colon + 1);
    const secret = password === "" ? isSecretValue(user) && HTTP_SCHEME_END.test(text.slice(Math.max(at - 5, 0), at)) : isSecretValue(password);
    if (secret) spans.push(span(from, from + login.length));
  }
  if (first < 0) return spans;
  for (const match of text.slice(first).matchAll(URL_PARAMETER)) {
    const [, key = "", value = ""] = match;
    const from = first + match.index + match[0].length - value.length;
    if ((isSecretKey(key) || SECRET_PARAMETER.test(key)) && isSecretValue(value)) spans.push(span(from, from + value.length));
  }
  return spans;
}

/**
 * The spans of `text` that hold a credential of a URL, by the rules of
 * `readingCredentialSpans`. `hasUrlCredential` and `redactUrlCredentials` both
 * use this scan, so they agree on each text.
 *
 * Ferry reads each word between whitespace as it is, and again after each
 * round of decoding, because a URL consumer decodes the percent escapes. So it
 * finds `https%3A%2F%2Fuser%3Apass%40host` in a query value. A word that still
 * changes after `URL_DECODE_ROUNDS` rounds counts as a credential as a whole.
 *
 * The scan has no limit for the length of a line and does not skip a part of
 * it. Its time is in proportion to the length of the text.
 */
function urlCredentialSpans(text: string): Span[] {
  const spans: Span[] = [];
  if (!text.includes(URL_START) && !text.includes("%")) return spans;
  for (const match of text.matchAll(/\S+/g)) {
    const word = match[0];
    // Only a percent escape can give `://` in a later reading.
    if (!word.includes(URL_START) && !word.includes("%")) continue;
    let reading: UrlReading | null = { text: word };
    for (let round = 0; reading !== null; round++) {
      if (round > URL_DECODE_ROUNDS) {
        spans.push([match.index, match.index + word.length]);
        break;
      }
      for (const [from, to] of readingCredentialSpans(reading)) spans.push([match.index + from, match.index + to]);
      reading = decodedReading(reading);
    }
  }
  return spans;
}

/** True when a text holds a URL with a credential, by the rules of `urlCredentialSpans`. */
export function hasUrlCredential(text: string): boolean {
  return urlCredentialSpans(text).length > 0;
}

/** The text that `redactUrlCredentials` puts in the place of a credential in a URL. */
export const CREDENTIAL_MARK = "[credential]";

/**
 * `text` with `CREDENTIAL_MARK` in the place of each span of
 * `urlCredentialSpans`: the user and the password before the host, and the
 * value of a secret parameter, also for a URL inside a URL. A login name
 * stays, as in `ssh://git@host` and `git@host:path`. Ferry applies this to a
 * text before it leaves its machine, such as the origin URL of a project.
 */
export function redactUrlCredentials(text: string): string {
  const pieces: string[] = [];
  let at = 0;
  for (const [from, to] of urlCredentialSpans(text).sort((a, b) => a[0] - b[0])) {
    // A span that starts in the span before it is a part of the same mark.
    if (from >= at) pieces.push(text.slice(at, from), CREDENTIAL_MARK);
    at = Math.max(at, to);
  }
  return pieces.length === 0 ? text : pieces.join("") + text.slice(at);
}

/** True when a word of a stdio command is `~`, `$HOME`, `${HOME}`, or the operator home, or a path in it. */
function refersToHome(words: readonly string[], home: string): boolean {
  return words.some(
    (word) =>
      HOME_VARIABLE.test(word) ||
      word
        .split(COMMAND_SEPARATORS)
        .some((part) => part === home || part.startsWith(`${home}/`) || part === "~" || part.startsWith("~/")),
  );
}

/**
 * Why Ferry skips a stdio command, else `null`. Each list has the words of the
 * command: the arguments as they are, and the words inside them.
 *
 * `inline-script`: a word names a shell or an interpreter, and the words after
 * it give it a script as text, such as `sh -c`, `node --eval=...`, `python
 * -c...`, `deno eval`, `npx -c`, `pwsh -Command`, or `cmd /c`. The name can be
 * the command or a later word, as in `env bash -c`, `busybox sh -c`, or
 * `docker run image sh -c`. `python3.12`, `node.exe`, and the image `node:22`
 * name `python` and `node`.
 *
 * `unknown-options`: Ferry found a script option, but only after an option
 * that it cannot classify. `inline-script` comes first when both apply.
 */
function scriptReason(...lists: readonly (readonly string[])[]): ScriptReason | null {
  const reasons = lists.flatMap((words) =>
    words.map((word, index) => {
      const name = word.split(/[\\/=]/).at(-1)!.split(":")[0]!.toLowerCase().replace(/\.exe$/, "").replace(/[\d.]+$/, "");
      const rest = words.slice(index + 1);
      if (name === "cmd") return rest.some((next) => CMD_SCRIPT_OPTION.test(next)) ? "inline-script" : null;
      if (name === "pwsh" || name === "powershell") return startsPowerShellCommand(name, rest);
      const options = RUNNER_OPTIONS.get(name);
      // The value of an option, as in `--entrypoint sh`, does not have its own arguments next to it.
      const direct = !word.includes("=") && !words[index - 1]?.startsWith("--");
      return options === undefined ? null : startsInlineScript(options, rest, direct);
    }),
  );
  return reasons.includes("inline-script") ? "inline-script" : reasons.includes("unknown-options") ? "unknown-options" : null;
}

/**
 * `inline-script` when `rest`, the words after a shell or an interpreter, give
 * it a script as text. The check reads the options before the script file.
 * The first word that is not an option is the script file, and the words
 * after it pass, as in `node /srv/server.js -c conf.json`.
 *
 * An option that is not in `options` can take the next word as its value.
 * Then the script file has no sure position, and a script option at any later
 * place gives `unknown-options`, as in `node --new-option value --eval ...`.
 * With `direct` false, the position is not sure from the start.
 */
function startsInlineScript(options: RunnerOptions, rest: readonly string[], direct: boolean): ScriptReason | null {
  let sure = direct;
  const found = (): ScriptReason => (sure ? "inline-script" : "unknown-options");
  let passed = false;
  /** The index of a word that is the value of the option before it. */
  let value = -1;
  // A value that starts with `-` or `+` stays a word to check. An option with a missing value cannot hide a script option.
  const takesNext = (at: number): boolean => rest[at + 1] !== undefined && !/^[-+]/.test(rest[at + 1]!);
  for (let at = 0; at < rest.length; at++) {
    const word = rest[at]!;
    if (DATA_URL.test(word)) return found();
    if (at === value) continue;
    const long = word.match(/^--([^=]+)(=)?/);
    if (long) {
      const [, name = "", joined] = long;
      // A program can accept the first letters of a long option.
      if (options.script.long.some((script) => script.startsWith(name))) return found();
      if (options.value.long.includes(name)) {
        if (!joined && takesNext(at)) value = at + 1;
      } else if (!joined && !options.flag.long.includes(name)) sure = false;
      continue;
    }
    if (/^[-+]./.test(word) && word !== "--") {
      const letters = word.slice(1);
      for (let i = 0; i < letters.length; i++) {
        const letter = letters[i]!;
        if (options.script.short.includes(letter)) return found();
        if (options.end?.includes(letter)) return null;
        if (options.module?.includes(letter)) {
          if (!PERL_MODULE.test(letters.slice(i + 1))) return found();
          break;
        }
        if (options.value.short.includes(letter)) {
          if (i === letters.length - 1 && takesNext(at)) value = at + 1;
          break;
        }
        if (!options.flag.short.includes(letter)) sure = false;
      }
      continue;
    }
    if (options.inline?.includes(word)) return found();
    if (!sure) continue;
    if (!passed && options.pass?.includes(word)) {
      passed = true;
      continue;
    }
    return null;
  }
  return null;
}

/**
 * `inline-script` when `rest`, the words after `pwsh` or `powershell`, give it
 * a command as text, with `-Command`, `-c`, `-EncodedCommand`, or their short
 * forms. A word without an option is a script file for `pwsh` and a command
 * for `powershell`. Only the options that Ferry knows before `-File` pass.
 * Each other option gives `unknown-options`.
 */
function startsPowerShellCommand(name: string, rest: readonly string[]): ScriptReason | null {
  for (let at = 0; at < rest.length; at++) {
    const word = rest[at]!;
    if (!word.startsWith("-")) return name === "powershell" ? "inline-script" : null;
    const option = word.replace(/^-+/, "").toLowerCase();
    if (POWERSHELL_FILE_OPTION.test(option)) return null;
    if (POWERSHELL_VALUE_OPTION.test(option)) {
      if (!rest[at + 1]?.startsWith("-")) at++;
    } else if (!POWERSHELL_FLAG_OPTION.test(option)) {
      return POWERSHELL_COMMAND_OPTIONS.some((known) => known.startsWith(option)) ? "inline-script" : "unknown-options";
    }
  }
  return null;
}

/** The type and URL of a declaration with an HTTPS URL and an HTTP or SSE transport, else `null`. */
function remoteServer(declaration: Record<string, unknown>): Omit<RemoteMcpServer, "name"> | null {
  const { type, url } = declaration;
  if (type !== undefined && type !== "http" && type !== "sse" && type !== "streamable_http") {
    return null;
  }
  if (typeof url !== "string" || !URL.canParse(url) || new URL(url).protocol !== "https:") {
    return null;
  }
  return { type: type === "sse" ? "sse" : "http", url };
}

/**
 * Return `hooks` without the hook entries that refer to unmanaged home paths,
 * and note each entry left out. A matcher group with no hooks left and an event
 * with no groups left are removed too.
 */
function withoutUnmanagedHooks(
  path: string,
  hooks: unknown,
  home: string,
  harnesses: readonly HarnessDescriptor[],
  leftovers: Leftover[],
): unknown {
  if (!isRecord(hooks)) return hooks;
  const kept: Record<string, unknown> = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      kept[event] = groups;
      continue;
    }
    const keptGroups: unknown[] = [];
    groups.forEach((group, groupIndex) => {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        keptGroups.push(group);
        return;
      }
      const entries = group.hooks.filter((entry, entryIndex) => {
        if (!isRecord(entry) || typeof entry.command !== "string") return true;
        const words = unmanagedWords(entry.command, home, harnesses);
        if (words.length === 0) return true;
        const at = `hooks.${event}[${groupIndex}].hooks[${entryIndex}].command`;
        leftovers.push({
          path,
          code: DENY_RULES["hook-path"].code,
          reason: `hook ${at} refers to ${words.join(", ")}, outside the managed set`,
        });
        return false;
      });
      if (entries.length > 0) keptGroups.push({ ...group, hooks: entries });
    });
    if (keptGroups.length > 0) kept[event] = keptGroups;
  }
  return kept;
}

/**
 * Refuse each hook command word that refers to a file the box will not have.
 * `withoutUnmanagedHooks` already left out such entries in the usual shape, so
 * a hit here is a command in a place that shape does not cover.
 */
function hookPathHits(
  path: string,
  hooks: unknown,
  home: string,
  harnesses: readonly HarnessDescriptor[],
): ForbiddenHit[] {
  const hits: ForbiddenHit[] = [];
  for (const { at, command } of hookCommands(hooks, "hooks")) {
    for (const word of unmanagedWords(command, home, harnesses)) {
      hits.push({
        path,
        code: DENY_RULES["hook-path"].code,
        reason: `hook command ${at} refers to ${word}, outside the managed set`,
      });
    }
  }
  return hits;
}

/**
 * The words of a hook command that refer to a file the box will not have.
 *
 * A `~/`, `$HOME/`, or `${HOME}/` word must lead into a managed skill root,
 * extra root, or instruction file. An absolute path under the operator home
 * never passes, because the box home has a different path. Programs on PATH,
 * `$CLAUDE_PROJECT_DIR` paths, and absolute paths outside the home pass.
 */
export function unmanagedWords(
  command: string,
  home: string,
  harnesses: readonly HarnessDescriptor[],
): string[] {
  return command.split(COMMAND_SEPARATORS).filter((word) => {
    const relativePath = word.match(HOME_REFERENCE)?.[1];
    return relativePath === undefined
      ? word === home || word.startsWith(`${home}/`)
      : !managedPath(relativePath, harnesses);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every string `command` property under `value`, with its JSON location. */
export function hookCommands(value: unknown, at: string): { at: string; command: string }[] {
  if (typeof value !== "object" || value === null) return [];
  const found: { at: string; command: string }[] = [];
  for (const [key, child] of Object.entries(value)) {
    const next = Array.isArray(value) ? `${at}[${key}]` : `${at}.${key}`;
    if (key === "command" && typeof child === "string") found.push({ at: next, command: child });
    else found.push(...hookCommands(child, next));
  }
  return found;
}

/** True when a home-relative path is inside a root or file ferry puts on the box. */
function managedPath(path: string, harnesses: readonly HarnessDescriptor[]): boolean {
  const normal = posix.normalize(path);
  const files = [INSTRUCTION_FILE, ...harnesses.flatMap((harness) => harness.instructionFile ?? [])];
  const roots = harnesses.flatMap((harness) => [
    ...(ownsSkills(harness) ? [harness.skillRoot as string] : []),
    ...(harness.extraRoots ?? []),
  ]);
  // An added root can be a single file.
  const added = harnesses.flatMap((harness) => harness.added?.roots ?? []);
  return files.includes(normal) || added.includes(normal) || roots.some((root) => normal.startsWith(`${root}/`));
}

/** Each string and each object key in `value`, at any depth. */
function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => (Array.isArray(value) ? textsOf(child) : [key, ...textsOf(child)]));
}

function hasKey(value: unknown, key: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (!Array.isArray(value) && Object.hasOwn(value, key)) return true;
  return Object.values(value).some((child) => hasKey(child, key));
}

/**
 * Read each instruction file of `harnesses` that exists. A file other than
 * `~/AGENTS.md` that resolves to `~/AGENTS.md` or to its store copy is a link,
 * not a file of its own, so it is not read. Earlier Ferry versions made such
 * links, and a box must not load the same text two times. Apply links the file
 * of a harness with `sharedInstructions` to the file of `~/AGENTS.md`.
 */
function readInstructions(
  home: string,
  harnesses: readonly HarnessDescriptor[],
  leftovers: Leftover[],
): Instructions[] {
  const files = [...new Set(harnesses.flatMap((harness) => harness.instructionFile ?? []))].sort(compare);
  const shared = [realPath(join(home, INSTRUCTION_FILE)), realPath(join(home, STORE_INSTRUCTIONS))].filter((path) => path !== null);
  const found: Instructions[] = [];
  for (const file of files) {
    const path = join(home, file);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      leftovers.push(note(path, NOTES["not-a-file"]));
      continue;
    }
    if (file !== INSTRUCTION_FILE && shared.includes(realPath(path) ?? "")) continue;
    found.push({ path: file, bytes: readFileSync(path) });
  }
  return found;
}

function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function note(path: string, of: Note): Note & { readonly path: string } {
  return { path, code: of.code, reason: of.reason };
}

/** Hash of one skill body. Two harnesses that produce the same key hold the same bytes and modes. */
function contentKey(files: readonly SeedFile[]): string {
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file.path}:${file.executable ? "755" : "644"}:${digest(file.bytes)}\n`);
  return hash.digest("hex");
}

function identify(
  skills: readonly SeedSkill[],
  instructions: readonly Instructions[],
  roots: readonly SeedRoot[],
  settings: readonly SeedSettings[],
  mcp: readonly SeedMcp[],
  harnesses: readonly HarnessDescriptor[],
): string {
  const hash = createHash("sha256");
  for (const harness of harnesses) {
    hash.update(
      `harness:${harness.id}:${harness.skillRoot ?? "none"}:${harness.instructionFile ?? "none"}:${(harness.extraRoots ?? []).join(",")}${harness.sharedInstructions ? ":shared-instructions" : ""}\n`,
    );
  }
  for (const skill of skills) hash.update(`skill:${skill.name}:${contentKey(skill.files)}\n`);
  for (const root of roots) hash.update(`root:${root.path}:${contentKey(root.files)}\n`);
  for (const entry of settings) hash.update(`settings:${entry.harness}:${digest(entry.bytes)}\n`);
  for (const entry of mcp) {
    if (entry.servers.length > 0) hash.update(`mcp:${entry.harness}:${JSON.stringify(entry.servers)}\n`);
  }
  for (const file of instructions) hash.update(`instructions:${file.path}:${digest(file.bytes)}\n`);
  return hash.digest("hex");
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function byName(a: Dirent, b: Dirent): number {
  return compare(a.name, b.name);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
