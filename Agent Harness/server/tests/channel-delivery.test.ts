import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config";
import type { ImessageInbound } from "../src/channels/imessageGateway";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import type { Act, Interpreter } from "../src/understanding/types";
import { testRuntime, type TestRuntime } from "./helpers";

const ALEX = "+13105550401", MAYA = "+13105550403", JORDAN = "+13105550404";
const act = (overrides: Partial<Act>): Act => ({
  intent: "pass_message", person: "Maya Patel", text: "the keys are here", answer: "none", task: "", change: "none", due: "", ...overrides,
});
const incoming = (extra: Partial<ImessageInbound> = {}): ImessageInbound => ({
  sender: ALEX, conversationId: "dm-a", messageId: "id-0", text: "tell Maya the keys are here", ...extra,
});
const seen: TestRuntime[] = [];
const temp: string[] = [];
afterEach(() => {
  for (const rt of seen.splice(0)) if (rt.db.open) rt.db.close();
  for (const d of temp.splice(0)) rmSync(d, { recursive: true, force: true });
});
function start(acts = [act({})], relay: "pending" | "instant" = "pending", dbPath = ":memory:", interpreter?: Interpreter) {
  const interpret = vi.fn<Interpreter["interpret"]>(async () => ({ acts, topic: "chat" }));
  const rt = testRuntime(new MockLLMClient([say("Okay.")]), {
    config: { dbPath, imessage: { ...config.imessage, relay } }, interpreter: interpreter ?? { interpret },
  });
  seen.push(rt);
  return { rt, interpret, send: (extra?: Partial<ImessageInbound>) => rt.imessage.handle(incoming(extra)) };
}
const hello = { sender: MAYA, conversationId: "dm-m", messageId: "id-1", text: "hi" };
const relayCount = (rt: TestRuntime) => (rt.db.prepare("SELECT COUNT(*) AS n FROM pending_relays").get() as { n: number }).n;

describe("Staff channel receipts and relay effects", () => {
  it("coalesces concurrent webhook replays before interpreting, queueing, or appending to the session", async () => {
    const { rt, interpret, send } = start();
    const results = await Promise.all(Array.from({ length: 25 }, () => send()));
    expect(interpret).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((r) => r.reply)).size).toBe(1);
    expect(relayCount(rt)).toBe(1);
    const delivered = await Promise.all(Array.from({ length: 5 }, () => send(hello)));
    expect(new Set(delivered.map((r) => r.reply)).size).toBe(1);
    expect(delivered[0].reply?.match(/the keys are here/g)).toHaveLength(1);
    expect((await send({ ...hello, messageId: "id-2" })).reply).not.toContain("the keys");
    expect(rt.memory!.transcript.list("crunch-tutor", "dm-a")).toHaveLength(2);
    expect(rt.memory!.transcript.list("crunch-tutor", "dm-m")).toHaveLength(4);
  });

  it.each(["pending", "instant"] as const)("one intent read twice is one %s delivery", async (mode) => {
    const { rt, send } = start([act({}), act({})], mode);
    const result = await send();
    if (mode === "pending") expect(relayCount(rt)).toBe(1);
    else expect(result.outbound).toHaveLength(1);
    expect(result.reply?.match(/the keys are here/gi)).toHaveLength(1);
  });

  it("keeps separate recipients and separate requests even when the message bodies match", async () => {
    const { rt, send } = start([act({}), act({ person: "Jordan Kim" })]);
    const text = "tell Maya and Jordan the keys are here";
    await send({ text });
    await send({ text, messageId: "another" });
    expect(relayCount(rt)).toBe(4);
  });

  it("rejects changed text, author or chat type on a reused id, but scopes ids to a conversation and provider", async () => {
    const { rt, send } = start();
    await send();
    for (const patch of [{ text: "tell Maya we're closed" }, { sender: JORDAN }, { chatType: "group" as const }]) {
      await expect(send(patch)).rejects.toMatchObject({ code: "conflict" });
    }
    expect(relayCount(rt)).toBe(1);
    await send({ conversationId: "different" });
    await send({ channel: "whatsapp" });
    expect(relayCount(rt)).toBe(3);
  });

  it("waits for the preceding turn in the same thread without blocking unrelated people", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const { send } = start([], "pending", ":memory:", {
      async interpret({ text }) {
        order.push(text);
        if (text === "first") await gate;
        return { topic: "chat", acts: [act({ intent: "list_tasks", person: "me" })] };
      },
    });
    const first = send({ text: "first" });
    const next = send({ text: "second", messageId: "2" });
    await send({ sender: JORDAN, conversationId: "elsewhere", text: "third", messageId: "3" });
    expect(order).toEqual(expect.arrayContaining(["first", "third"]));
    expect(order).not.toContain("second");
    release();
    await Promise.all([first, next]);
    expect(order.at(-1)).toBe("second");
  });

  it("persists the original result across a process restart without copying the text into its key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "along-receipt-"));
    temp.push(dir);
    const path = join(dir, "harness.db");
    const a = start(undefined, "pending", path);
    const first = await a.send();
    a.rt.db.close();
    const b = start(undefined, "pending", path);
    expect((await b.send()).reply).toBe(first.reply);
    expect(b.interpret).not.toHaveBeenCalled();
    expect(relayCount(b.rt)).toBe(1);
    expect(JSON.stringify(b.rt.db.prepare("SELECT message_key FROM channel_outcomes").all())).not.toMatch(/keys are here/);
  });
});
