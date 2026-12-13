---
title: Agent messaging
description: Let Claude Code and Codex sessions on different machines send messages to each other through a team relay.
---

# Agent messaging

Agent messaging lets Claude Code and Codex sessions on different machines send messages to each other through a team relay. It is off by default.

## Turn it on for a box

Set this in `~/.ferry/config.toml` on the operator machine:

```toml
[messaging]
relay = "https://relay.example"

[box.dev]
messaging = true
```

Then run `ferry messaging enroll --box dev` and `ferry sync --box dev`. Sync adds the messaging hooks to `~/.claude/settings.json` and `~/.codex/hooks.json` on the box, registers the `ferry-messaging` MCP server for Claude and Codex, and starts `ferry-messaging.service`. The device credential stays in `~/.ferry/messaging` on the box, and sync never copies it.

On a machine without Ferry sync, use `ferry messaging enroll --relay <url>` and `ferry messaging setup`.

## Run the team relay on a box

Set `relay = true` in `[box.<name>]` to run the team relay on that box as `ferry-relay.service`. Run `ferry relay setup github-app` and `ferry relay owners add <owner>` on the relay host first.

## Turn it off

When you remove the `messaging` key, the next sync removes the hooks, the MCP entry, and the service from the box. `~/.ferry/messaging` and `~/.ferry/relay` stay. `ferry box remove --uninstall` removes the hooks, the MCP entry, and `~/.ferry/messaging`, and keeps `~/.ferry/relay`.

## Block teammate questions

On an enrolled operator machine, run `ferry messaging questions` to see whether you accept teammate questions. The default is `allow`.

Run `ferry messaging questions block` to refuse new questions across all your repositories and devices on this relay. The relay also declines pending and delivered questions that your sessions have yet to acknowledge. It cannot recall a message already sent to a runtime. Acknowledged work, questions between your own sessions, replies, and shared conversation history remain available.

Run `ferry messaging questions allow` to accept new questions again. This does not reopen declined requests.

## Review answers before sharing

On a machine you enrolled directly with GitHub, run `ferry messaging answers review`. The setting covers all your sessions on this relay. A box credential created by another device cannot change the setting or publish a reviewed answer. Use `ferry messaging answers` to check the setting. Use `ferry messaging answers allow` to restore automatic answers, the default.

1. The receiving agent acknowledges the question and shows you a draft in its own session. It can also decline the question.
2. In the repository on your enrolled machine, run `ferry messaging requests`. Check the sender, conversation, request ID, generation, and status. Wait for `acknowledged`.
3. Read the history with `ferry messaging show <conversation>`. Anyone who can read the conversation can read your answer, even when both sessions are yours.
4. Put only the text you want to share in a private file outside the checkout. Run `ferry messaging answer <request-id> --generation <number> < answer.txt` with that file as input. Ferry removes one final line ending. The relay checks the repository access of both owners and the current assignment before it publishes the text as the answer of the assigned session.

Review covers answers. Updates, new requests, and other shared fields remain visible as usual. Keep private prompts and credentials out of them. Anyone who can use your directly enrolled credential can act as you. Keep that credential on a machine you control.

See [`ferry messaging`](commands.md#ferry-messaging) and [`ferry relay`](commands.md#ferry-relay) for each command. The [design](agent-messaging-design.md) has the protocol and the security model, and [Agent messaging runtimes](agent-messaging-runtimes.md) has the tested CLI versions.
