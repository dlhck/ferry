/**
 * The short name of a shell command, such as `bun test`. The history and the
 * reports of the command queue have only this name, because the full text of
 * a command can hold a secret. A name has a program, and for a known runner
 * also its subcommand or script. It never has another argument. A line with
 * more than one program and no heavy one has the names of its parts.
 */

import { createHash } from "node:crypto";
import { redactTokens } from "../manifest.ts";
import { heavyLabel, longRunningLabel } from "./scheduler.ts";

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
/** Programs that run a script file or a text. Without the name of a file, the name does not say what runs. */
const INTERPRETERS = new Set(["python", "python3", "node", "deno", "bun", "tsx", "ruby", "perl", "php"]);
/** Small tools around another command. The words after `--` are files or patterns for them. */
const TOOLS = new Set([
  "ls", "cat", "head", "tail", "grep", "egrep", "rg", "sed", "awk", "sort", "uniq", "wc", "cut", "tr", "tee", "jq", "diff", "rm", "cp", "mv", "ln",
  "touch", "chmod", "sleep", "pwd", "which", "date",
]);
/** A longer line has only the first names. */
const MAX_NAMES = 3;
const PROGRAM = /^[A-Za-z0-9][\w.+-]{0,39}$/;
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const WORD = /^[A-Za-z][\w:.-]{0,39}$/;

export function commandLabel(text: string): string {
  return label(text, new Map());
}

/** Says if two commands are the same. The hook and the process list can have different quotes and spaces for one command, so those do not count. */
export function commandHash(text: string): string {
  return createHash("sha256").update(text.replace(/['"\\\s]+/g, " ").trim()).digest("hex");
}

/** Whether runs with this name are runs of the same command. If not, their history says nothing about the next run. */
export function identifies(label: string): boolean {
  const last = label.split(" ").at(-1)!;
  if (label.includes(" ")) return !RUN_WORDS.has(last);
  return !["other", "npx", "bunx", "uvx"].includes(label) && ![SETUP, TOOLS, SHELLS, INTERPRETERS].some((names) => names.has(label));
}

/** `variables` has the variables that the text set before this part. */
function label(text: string, variables: Map<string, string>): string {
  const labels = segments(text).map((words) => segmentLabel(words, variables)).filter((name) => name !== null);
  const names = [...new Set(labels.filter(identifies))];
  const joined = names.length > MAX_NAMES ? [...names.slice(0, MAX_NAMES), "…"].join(" + ") : names.join(" + ");
  // A dev server decides how long the line runs, so it also names the line.
  const name = labels.find(heavyLabel) ?? names.find(longRunningLabel) ?? (joined || (labels.find((name) => !SETUP.has(name)) ?? labels[0] ?? "other"));
  return redactTokens(name);
}

function segmentLabel(words: readonly string[], variables: Map<string, string>): string | null {
  const rest = [...words];
  const assignments = rest[0] === "export" ? rest.slice(1) : rest;
  if (assignments.length > 0 && assignments.every((word) => ASSIGNMENT.test(word))) {
    for (const word of assignments) variables.set(word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1));
  }
  let expanded = false;
  for (;;) {
    const word = rest[0];
    // The words of `for` and `case` are data, and the command comes in a later part.
    if (word === undefined || ["for", "case", "select", "done", "fi", "esac"].includes(word)) return null;
    // Only the program: a variable in another place can hold a secret.
    const value = expanded ? undefined : variables.get(/^\$(\w+)$/.exec(word)?.[1] ?? "");
    if (value !== undefined) {
      expanded = true;
      rest.splice(0, 1, ...value.split(/\s+/).filter(Boolean));
    } else if (ASSIGNMENT.test(word) || ["then", "do", "else", "elif", "if", "while", "until", "!", "time", "nohup", "command", "exec", "env"].includes(word)) rest.shift();
    else if (word === "timeout" || word === "nice" || word === "sudo") {
      rest.shift();
      while (rest[0]?.startsWith("-")) if (/^-[nksug]$/.test(rest.shift()!)) rest.shift();
      if (word === "timeout") rest.shift();
    } else if (word === "systemd-run" && rest.includes("--")) rest.splice(0, rest.indexOf("--") + 1);
    else break;
  }
  const program = rest.shift()!.split("/").at(-1)!;
  if (!RUNNERS.has(program) && !SHELLS.has(program) && !TOOLS.has(program) && rest.includes("--")) {
    // A program that Ferry does not know can be a wrapper of the command after `--`.
    const wrapped = segmentLabel(rest.slice(rest.indexOf("--") + 1), variables);
    if (wrapped !== null && heavyLabel(wrapped)) return wrapped;
  }
  // `test -f file` of the shell is not a test runner.
  if (!PROGRAM.test(program) || program === "test") return "other";
  if (SHELLS.has(program)) {
    const script = rest.findIndex((word) => !word.startsWith("-"));
    if (script === -1) return program;
    // `bash -c <text>` runs the text. Without -c, the first word is a script file.
    if (rest.slice(0, script).some((word) => /^-\w*c$/.test(word))) return label(rest[script]!, variables);
    const file = rest[script]!.split("/").at(-1)!;
    return PROGRAM.test(file) ? `${program} ${file}` : program;
  }
  const interpreter = INTERPRETERS.has(program);
  if (!RUNNERS.has(program) && !interpreter) return program;
  const names = [program];
  let wanted = 1;
  while (rest.length > 0 && wanted > 0) {
    const word = rest.shift()!;
    // The program text comes from an argument or from the standard input.
    if (interpreter && ["-", "-c", "-e", "--eval"].includes(word)) break;
    if (word === "-m" && program.startsWith("python")) continue;
    if (word.startsWith("-")) {
      if (VALUE_OPTIONS.has(word)) rest.shift();
      continue;
    }
    const name = interpreter ? word.split("/").at(-1)! : word;
    if (!WORD.test(name)) break;
    names.push(name);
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
  const source = text.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)??\s*\2(?=\n|$)/g, "$3").replace(/\$\{(\w+)\}(?!\w)/g, "$$$1");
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
