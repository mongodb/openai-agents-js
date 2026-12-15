import { UserError } from "@openai/agents-core";
import type { AgentInputItem, Session } from "@openai/agents-core";
import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import type {
  Collection,
  CollectionOptions,
  Document,
  Filter,
  MongoClientOptions,
} from "mongodb";
import { VERSION } from "./version.js";

const DEFAULT_DATABASE = "agents";
const DEFAULT_SESSIONS_COLLECTION = "agent_sessions";
const DEFAULT_MESSAGES_COLLECTION = "agent_messages";

/**
 * Identifies this library in the MongoDB handshake. The name matches the Python SDK's
 * `MongoDBSession`; the driver name in the same handshake tells the two languages apart.
 */
const DRIVER_INFO = { name: "openai-agents", version: VERSION };

/**
 * Stored documents are decoded as plain JavaScript values whatever BSON options the caller's
 * client uses, so sequence numbers and generations stay comparable numbers.
 */
const DECODE_OPTIONS: CollectionOptions = {
  promoteValues: true,
  promoteLongs: true,
  useBigInt64: false,
  raw: false,
};

type SessionDocument = {
  session_id: string;
  created_at?: Date;
  updated_at?: Date;
  _seq?: number;
  _generation?: number;
};

type MessageDocument = {
  session_id: string;
  /** Sequence number of the final item in this document. */
  seq: number;
  generation?: number | null;
  /** A logical batch of JSON-encoded items, or one JSON-encoded item in legacy documents. */
  message_data?: unknown;
};

export type MongoDBSessionOptions = {
  /**
   * A caller-owned client. The caller connects, configures, and closes it.
   */
  client: MongoClient;
  /**
   * Identifier for the conversation. A random identifier is generated when omitted.
   */
  sessionId?: string;
  /**
   * Database that holds the session collections. Defaults to `agents`.
   */
  database?: string;
  /**
   * Collection that stores per-session metadata. Defaults to `agent_sessions`.
   */
  sessionsCollection?: string;
  /**
   * Collection that stores conversation items. Defaults to `agent_messages`.
   */
  messagesCollection?: string;
};

export type MongoDBSessionFromUriOptions = Omit<
  MongoDBSessionOptions,
  "client"
> & {
  /**
   * Options forwarded to the `MongoClient` constructor.
   */
  clientOptions?: MongoClientOptions;
};

/** Namespaces whose indexes were already created, per client. */
const initializedNamespaces = new WeakMap<MongoClient, Set<string>>();
/** Clients that already carry this library's handshake metadata. */
const attributedClients = new WeakSet<MongoClient>();

/**
 * MongoDB implementation of {@link Session}.
 *
 * The stored layout matches the Python SDK's `MongoDBSession`. Each `addItems()` call stores one
 * document in the messages collection, so a group of items becomes visible together or not at
 * all without requiring transactions. Each group must therefore fit in MongoDB's 16 MB document
 * limit. A document per session in the sessions collection holds timestamps, the sequence
 * counter that orders groups across writers and processes, and the history generation that
 * `clearSession()` advances.
 *
 * Indexes are created on first use, once per client and set of collections.
 */
export class MongoDBSession implements Session {
  readonly sessionId: string;

  readonly #client: MongoClient;
  readonly #sessions: Collection<SessionDocument>;
  readonly #messages: Collection<MessageDocument>;
  readonly #namespaceKey: string;
  #ownsClient = false;
  #closed = false;

  constructor(options: MongoDBSessionOptions) {
    const sessionId = resolveSessionId(options.sessionId);
    const client = options.client;
    const database = options.database ?? DEFAULT_DATABASE;
    const sessionsCollection =
      options.sessionsCollection ?? DEFAULT_SESSIONS_COLLECTION;
    const messagesCollection =
      options.messagesCollection ?? DEFAULT_MESSAGES_COLLECTION;

    this.sessionId = sessionId;
    this.#client = client;
    attributeClient(client);

    const db = client.db(database);
    // The generation selects which history is visible, and the messages must be at least as
    // current as it. Both are read from the primary whatever read preference the client uses.
    this.#sessions = db.collection<SessionDocument>(sessionsCollection, {
      ...DECODE_OPTIONS,
      readPreference: "primary",
    });
    this.#messages = db.collection<MessageDocument>(messagesCollection, {
      ...DECODE_OPTIONS,
      readPreference: "primary",
    });
    this.#namespaceKey = JSON.stringify([
      database,
      sessionsCollection,
      messagesCollection,
    ]);
  }

  /**
   * Create a session that owns its client. Call {@link close} when finished with it.
   */
  static fromUri(
    uri: string,
    options: MongoDBSessionFromUriOptions = {},
  ): MongoDBSession {
    const { clientOptions, ...sessionOptions } = options;
    // Validate before opening a client that nothing would close.
    const sessionId = resolveSessionId(sessionOptions.sessionId);
    const client = new MongoClient(uri, {
      driverInfo: DRIVER_INFO,
      ...clientOptions,
    });
    if (!clientOptions?.driverInfo) {
      attributedClients.add(client);
    }
    const session = new MongoDBSession({
      ...sessionOptions,
      sessionId,
      client,
    });
    session.#ownsClient = true;
    return session;
  }

  async getSessionId(): Promise<string> {
    return this.sessionId;
  }

  async getItems(limit?: number): Promise<AgentInputItem[]> {
    const maxItems = normalizeLimit(limit);
    await this.#ensureIndexes();
    if (maxItems !== undefined && maxItems <= 0) {
      return [];
    }

    let generation = await this.#getGeneration();
    while (true) {
      const items = await this.#readItems(generation, maxItems);
      // A concurrent clear deletes the documents this read was scanning, which can leave gaps
      // in the result. The generation it advances first shows that it happened.
      const currentGeneration = await this.#getGeneration();
      if (currentGeneration === generation) {
        return items;
      }
      generation = currentGeneration;
    }
  }

  async #readItems(
    generation: number,
    limit: number | undefined,
  ): Promise<AgentInputItem[]> {
    const query: Filter<MessageDocument> = {
      session_id: this.sessionId,
      ...generationQuery(generation),
    };

    if (limit === undefined) {
      const docs = await this.#messages.find(query).sort({ seq: 1 }).toArray();
      return decodeDocuments(docs);
    }

    // Read the newest documents and restore chronological order. Widen the window while
    // malformed documents sit among the newest ones, so the limit counts valid items.
    let window = limit;
    while (true) {
      const docs = await this.#messages
        .find(query)
        .sort({ seq: -1 })
        .limit(window)
        .toArray();
      const items = decodeDocuments(docs.reverse());
      if (items.length >= limit) {
        return items.slice(items.length - limit);
      }
      if (docs.length < window) {
        return items;
      }
      window *= 2;
    }
  }

  async addItems(items: AgentInputItem[]): Promise<void> {
    this.#assertOpen();
    if (items.length === 0) {
      return;
    }
    await this.#ensureIndexes();

    // Serialize first so an item that cannot be stored does not consume sequence numbers.
    const serialized = items.map(serializeItem);
    const now = new Date();

    // Reserve a block of sequence numbers. The counter orders groups across writers and
    // processes, which insertion time and ObjectIds cannot do reliably.
    const session = await this.#sessions.findOneAndUpdate(
      { session_id: this.sessionId },
      {
        $setOnInsert: {
          session_id: this.sessionId,
          created_at: now,
          _generation: 0,
        },
        $set: { updated_at: now },
        $inc: { _seq: serialized.length },
      },
      { upsert: true, returnDocument: "after" },
    );
    const lastSeq = integerOr(session?._seq, serialized.length) - 1;

    // One document is the commit boundary for the group.
    await this.#messages.insertOne({
      session_id: this.sessionId,
      seq: lastSeq,
      generation: integerOr(session?._generation, 0),
      message_data: serialized,
    });
  }

  async popItem(): Promise<AgentInputItem | undefined> {
    await this.#ensureIndexes();
    // The generation lives in the sessions collection, so it is read once to select the live
    // documents. A clear that lands after this read overlaps the pop, so returning an item
    // from the history it hid is a valid ordering. Nothing runs after the claim that could
    // fail and lose the claimed item.
    const generation = await this.#getGeneration();

    while (true) {
      // Atomically claim the last item of the newest document. Concurrent pops therefore
      // receive different items, and an empty history yields no document.
      const doc = await this.#messages.findOneAndUpdate(
        {
          session_id: this.sessionId,
          ...generationQuery(generation),
          message_data: { $ne: [] },
        },
        [{ $set: { message_data: WITHOUT_LAST_ITEM } }],
        { sort: { seq: -1 }, returnDocument: "before" },
      );
      if (!doc) {
        return undefined;
      }

      const raw = doc.message_data;
      const isBatch = Array.isArray(raw);
      if (isBatch && raw.length === 0) {
        continue;
      }
      const claimed = isBatch ? raw[raw.length - 1] : raw;
      if (!isBatch || raw.length === 1) {
        // The item is already claimed, so a failed cleanup must not surface as a failed pop.
        // A leftover empty document is skipped by reads and pops and removed by the next clear.
        await ignoreFailure(
          this.#messages.deleteOne({ _id: doc._id, message_data: [] }),
        );
      }

      const item = decodeItem(claimed);
      if (item) {
        return item;
      }
      // Malformed entry: it is discarded, and the next most recent item is tried.
    }
  }

  async clearSession(): Promise<void> {
    await this.#ensureIndexes();
    const now = new Date();

    // Advancing the generation hides every stored item in one single-document update.
    const session = await this.#sessions.findOneAndUpdate(
      { session_id: this.sessionId },
      {
        $setOnInsert: {
          session_id: this.sessionId,
          created_at: now,
          _seq: 0,
        },
        $set: { updated_at: now },
        $inc: { _generation: 1 },
      },
      { upsert: true, returnDocument: "after" },
    );
    const generation = integerOr(session?._generation, 1);

    // The hidden documents are no longer readable, so deleting them is best effort.
    await ignoreFailure(
      this.#messages.deleteMany({
        session_id: this.sessionId,
        $or: [
          { generation: { $lt: generation } },
          { generation: { $exists: false } },
        ],
      }),
    );
  }

  /**
   * Close the client when this session created it with {@link fromUri}. The session then
   * rejects further operations. A session given a caller-owned client leaves it open.
   */
  async close(): Promise<void> {
    if (!this.#ownsClient) {
      return;
    }
    this.#closed = true;
    await this.#client.close();
  }

  /**
   * Report whether the MongoDB server is reachable.
   */
  async ping(): Promise<boolean> {
    this.#assertOpen();
    try {
      await this.#client.db("admin").command({ ping: 1 });
      return true;
    } catch {
      return false;
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new UserError("MongoDBSession is closed.");
    }
  }

  async #ensureIndexes(): Promise<void> {
    this.#assertOpen();
    let namespaces = initializedNamespaces.get(this.#client);
    if (namespaces?.has(this.#namespaceKey)) {
      return;
    }

    // Index creation is idempotent, so concurrent first calls only repeat a round trip.
    await this.#sessions.createIndex({ session_id: 1 }, { unique: true });
    await this.#messages.createIndex({ session_id: 1, generation: 1, seq: 1 });

    namespaces = initializedNamespaces.get(this.#client);
    if (!namespaces) {
      namespaces = new Set();
      initializedNamespaces.set(this.#client, namespaces);
    }
    namespaces.add(this.#namespaceKey);
  }

  async #getGeneration(): Promise<number> {
    const session = await this.#sessions.findOne(
      { session_id: this.sessionId },
      { projection: { _id: 0, _generation: 1 } },
    );
    return integerOr(session?._generation, 0);
  }
}

/** `message_data` without its last element; a legacy single-item value becomes empty. */
const WITHOUT_LAST_ITEM: Document = {
  $cond: [
    { $isArray: "$message_data" },
    {
      $slice: ["$message_data", { $subtract: [{ $size: "$message_data" }, 1] }],
    },
    [],
  ],
};

function resolveSessionId(sessionId: unknown): string {
  if (sessionId === undefined) {
    return randomUUID();
  }
  // A non-string would act as a query operator in a filter.
  if (typeof sessionId !== "string") {
    throw new UserError("MongoDBSession sessionId must be a string.");
  }
  return sessionId;
}

/**
 * Turn a caller-supplied limit into a whole maximum item count. `undefined` and `Infinity` mean
 * no limit. A fractional limit rounds down, since a limit is a maximum.
 */
function normalizeLimit(limit: unknown): number | undefined {
  if (limit === undefined || limit === Infinity) {
    return undefined;
  }
  // NaN has no safe reading, and the read loop would never finish with it.
  if (typeof limit !== "number" || Number.isNaN(limit)) {
    throw new UserError("MongoDBSession getItems limit must be a number.");
  }
  return Math.floor(limit);
}

function attributeClient(client: MongoClient): void {
  if (attributedClients.has(client)) {
    return;
  }
  attributedClients.add(client);
  client.appendMetadata(DRIVER_INFO);
}

/** Match the active generation. Documents written before generations existed belong to 0. */
function generationQuery(generation: number): Filter<MessageDocument> {
  return generation === 0 ? { generation: { $in: [0, null] } } : { generation };
}

function integerOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value)
    ? value
    : fallback;
}

/** An SDK item is an object with a string `type` or `role`. */
function isItemEnvelope(value: unknown): value is AgentInputItem {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const { type, role } = value as { type?: unknown; role?: unknown };
  return typeof type === "string" || typeof role === "string";
}

function serializeItem(item: AgentInputItem): string {
  const serialized = isItemEnvelope(item) ? JSON.stringify(item) : undefined;
  if (typeof serialized !== "string") {
    throw new TypeError(
      "Session items must be JSON-serializable objects with a type or role.",
    );
  }
  return serialized;
}

function decodeItem(raw: unknown): AgentInputItem | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  try {
    const item: unknown = JSON.parse(raw);
    return isItemEnvelope(item) ? item : undefined;
  } catch {
    return undefined;
  }
}

/** Decode documents in order, skipping malformed entries. */
function decodeDocuments(docs: MessageDocument[]): AgentInputItem[] {
  const items: AgentInputItem[] = [];
  for (const doc of docs) {
    const raw = doc.message_data;
    for (const entry of Array.isArray(raw) ? raw : [raw]) {
      const item = decodeItem(entry);
      if (item) {
        items.push(item);
      }
    }
  }
  return items;
}

async function ignoreFailure(operation: Promise<unknown>): Promise<void> {
  try {
    await operation;
  } catch {
    // Best-effort cleanup.
  }
}
