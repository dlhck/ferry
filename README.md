<a href="https://dlhck.github.io/ferry/"><img src="https://raw.githubusercontent.com/dlhck/ferry/main/docs/readme-hero.png" alt="An illustration of Ferry. A ferry carries crates labelled skills, AGENTS.md, subagents, commands, settings, MCP and Paseo from your machine to three boxes. A key stays ashore behind the deny rules barrier."></a>

# ferry

[![CI](https://github.com/dlhck/ferry/actions/workflows/ci.yml/badge.svg)](https://github.com/dlhck/ferry/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/dlhck/ferry)](https://github.com/dlhck/ferry/releases)

Ferry keeps the agent setup of your machine in sync with one or more Linux boxes where remote agents run. Your machine is the source of truth. Ferry publishes your skills, `~/AGENTS.md`, Claude subagents, commands, and hook scripts (`~/.claude/hooks`), some Claude, Codex, Pi, and Cursor Agent settings, and remote and stdio MCP servers to a private git repository, the snapshot. Each box clones the snapshot and links its harness directories to it. Ferry also installs and updates the agent CLIs and your tools on each box, and starts logins there, but it never copies a login.

```
your machine ── ferry sync ──> private snapshot repo ──> box a, box b, ...
                                                         (pull and link over SSH or Tailscale)
```

## Install

On the operator machine (macOS or Linux, arm64 or x64):

```sh
curl -fsSL https://raw.githubusercontent.com/dlhck/ferry/main/install.sh | sh
```

Or with npm. Do not use `--omit=optional`, because the executable comes from an optional dependency:

```sh
npm i -g @dlhck/ferry
```

Run `ferry self-update` to update Ferry.

You also need:

- A Linux box that you can reach with SSH, with `curl` or `wget`. Debian or Ubuntu is the tested target.
- Tailscale on both machines, or an OpenSSH destination such as `user@box.example`.
- An empty private git repository for the snapshot, and for an SSH URL, an SSH agent with a key that can push to it.

## Quick start

```sh
ferry init --ssh-destination user@box.example \
  --snapshot-url git@github.com:you/ferry-snapshot.git
ferry install        # gh, jq, the agent CLIs, your tools, and Ferry on the box
ferry sync           # publish the snapshot and apply it on the box
ferry auth claude    # start a login on the box, finish it in a browser here
ferry watch install  # sync each change automatically, as a user service
ferry status         # check the link, the snapshot, the logins, and the tools
```

Use `--host <tailscale host> --ssh-user <user>` instead of `--ssh-destination` for a Tailscale box. Without flags, `ferry init` asks. Add `--dry-run` to `init`, `sync`, `update`, or `move` to see the plan first.

## Documentation

The [documentation](https://dlhck.github.io/ferry/getting-started.html) has a page for each topic:

- [Getting started](docs/getting-started.md): install, the first box, updates, and removal.
- [Commands](docs/commands.md): the `--help` text of each command.
- [What Ferry carries](docs/what-ferry-carries.md): the skills, instruction files, settings, and MCP servers in the snapshot.
- [Security model](docs/security-model.md): the deny rules, and what stays on each machine.
- [Box-local secrets](docs/box-secrets.md): give one box selected environment variables outside the snapshot.
- [Moving a project](docs/moving-a-project.md): continue a project and its agent sessions on another machine, and copy files.
- [Boxes](docs/boxes.md): several boxes, Hetzner Cloud boxes, tools, per-box instructions, ports, and removal.
- [Integrations](docs/integrations.md) and [Paseo sync](docs/paseo-sync.md): the Paseo daemon and Sherlock.
- [Agent messaging](docs/agent-messaging.md): messages between agent sessions on different machines.
- [Status and the menu bar](docs/status.md) and [Linux status bar](docs/linux-status-bar.md): the state of each box at a glance.
- [Troubleshooting](docs/troubleshooting.md)

Run `ferry <command> --help` for the options of your version. Add `--json` to any command for scripts and agents.

## Development

Ferry needs [bun](https://bun.sh) 1.4 or later.

```sh
bun install
bun test
bun run typecheck
bun run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [RELEASING.md](RELEASING.md), and [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
