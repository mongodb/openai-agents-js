import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";

/**
 * In-memory stand-ins for the MongoDB driver objects that `MongoDBSession` uses, so its behavior
 * can be tested without a server. They support only the operations and operators the session
 * issues. Each operation yields once and then applies atomically, as a server would, which lets
 * tests interleave concurrent session calls. The live suite runs the same behavior tests
 * against a real server.
 */

// Test stand-in for arbitrary driver documents.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function matchesCondition(value: unknown, condition: unknown): boolean {
  const isOperatorObject =
    condition !== null &&
    typeof condition === "object" &&
    !Array.isArray(condition) &&
    !(condition instanceof Date) &&
    Object.keys(condition).some((key) => key.startsWith("$"));
  if (!isOperatorObject) {
    return isDeepStrictEqual(value, condition);
  }
  return Object.entries(condition as Doc).every(([operator, operand]) => {
    switch (operator) {
      case "$in":
        return (operand as unknown[]).some((candidate) =>
          candidate === null
            ? value === null || value === undefined
            : isDeepStrictEqual(value, candidate),
        );
      case "$ne":
        return !isDeepStrictEqual(value, operand);
      case "$lt":
        return typeof value === "number" && value < (operand as number);
      case "$exists":
        return (value !== undefined) === operand;
      default:
        throw new Error(`FakeCollection does not support ${operator}.`);
    }
  });
}

function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, condition]) =>
    key === "$or"
      ? (condition as Doc[]).some((branch) => matches(doc, branch))
      : matchesCondition(doc[key], condition),
  );
}

function sortDocs(docs: Doc[], sort: Doc | undefined): Doc[] {
  const [field, direction] = Object.entries(sort ?? {})[0] ?? [];
  if (!field) {
    return docs;
  }
  return [...docs].sort((a, b) => (a[field] - b[field]) * direction);
}

class FakeCursor {
  #sort: Doc | undefined;
  #limit: number | undefined;

  constructor(
    private readonly collection: FakeCollection,
    private readonly filter: Doc,
  ) {}

  sort(sort: Doc): this {
    this.#sort = sort;
    return this;
  }

  limit(limit: number): this {
    this.#limit = limit;
    return this;
  }

  async toArray(): Promise<Doc[]> {
    await tick();
    const docs = sortDocs(
      this.collection.docs.filter((doc) => matches(doc, this.filter)),
      this.#sort,
    );
    return structuredClone(
      this.#limit === undefined ? docs : docs.slice(0, this.#limit),
    );
  }
}

export class FakeCollection {
  docs: Doc[] = [];
  createIndexCalls: Array<[Doc, Doc | undefined]> = [];
  #nextId = 1;

  constructor(readonly options: Doc | undefined) {}

  async createIndex(keys: Doc, options?: Doc): Promise<string> {
    await tick();
    this.createIndexCalls.push([keys, options]);
    return Object.keys(keys).join("_");
  }

  async findOne(filter: Doc, _options?: Doc): Promise<Doc | null> {
    await tick();
    const doc = this.docs.find((candidate) => matches(candidate, filter));
    return doc ? structuredClone(doc) : null;
  }

  find(filter: Doc, _options?: Doc): FakeCursor {
    return new FakeCursor(this, filter);
  }

  async insertOne(doc: Doc): Promise<{ insertedId: unknown }> {
    await tick();
    const stored = { _id: this.#nextId++, ...structuredClone(doc) };
    this.docs.push(stored);
    return { insertedId: stored._id };
  }

  async findOneAndUpdate(
    filter: Doc,
    update: Doc | Doc[],
    options: Doc = {},
  ): Promise<Doc | null> {
    await tick();
    let doc = sortDocs(
      this.docs.filter((candidate) => matches(candidate, filter)),
      options.sort,
    )[0];
    const before = doc ? structuredClone(doc) : null;

    if (Array.isArray(update)) {
      // The only pipeline update the session issues removes the last item of `message_data`.
      if (doc) {
        doc.message_data = Array.isArray(doc.message_data)
          ? doc.message_data.slice(0, -1)
          : [];
      }
    } else {
      if (!doc) {
        if (!options.upsert) {
          return null;
        }
        doc = {
          _id: this.#nextId++,
          ...structuredClone(filter),
          ...structuredClone(update.$setOnInsert ?? {}),
        };
        this.docs.push(doc);
      }
      Object.assign(doc, structuredClone(update.$set ?? {}));
      for (const [field, amount] of Object.entries(update.$inc ?? {})) {
        doc[field] = (doc[field] ?? 0) + (amount as number);
      }
    }

    return options.returnDocument === "after" && doc
      ? structuredClone(doc)
      : before;
  }

  async deleteMany(filter: Doc): Promise<{ deletedCount: number }> {
    await tick();
    const kept = this.docs.filter((doc) => !matches(doc, filter));
    const deletedCount = this.docs.length - kept.length;
    this.docs = kept;
    return { deletedCount };
  }

  async deleteOne(filter: Doc): Promise<{ deletedCount: number }> {
    await tick();
    const index = this.docs.findIndex((doc) => matches(doc, filter));
    if (index === -1) {
      return { deletedCount: 0 };
    }
    this.docs.splice(index, 1);
    return { deletedCount: 1 };
  }
}

export class FakeDb {
  readonly collections = new Map<string, FakeCollection>();

  constructor(private readonly client: FakeMongoClient) {}

  /** Returns the same collection object for a name, so tests can intercept its methods. */
  collection(name: string, options?: Doc): FakeCollection {
    let collection = this.collections.get(name);
    if (!collection) {
      collection = new FakeCollection(options);
      this.collections.set(name, collection);
    }
    return collection;
  }

  async command(command: Doc): Promise<Doc> {
    await tick();
    this.client.commands.push(command);
    if (this.client.pingError) {
      throw this.client.pingError;
    }
    if (command.hello || command.isMaster) {
      return structuredClone(this.client.hello);
    }
    return { ok: 1 };
  }
}

export class FakeMongoClient extends EventEmitter {
  /** Every client constructed through `new`, including by `MongoDBSession.fromUri()`. */
  static instances: FakeMongoClient[] = [];

  readonly databases = new Map<string, FakeDb>();
  readonly metadataCalls: Doc[] = [];
  readonly commands: Doc[] = [];
  hello: Doc = { setName: "fake" };
  pingError: Error | undefined;
  transactionError: Error | undefined;
  closeCalls = 0;

  constructor(
    readonly uri?: string,
    readonly options: Doc = {},
  ) {
    super();
    FakeMongoClient.instances.push(this);
  }

  db(name = "test"): FakeDb {
    let db = this.databases.get(name);
    if (!db) {
      db = new FakeDb(this);
      this.databases.set(name, db);
    }
    return db;
  }

  appendMetadata(info: Doc): void {
    this.metadataCalls.push(info);
  }

  async withSession<T>(
    optionsOrOperation:
      { causalConsistency: boolean } | ((session: object) => Promise<T>),
    operation?: (session: object) => Promise<T>,
  ): Promise<T> {
    const run =
      typeof optionsOrOperation === "function" ? optionsOrOperation : operation;
    if (!run) throw new Error("withSession requires an operation.");
    return run({
      withTransaction: async (read: () => Promise<T>) => {
        if (this.transactionError) throw this.transactionError;
        return read();
      },
    });
  }

  async close(): Promise<void> {
    await tick();
    this.closeCalls += 1;
  }
}
