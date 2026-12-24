import { describe, expect, test } from "bun:test";
import { commandHash, commandLabel, identifies } from "../../src/queue/label.ts";
import { heavyLabel } from "../../src/queue/scheduler.ts";

describe("commandLabel", () => {
  test.each([
    ["bun test test/ps.test.ts --timeout 5000", "bun test"],
    ["cd /home/user/app && FOO=1 bun run typecheck 2>&1 | tail -5", "bun run typecheck"],
    ["pnpm --filter web run build", "pnpm run build"],
    ["timeout -k 5 60 npx vitest run", "npx vitest"],
    ["systemd-run --user --scope -p MemoryMax=2G -- bun test", "bun test"],
    ["./node_modules/.bin/tsc --noEmit", "tsc"],
    ["bash scripts/check.sh --all", "bash check.sh"],
    ["bash -lc 'cd app && cargo build'", "cargo build"],
    ["python3 -m pytest tests", "python3 pytest"],
    ["ls; git status", "git status"],
    // The wrapper is in a variable, and the command is after `--`.
    [`W="/home/user/bin/wrapper test --lane x"; timeout 1500 $W --size normal -- bash -c "cd e2e && CI= bunx playwright test"`, "bunx playwright"],
    ["export W=/home/user/bin/wrapper && ${W} --size normal -- ./deploy.sh", "wrapper"],
    ["W=$W; $W x", "other"],
    ["test -f package.json && git status", "git status"],
    ["test -f package.json", "other"],
    // The word after `--` is a file or a pattern.
    ["grep -rn -- build src", "grep"],
    // The small edit does not name the script after it.
    ["cd e2e/tests; python3 - <<'E'\nopen('a')\nE\n./run-lane.sh x", "run-lane.sh"],
    ["python3 - hunter2 <<'E'\nE", "python3"],
    ["python3 scripts/seed.py --all", "python3 seed.py"],
    ["bun run scripts/seed.ts", "bun run seed.ts"],
    // Without a heavy name, all parts name the line, so `git status` alone has its own history.
    ["git status && ./run-lane.sh | tail -5", "git status + run-lane.sh"],
    ["git add a; git commit; git push; gh pr view", "git add + git commit + git push + …"],
    ["until ./ready.sh; do sleep 1; done", "ready.sh"],
    ["for file in build test; do ./check.sh $file; done; if true; then make; fi", "check.sh + make"],
    ["git status; npm run build:watch", "npm run build:watch"],
    // The heavy command of a line names it.
    ["git status && bun test", "bun test"],
    // The lines of a here-document are data.
    ["cat > run.sh <<'EOF'\nbun test\nEOF\nls", "cat"],
    ["", "other"],
  ])("%s", (text, label) => {
    expect(commandLabel(text)).toBe(label);
  });

  test("an argument never reaches the name", () => {
    for (const text of ["curl -H 'Authorization: Bearer abc123' https://x.example", "mysql -phunter2 app", "TOKEN=hunter2 deploy hunter2", "node 'hunter2 x'", "node -e hunter2", "T=hunter2; npx $T", "'hunter2 with space'"]) {
      expect(commandLabel(text)).not.toMatch(/hunter2|abc123|Bearer/);
    }
    const token = `ghp_${"a".repeat(36)}`;
    expect(commandLabel(`npx ${token}`)).not.toContain(token);
  });

  test("the hash ignores the quotes and spaces, and not the arguments", () => {
    expect(commandHash("'orch' 'test' '--lane' 'a b'")).toBe(commandHash('orch  test --lane "a b"'));
    expect(commandHash("orch test")).not.toBe(commandHash("orch status"));
  });

  test("a name that does not identify the command has no history", () => {
    expect(["other", "python3", "bash", "node", "bun run", "npx", "ls", "tail"].filter(identifies)).toEqual([]);
    expect(["bun test", "python3 seed.py", "tsc", "make", "git status + run-lane.sh"].every(identifies)).toBe(true);
  });

  test("a dev server is not heavy, because it runs until someone stops it", () => {
    expect(["bun test", "npm run build", "tsc", "npm run test:unit"].map(heavyLabel)).toEqual([true, true, true, true]);
    expect(["next dev", "npm run build:watch", "npm start", "git status", "latest"].map(heavyLabel)).toEqual([false, false, false, false, false]);
  });
});
