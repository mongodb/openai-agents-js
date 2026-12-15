import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MongoDBSession } from "../src/index.js";
import {
  MESSAGES,
  SESSIONS,
  describeMongoDBSessionContract,
  texts,
  user,
} from "./sessionContract.js";

/**
 * Runs against a real MongoDB server when `AGENTS_MONGODB_TEST_URL` is set, for example
 * `AGENTS_MONGODB_TEST_URL=mongodb://127.0.0.1:27017`. Each test uses a uniquely named database
 * and drops only that database.
 */
const url = process.env.AGENTS_MONGODB_TEST_URL;

describe.skipIf(!url)("MongoDBSession with a MongoDB server", () => {
  let client: MongoClient;
  let database: string;
  const extraClients: MongoClient[] = [];

  const connect = async () => {
    const extra = new MongoClient(url!, { serverSelectionTimeoutMS: 5_000 });
    extraClients.push(extra);
    await extra.connect();
    return extra;
  };
  const open = (sessionId: string, from = client) =>
    new MongoDBSession({ client: from, database, sessionId });
  const collection = (name: string) => client.db(database).collection(name);

  beforeAll(async () => {
    client = new MongoClient(url!, { serverSelectionTimeoutMS: 5_000 });
    await client.connect();
    database = newDatabaseName();
  });

  afterEach(async () => {
    await client.db(database).dropDatabase();
    database = newDatabaseName();
    await Promise.all(extraClients.splice(0).map((extra) => extra.close()));
  });

  afterAll(async () => {
    await client?.close();
  });

  describeMongoDBSessionContract({
    client: () => client,
    database: () => database,
  });

  test("reads history from the primary on a client that prefers secondaries", async () => {
    const reads: Array<{ collection: unknown; mode: unknown }> = [];
    const secondaryClient = new MongoClient(url!, {
      serverSelectionTimeoutMS: 5_000,
      readPreference: "secondaryPreferred",
      monitorCommands: true,
    });
    extraClients.push(secondaryClient);
    secondaryClient.on("commandStarted", (event) => {
      if (event.commandName === "find") {
        reads.push({
          collection: event.command.find,
          mode: event.command.$readPreference?.mode,
        });
      }
    });
    const session = open("primary-reads", secondaryClient);
    await session.addItems([user("one")]);

    await session.getItems();

    expect(reads.length).toBeGreaterThan(0);
    // A direct connection reports primaryPreferred for primary reads, so check the client's
    // preference is not applied rather than an exact mode.
    for (const read of reads) {
      expect(read.mode).not.toBe("secondaryPreferred");
    }
    expect(reads.map((read) => read.collection)).toContain(MESSAGES);
  });

  test("creates the indexes the queries rely on", async () => {
    await open("indexes").getItems();

    const sessionIndexes = await collection(SESSIONS).indexes();
    const messageIndexes = await collection(MESSAGES).indexes();
    expect(sessionIndexes).toContainEqual(
      expect.objectContaining({
        name: "session_id_1",
        key: { session_id: 1 },
        unique: true,
      }),
    );
    expect(messageIndexes).toContainEqual(
      expect.objectContaining({
        name: "session_id_1_generation_1_seq_1",
        key: { session_id: 1, generation: 1, seq: 1 },
      }),
    );
  });

  test("serves history queries from the messages index", async () => {
    const monitored = new MongoClient(url!, {
      monitorCommands: true,
      serverSelectionTimeoutMS: 5_000,
    });
    extraClients.push(monitored);
    const finds: Array<Record<string, unknown>> = [];
    monitored.on("commandStarted", (event) => {
      if (event.commandName === "find" && event.command.find === MESSAGES) {
        finds.push(event.command);
      }
    });
    const session = open("plan", monitored);
    await session.addItems([user("one")]);
    await session.clearSession();
    await session.addItems([user("two")]);

    // Generation 0 and a later generation use different filters, with and without a limit.
    await open("plan-first-generation", monitored).getItems();
    await open("plan-first-generation", monitored).getItems(1);
    await session.getItems();
    await session.getItems(1);

    expect(finds).toHaveLength(4);
    for (const { filter, sort, limit } of finds) {
      const plan = await client.db(database).command({
        explain: {
          find: MESSAGES,
          filter,
          sort,
          ...(limit === undefined ? {} : { limit }),
        },
        verbosity: "queryPlanner",
      });
      const winningPlan = JSON.stringify(plan.queryPlanner.winningPlan);
      expect(winningPlan).toContain("session_id_1_generation_1_seq_1");
      expect(winningPlan).not.toContain("COLLSCAN");
      expect(winningPlan).not.toContain('"stage":"SORT"');
    }
  });

  test("stores counters as integers that other drivers can read", async () => {
    const session = open("types");
    await session.addItems([user("one"), user("two")]);
    await session.clearSession();
    await session.addItems([user("three")]);

    const [sessionTypes] = await collection(SESSIONS)
      .aggregate([
        {
          $project: {
            seq: { $type: "$_seq" },
            generation: { $type: "$_generation" },
            created: { $type: "$created_at" },
            updated: { $type: "$updated_at" },
          },
        },
      ])
      .toArray();
    const [messageTypes] = await collection(MESSAGES)
      .aggregate([
        {
          $project: {
            seq: { $type: "$seq" },
            generation: { $type: "$generation" },
            data: { $type: "$message_data" },
            item: { $type: { $first: "$message_data" } },
          },
        },
      ])
      .toArray();

    expect(sessionTypes).toMatchObject({
      seq: "int",
      generation: "int",
      created: "date",
      updated: "date",
    });
    expect(messageTypes).toMatchObject({
      seq: "int",
      generation: "int",
      data: "array",
      item: "string",
    });
  });

  test("orders concurrent writers on separate connections", async () => {
    const writers = 6;
    const batches = 10;
    const clients = await Promise.all(
      Array.from({ length: writers }, () => connect()),
    );

    // Every writer starts on a session that does not exist yet, so the first writes race to
    // create its metadata document.
    await Promise.all(
      clients.map(async (writerClient, writer) => {
        const session = open("shared", writerClient);
        for (let batch = 0; batch < batches; batch++) {
          await session.addItems([
            user(`${writer}:${batch}:a`),
            user(`${writer}:${batch}:b`),
          ]);
        }
      }),
    );

    const stored = texts(await open("shared").getItems()) as string[];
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
    expect(await collection(SESSIONS).countDocuments()).toBe(1);
  });

  test("gives each item to one of many concurrent pops on separate connections", async () => {
    const clients = await Promise.all([connect(), connect(), connect()]);
    const expected = Array.from({ length: 30 }, (_, index) => `item-${index}`);
    const session = open("pops");
    await session.addItems(expected.slice(0, 20).map(user));
    await session.addItems(expected.slice(20).map(user));

    const popped = await Promise.all(
      Array.from({ length: 45 }, (_, index) =>
        open("pops", clients[index % clients.length]).popItem(),
      ),
    );

    expect(texts(popped.filter(Boolean)).sort()).toEqual([...expected].sort());
    expect(await session.getItems()).toEqual([]);
    expect(await collection(MESSAGES).countDocuments()).toBe(0);
  });

  test("never shows history from before a clear that races with writers", async () => {
    const session = open("clear-race");
    await session.addItems([user("old-1"), user("old-2")]);

    await Promise.all([
      session.clearSession(),
      ...Array.from({ length: 10 }, (_, index) =>
        open("clear-race").addItems([user(`racing-${index}`)]),
      ),
    ]);
    await session.addItems([user("after")]);

    const stored = texts(await session.getItems()) as string[];
    expect(stored).not.toContain("old-1");
    expect(stored).not.toContain("old-2");
    expect(stored.at(-1)).toBe("after");
    // A racing write is either wholly before the clear, and hidden, or wholly after it.
    const generations = await collection(MESSAGES).distinct("generation", {
      session_id: "clear-race",
      message_data: { $regex: "racing-" },
    });
    expect(generations.every((generation) => [0, 1].includes(generation))).toBe(
      true,
    );
    expect(stored.filter((text) => text.startsWith("racing-"))).toHaveLength(
      await collection(MESSAGES).countDocuments({
        session_id: "clear-race",
        generation: 1,
        message_data: { $regex: "racing-" },
      }),
    );
  });

  test("rejects a group over the document size limit without storing part of it", async () => {
    const session = open("oversized");
    await session.addItems([user("seed")]);
    const large = "x".repeat(6 * 1024 * 1024);

    await expect(
      session.addItems([user(large), user(large), user(large)]),
    ).rejects.toThrow();

    expect(texts(await session.getItems())).toEqual(["seed"]);
    await session.addItems([user("next")]);
    expect(texts(await session.getItems())).toEqual(["seed", "next"]);
  });

  test("returns plain items when the client decodes BSON without promotion", async () => {
    const strict = new MongoClient(url!, {
      promoteValues: false,
      serverSelectionTimeoutMS: 5_000,
    });
    extraClients.push(strict);
    const session = open("bson-options", strict);
    await session.addItems([user("one"), user("two")]);
    await session.clearSession();
    await session.addItems([user("three")]);

    // The counters are read back as numbers, so the sequence and generation keep advancing.
    expect(
      await collection(MESSAGES)
        .find({}, { projection: { _id: 0, seq: 1, generation: 1 } })
        .toArray(),
    ).toEqual([{ seq: 2, generation: 1 }]);
    expect(texts(await session.getItems())).toEqual(["three"]);
    expect(texts([await session.popItem()])).toEqual(["three"]);
    expect(await session.popItem()).toBeUndefined();
  });

  test("connects, pings, and closes a client created from a URI", async () => {
    const session = MongoDBSession.fromUri(url!, {
      sessionId: "owned",
      database,
      clientOptions: { serverSelectionTimeoutMS: 5_000 },
    });
    await session.addItems([user("one")]);

    expect(await session.ping()).toBe(true);
    expect(texts(await open("owned").getItems())).toEqual(["one"]);
    await session.close();
    await expect(session.getItems()).rejects.toThrow(
      "MongoDBSession is closed.",
    );
  });

  test("reports an unreachable server from ping", async () => {
    const session = MongoDBSession.fromUri("mongodb://127.0.0.1:1", {
      clientOptions: { serverSelectionTimeoutMS: 200 },
    });

    expect(await session.ping()).toBe(false);
    await session.close();
  });
});

function newDatabaseName(): string {
  return `agents_session_test_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
