import { Agent, Runner } from "@openai/agents-core";
import type { AgentInputItem } from "@openai/agents-core";
import { ScriptedModel, assistantMessage } from "@openai/agents-core/testing";
import type { MongoClient } from "mongodb";
import { describe, expect, test, vi } from "vitest";
import { MongoDBSession } from "../src/index.js";

export type SessionContractHarness = {
  /** The client for the current test. */
  client: () => MongoClient;
  /** A database that holds only the current test's data. */
  database: () => string;
  supportsTransactions: () => boolean;
};

export const SESSIONS = "agent_sessions";
export const MESSAGES = "agent_messages";

export function user(text: string): AgentInputItem {
  return { type: "message", role: "user", content: text };
}

export function texts(items: Array<AgentInputItem | undefined>): unknown[] {
  return items.map((item) => (item as { content?: unknown })?.content);
}

/**
 * Behavior every `MongoDBSession` must show, whether its client is the in-memory fake or a real
 * server. Expectations follow the `Session` contract and the Python SDK's `MongoDBSession`.
 */
export function describeMongoDBSessionContract(
  harness: SessionContractHarness,
): void {
  const open = (sessionId = "contract") =>
    new MongoDBSession({
      client: harness.client(),
      database: harness.database(),
      sessionId,
    });
  const collection = (name: string) =>
    harness.client().db(harness.database()).collection(name);
  const messageDocs = () =>
    collection(MESSAGES).find({}).sort({ seq: 1 }).toArray();
  const insertMessageDoc = (doc: Record<string, unknown>) =>
    collection(MESSAGES).insertOne({ session_id: "contract", ...doc });

  describe("history", () => {
    test("returns added items in the order they were added", async () => {
      const session = open();
      await session.addItems([user("one"), user("two")]);
      await session.addItems([user("three")]);

      expect(texts(await session.getItems())).toEqual(["one", "two", "three"]);
      expect(await session.getSessionId()).toBe("contract");
    });

    test("is empty for a new session and after adding no items", async () => {
      const session = open();
      await session.addItems([]);

      expect(await session.getItems()).toEqual([]);
      expect(await session.popItem()).toBeUndefined();
      expect(await collection(SESSIONS).find({}).toArray()).toEqual([]);
    });

    test("round-trips message, tool call, and tool result items unchanged", async () => {
      const session = open();
      const items: AgentInputItem[] = [
        user('Unicode: こんにちは 🌍 — "quotes" \\ backslash \n newline'),
        {
          type: "function_call",
          callId: "call_1",
          name: "lookup",
          arguments: '{"city":"São Paulo","nested":{"$ne":null}}',
          status: "completed",
          providerData: { internal: { depth: [1, 2, { three: true }] } },
        },
        {
          type: "function_call_result",
          callId: "call_1",
          name: "lookup",
          status: "completed",
          output: { type: "text", text: "22°C" },
        },
        assistantMessage("It is 22°C."),
      ];
      await session.addItems(items);

      expect(await session.getItems()).toEqual(items);
    });

    test("keeps each session id literal and separate from other sessions", async () => {
      const other = open("other-session");
      await other.addItems([user("other history")]);

      for (const sessionId of ["", "$ne", '{"$ne": null}', "会話-123"]) {
        const session = open(sessionId);
        await session.addItems([user("own history")]);
        expect(texts(await session.getItems())).toEqual(["own history"]);
        expect(texts([await session.popItem()])).toEqual(["own history"]);
        await session.addItems([user("own history")]);
        await session.clearSession();
        expect(await session.getItems()).toEqual([]);
      }

      expect(texts(await other.getItems())).toEqual(["other history"]);
    });

    test("records when the session was created and last updated", async () => {
      const session = open();
      await session.addItems([user("one")]);
      const [created] = await collection(SESSIONS).find({}).toArray();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await session.addItems([user("two")]);
      const [updated] = await collection(SESSIONS).find({}).toArray();

      expect(created.created_at).toBeInstanceOf(Date);
      expect(updated.created_at).toEqual(created.created_at);
      expect(updated.updated_at.getTime()).toBeGreaterThan(
        created.updated_at.getTime(),
      );
    });
  });

  describe("stored layout", () => {
    test("stores each addItems call as one document in the Python layout", async () => {
      const session = open();
      await session.addItems([user("one"), user("two")]);
      await session.addItems([user("three")]);

      const docs = await messageDocs();
      expect(
        docs.map(({ session_id, seq, generation, message_data }) => ({
          session_id,
          seq,
          generation,
          message_data,
        })),
      ).toEqual([
        {
          session_id: "contract",
          seq: 1,
          generation: 0,
          message_data: [
            '{"type":"message","role":"user","content":"one"}',
            '{"type":"message","role":"user","content":"two"}',
          ],
        },
        {
          session_id: "contract",
          seq: 2,
          generation: 0,
          message_data: ['{"type":"message","role":"user","content":"three"}'],
        },
      ]);
      const [sessionDoc] = await collection(SESSIONS).find({}).toArray();
      expect(sessionDoc).toMatchObject({
        session_id: "contract",
        _seq: 3,
        _generation: 0,
      });
    });

    test("reads and pops per-item documents written before batches existed", async () => {
      const session = open();
      await session.addItems([user("new")]);
      await insertMessageDoc({
        seq: -1,
        message_data: JSON.stringify(user("legacy")),
      });

      expect(texts(await session.getItems())).toEqual(["legacy", "new"]);
      expect(texts([await session.popItem()])).toEqual(["new"]);
      expect(texts([await session.popItem()])).toEqual(["legacy"]);
      expect(await session.popItem()).toBeUndefined();
      expect(await messageDocs()).toEqual([]);
    });
  });

  describe("limit", () => {
    test("returns the latest items in chronological order", async () => {
      const session = open();
      await session.addItems([user("one"), user("two"), user("three")]);
      await session.addItems([user("four"), user("five")]);

      expect(texts(await session.getItems(1))).toEqual(["five"]);
      expect(texts(await session.getItems(3))).toEqual([
        "three",
        "four",
        "five",
      ]);
      expect(texts(await session.getItems(50))).toHaveLength(5);
    });

    test("returns nothing for a limit of zero or less", async () => {
      const session = open();
      await session.addItems([user("one")]);

      expect(await session.getItems(0)).toEqual([]);
      expect(await session.getItems(-1)).toEqual([]);
    });

    test("rejects a limit that is not a number before reading", async () => {
      const session = open();
      await session.addItems([user("one")]);

      await expect(session.getItems(Number.NaN)).rejects.toThrow(
        "limit must be a number",
      );
      await expect(session.getItems("2" as unknown as number)).rejects.toThrow(
        "limit must be a number",
      );
    });

    test("treats a fractional limit as a maximum and infinity as no limit", async () => {
      const session = open();
      await session.addItems([user("one"), user("two"), user("three")]);

      expect(await session.getItems(0.5)).toEqual([]);
      expect(texts(await session.getItems(2.9))).toEqual(["two", "three"]);
      expect(texts(await session.getItems(Infinity))).toHaveLength(3);
      expect(await session.getItems(-Infinity)).toEqual([]);
    });

    test("counts only valid items when the newest documents are malformed", async () => {
      const session = open();
      await session.addItems([user("one")]);
      await session.addItems([user("two")]);
      await insertMessageDoc({ seq: 100, generation: 0, message_data: "{no" });
      await insertMessageDoc({ seq: 101, generation: 0, message_data: 42 });
      await insertMessageDoc({ seq: 102, generation: 0 });

      expect(texts(await session.getItems(2))).toEqual(["one", "two"]);
      expect(texts(await session.getItems(5))).toEqual(["one", "two"]);
    });
  });

  describe("malformed documents", () => {
    test("are skipped when reading history", async () => {
      const session = open();
      await session.addItems([user("one")]);
      await insertMessageDoc({ seq: 50, generation: 0, message_data: "{no" });
      await insertMessageDoc({ seq: 51, generation: 0, message_data: 42 });
      await insertMessageDoc({ seq: 52, generation: 0 });
      await insertMessageDoc({
        seq: 53,
        generation: 0,
        message_data: ['"a string"', "null", "[1]", JSON.stringify(user("ok"))],
      });

      expect(texts(await session.getItems())).toEqual(["one", "ok"]);
    });

    test("are discarded by popItem, which returns the next valid item", async () => {
      const session = open();
      await session.addItems([user("valid")]);
      await insertMessageDoc({ seq: 50, generation: 0, message_data: "{no" });
      await insertMessageDoc({ seq: 51, generation: 0, message_data: 42 });

      expect(texts([await session.popItem()])).toEqual(["valid"]);
      expect(await session.popItem()).toBeUndefined();
      expect(await messageDocs()).toEqual([]);
    });
  });

  describe("item shape", () => {
    test.each([null, 42, "text", [1], {}, { content: "no type or role" }])(
      "rejects the item %j without consuming sequence numbers",
      async (item) => {
        const session = open();

        await expect(
          session.addItems([user("one"), item as unknown as AgentInputItem]),
        ).rejects.toThrow("type or role");
        await session.addItems([user("two")]);

        expect(texts(await session.getItems())).toEqual(["two"]);
        expect((await messageDocs())[0]?.seq).toBe(0);
      },
    );

    test("stored objects without a type or role do not displace valid history", async () => {
      const session = open();
      await session.addItems([user("one"), user("two")]);
      await insertMessageDoc({
        seq: 50,
        generation: 0,
        message_data: ["{}", '{"content":"x"}'],
      });

      expect(texts(await session.getItems(1))).toEqual(["two"]);
      expect(texts([await session.popItem()])).toEqual(["two"]);
    });
  });

  describe("malformed-only history", () => {
    test("is discarded by one popItem call that returns undefined", async () => {
      const session = open();
      await insertMessageDoc({ seq: 1, generation: 0, message_data: "{no" });
      await insertMessageDoc({ seq: 2, generation: 0, message_data: 42 });
      await insertMessageDoc({ seq: 3, generation: 0, message_data: ["null"] });

      expect(await session.popItem()).toBeUndefined();
      expect(await messageDocs()).toEqual([]);
    });
  });

  describe("popItem", () => {
    test("removes and returns the newest item across documents", async () => {
      const session = open();
      await session.addItems([user("one"), user("two")]);
      await session.addItems([user("three")]);

      expect(texts([await session.popItem()])).toEqual(["three"]);
      expect(texts(await session.getItems())).toEqual(["one", "two"]);
      expect(texts([await session.popItem()])).toEqual(["two"]);
      expect(texts([await session.popItem()])).toEqual(["one"]);
      expect(await session.popItem()).toBeUndefined();
      expect(await messageDocs()).toEqual([]);
    });

    test("gives concurrent callers different items", async () => {
      const session = open();
      await session.addItems([user("one"), user("two"), user("three")]);
      await session.addItems([user("four")]);

      const popped = await Promise.all(
        Array.from({ length: 6 }, () => session.popItem()),
      );

      expect(texts(popped.filter(Boolean)).sort()).toEqual([
        "four",
        "one",
        "three",
        "two",
      ]);
      expect(await session.getItems()).toEqual([]);
      expect(await messageDocs()).toEqual([]);
    });

    test("lets later items continue the sequence", async () => {
      const session = open();
      await session.addItems([user("one"), user("two")]);
      await session.popItem();
      await session.addItems([user("three")]);

      expect(texts(await session.getItems())).toEqual(["one", "three"]);
    });
  });

  describe("clearSession", () => {
    test("removes the history and leaves the session usable", async () => {
      const session = open();
      await session.addItems([user("one"), user("two")]);
      await session.clearSession();

      expect(await session.getItems()).toEqual([]);
      expect(await session.popItem()).toBeUndefined();
      expect(await messageDocs()).toEqual([]);

      await session.addItems([user("three")]);
      expect(texts(await session.getItems())).toEqual(["three"]);
    });

    test("works on a session that has no history", async () => {
      const session = open();
      await session.clearSession();
      await session.addItems([user("one")]);

      expect(texts(await session.getItems())).toEqual(["one"]);
    });

    test("leaves other sessions untouched", async () => {
      const cleared = open("cleared");
      const kept = open("kept");
      await cleared.addItems([user("gone")]);
      await kept.addItems([user("stays")]);
      await cleared.clearSession();

      expect(await cleared.getItems()).toEqual([]);
      expect(texts(await kept.getItems())).toEqual(["stays"]);
    });

    test("hides documents from an earlier generation that were not deleted", async () => {
      const session = open();
      await session.addItems([user("before")]);
      await session.clearSession();
      await session.addItems([user("after")]);
      // A write that reserved its place before the clear lands with the old generation.
      await insertMessageDoc({
        seq: 99,
        generation: 0,
        message_data: [JSON.stringify(user("late"))],
      });

      expect(texts(await session.getItems())).toEqual(["after"]);
      expect(texts([await session.popItem()])).toEqual(["after"]);
      expect(await session.popItem()).toBeUndefined();
    });
  });

  describe("concurrent writers", () => {
    test("keep every item and each writer its own order", async () => {
      const writers = 8;
      const batches = 5;
      await Promise.all(
        Array.from({ length: writers }, async (_, writer) => {
          const session = open();
          for (let batch = 0; batch < batches; batch++) {
            await session.addItems([
              user(`${writer}:${batch}:a`),
              user(`${writer}:${batch}:b`),
            ]);
          }
        }),
      );

      const stored = texts(await open().getItems()) as string[];
      expect(stored).toHaveLength(writers * batches * 2);
      expect(new Set(stored).size).toBe(stored.length);
      for (let writer = 0; writer < writers; writer++) {
        expect(stored.filter((text) => text.startsWith(`${writer}:`))).toEqual(
          Array.from({ length: batches }, (_, batch) => [
            `${writer}:${batch}:a`,
            `${writer}:${batch}:b`,
          ]).flat(),
        );
      }
      const seqs = (await messageDocs()).map((doc) => doc.seq);
      expect(seqs).toEqual(
        Array.from({ length: writers * batches }, (_, index) => index * 2 + 1),
      );
    });
  });

  describe("with the runner", () => {
    test("persists compaction emitted by the model through the session hook", async () => {
      const session = open("runner-compaction");
      const marker = {
        type: "compaction",
        id: "cmp_runner",
        encrypted_content: "compacted-history",
      } as const;
      const answer = assistantMessage("answer");
      const model = new ScriptedModel([[marker, answer]]);
      const replace = vi.spyOn(session, "replaceHistoryWithCompaction");
      await session.addItems([user("old")]);

      await new Runner({ tracingDisabled: true }).run(
        new Agent({ name: "compaction", model }),
        "next",
        { session },
      );

      expect(replace).toHaveBeenCalledWith([marker, answer]);
      expect(await session.getItems()).toEqual(
        harness.supportsTransactions()
          ? [marker, answer]
          : [user("old"), marker, answer],
      );
    });

    test("supplies earlier turns to the model and stores new ones", async () => {
      const model = new ScriptedModel([
        [assistantMessage("San Francisco")],
        [assistantMessage("California")],
      ]);
      const agent = new Agent({ name: "Assistant", model });
      const runner = new Runner({ tracingDisabled: true });
      const session = open("runner");
      const unrelated = open("runner-unrelated");
      await unrelated.addItems([user("I like dogs.")]);

      const first = await runner.run(
        agent,
        "Where is the Golden Gate Bridge?",
        { session },
      );
      const second = await runner.run(agent, "What state is it in?", {
        session,
      });

      expect(first.finalOutput).toBe("San Francisco");
      expect(second.finalOutput).toBe("California");
      const secondInput = JSON.stringify(model.lastCall?.request.input);
      expect(secondInput).toContain("Golden Gate Bridge");
      expect(secondInput).toContain("San Francisco");
      expect(secondInput).not.toContain("dogs");

      const stored = await session.getItems();
      expect(stored).toHaveLength(4);
      expect(JSON.stringify(stored[3])).toContain("California");
      expect(texts(await unrelated.getItems())).toEqual(["I like dogs."]);
    });
  });
}
