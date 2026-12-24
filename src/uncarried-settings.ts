/** `ferry config uncarried`: name the settings keys of this machine that Ferry does not carry. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { printableKey } from "./manifest.ts";
import type { HarnessDescriptor } from "./registry/types.ts";

export type UncarriedSettings = {
  readonly harness: string;
  /** The settings file, relative to the home. */
  readonly file: string;
  /** The keys that `keys` of `[settings.<harness>]` can add. */
  readonly addable: readonly string[];
  /** The keys that Ferry never carries as a setting. */
  readonly refused: readonly string[];
  /** The number of keys whose name Ferry does not print, because it can hold a value. */
  readonly hidden: number;
};

/** Read the key names of each settings file. A missing file gives nothing. The result never has a value. */
export function uncarriedSettings(home: string, harnesses: readonly HarnessDescriptor[]): UncarriedSettings[] {
  return harnesses.flatMap(({ id, settings, refused, mcp }) => {
    if (!settings) return [];
    let text: string;
    try {
      text = readFileSync(join(home, settings.file), "utf8");
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = settings.format === "toml" ? Bun.TOML.parse(text) : JSON.parse(text);
    } catch {
      parsed = null;
    }
    // A parser error can quote a value, so the message has only the file.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`~/${settings.file} is not a ${settings.format.toUpperCase()} object`);
    }
    // Ferry carries the MCP servers of the same file in another way.
    const keys = Object.keys(parsed).filter((key) => !settings.keys.includes(key) && !(mcp?.file === settings.file && mcp.key === key));
    const names = keys.flatMap((key) => printableKey(key) ?? []).sort();
    const addable = (key: string) => refused !== undefined && !refused.keys.includes(key);
    return [{
      harness: id,
      file: settings.file,
      addable: names.filter(addable),
      refused: names.filter((key) => !addable(key)),
      hidden: keys.length - names.length,
    }];
  });
}

export function uncarriedLines(result: readonly UncarriedSettings[]): string[] {
  const list = (keys: readonly string[]) => keys.join(", ") || "none";
  if (result.length === 0) return ["This machine has no settings file of a harness."];
  return result.flatMap(({ harness, file, addable, refused, hidden }) => [
    `~/${file} (${harness}):`,
    ...(addable.length > 0 ? [`  Not carried. Add them with keys in [settings.${harness}]: ${list(addable)}`] : []),
    `  Never carried as a setting: ${list(refused)}`,
    ...(hidden > 0 ? [`  Not shown, because the name can hold a value: ${hidden}`] : []),
  ]);
}
