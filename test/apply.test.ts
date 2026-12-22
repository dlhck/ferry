import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ApplyError, apply, commitApply, planApply } from "../src/apply.ts";
import { BUILTIN_HARNESSES } from "../src/registry/builtin.ts";

const roots: string[] = [];
const ownedSkillRoots = [".agents/skills", ".claude/skills"] as const;
const sharedSkillRoots = [".codex/skills", ".pi/agent/skills", ".cursor/skills"] as const;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(label: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `ferry-${label}-`)));
  roots.push(root);
  return root;
}

function write(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

/** The store copy of each builtin instruction file. */
const storeInstructions = (checkout: string) => ({
  "AGENTS.md": join(checkout, "AGENTS.md"),
  ".claude/CLAUDE.md": join(checkout, "instructions", ".claude", "CLAUDE.md"),
  ".codex/AGENTS.md": join(checkout, "instructions", ".codex", "AGENTS.md"),
  ".pi/agent/AGENTS.md": join(checkout, "instructions", ".pi", "agent", "AGENTS.md"),
});

/** A checkout with each builtin instruction file, or with only the files in `instructions`. */
function makeCheckout(
  skills: readonly string[] = ["tdd", "unslop"],
  instructions: readonly string[] = Object.keys(storeInstructions("")),
): string {
  const checkout = makeRoot("store");
  for (const name of skills) write(join(checkout, "skills", name, "SKILL.md"), name);
  const copies: Record<string, string> = storeInstructions(checkout);
  for (const file of instructions) write(copies[file]!, `instructions of ${file}`);
  return checkout;
}

describe("apply plan and commit", () => {
  test("every managed harness sees the same snapshot names", () => {
    const checkout = makeCheckout();
    const home = makeRoot("home");

    const plan = planApply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });
    expect(plan.actions.filter((action) => action.kind === "create-symlink")).toHaveLength(8);
    commitApply(plan);

    for (const root of ownedSkillRoots) {
      expect(readdirSync(join(home, root)).sort()).toEqual(["tdd", "unslop"]);
      for (const name of ["tdd", "unslop"]) {
        expect(realpathSync(join(home, root, name))).toBe(join(checkout, "skills", name));
      }
    }
    for (const root of sharedSkillRoots) {
      expect(existsSync(join(home, root))).toBe(false);
    }
    for (const [file, copy] of Object.entries(storeInstructions(checkout))) {
      expect(realpathSync(join(home, file))).toBe(copy);
    }
  });

  test("leftover store links in shared skill roots are removed", () => {
    const checkout = makeCheckout(["unslop"]);
    const home = makeRoot("home");
    const leftover = join(home, ".codex", "skills", "unslop");
    const official = join(home, ".codex", "skills", ".system", "SKILL.md");
    mkdirSync(dirname(leftover), { recursive: true });
    symlinkSync(join(checkout, "skills", "unslop"), leftover);
    write(official, "codex system skill");

    const plan = planApply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });
    expect(plan.actions).toContainEqual({
      kind: "delete-managed-name",
      harness: "Codex",
      path: leftover,
      name: "unslop",
    });
    commitApply(plan);

    expect(existsSync(leftover)).toBe(false);
    expect(readFileSync(official, "utf8")).toBe("codex system skill");
    expect(realpathSync(join(home, ".agents", "skills", "unslop"))).toBe(
      join(checkout, "skills", "unslop"),
    );
  });

  test("the Codex system skills are never linked and leftover links to them are removed", () => {
    const checkout = makeCheckout(["unslop", ".system"]);
    const home = makeRoot("home");
    const leftovers = [...ownedSkillRoots, ".pi/agent/skills", ".cursor/skills"].map((root) =>
      join(home, root, ".system"),
    );
    for (const leftover of leftovers) {
      mkdirSync(dirname(leftover), { recursive: true });
      symlinkSync(join(checkout, "skills", ".system"), leftover);
    }
    const official = join(home, ".codex", "skills", ".system", "SKILL.md");
    write(official, "codex system skill");

    const plan = planApply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(plan.actions.filter((action) => action.path.endsWith(".system"))).toEqual(
      leftovers.map((path) => expect.objectContaining({ kind: "delete-managed-name", path })),
    );
    commitApply(plan);

    for (const leftover of leftovers) expect(existsSync(leftover)).toBe(false);
    expect(readFileSync(official, "utf8")).toBe("codex system skill");
  });

  test("a deleted snapshot name is planned and removed", () => {
    const checkout = makeCheckout();
    const home = makeRoot("home");
    commitApply(planApply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES }));
    rmSync(join(checkout, "skills", "tdd"), { recursive: true });

    const plan = planApply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(plan.actions.filter((action) => action.kind === "delete-managed-name")).toHaveLength(2);
    commitApply(plan);
    for (const root of ownedSkillRoots) expect(existsSync(join(home, root, "tdd"))).toBe(false);
  });

  test("dry-run returns the plan without writing", () => {
    const checkout = makeCheckout();
    const home = makeRoot("home");

    const plan = apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES, dryRun: true });

    expect(plan.actions.length).toBeGreaterThan(0);
    expect(readdirSync(home)).toEqual([]);
  });

  test("a live non-empty skill directory refuses before any write", () => {
    const checkout = makeCheckout(["unslop"]);
    const home = makeRoot("home");
    write(join(home, ".claude", "skills", "unslop", "local.md"), "box copy");

    const plan = planApply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(plan.actions).toContainEqual({
      kind: "refuse-live-directory",
      harness: "Claude",
      path: join(home, ".claude", "skills", "unslop"),
    });
    expect(() => commitApply(plan)).toThrow(ApplyError);
    expect(existsSync(join(home, ".agents"))).toBe(false);
    expect(readFileSync(join(home, ".claude", "skills", "unslop", "local.md"), "utf8")).toBe(
      "box copy",
    );
  });

  test("force moves a live directory to a backup outside the skill root, then links", () => {
    const checkout = makeCheckout(["unslop"]);
    const home = makeRoot("home");
    const live = join(home, ".claude", "skills", "unslop");
    const backup = join(home, ".ferry", "backups", "20260828T101112Z", "claude", "unslop");
    write(join(live, "local.md"), "box copy");

    const plan = planApply({
      checkout,
      targetHome: home,
      harnesses: BUILTIN_HARNESSES,
      force: true,
      timestamp: "20260828T101112Z",
    });
    const action = plan.actions.find(
      (candidate) => candidate.kind === "backup-and-link" && candidate.path === live,
    );
    expect(action).toEqual({
      kind: "backup-and-link",
      harness: "Claude",
      path: live,
      target: join(checkout, "skills", "unslop"),
      backupPath: backup,
    });

    commitApply(plan);

    expect(realpathSync(live)).toBe(join(checkout, "skills", "unslop"));
    expect(readFileSync(join(backup, "local.md"), "utf8")).toBe("box copy");
    expect(readdirSync(join(home, ".claude", "skills"))).toEqual(["unslop"]);
    expect(existsSync(join(checkout, "skills", "unslop", "local.md"))).toBe(false);
  });

  test("a wrong symlink is repaired", () => {
    const checkout = makeCheckout(["unslop"]);
    const home = makeRoot("home");
    const old = makeRoot("old-store");
    write(join(old, "SKILL.md"), "old");
    const path = join(home, ".claude", "skills", "unslop");
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(old, path);

    const plan = planApply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(plan.actions).toContainEqual({
      kind: "repair-symlink",
      harness: "Claude",
      path,
      target: join(checkout, "skills", "unslop"),
    });
    commitApply(plan);
    expect(readlinkSync(path)).toBe(join(checkout, "skills", "unslop"));
  });

  test("unmanaged extras are reported and preserved", () => {
    const checkout = makeCheckout(["unslop"]);
    const home = makeRoot("home");
    const extra = join(home, ".cursor", "skills", "local-only", "SKILL.md");
    write(extra, "local");

    const plan = apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(plan.unmanaged).toContainEqual({
      harness: "Cursor Agent",
      path: dirname(extra),
      name: "local-only",
    });
    expect(readFileSync(extra, "utf8")).toBe("local");
  });

  test("auth, sessions, and logs beside managed paths stay unchanged", () => {
    const checkout = makeCheckout(["unslop"]);
    const home = makeRoot("home");
    const state = {
      ".claude/.credentials.json": "claude auth",
      ".codex/auth.json": "codex auth",
      ".pi/agent/sessions/run.jsonl": "pi session",
      ".cursor/logs/agent.log": "cursor log",
    };
    for (const [path, body] of Object.entries(state)) write(join(home, path), body);

    apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    for (const [path, body] of Object.entries(state)) {
      expect(readFileSync(join(home, path), "utf8")).toBe(body);
    }
  });

  test("a commit failure stops at the named harness", () => {
    const checkout = makeCheckout(["unslop"]);
    const home = makeRoot("home");
    writeFileSync(join(home, ".claude"), "blocks the Claude directory");
    const plan = planApply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(() => commitApply(plan)).toThrow(
      expect.objectContaining({ code: "commit-failed", harness: "Claude" }),
    );
    expect(lstatSync(join(home, ".agents", "skills", "unslop")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(home, ".codex"))).toBe(false);
  });
});

describe("Claude subagent and command roots", () => {
  test("a root in the checkout links whole, and a root it lacks is not linked", () => {
    const checkout = makeCheckout();
    write(join(checkout, "roots", ".claude", "agents", "reviewer.md"), "review agent");
    const home = makeRoot("home");

    const plan = apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(plan.actions).toContainEqual({
      kind: "create-symlink",
      harness: "Claude",
      path: join(home, ".claude", "agents"),
      target: join(checkout, "roots", ".claude", "agents"),
    });
    expect(readFileSync(join(home, ".claude", "agents", "reviewer.md"), "utf8")).toBe("review agent");
    expect(existsSync(join(home, ".claude", "commands"))).toBe(false);
  });

  test("a live root refuses without force and moves to a backup with force", () => {
    const checkout = makeCheckout();
    write(join(checkout, "roots", ".claude", "commands", "ship.md"), "ship");
    const home = makeRoot("home");
    const live = join(home, ".claude", "commands");
    write(join(live, "local.md"), "box copy");

    expect(() => apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES })).toThrow(
      ApplyError,
    );

    apply({
      checkout,
      targetHome: home,
      harnesses: BUILTIN_HARNESSES,
      force: true,
      timestamp: "20260828T101112Z",
    });

    const backup = join(home, ".ferry", "backups", "20260828T101112Z", "claude", ".claude", "commands");
    expect(readFileSync(join(backup, "local.md"), "utf8")).toBe("box copy");
    expect(realpathSync(live)).toBe(join(checkout, "roots", ".claude", "commands"));
  });
});

describe("off harnesses", () => {
  test("a local apply removes the links into the checkout and keeps the other files", () => {
    const checkout = makeCheckout(["tdd"]);
    const home = makeRoot("home");
    apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });
    write(join(home, ".pi", "agent", "settings.json"), "{}");

    const pi = BUILTIN_HARNESSES.filter((harness) => harness.id === "pi");
    const plan = apply({
      checkout,
      targetHome: home,
      harnesses: BUILTIN_HARNESSES.filter((harness) => harness.id !== "pi"),
      offHarnesses: pi,
    });

    expect(plan.actions).toEqual([
      {
        kind: "delete-managed-link",
        harness: "Pi",
        path: join(home, ".pi", "agent", "AGENTS.md"),
        expectedTarget: storeInstructions(checkout)[".pi/agent/AGENTS.md"],
      },
    ]);
    expect(existsSync(join(home, ".pi", "agent", "AGENTS.md"))).toBe(false);
    expect(readFileSync(join(home, ".pi", "agent", "settings.json"), "utf8")).toBe("{}");
    expect(realpathSync(join(home, ".codex", "AGENTS.md"))).toBe(storeInstructions(checkout)[".codex/AGENTS.md"]);
  });
});

describe("instruction files", () => {
  test("link only the files that the checkout has, each to its own copy", () => {
    const checkout = makeCheckout(["tdd"], [".claude/CLAUDE.md"]);
    const home = makeRoot("home");

    const plan = apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8")).toBe("instructions of .claude/CLAUDE.md");
    for (const file of ["AGENTS.md", ".codex/AGENTS.md", ".pi/agent/AGENTS.md"]) {
      expect(existsSync(join(home, file))).toBe(false);
    }
    expect(plan.managed.instructionFiles).toEqual([".claude/CLAUDE.md"]);
  });

  test("remove a link of an earlier Ferry to the copy of AGENTS.md when the checkout has no file of its own", () => {
    const checkout = makeCheckout(["tdd"], ["AGENTS.md"]);
    const home = makeRoot("home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(join(checkout, "AGENTS.md"), join(home, ".claude", "CLAUDE.md"));
    // A file of the user stays.
    write(join(home, ".codex", "AGENTS.md"), "own codex rules");

    const plan = apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(plan.actions).toContainEqual({
      kind: "delete-managed-link",
      harness: "Claude",
      path: join(home, ".claude", "CLAUDE.md"),
      expectedTarget: join(checkout, "AGENTS.md"),
    });
    expect(existsSync(join(home, ".claude", "CLAUDE.md"))).toBe(false);
    expect(realpathSync(join(home, "AGENTS.md"))).toBe(join(checkout, "AGENTS.md"));
    expect(readFileSync(join(home, ".codex", "AGENTS.md"), "utf8")).toBe("own codex rules");
  });

  test("link the Codex file to the copy of AGENTS.md when the checkout has no Codex file, and give Claude and Pi none", () => {
    const checkout = makeCheckout(["tdd"], ["AGENTS.md"]);
    const home = makeRoot("home");

    const plan = apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(realpathSync(join(home, ".codex", "AGENTS.md"))).toBe(join(checkout, "AGENTS.md"));
    // Claude and Pi load ~/AGENTS.md for each project below the home, so a link would load it two times.
    expect(existsSync(join(home, ".claude", "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(home, ".pi", "agent", "AGENTS.md"))).toBe(false);
    expect(plan.managed.instructionFiles).toEqual(["AGENTS.md", ".codex/AGENTS.md"]);
    expect(planApply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES }).actions).toEqual([]);
  });

  test("keep a Codex link that the user made to ~/AGENTS.md", () => {
    const checkout = makeCheckout(["tdd"], ["AGENTS.md"]);
    const home = makeRoot("home");
    mkdirSync(join(home, ".codex"), { recursive: true });
    symlinkSync("../AGENTS.md", join(home, ".codex", "AGENTS.md"));

    const plan = apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(readlinkSync(join(home, ".codex", "AGENTS.md"))).toBe("../AGENTS.md");
    expect(plan.managed.instructionFiles).toEqual(["AGENTS.md"]);
  });

  test("move a link of an earlier Ferry to the copy of the file when the checkout has it", () => {
    const checkout = makeCheckout(["tdd"]);
    const home = makeRoot("home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(join(checkout, "AGENTS.md"), join(home, ".claude", "CLAUDE.md"));

    apply({ checkout, targetHome: home, harnesses: BUILTIN_HARNESSES });

    expect(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8")).toBe("instructions of .claude/CLAUDE.md");
  });
});
