---
title: Command queue hook probe
description: How the Claude Code and Codex hooks behave when Ferry changes a shell command, and what this means for the command queue of #328.
---

# Command queue hook probe

This page records the first step of [#328](https://github.com/dlhck/ferry/issues/328): can Ferry use a hook before the shell tool to put each agent command in a systemd scope of its own? It contains test results and the design rules that follow from them. The [command queue](boxes.md#queue-the-commands-of-the-agents) does not use a scope. See [What Ferry uses](#what-ferry-uses).

The probe ran on 2026-12-24 on one Linux box: Claude Code 2.1.357, Codex 0.180.0, systemd 259, kernel 7.0, cgroup v2, 16 threads. Other versions are not tested.

## Result

Hooks work for both harnesses. The method of the issue, `ferry run -- <command>`, is not safe, because it hides the command from the permission rules of the user. A line in front of the unchanged command is the better method.

| Method | Text that the harness runs |
| --- | --- |
| Wrapper | `ferry run '<command>'` |
| Prefix | `<prefix command>`, a new line, then `<command>` without a change |

The prefix command waits for admission. Then it asks systemd to move its parent shell into a new scope, and it ends. The shell continues with the command in that scope.

| Check | Wrapper | Prefix |
| --- | --- | --- |
| Claude `deny` rule for the command | **Ignored. The command ran**, also with `bypassPermissions` | Applies |
| Claude `allow` rule for the command | Ignored. Claude asks for approval | Applies, if the prefix command has an `allow` rule too |
| Codex `forbidden` rule for the command | **Ignored. The command ran** | Applies |
| Claude keeps the directory after `cd` | No | Yes |
| Exit code of the command | Kept | Kept |

## Answers to the probe questions

### 1. Can a hook replace the command text?

Yes, for both. `PreToolUse` with the matcher `Bash` returns `updatedInput`.

- Claude: return `updatedInput` with no `permissionDecision`. With `allow`, Claude runs the command without the usual approval prompt.
- Codex: `updatedInput` needs `permissionDecision: "allow"` ([Codex hooks](https://learn.chatgpt.com/docs/hooks)). This `allow` does not skip the approval of Codex. With the approval policy `untrusted`, Codex still asked.

The oldest version that supports this is not known.

### 2. Can the hook change the timeout or start the call in the background?

Claude: yes. The hook can set `timeout` and `run_in_background`. `BASH_MAX_TIMEOUT_MS` limits the timeout. A foreground command that reaches its timeout is not stopped. Claude moves it to the background and tells the agent not to start a second copy. The agent got the output later. In a run with `-p`, Claude stops the background command after a time limit, which was 10 minutes in the probe.

Codex: the hook has no field for this. When a command waited for 25 seconds, Codex polled it and the agent got the full output. Longer waits are not tested.

### 3. Does the hook run for background commands and subagents?

Yes for subagents of both harnesses. The hook input then has an `agent_id`. Yes for Claude commands in the background. In Codex, a long command stays in a session that the agent polls, and the hook runs one time, at the start.

The `Bash` matcher also gets the commands of the Claude Monitor tool, but cannot change them. To change them, the matcher must contain `Monitor` ([Claude hooks](https://code.claude.com/docs/en/hooks)). The probe did not test this.

### 4. How much time does the hook add?

30 runs each, on a box with a load of 17 on 16 threads:

| Step | Median | 90th percentile |
| --- | --- | --- |
| Hook with `sh` and `jq` | 5 ms | 7 ms |
| Prefix that moves the shell with `busctl`, without the wait for the move | 13 ms | 17 ms |
| `ferry --version` (0.13.1, compiled) | 108 ms | 131 ms |
| `ferry messaging hook`, no worker | 114 ms | 142 ms |

The compiled Ferry binary starts too slowly for the target of 50 ms. The hook and the prefix must not start it for each command.

### 5. Does the changed command show, and which rules match?

- Claude shows the original command in the transcript. The approval request, a denial message, and the suggested "always allow" rules contain the changed command. With the prefix, Claude suggests one rule for the prefix and one for the command. With the wrapper, it suggests one rule for the full text.
- Codex shows the changed command in its command events and in the approval request.
- Rules match the changed command in both. The table in "Result" shows the effect.
- Claude auto mode ran the prefix form in one test with `-p`. The Claude documentation says that auto mode can deny a changed call in some sessions.

### 6. Does the hook run when another tool starts the harness?

| Start | Result |
| --- | --- |
| `claude -p`, text and stream-JSON input | The hook runs |
| `codex exec` | The hook runs, with `--dangerously-bypass-hook-trust` |
| `codex app-server`, hook trusted | The hook runs |
| `codex app-server`, hook not trusted | Codex skips the hook and runs the original command. `hooks/list` reports `trustStatus: "untrusted"` |

Paseo and T3 Code use these interfaces, but a start from Paseo or T3 Code with this hook is not tested. The interactive terminals are not tested either.

### 7. Can a hook hold the call until capacity is free?

Yes. A hold of 15 seconds in Claude and 25 seconds in Codex worked, and the time did not count against the timeout of the command. The hook `timeout` sets the limit. The default is 600 seconds. The maximum is not known. When a hook reaches its timeout, both harnesses run the original command.

## systemd and cgroup results

- **Permissions.** The box user can write `cgroup.freeze` and `cpu.weight` of its scopes.
- **Pause.** A command that was frozen for 3 seconds completed with its usual exit code.
- **Service stops.** A test service froze a command and then got `SIGKILL`. Its `ExecStopPost` released the command, and the command completed with its usual exit code.
- **The move is asynchronous.** `StartTransientUnit` returns before systemd moves the shell. Without a wait, only 23 of 40 short commands were in the scope in time, and 17 empty scopes stayed loaded. With a wait for the change in `/proc/<pid>/cgroup`, the result was 40 of 40 and no empty scopes.
- **Codex sandbox.** In the `workspace-write` sandbox, the command cannot connect to the systemd user bus. The wrapper failed, and the command did not run. The prefix failed too, but the command ran in the old cgroup. The sandbox also has its own process IDs, so `$PPID` in the sandbox is not the process ID on the box.

## Design rules

1. Use the prefix, not the wrapper. Do not change the text of the command.
2. On Claude, return no `permissionDecision`. Add an `allow` rule for the exact prefix command only.
3. The prefix must always end with exit code 0, and it must have a maximum wait time. A failure of Ferry must not stop a command.
4. Wait for the cgroup change before the command starts.
5. Do not start the Ferry binary in the hook or in the prefix. Use a small script that talks to a Ferry service.
6. Prefer the wait in the prefix for Claude: the agent sees a normal background command when the wait is long. A wait in the hook gives the agent no information.
7. For sandboxed Codex commands, the prefix cannot move the shell. The watcher of the issue runs outside the sandbox and can do this. Until it exists, report these commands as not managed.
8. Show in `ferry status` when the Codex hook is not trusted. Without this check, the queue is off and nobody knows.
9. The service that pauses commands must release them in `ExecStopPost`.

## The watcher

A service on the box can find the commands in `/proc` without a hook. This test ran after the hook probe, with the same versions:

- Claude starts each command as `bash -c` with a fixed text around it. A hook and an MCP server do not have this text.
- Codex sets `CODEX_TOOL_CALL_ID` to a new value for each command, with and without the sandbox. An MCP server does not have it. Codex can replace the shell with the command, so a search for shells is not sufficient.
- The watcher saw commands of Claude sessions that T3 Code started.
- One sample of all processes took about 3 ms.

The watcher needs no hook trust and changes nothing, so the watch-only mode uses only the watcher. It sees a command only after the start, so the queue needs the hook to hold a command.

## Not tested

- Docker builds. They run in `system.slice`.
- The effect of a pause on the tool timeout of a running command.
- A wait of many minutes in Codex.
- Part 1 of the issue with real agents for some days. The scope change in the issue removes `MemoryMax` as the default.

## What Ferry uses

The first queue only holds a command, so it needs no scope and no prefix. The wait is in the hook, against design rule 6, for these reasons:

- The hook does not change the command, so no permission rule, transcript, or approval request changes.
- The hook runs outside the Codex sandbox, so rule 7 does not apply.
- The reason for rule 6 was that a wait in the hook gives the agent no information. A second test showed that `additionalContext` of a `PreToolUse` hook reaches the agent in Claude Code and Codex. Ferry uses it for a note about the wait.

The hook is one `curl` call to a socket of the service. The scope and the prefix stay the method for a queue that slows down or pauses commands.

## Method

The probe used hooks for one session only, through `--settings` for Claude and `-c` for Codex. It changed no global setting. A hook script recorded its input and returned the changed command. Each result comes from the tool result, the created file, or the cgroup of the command. Most cases ran one time, with a small model.
