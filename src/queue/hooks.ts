/**
 * The hooks that hold a command of an agent until the queue lets it start
 * (`command_queue = "on"`, #328).
 *
 * Claude Code and Codex run a `PreToolUse` hook before each shell command, and
 * wait for its end. The hook sends its input to the socket of the queue
 * service, and the service answers when the command can start. The hook never
 * changes the command and never denies it, so the permission rules of the
 * user apply as before. It always ends with 0: without the service, or after
 * a failure or a timeout, the command starts.
 *
 * The command text is fixed, so that the Codex trust of the hook stays valid
 * across syncs and releases. It does not start Ferry, which takes 100 ms.
 */

import { jqEditScript, quoteShell, record } from "../box-settings.ts";
import type { SeedSettings } from "../manifest.ts";
import { REMOVE_HOOKS_FILTER } from "../notify.ts";
import type { HarnessDescriptor } from "../registry/types.ts";

/** The socket of the queue service, in the runtime directory of the box user. */
export const SOCKET_FILE = "ferry-command-queue.sock";

export type QueueHarness = "claude" | "codex";

/** The service answers after 300 s at the latest. Then curl stops, and then the harness stops the hook. */
const CURL_SECONDS = 320;
const HOOK_SECONDS = 330;

/** `$PPID` is the agent, so the service knows which commands belong together. */
export function queueHookCommand(harness: QueueHarness): string {
  return `s="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/${SOCKET_FILE}"; [ -S "$s" ] && curl -q -sf --noproxy '*' -H Expect: --max-time ${CURL_SECONDS} --unix-socket "$s" --data-binary @- "http://ferry/hold/${harness}/$PPID" 2>/dev/null || true`;
}

function hookGroup(harness: QueueHarness): Record<string, unknown> {
  return { matcher: "Bash", hooks: [{ type: "command", command: queueHookCommand(harness), timeout: HOOK_SECONDS }] };
}

/** A part of each hook command as JSON writes it. A settings file that has it has the hook of the queue. */
export const QUEUE_HOOK_TEXT = "http://ferry/hold/";

/**
 * The carried settings with the Claude hook of the queue. Only a box with
 * `command_queue = "on"` gets them. Returns null when Claude is off for the
 * box, or when the operator has no Claude settings file: a new settings entry
 * would remove the other carried keys from the box settings.
 */
export function withQueueHook(settings: readonly SeedSettings[], harnesses: readonly HarnessDescriptor[]): SeedSettings[] | null {
  const claude = harnesses.find((harness) => harness.id === "claude");
  const entry = settings.find((candidate) => candidate.harness === "claude");
  if (!claude?.settings?.keys.includes("hooks") || !entry) return null;
  const carried = record(JSON.parse(Buffer.from(entry.bytes).toString()));
  const hooks = record(carried.hooks);
  const groups = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const bytes = new TextEncoder().encode(JSON.stringify({ ...carried, hooks: { ...hooks, PreToolUse: [...groups, hookGroup("claude")] } }));
  return settings.map((candidate) => (candidate === entry ? { harness: "claude", bytes } : candidate));
}

const REMOVE = `${REMOVE_HOOKS_FILTER} | if .hooks == {} then del(.hooks) else . end`;
const commandArgument = (harness: QueueHarness) => `--argjson c ${quoteShell(JSON.stringify([queueHookCommand(harness)]))}`;

/** The box script that removes the hook from a settings file. It prints the status letters of `jqEditScript`. */
export function removeQueueHookScript(path: string, harness: QueueHarness): string {
  return jqEditScript(path, commandArgument(harness), 'type == "object"', REMOVE);
}

/** The box script that puts the Codex hook into `path` one time. The other hooks stay. */
export function addCodexQueueHookScript(path: string): string {
  return jqEditScript(
    path,
    `${commandArgument("codex")} --argjson h ${quoteShell(JSON.stringify(hookGroup("codex")))}`,
    'type == "object" and ((.hooks // {}) | type) == "object"',
    `${REMOVE_HOOKS_FILTER} | .hooks.PreToolUse = ((.hooks.PreToolUse // []) + [$h])`,
  );
}
