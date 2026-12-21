import type { AgentInputItem } from "@openai/agents-core";
import { MongoServerError } from "mongodb";
import type { MongoClient } from "mongodb";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { MongoDBSession } from "../src/index.js";
import { VERSION } from "../src/version.js";
import { FakeMongoClient } from "./helpers/localMongodb.js";
import type { FakeCollection } from "./helpers/localMongodb.js";
import {
  MESSAGES,
  SESSIONS,
  describeMongoDBSessionContract,
  texts,
  user,
} from "./sessionContract.js";

// `MongoDBSession.fromUri()` constructs the driver's client, so the driver is replaced here.
vi.mock("mongodb", async (importOriginal) => {
  const { FakeMongoClient } = await import("./helpers/localMongodb.js");
  const driver = await importOriginal<typeof import("mongodb")>();
  return { ...driver, MongoClient: FakeMongoClient };
});

const DATABASE = "agents_test";
const DRIVER_INFO = { name: "openai-agents", version: VERSION };

let client: FakeMongoClient;

beforeEach(() => {
  FakeMongoClient.instances = [];
  client = new FakeMongoClient();
});

const asClient = (fake: FakeMongoClient) => fake as unknown as MongoClient;
const open = (sessionId = "unit", fake = client) =>
  new MongoDBSession({
    client: asClient(fake),
    database: DATABASE,
    sessionId,
  });
const sessions = (fake = client): FakeCollection =>
  fake.db(DATABASE).collection(SESSIONS);
const messages = (fake = client): FakeCollection =>
  fake.db(DATABASE).collection(MESSAGES);

/** A promise and the function that settles it, to hold an operation at a chosen point. */
function gate() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { released, release };
}

describe("MongoDBSession with an in-memory client", () => {
  describeMongoDBSessionContract({
    client: () => asClient(client),
    database: () => DATABASE,
    supportsTransactions: () => true,
  });

  describe("construction", () => {
    test.each([{ $ne: null }, ["other-session"], null, 42])(
      "rejects the non-string session id %j before touching the client",
      (sessionId) => {
        expect(
          () =>
            new MongoDBSession({
              client: asClient(client),
              sessionId: sessionId as unknown as string,
            }),
        ).toThrow("MongoDBSession sessionId must be a string.");
        expect(client.metadataCalls).toEqual([]);
        expect(client.databases.size).toBe(0);
      },
    );

    test.each([
      ["database", { $ne: null }],
      ["database", ""],
      ["database", "admin"],
      ["database", "other.db"],
      ["sessionsCollection", { $ne: null }],
      ["sessionsCollection", ""],
      ["sessionsCollection", "system.users"],
      ["sessionsCollection", "agent$sessions"],
      ["messagesCollection", null],
      ["messagesCollection", "system.messages"],
    ])(
      "rejects an unsafe %s value before touching the client: %j",
      (option, value) => {
        expect(
          () =>
            new MongoDBSession({
              client: asClient(client),
              [option]: value,
            }),
        ).toThrow(/must be/);
        expect(client.metadataCalls).toEqual([]);
        expect(client.databases.size).toBe(0);
      },
    );

    test("rejects overlapping session and message collections", () => {
      expect(
        () =>
          new MongoDBSession({
            client: asClient(client),
            sessionsCollection: "history",
            messagesCollection: "history",
          }),
      ).toThrow("must be different");
      expect(client.metadataCalls).toEqual([]);
      expect(client.databases.size).toBe(0);
    });

    test("redacts the session id from MongoDB errors", async () => {
      const sessionId = "sensitive-session-id";
      const session = open(sessionId);
      const raw = new MongoServerError({
        code: 11000,
        message: `E11000 duplicate key for session_id: "${sessionId}"`,
        keyPattern: { session_id: 1 },
        keyValue: { session_id: sessionId },
      });
      vi.spyOn(sessions(), "createIndex").mockRejectedValueOnce(raw);

      const error = await session.getItems().catch((caught) => caught);

      expect(error).toBeInstanceOf(MongoServerError);
      expect(error).not.toBe(raw);
      expect(error.message).not.toContain(sessionId);
      expect(error.errorResponse).not.toHaveProperty("keyValue");
      expect(error.code).toBe(11000);
    });

    test("reads the generation and the messages from the primary", () => {
      open("primary");

      expect(sessions().options).toMatchObject({ readPreference: "primary" });
      expect(messages().options).toMatchObject({ readPreference: "primary" });
    });

    test("generates a distinct session id when none is given", async () => {
      const first = new MongoDBSession({ client: asClient(client) });
      const second = new MongoDBSession({ client: asClient(client) });

      expect(first.sessionId).toMatch(/\S/);
      expect(await first.getSessionId()).toBe(first.sessionId);
      expect(second.sessionId).not.toBe(first.sessionId);
    });

    test("uses the default database and collections", async () => {
      const session = new MongoDBSession({
        client: asClient(client),
        sessionId: "defaults",
      });
      await session.addItems([user("one")]);

      const db = client.db("agents");
      expect(db.collection("agent_sessions").docs).toHaveLength(1);
      expect(db.collection("agent_messages").docs).toHaveLength(1);
    });

    test("uses the configured database and collections", async () => {
      const session = new MongoDBSession({
        client: asClient(client),
        sessionId: "custom",
        database: "custom_db",
        sessionsCollection: "custom_sessions",
        messagesCollection: "custom_messages",
      });
      await session.addItems([user("one")]);

      const db = client.db("custom_db");
      expect(db.collection("custom_sessions").docs).toHaveLength(1);
      expect(db.collection("custom_messages").docs).toHaveLength(1);
      expect(texts(await session.getItems())).toEqual(["one"]);
    });

    test("requests primary reads for the sessions collection", () => {
      open();

      expect(sessions().options).toMatchObject({ readPreference: "primary" });
    });
  });

  describe("handshake metadata", () => {
    test("is appended once to a caller-owned client", () => {
      open("first");
      open("second");

      expect(client.metadataCalls).toEqual([DRIVER_INFO]);
    });

    test("is passed to the client that fromUri creates", () => {
      MongoDBSession.fromUri("mongodb://localhost:27017", {
        sessionId: "owned",
        clientOptions: { appName: "test-app" },
      });

      const [created] = FakeMongoClient.instances.slice(-1);
      expect(created.uri).toBe("mongodb://localhost:27017");
      expect(created.options).toEqual({
        driverInfo: DRIVER_INFO,
        appName: "test-app",
      });
      expect(created.metadataCalls).toEqual([]);
    });

    test("does not replace driver info the caller supplied to fromUri", () => {
      const driverInfo = { name: "my-app", version: "1.0.0" };
      MongoDBSession.fromUri("mongodb://localhost:27017", {
        clientOptions: { driverInfo },
      });

      const [created] = FakeMongoClient.instances.slice(-1);
      expect(created.options.driverInfo).toEqual(driverInfo);
      expect(created.metadataCalls).toEqual([DRIVER_INFO]);
    });
  });

  describe("fromUri", () => {
    test.each([{ $ne: null }, ["other-session"], null, 42])(
      "rejects the non-string session id %j before creating a client",
      (sessionId) => {
        const before = FakeMongoClient.instances.length;

        expect(() =>
          MongoDBSession.fromUri("mongodb://localhost:27017", {
            sessionId: sessionId as unknown as string,
          }),
        ).toThrow("MongoDBSession sessionId must be a string.");
        expect(FakeMongoClient.instances).toHaveLength(before);
      },
    );

    test("rejects unsafe namespace options before creating a client", () => {
      const before = FakeMongoClient.instances.length;

      expect(() =>
        MongoDBSession.fromUri("mongodb://localhost:27017", {
          database: "admin",
        }),
      ).toThrow("database");
      expect(FakeMongoClient.instances).toHaveLength(before);
    });

    test("forwards the database and collection options", async () => {
      const session = MongoDBSession.fromUri("mongodb://localhost:27017", {
        sessionId: "owned",
        database: "custom_db",
        messagesCollection: "custom_messages",
      });
      await session.addItems([user("one")]);

      const [created] = FakeMongoClient.instances.slice(-1);
      expect(
        created.db("custom_db").collection("custom_messages").docs,
      ).toHaveLength(1);
    });
  });

  describe("indexes", () => {
    test("are created once per client and set of collections", async () => {
      const first = open("first");
      await first.getItems();
      await first.addItems([user("one")]);
      await open("second").getItems();

      expect(sessions().createIndexCalls).toEqual([
        [{ session_id: 1 }, { unique: true }],
      ]);
      expect(messages().createIndexCalls).toEqual([
        [{ session_id: 1, generation: 1, seq: 1 }, undefined],
      ]);

      const otherCollections = new MongoDBSession({
        client: asClient(client),
        database: DATABASE,
        sessionId: "third",
        messagesCollection: "other_messages",
      });
      await otherCollections.getItems();
      expect(sessions().createIndexCalls).toHaveLength(2);
    });

    test("are created again for a different client", async () => {
      const otherClient = new FakeMongoClient();
      await open("first").getItems();
      await open("first", otherClient).getItems();

      expect(sessions().createIndexCalls).toHaveLength(1);
      expect(sessions(otherClient).createIndexCalls).toHaveLength(1);
    });

    test("are retried after index creation fails", async () => {
      const session = open();
      vi.spyOn(sessions(), "createIndex").mockRejectedValueOnce(
        new Error("index failed"),
      );

      await expect(session.getItems()).rejects.toThrow("index failed");
      await expect(session.getItems()).resolves.toEqual([]);
      expect(messages().createIndexCalls).toHaveLength(1);
    });
  });

  describe("ping", () => {
    test("reports a reachable server", async () => {
      await expect(open().ping()).resolves.toBe(true);
      expect(client.commands).toEqual([{ ping: 1 }]);
    });

    test("reports an unreachable server without throwing", async () => {
      client.pingError = new Error("connection refused");

      await expect(open().ping()).resolves.toBe(false);
    });
  });

  describe("close", () => {
    const openOwned = () => {
      const session = MongoDBSession.fromUri("mongodb://localhost:27017", {
        sessionId: "owned",
        database: DATABASE,
      });
      const [owned] = FakeMongoClient.instances.slice(-1);
      return { session, owned };
    };

    test("leaves a caller-owned client open and the session usable", async () => {
      const session = open();
      await session.addItems([user("one")]);
      await session.close();

      expect(client.closeCalls).toBe(0);
      await session.addItems([user("two")]);
      expect(texts(await session.getItems())).toEqual(["one", "two"]);
      await expect(session.ping()).resolves.toBe(true);
    });

    test("closes a client the session created, and can be repeated", async () => {
      const { session, owned } = openOwned();
      await session.addItems([user("one")]);
      await session.close();
      await session.close();

      expect(owned.closeCalls).toBe(2);
    });

    test("makes every operation on the session fail", async () => {
      const { session } = openOwned();
      await session.close();

      const closed = "MongoDBSession is closed.";
      await expect(session.getItems()).rejects.toThrow(closed);
      await expect(session.addItems([user("one")])).rejects.toThrow(closed);
      await expect(session.addItems([])).rejects.toThrow(closed);
      await expect(session.popItem()).rejects.toThrow(closed);
      await expect(session.clearSession()).rejects.toThrow(closed);
      await expect(session.ping()).rejects.toThrow(closed);
    });

    test("is final even when closing the client fails, and can be retried", async () => {
      const { session, owned } = openOwned();
      vi.spyOn(owned, "close").mockRejectedValueOnce(new Error("close failed"));

      await expect(session.close()).rejects.toThrow("close failed");
      await expect(session.getItems()).rejects.toThrow(
        "MongoDBSession is closed.",
      );
      await expect(session.close()).resolves.toBeUndefined();
      expect(owned.closeCalls).toBe(1);
    });
  });

  describe("addItems failures", () => {
    test("do not reserve sequence numbers for an item that cannot be serialized", async () => {
      const session = open();
      const unserializable = {
        ...user("bad"),
        providerData: { value: 1n },
      } as unknown as ReturnType<typeof user>;

      await expect(
        session.addItems([user("good"), unserializable]),
      ).rejects.toThrow(TypeError);
      expect(sessions().docs).toEqual([]);
      expect(await session.getItems()).toEqual([]);
    });

    test("leave no partial group, and the group can be added again", async () => {
      const session = open();
      await session.addItems([user("seed")]);
      const insertStarted = gate();
      const allowFailure = gate();
      vi.spyOn(messages(), "insertOne").mockImplementationOnce(async () => {
        insertStarted.release();
        await allowFailure.released;
        throw new Error("insert failed");
      });

      const group = [user("first"), user("second")];
      const adding = session.addItems(group);
      await insertStarted.released;
      expect(texts(await session.getItems())).toEqual(["seed"]);
      allowFailure.release();
      await expect(adding).rejects.toThrow("insert failed");
      expect(texts(await session.getItems())).toEqual(["seed"]);

      await session.addItems(group);
      expect(texts(await session.getItems())).toEqual([
        "seed",
        "first",
        "second",
      ]);
    });
  });

  describe("clearSession races and failures", () => {
    test("still clears the history when deleting old documents fails", async () => {
      const session = open();
      await session.addItems([user("one"), user("two")]);
      vi.spyOn(messages(), "deleteMany").mockRejectedValueOnce(
        new Error("delete failed"),
      );

      await expect(session.clearSession()).resolves.toBeUndefined();
      expect(messages().docs).toHaveLength(1);
      expect(await session.getItems()).toEqual([]);
      expect(await session.popItem()).toBeUndefined();

      await session.addItems([user("three")]);
      expect(texts(await session.getItems())).toEqual(["three"]);
    });

    test("hides a group whose write was in flight when the history was cleared", async () => {
      const session = open();
      const insertStarted = gate();
      const allowInsert = gate();
      const insertOne = messages().insertOne.bind(messages());
      vi.spyOn(messages(), "insertOne").mockImplementationOnce(async (doc) => {
        insertStarted.release();
        await allowInsert.released;
        return insertOne(doc);
      });

      const adding = session.addItems([user("old")]);
      await insertStarted.released;
      await session.clearSession();
      allowInsert.release();
      await adding;

      expect(await session.getItems()).toEqual([]);
      expect(await session.popItem()).toBeUndefined();
    });
  });

  test("does not replace history with an invalid compaction marker", async () => {
    const session = open();
    await session.addItems([user("existing")]);
    const marker = {
      type: "compaction",
      id: "cmp_invalid",
    } as AgentInputItem;

    await expect(
      session.replaceHistoryWithCompaction([marker]),
    ).rejects.toThrow(/encrypted_content/);
    expect(texts(await session.getItems())).toEqual(["existing"]);
  });

  describe("compaction topology and validation", () => {
    const marker = {
      type: "compaction",
      id: "cmp_topology",
      encrypted_content: "compacted-history",
    } as const;

    test.each([{ items: [] }, { items: [user("not a marker")] }])(
      "rejects a replacement without a leading compaction marker: $items",
      async ({ items }) => {
        const session = open();
        await session.addItems([user("existing")]);

        await expect(
          session.replaceHistoryWithCompaction(items),
        ).rejects.toThrow(/must start with a compaction marker/);
        expect(texts(await session.getItems())).toEqual(["existing"]);
      },
    );

    test.each([
      { hello: {}, transactions: false },
      { hello: { setName: "replica" }, transactions: true },
      { hello: { msg: "isdbgrid" }, transactions: true },
    ])(
      "uses cached topology capabilities from $hello",
      async ({ hello, transactions }) => {
        client.hello = hello;
        const command = vi.spyOn(client.db("admin"), "command");
        const session = open();
        await session.addItems([user("existing")]);
        if (!transactions) {
          client.transactionError = new MongoServerError({
            code: 20,
            message: "A differently worded transaction error",
          });
        }

        await session.replaceHistoryWithCompaction([marker, user("first")]);
        await open().replaceHistoryWithCompaction([marker, user("second")]);

        expect(await session.getItems()).toEqual(
          transactions
            ? [marker, user("second")]
            : [user("existing"), marker, user("first"), marker, user("second")],
        );
        expect(command).toHaveBeenCalledTimes(1);
      },
    );

    test("redetects capabilities after a server description change", async () => {
      client.hello = {};
      const session = open();
      await session.addItems([user("existing")]);
      await session.replaceHistoryWithCompaction([marker, user("first")]);

      client.hello = { setName: "replica" };
      client.emit("serverDescriptionChanged");
      await session.replaceHistoryWithCompaction([marker, user("second")]);

      expect(await session.getItems()).toEqual([marker, user("second")]);
    });

    test("does not cache a failed topology lookup", async () => {
      const session = open();
      await session.addItems([user("existing")]);
      vi.spyOn(client.db("admin"), "command").mockRejectedValueOnce(
        new Error("connection interrupted"),
      );

      await expect(
        session.replaceHistoryWithCompaction([marker]),
      ).rejects.toThrow("connection interrupted");
      expect(texts(await session.getItems())).toEqual(["existing"]);
      await session.replaceHistoryWithCompaction([marker]);
      expect(await session.getItems()).toEqual([marker]);
    });

    test("detects older servers through the legacy hello command", async () => {
      const session = open();
      await session.addItems([user("existing")]);
      const command = vi
        .spyOn(client.db("admin"), "command")
        .mockRejectedValueOnce(
          new MongoServerError({ code: 59, message: "Unknown command" }),
        );

      await session.replaceHistoryWithCompaction([marker]);

      expect(await session.getItems()).toEqual([marker]);
      expect(command).toHaveBeenLastCalledWith(
        { isMaster: 1 },
        { readPreference: "primary" },
      );
    });
  });

  describe("getItems races", () => {
    test("can read history when an older server has disabled majority reads", async () => {
      const session = open();
      await session.addItems([user("existing")]);
      const majorityDisabled = new MongoServerError({
        code: 148,
        message: "Majority read concern is not enabled",
      });
      const findMessages = messages().find.bind(messages());
      vi.spyOn(messages(), "find").mockImplementation((filter, options) => {
        if (options?.readConcern?.level !== "local") throw majorityDisabled;
        return findMessages(filter);
      });

      expect(texts(await session.getItems())).toEqual(["existing"]);
      vi.spyOn(sessions(), "findOne").mockRejectedValueOnce(majorityDisabled);
      expect(texts([await session.popItem()])).toEqual(["existing"]);
    });

    test.each([true, false])(
      "does not replay a partial group with snapshot support %s",
      async (snapshotSupported) => {
        if (!snapshotSupported) {
          client.hello = { msg: "isdbgrid" };
          client.transactionError = new MongoServerError({
            code: 72,
            message:
              "Snapshot reads unavailable, with different server wording",
          });
        }
        const session = open();
        await session.addItems([user("existing")]);
        const collection = messages();
        const find = collection.find.bind(collection);
        vi.spyOn(collection, "find")
          .mockImplementationOnce((filter) => {
            sessions().docs[0]._seq = 3;
            collection.docs.push({
              session_id: session.sessionId,
              generation: 0,
              seq: 2,
              message_data: [JSON.stringify(user("result"))],
            });
            return find(filter);
          })
          .mockImplementationOnce((filter) => {
            collection.docs.push({
              session_id: session.sessionId,
              generation: 0,
              seq: 1,
              message_data: [JSON.stringify(user("call"))],
            });
            return find(filter);
          });
        expect(texts(await session.getItems())).toEqual([
          "existing",
          "call",
          "result",
        ]);
      },
    );

    test("reads a message that survived a sequence reservation rollback", async () => {
      const session = open();
      await session.addItems([user("survivor")]);
      sessions().docs[0]._seq = 0;
      expect(texts(await session.getItems())).toEqual(["survivor"]);
      expect(texts([await session.popItem()])).toEqual(["survivor"]);
    });

    test("does not hide invalid transaction options on a replica set", async () => {
      const session = open();
      await session.addItems([user("existing")]);
      const error = new MongoServerError({
        code: 72,
        message: "Invalid options unrelated to sharded snapshot support",
      });
      client.transactionError = error;
      const find = messages().find.bind(messages());
      vi.spyOn(messages(), "find").mockImplementationOnce((filter) => {
        sessions().docs[0]._seq += 1;
        return find(filter);
      });

      await expect(session.getItems()).rejects.toBe(error);
    });

    test("does not return a partly deleted history while it is being cleared", async () => {
      const session = open();
      await session.addItems([user("one")]);
      await session.addItems([user("two")]);
      await session.addItems([user("three")]);
      const generationRead = gate();
      const allowRead = gate();
      const findOne = sessions().findOne.bind(sessions());
      vi.spyOn(sessions(), "findOne").mockImplementationOnce(async (filter) => {
        const result = await findOne(filter);
        generationRead.release();
        await allowRead.released;
        return result;
      });
      // The clear has advanced the generation and deleted only part of the old history.
      vi.spyOn(messages(), "deleteMany").mockImplementationOnce(async () => {
        messages().docs.splice(1, 1);
        return { deletedCount: 1 };
      });

      const reading = session.getItems();
      await generationRead.released;
      const clearing = session.clearSession();
      await new Promise((resolve) => setTimeout(resolve, 5));
      allowRead.release();

      expect(await reading).toEqual([]);
      await clearing;
    });
  });

  describe("popItem races and failures", () => {
    test("pops from a group added after the pop started", async () => {
      const session = open();
      await session.addItems([user("older")]);
      const generationRead = gate();
      const allowClaim = gate();
      const findOne = sessions().findOne.bind(sessions());
      vi.spyOn(sessions(), "findOne").mockImplementationOnce(async (filter) => {
        const result = await findOne(filter);
        generationRead.release();
        await allowClaim.released;
        return result;
      });

      const popping = session.popItem();
      await generationRead.released;
      await session.addItems([user("newer")]);
      allowClaim.release();

      expect(texts([await popping])).toEqual(["newer"]);
      expect(texts(await session.getItems())).toEqual(["older"]);
    });

    test("returns an item it claimed before a clear and leaves the new history intact", async () => {
      const session = open();
      await session.addItems([user("old")]);
      const claimFinished = gate();
      const allowReturn = gate();
      const claim = messages().findOneAndUpdate.bind(messages());
      vi.spyOn(messages(), "findOneAndUpdate").mockImplementationOnce(
        async (...args) => {
          const result = await claim(...args);
          claimFinished.release();
          await allowReturn.released;
          return result;
        },
      );

      const popping = session.popItem();
      await claimFinished.released;
      await session.clearSession();
      await session.addItems([user("new")]);
      allowReturn.release();

      expect(texts([await popping])).toEqual(["old"]);
      expect(texts(await session.getItems())).toEqual(["new"]);
    });

    test("claims from the current generation when cleanup wins before the claim", async () => {
      const session = open();
      await session.addItems([user("old")]);
      const generationRead = gate();
      const allowClaim = gate();
      const findOne = sessions().findOne.bind(sessions());
      vi.spyOn(sessions(), "findOne").mockImplementationOnce(async (filter) => {
        const result = await findOne(filter);
        generationRead.release();
        await allowClaim.released;
        return result;
      });

      const popping = session.popItem();
      await generationRead.released;
      await session.clearSession();
      await session.addItems([user("new")]);
      allowClaim.release();

      expect(texts([await popping])).toEqual(["new"]);
      expect(await session.getItems()).toEqual([]);
    });

    test("returns the claimed item when deleting its emptied document fails", async () => {
      const session = open();
      await session.addItems([user("one")]);
      await session.addItems([user("two")]);
      vi.spyOn(messages(), "deleteOne").mockRejectedValueOnce(
        new Error("delete failed"),
      );

      expect(texts([await session.popItem()])).toEqual(["two"]);
      expect(messages().docs).toHaveLength(2);
      expect(texts(await session.getItems())).toEqual(["one"]);

      // The leftover empty document is skipped, and the next clear removes it.
      expect(texts([await session.popItem()])).toEqual(["one"]);
      expect(await session.popItem()).toBeUndefined();
      await session.clearSession();
      expect(messages().docs).toEqual([]);
    });

    test("does not scan the history to find empty documents", async () => {
      const session = open();
      await session.addItems([user("one")]);
      const deleteMany = vi.spyOn(messages(), "deleteMany");

      await session.popItem();

      expect(deleteMany).not.toHaveBeenCalled();
    });
  });
});
