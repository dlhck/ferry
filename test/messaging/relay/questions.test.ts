import { expect, test } from "bun:test";
import { runCli } from "../../../src/cli.ts";
import { writeClientConfig, writeCredential } from "../../../src/messaging/client/credential.ts";
import { deliver, dispatchFor, pair, request, tempDir } from "./helpers.ts";

const path = "/v1/me/questions";

test("only an enrolled owner can change their setting, across their devices", async () => {
  const { w, aliceDevice, bobDevice } = await pair();
  const second = await w.addDevice(bobDevice);
  expect((await w.call("POST", path, { body: { mode: "block" } })).status).toBe(401);
  for (const body of [{ mode: "off" }, { mode: "block", ownerId: aliceDevice.ownerId }]) {
    expect((await w.call("POST", path, { device: bobDevice, body })).status).toBe(400);
  }
  expect(await w.ok("GET", path, undefined, bobDevice)).toMatchObject({ mode: "allow" });
  await w.ok("POST", path, { mode: "block" }, bobDevice);
  expect(await w.ok("GET", path, undefined, second)).toMatchObject({ mode: "block" });
  expect(await w.ok("GET", path, undefined, aliceDevice)).toMatchObject({ mode: "allow" });
});

test("a block prevents automatic joins, reassignments and constraint questions", async () => {
  const { w, alice, bob, conversation } = await pair();
  await w.ok("POST", path, { mode: "block" }, bob.device);
  const separate = await w.conversation(alice, "Checkout");
  for (const to of [bob.address, bob.id]) {
    expect((await w.send(alice, separate, { kind: "request", to, body: "Ready?" })).status).toBe(403);
  }
  expect((await w.send(alice, conversation, { kind: "request", to: "bob", body: "Ready?" })).status).toBe(403);
  const other = (await w.register(alice.device)).me;
  const id = await request(w, alice, other, separate);
  await w.ok("POST", `/v1/requests/${id}/action`, {
    sessionId: alice.id, action: "reassign", expectedGeneration: 1, to: bob.address,
  }, alice.device, 403);
  expect(w.receiptOf(id, other.id).state).toBe("stored");
  expect(w.store.db.query("SELECT 1 FROM memberships WHERE session_id = ? AND conversation_id = ?").get(bob.id, separate)).toBeNull();
  const created = await w.ok("POST", `/v1/conversations/${conversation}/constraints`, { sessionId: bob.id, text: "Wait for review." }, bob.device, 201);
  await w.ok("POST", `/v1/constraints/${created.constraint.id}/action`, {
    sessionId: alice.id, action: "request-resolution", evidence: "Approved.",
  }, alice.device, 403);
  expect(w.store.db.query("SELECT count(*) AS n FROM requests").get()).toEqual({ n: 1 });
  expect(w.store.db.query("SELECT 1 FROM receipts WHERE recipient_session_id = ? AND wake = 1").get(bob.id)).toBeNull();
  await w.ok("POST", path, { mode: "allow" }, bob.device);
  await request(w, alice, bob, separate);
});

test("a teammate cannot reassign a question back to a blocked sender's other session", async () => {
  const { w, alice, bob, conversation } = await pair();
  const other = (await w.register(bob.device)).me;
  const reassign = (id: string) => w.call("POST", `/v1/requests/${id}/action`, {
    body: { sessionId: alice.id, action: "reassign", expectedGeneration: 1, to: other.address },
    device: alice.device,
  });
  const before = await request(w, bob, alice, conversation);
  expect((await reassign(before)).status).toBe(200);
  await w.ok("POST", path, { mode: "block" }, bob.device);
  expect(w.receiptOf(before, other.id).state).toBe("superseded");
  const after = await request(w, bob, alice, conversation);
  expect((await reassign(after)).status).toBe(403);
});

test("blocking declines pending and delivered questions but preserves acknowledged work and same-owner requests", async () => {
  const { w, alice, bob, conversation } = await pair();
  const pending = await request(w, alice, bob, conversation);
  const delivered = await request(w, alice, bob, conversation);
  await deliver(w, bob, delivered);
  const accepted = await request(w, alice, bob, conversation);
  await w.ok("POST", "/v1/messages/ack", { sessionId: bob.id, items: [{ id: accepted, generation: 1 }] }, bob.device);
  const outgoing = await request(w, bob, alice, conversation);
  expect(await w.ok("POST", path, { mode: "block" }, bob.device)).toMatchObject({ mode: "block", declined: 2 });
  for (const id of [pending, delivered]) {
    expect(w.receiptOf(id, bob.id).state).toBe("superseded");
    expect((await dispatchFor(w, bob, id)).body).toEqual({ decision: "drop", reason: "request-closed" });
    expect((await w.ok("GET", `/v1/messages/${id}?sessionId=${alice.id}`, undefined, alice.device)).message.request)
      .toMatchObject({ status: "closed", outcome: "declined", generation: 2 });
  }
  const own = (await w.register(bob.device)).me;
  await request(w, bob, own, conversation);
  expect((await w.send(bob, conversation, { kind: "answer", body: "Yes.", answers: accepted, generation: 1 })).status).toBe(201);
  expect((await w.send(alice, conversation, { kind: "answer", body: "Yes.", answers: outgoing, generation: 1 })).status).toBe(201);
});

test("the CLI reads and changes the setting with the enrolled device", async () => {
  const { w, bobDevice } = await pair();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => w.relay.handle(req) });
  try {
    const home = tempDir();
    writeCredential(home, bobDevice.credential);
    writeClientConfig(home, { schemaVersion: 1, relayUrl: server.url.origin, deviceId: bobDevice.deviceId, ownerLogin: bobDevice.login });
    const output: string[] = [];
    for (const args of [["block"], [], ["allow"]]) {
      await runCli(["messaging", "questions", ...args], { home: () => home, writeLine: (line) => output.push(line) });
    }
    expect(output.map((line) => JSON.parse(line).mode)).toEqual(["block", "block", "allow"]);
  } finally {
    server.stop(true);
  }
});
