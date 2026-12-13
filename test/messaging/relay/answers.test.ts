import { expect, test } from "bun:test";
import { pair, request } from "./helpers.ts";

const policy = "/v1/me/answers";

async function setup() {
  const { w, alice, bob, conversation } = await pair();
  const box = await w.addDevice(bob.device);
  const assignee = (await w.register(box)).me;
  const id = await request(w, alice, assignee, conversation);
  const path = `/v1/requests/${id}/answer`;
  const answer = { body: "The tests pass.", generation: 1 };
  const ack = () => w.ok("POST", "/v1/messages/ack", { sessionId: assignee.id, items: [{ id, generation: 1 }] }, box);
  return { w, alice, bob, conversation, assignee, box, id, path, answer, ack };
}

test("only direct enrollments can change answer review or publish an acknowledged answer for their owner", async () => {
  const { w, alice, bob, assignee, box, conversation, path, answer, id, ack } = await setup();
  expect(await w.ok("GET", policy, undefined, box)).toMatchObject({ mode: "allow" });
  await w.ok("POST", policy, { mode: "review", owner: alice.device.ownerId }, bob.device, 400);
  await w.ok("POST", policy, { mode: "review" }, bob.device);
  await w.ok("POST", policy, { mode: "allow" }, box, 403);
  expect(await w.ok("GET", policy, undefined, box)).toMatchObject({ mode: "review" });
  await w.ok("POST", path, answer, bob.device, 403);
  await ack();
  await w.ok("POST", path, answer, box, 403);
  await w.ok("POST", path, answer, alice.device, 403);
  await w.ok("POST", path, { ...answer, body: "https://user:password@example.com" }, bob.device, 400);
  const draft = { ...answer, kind: "answer", answers: id };
  expect((await w.send(assignee, conversation, draft)).status).toBe(403);
  expect((await w.send(assignee, conversation, { ...draft, reviewed: true })).status).toBe(400);
  expect(w.store.db.query("SELECT count(*) AS n FROM messages WHERE kind = 'answer'").get()).toEqual({ n: 0 });
  const result = await w.ok("POST", path, answer, bob.device, 201);
  expect(result.message).toMatchObject({ answers: id, body: answer.body, to: [{ id: alice.id }] });
  await w.ok("POST", path, answer, bob.device, 409);
  expect(w.receiptOf(id, assignee.id).state).toBe("answered");
});

test("review cannot publish a stale answer after reassignment or access loss", async () => {
  const { w, alice, bob, path, answer, id, ack } = await setup();
  await w.ok("POST", policy, { mode: "review" }, bob.device);
  await ack();
  await w.ok("POST", `/v1/requests/${id}/action`, {
    sessionId: alice.id, action: "reassign", expectedGeneration: 1, to: bob.address,
  }, alice.device);
  await w.ok("POST", path, answer, bob.device, 409);
  await w.ok("POST", "/v1/messages/ack", { sessionId: bob.id, items: [{ id, generation: 2 }] }, bob.device);
  w.github.grant("alice", "acme/vendure-cloud", "read");
  await w.ok("POST", path, { ...answer, generation: 2 }, bob.device, 403);
  expect(w.store.db.query("SELECT count(*) AS n FROM messages WHERE kind = 'answer'").get()).toEqual({ n: 0 });
});

test("review requires current access for both owners, even within the usual cache interval", async () => {
  const { w, bob, path, answer, ack } = await setup();
  await w.ok("POST", policy, { mode: "review" }, bob.device);
  await ack();
  w.github.unavailable = true;
  await w.ok("POST", path, answer, bob.device, 503);
  w.github.unavailable = false;
  w.github.grant("bob", "acme/vendure-cloud", "read");
  await w.ok("POST", path, answer, bob.device, 403);
});

test("returning to allow restores normal session answers", async () => {
  const { w, bob, assignee, conversation, answer, id, ack } = await setup();
  await w.ok("POST", policy, { mode: "review" }, bob.device);
  await ack();
  await w.ok("POST", policy, { mode: "allow" }, bob.device);
  expect((await w.send(assignee, conversation, { ...answer, kind: "answer", answers: id })).status).toBe(201);
});
