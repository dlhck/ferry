import { describe, expect, test } from "bun:test";
import { runCli } from "../../../src/cli.ts";
import { openConversation, sendRequest, useSystem, waitFor } from "../harness/system.ts";

describe("owner review", () => {
  const system = useSystem();

  test("only the owner's text reaches the sender and shared history", async () => {
    const alice = await system().startSession("alice", "claude");
    const bob = await system().startSession("bob", "codex");
    const participant = system().participant("bob");
    const output: string[] = [];
    const errors: string[] = [];
    const cli = (args: string[], input = "") => runCli(["messaging", ...args], {
      home: () => participant.home.home, readStdin: async () => input, writeLine: (line) => output.push(line),
    }, { renderError: (message) => errors.push(message), setExitCode: () => {} });
    await cli(["answers", "review"]);
    await cli(["answers"]);
    expect(output.map((line) => JSON.parse(line).mode)).toEqual(["review", "review"]);
    const conversation = await openConversation(alice, [bob]);
    const id = await sendRequest(alice, conversation.id, bob.address, "Is checkout ready?");
    const question = await waitFor(() => bob.envelopes().find((item) => item.id === id), { what: "the question" });
    expect(question.text).toContain("ferry messaging answer");
    expect(question.text).not.toContain("Answer it with ferry_send");
    await bob.tool("ferry_ack", { items: [{ id, generation: 1 }] });
    const draft = "Private draft from the agent";
    const result = await bob.tool("ferry_send", { conversation: conversation.id, kind: "answer", answers: id, generation: 1, body: draft });
    expect(result.error?.code).toBe("forbidden");
    expect(result.guidance).toContain("ferry messaging answer");
    const args = ["answer", id, "--generation", "1"];
    await cli(args, `ghp_${"a".repeat(36)}`);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("token");
    expect(output.join("")).not.toContain("ghp_");
    await cli(args, "The public build passed.\n");
    expect(errors).toHaveLength(1);
    expect(output.join("")).not.toContain("The public build passed.");
    const answer = await waitFor(() => alice.envelopes().find((item) => item.kind === "answer"), { what: "the reviewed answer" });
    expect(answer.text).toContain("The public build passed.");
    const history = await alice.tool("ferry_history", { conversation: conversation.id });
    expect(JSON.stringify(history.result)).not.toContain(draft);
    expect(system().logs().join("")).not.toContain(draft);
  }, 30_000);

  test("a queued answer cannot bypass review after a disconnect", async () => {
    const alice = await system().startSession("alice", "claude");
    const bob = await system().startSession("bob", "codex");
    const { id: conversation } = await openConversation(alice, [bob]);
    const id = await sendRequest(alice, conversation, bob.address, "Is checkout ready?");
    await waitFor(() => bob.envelopes().find((item) => item.id === id), { what: "the question" });
    await bob.tool("ferry_ack", { items: [{ id, generation: 1 }] });
    system().proxy.setMode("refuse");
    const queued = await bob.tool("ferry_send", { conversation, kind: "answer", answers: id, generation: 1, body: "Offline draft" });
    expect(queued.result!.state).toBe("queued-offline");
    const policy = await system().participant("bob").http.post("/v1/me/answers", { mode: "review" });
    expect(policy.status).toBe(200);
    system().proxy.setMode("pass");
    await waitFor(async () => (await bob.tool("ferry_receipts", {})).result?.queued.length === 0, {
      clock: system().clock, advanceMs: 1000, what: "the worker to process the queued answer",
    });
    const history = await alice.tool("ferry_history", { conversation, message: id });
    expect(history.result!.message.request.status).toBe("acknowledged");
    expect(alice.envelopes()).toHaveLength(0);
  }, 30_000);
});
