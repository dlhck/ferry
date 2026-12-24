---
title: What Ferry carries
description: The skills, instruction files, settings keys, MCP servers, and hook scripts that Ferry syncs, and what stays on each machine.
---

# What Ferry carries

`ferry sync` publishes a set of files and values from the operator machine to the snapshot, and applies them on each box. This page lists that set. For the rules that keep credentials out of it, see the [Security model](security-model.md).

## Linked paths

Both machines have a checkout of the snapshot at `~/.ferry/store`. These paths are symlinks into that checkout, on the operator machine and on each box:

| Item | Paths |
| --- | --- |
| Skills | Each entry in `~/.agents/skills` and `~/.claude/skills`, and in the `skill_root` of a custom harness |
| Instruction files | Each of `~/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.pi/agent/AGENTS.md`, and the `instruction_file` of a custom harness that the operator machine has |
| Claude subagents | `~/.claude/agents` |
| Claude commands | `~/.claude/commands` |
| Claude hook scripts | `~/.claude/hooks` |

- Codex, Pi, and Cursor Agent read the shared skills in `~/.agents/skills`.
- A carried file keeps its executable bit, so a hook script runs on the box.
- Ferry does not manage the `.system` directory in a skill root. Codex owns it on each machine.
- A skill directory inside a project, such as `./.claude/skills`, is not managed.

Each instruction file is a file of its own. `~/AGENTS.md` is at `AGENTS.md` in the snapshot, and each other file is below `instructions/`, such as `instructions/.claude/CLAUDE.md`. A box gets only the instruction files that the operator machine has. An instruction file that is a link to `~/AGENTS.md` is not a file of its own, so Ferry does not carry it, and the box does not load the same text two times.

Codex is the exception, because it does not load `~/AGENTS.md` for a project below the home directory. When the operator machine has no separate `~/.codex/AGENTS.md`, sync links that path to the instructions of `~/AGENTS.md`, on each box and on an operator machine that has `~/.codex`. A file or a link that you made at that path stays.

On a box, each instruction file links to its generated file below `~/.ferry/box`. It has a Ferry header, your instructions for that box, and the instruction file. See [Boxes](boxes.md#per-box-instructions).

## Settings keys

Ferry never carries a whole settings file. It carries these keys, and the box merges them into its own file:

| Agent | File | Keys |
| --- | --- | --- |
| Claude Code | `~/.claude/settings.json` | `enabledPlugins`, `extraKnownMarketplaces`, `permissions`, `hooks`, `attribution`, `includeCoAuthoredBy`, `model`, `alwaysThinkingEnabled`, `autoCompactWindow`, `modelSettings`, `autoMemoryEnabled` |
| Codex | `~/.codex/config.toml` | `model`, `model_reasoning_effort`, `model_reasoning_summary`, `model_verbosity`, `features`, `web_search`, `memories` |
| Pi | `~/.pi/agent/settings.json` | `defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `enabledModels`, `thinkingBudgets`, `enableSkillCommands` |
| Cursor Agent | `~/.cursor/cli-config.json` | `model`, `maxMode`, `hasChangedDefaultModel`, `attribution` |

- Sync replaces the carried keys on the box. A key that the operator machine does not have is removed from the box. The box keeps its other keys.
- Sync replaces the whole Claude `modelSettings` object with the operator's object. This replaces per-model effort levels and auto-compact windows saved on the box with `/effort` or `/autocompact`.
- Keys that can hold secrets, commands, or local paths stay on the operator machine. Examples are `env` and `apiKeyHelper` of Claude Code, and the providers, profiles, `notify`, and project trust of Codex.
- When a carried Codex key changes, sync writes `config.toml` again, and the comments in that file are lost.
- The box installs the Claude plugins of `enabledPlugins`. If a plugin comes from a marketplace that `extraKnownMarketplaces` does not list, run `claude plugin marketplace add` for it once on the operator machine.

### Add keys, files, and directories

Add more of the Claude Code and Codex configuration in `~/.ferry/config.toml` on the operator machine:

```toml
[settings.claude]
keys = ["outputStyle", "statusLine"]
paths = ["output-styles", "rules", "keybindings.json", "statusline.sh"]

[settings.codex]
keys = ["personality"]
paths = ["prompts", "rules"]
```

- `keys` has the names of top-level keys in `~/.claude/settings.json` or `~/.codex/config.toml`. Sync merges them as it merges the keys of the table above.
- `paths` has the names of files and directories directly inside `~/.claude` or `~/.codex`. Each one becomes a [linked path](#linked-paths) on both machines, so a change on the box is lost at the next sync.
- Put each list on one line.
- Pi and Cursor Agent do not have a `[settings]` table.

Run `ferry config uncarried` to list the settings keys of this machine that Ferry does not carry. It prints only the names. Run `ferry sync --dry-run` to see the added keys and files before a sync.

These rules keep secrets and values of one machine off the box:

- The deny rules apply to each added key and file. A token, a password or secret key with a value, request headers, or a URL with a credential stops the sync.
- Ferry refuses a key that is known to hold a secret or a value of one machine. For Claude Code, these are `env`, `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`, `otelHeadersHelper`, `proxyAuthHelper`, `mcpServers`, and `pluginConfigs`. For Codex, these are `mcp_servers`, `model_providers`, `projects`, `otel`, and `shell_environment_policy`.
- Ferry refuses a path that holds sessions, memory, plugins, or other state of one machine, such as `projects` or `sessions`.
- Sync leaves out an added key that refers to a home path that the box will not have, and prints `Skipped setting: <reason>: <location>`. The box then loses its own value of that key. To carry a `statusLine` script in `~/.claude`, add the script to `paths` and refer to it with `~/`.
- An added path must not be a link to a place outside `~/.ferry/store`, such as a dotfiles directory. Ferry refuses it before it publishes.

When the box already has a file or a directory with content at an added path, sync refuses it. `ferry sync --force` moves it to `~/.ferry/backups` on the box and makes the link.

When you remove an entry:

- The box keeps the last value of a removed key, and you can change it there.
- The operator machine keeps the files of a removed path as normal files. The next sync removes the path from the snapshot, and the link from the box.

### Hooks

Ferry carries the `hooks` key of Claude Code and the scripts in `~/.claude/hooks`. It leaves out a hook whose command refers to a home path that the box will not have, and prints `Skipped hook: <reason>: <location>`. To carry such a hook, move the script into a carried directory or onto the `PATH` of both machines.

## MCP servers

Ferry reads the MCP servers in `mcpServers` of `~/.claude.json`, `[mcp_servers]` of `~/.codex/config.toml`, and `mcpServers` of `~/.cursor/mcp.json`.

### Remote servers

Ferry carries the name and the HTTPS URL. Sync declares the server on the box. It replaces a box declaration with a different URL. It never removes a box server. Ferry skips a server with a plain `http://` URL. Log in to a server on the box with `ferry auth <tool> --mcp <server>`.

On a box with the [MCP gateway](boxes.md#an-mcp-gateway-on-the-box), the harness entry of a remote server points at the gateway on the box, in place of the server URL. The entry has the client key of the gateway. The box writes the key, and the key and the gateway tokens stay on the box. Sync removes a gateway entry when Ferry no longer carries its server. Ferry skips such an entry when it reads MCP servers, so the key is not carried. Log in the gateway with `ferry auth --mcp <server> --box <box>`. Agents run as the box user, so they can read the key and the tokens. See the [Security model](security-model.md#the-mcp-gateway).

### Stdio servers

Ferry carries the name, the command, the arguments, and the names of the `env` keys. It never carries an `env` value.

- Set the values in the `env` of the server on the box. Ferry keeps them. On a box with [shared stdio servers](boxes.md#shared-stdio-servers), the box moves the values of a shared server into `~/.ferry/mcp-gateway/servers.json`, and back when the server stops being shared.
- Ferry never installs the command. `ferry status --brief` names each missing env key and each command that is not on the box.
- Ferry does not carry a server whose command or arguments refer to a path in your home, as an absolute path, `~`, `$HOME`, or `${HOME}`.
- Ferry does not carry a server whose command or arguments refer to a path in a macOS app bundle, a path with a `<name>.app/Contents/` part, as in `/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl`. A box does not have the app. You have nothing to do, so `ferry status --brief` shows no item for it.
- Ferry does not carry a server that runs an inline script for a shell or an interpreter, such as `sh -c` or `node -e`, because Ferry cannot check the script. A script file passes, as in `node /srv/server.js`.
- A command or an argument with a token, a secret flag with a value, or a URL with a credential stops the sync.

The sync prints one line for each server that Ferry does not carry. After the sync, `ferry status` lists them in the [`Skipped MCP servers`](status.md#skipped-mcp-servers) block, each with the reason and what to change.

The [Security model](security-model.md#stdio-mcp-servers) has the full rules.

## What stays on each machine

Ferry never carries these with a sync:

- Logins, credential files, tokens, and API keys
- `.env` files
- Request headers and `env` values of MCP servers
- Session history, caches, and databases
- Whole settings files

`ferry move` carries the sessions of one project when you move that project. See [Moving a project](moving-a-project.md).

## Skills

Install skills with `ferry skills add <source>`. It runs `npx skills add` and adds `-g` and `--copy`, so the skill is a real directory in a global harness root, and the next sync links it into the store.

```sh
ferry skills add owner/repo --skill some-skill
```

### Skills from `gh skill`

You can also install skills with `gh skill` of the GitHub CLI, on the operator machine. `gh skill` is a preview feature of `gh` and can change.

```sh
gh skill install owner/repo some-skill --scope user --agent claude-code
ferry sync
```

Always pass `--scope user` and `--agent`. The default scope is `project`, which Ferry does not carry. Without a terminal, the default agent is `github-copilot`.

| `--agent` | Directory | Ferry carries it |
| --- | --- | --- |
| `claude-code` | `~/.claude/skills` | Yes |
| `codex`, `universal` | `~/.agents/skills` | Yes |
| `cursor` | `~/.cursor/skills` | Yes |
| `pi` | `~/.pi/agent/skills` | Yes |
| `github-copilot` | `~/.copilot/skills` | Only with a [custom harness](#a-custom-harness) for this directory |

After a sync, each skill directory is a symlink into the store. `gh skill list` and `gh skill update` skip symlinked directories. Point them at the store:

```sh
gh skill list --dir ~/.ferry/store/skills
gh skill update --dir ~/.ferry/store/skills --all
ferry sync
```

`gh skill update --all` updates only the skills that have `gh` source metadata in `SKILL.md`. `--force` overwrites your local edits.

Do not run `gh skill install` or `gh skill update` on a box. A new skill stays on the box, and the next sync discards a change to a managed skill.

### Skills on a box

A skill that an agent writes on a box stays on that box. `ferry status` lists it under `Box-only skills`. `ferry adopt --from-box <name> <skill>` copies it to the operator machine:

1. The Ferry on the box runs the deny rules on the skill. A skill that fails a rule does not leave the box.
2. Ferry copies the files that pass, and shows the file list of a new skill or the diff against your copy. Then it asks.
3. Ferry writes the skill to the same skill root on the operator machine and moves the box copy to `~/.ferry/backups` on the box.
4. Run `ferry sync` to publish the skill to all boxes.

## Agents and tools that are off

The policy `"off"` in `[tools]` or `[box.<name>.tools]` of `~/.ferry/config.toml` turns off `gh` or an agent CLI. An agent that is off also turns off its harness. Sync does not read that harness on the operator machine while the agent is off on every box. On a box where it is off, sync writes nothing there and removes the links that Ferry made earlier. The shared `~/.agents/skills` and `~/AGENTS.md` have no off switch.

## A custom harness

Add a harness that Ferry does not know in `~/.ferry/config.toml`:

```toml
[[harness]]
id = "opencode"
name = "OpenCode"
skill_root = ".config/opencode/skills"
instruction_file = ".config/opencode/AGENTS.md"
```

## History and revert

Each sync with a change is one commit in the snapshot.

- `ferry history` lists the last 20 snapshot commits and the paths each one changed.
- `ferry revert <commit>` undoes one commit on the operator machine, including the carried settings keys, then syncs all boxes. Later commits stay. `--no-sync` skips the sync, and `--dry-run` shows the plan.

Ferry stops and changes nothing when a later commit changes the same lines, or when the operator machine has changes that are not in the snapshot. Run `ferry sync` first.
