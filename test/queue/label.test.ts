import { describe, expect, test } from "bun:test";
import { commandLabel } from "../../src/queue/label.ts";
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
    ["ls; git status", "ls"],
    // The heavy command of a line names it.
    ["git status && bun test", "bun test"],
    // The lines of a here-document are data.
    ["cat > run.sh <<'EOF'\nbun test\nEOF\nls", "cat"],
    ["", "other"],
  ])("%s", (text, label) => {
    expect(commandLabel(text)).toBe(label);
  });

  test("an argument never reaches the name", () => {
    for (const text of ["curl -H 'Authorization: Bearer abc123' https://x.example", "mysql -phunter2 app", "TOKEN=hunter2 deploy hunter2", "node 'hunter2 x'", "'hunter2 with space'"]) {
      expect(commandLabel(text)).not.toMatch(/hunter2|abc123|Bearer/);
    }
    const token = `ghp_${"a".repeat(36)}`;
    expect(commandLabel(`npx ${token}`)).not.toContain(token);
  });

  test("a dev server is not heavy, because it runs until someone stops it", () => {
    expect(["bun test", "npm run build", "tsc", "npm run test:unit"].map(heavyLabel)).toEqual([true, true, true, true]);
    expect(["next dev", "npm run build:watch", "npm start", "git status", "latest"].map(heavyLabel)).toEqual([false, false, false, false, false]);
  });
});
