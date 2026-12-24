/**
 * The short name of a shell command, such as `bun test`. The history and the
 * reports of the command queue have only this name, because the full text of
 * a command can hold a secret. A name has a program, and for a known runner
 * also its subcommand or script. It never has another argument.
 */

import { redactTokens } from "../manifest.ts";
import { heavyLabel } from "./scheduler.ts";

/** Programs with a subcommand or a script name that says what runs. */
const RUNNERS = new Set([
  "bun", "bunx", "npm", "npx", "pnpm", "yarn", "deno", "node", "tsx", "cargo", "go", "make", "just", "docker", "git", "gh", "uv", "uvx", "poetry",
  "python", "python3", "dotnet", "gradle", "gradlew", "mvn", "turbo", "nx", "next", "vite", "rails", "bundle", "mix", "swift", "ferry",
]);
/** Subcommands that take the name of a script or a program. */
const RUN_WORDS = new Set(["run", "exec", "x", "dlx", "tool", "compose"]);
/** Options of a runner with a separate value. */
const VALUE_OPTIONS = new Set(["-C", "-F", "-w", "--filter", "--cwd", "--prefix", "--config", "--workspace", "--dir", "-p", "--project"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
/** Commands that only prepare the next one. */
const SETUP = new Set(["cd", "export", "set", "source", ".", "true", ":", "echo", "printf", "mkdir", "unset", "pushd", "popd", "trap", "wait"]);
const PROGRAM = /^[A-Za-z0-9][\w.+-]{0,39}$/;
const WORD = /^[A-Za-z][\w:.-]{0,39}$/;

export function commandLabel(text: string): string {
  const labels = segments(text).map(segmentLabel).filter((label) => label !== null);
  const label = labels.find(heavyLabel) ?? labels.find((label) => !SETUP.has(label)) ?? labels[0] ?? "other";
  return redactTokens(label);
}

function segmentLabel(words: readonly string[]): string | null {
  const rest = [...words];
  for (;;) {
    const word = rest[0];
    if (word === undefined) return null;
    if (/^[A-Za-z_]\w*=/.test(word) || ["then", "do", "else", "if", "while", "!", "time", "nohup", "command", "exec", "env"].includes(word)) rest.shift();
    else if (word === "timeout" || word === "nice" || word === "sudo") {
      rest.shift();
      while (rest[0]?.startsWith("-")) if (/^-[nksug]$/.test(rest.shift()!)) rest.shift();
      if (word === "timeout") rest.shift();
    } else if (word === "systemd-run" && rest.includes("--")) rest.splice(0, rest.indexOf("--") + 1);
    else break;
  }
  const program = rest.shift()!.split("/").at(-1)!;
  if (!PROGRAM.test(program)) return "other";
  if (SHELLS.has(program)) {
    const script = rest.findIndex((word) => !word.startsWith("-"));
    if (script === -1) return program;
    // `bash -c <text>` runs the text. Without -c, the first word is a script file.
    if (rest.slice(0, script).some((word) => /^-\w*c$/.test(word))) return commandLabel(rest[script]!);
    const file = rest[script]!.split("/").at(-1)!;
    return PROGRAM.test(file) ? `${program} ${file}` : program;
  }
  if (!RUNNERS.has(program)) return program;
  const names = [program];
  let wanted = 1;
  while (rest.length > 0 && wanted > 0) {
    const word = rest.shift()!;
    if (word === "-m" && program.startsWith("python")) continue;
    if (word.startsWith("-")) {
      if (VALUE_OPTIONS.has(word)) rest.shift();
      continue;
    }
    if (!WORD.test(word)) break;
    names.push(word);
    wanted = RUN_WORDS.has(word) ? 1 : wanted - 1;
  }
  return names.join(" ");
}

/** The words of each simple command. Quotes keep a word together. The lines of a here-document are data, so they do not count. */
function segments(text: string): string[][] {
  const result: string[][] = [[]];
  let word: string | null = null;
  let quote: string | null = null;
  const endWord = () => {
    if (word !== null) result.at(-1)!.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    if (result.at(-1)!.length > 0) result.push([]);
  };
  const source = text.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)??\s*\2(?=\n|$)/g, "$3");
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote !== null) {
      if (char === quote) quote = null;
      else word = (word ?? "") + char;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === "\\") {
      index += 1;
      if (source[index] !== "\n") word = (word ?? "") + (source[index] ?? "");
    } else if (char === "#" && word === null) {
      while (index + 1 < source.length && source[index + 1] !== "\n") index += 1;
    } else if (/[;&|\n(){}]/.test(char)) {
      // `2>&1` and `&>` are redirections, not the end of a command.
      if (char === "&" && (source[index - 1] === ">" || source[index + 1] === ">")) word = (word ?? "") + char;
      else endSegment();
    } else if (/\s/.test(char)) endWord();
    else word = (word ?? "") + char;
  }
  endSegment();
  return result.filter((words) => words.length > 0);
}
