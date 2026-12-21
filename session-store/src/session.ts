import { Buffer } from "node:buffer";
import { UserError, protocol } from "@openai/agents-core";
import type { AgentInputItem, Session } from "@openai/agents-core";
import { randomUUID } from "node:crypto";
import { BSON, MongoClient, MongoServerError } from "mongodb";
import type {
  ClientSession,
  Collection,
  CollectionOptions,
  Document,
  Filter,
  MongoClientOptions,
  ReadConcernLike,
} from "mongodb";
import { VERSION } from "./version.js";

const DEFAULT_DATABASE = "agents";
const DEFAULT_SESSIONS_COLLECTION = "agent_sessions";
const DEFAULT_MESSAGES_COLLECTION = "agent_messages";
const RESERVED_DATABASES = new Set(["admin", "config", "local"]);
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
const TARGET_CHUNK_BYTES = 8 * 1024 * 1024;
const LOCAL_READ_CONCERN = { level: "local" } as const;
const TRANSACTIONS_REQUIRED =
  "MongoDB session writes exceeding one document require a replica set or sharded cluster. Use file IDs or URLs instead of inline data to reduce the size.";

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
const clientTopologies = new WeakMap<
  MongoClient,
  Promise<{ transactions: boolean; sharded: boolean }>
>();

/**
 * MongoDB implementation of {@link Session}.
 *
 * The stored layout matches the Python SDK's `MongoDBSession`. Small appends use one document;
 * larger groups are published together in a transaction. The session document holds the
 * sequence counter and the active history generation.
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
    const { database, sessionsCollection, messagesCollection } =
      resolveNamespace(options);

    this.sessionId = sessionId;
    this.#client = client;
    attributeClient(client);

    const db = client.db(database);
    // Use primary, causal-compatible reads regardless of the caller's client defaults.
    const readConcern = client.readConcern?.level;
    const collectionOptions: CollectionOptions = {
      ...DECODE_OPTIONS,
      readPreference: "primary",
      // Older servers can fall back to local when afterClusterTime is set without a level.
      readConcern:
        readConcern === "available" || readConcern === "linearizable"
          ? LOCAL_READ_CONCERN
          : (client.readConcern ?? { level: "majority" }),
    };
    this.#sessions = db.collection<SessionDocument>(
      sessionsCollection,
      collectionOptions,
    );
    this.#messages = db.collection<MessageDocument>(
      messagesCollection,
      collectionOptions,
    );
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
    resolveNamespace(sessionOptions);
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
    try {
      const maxItems = normalizeLimit(limit);
      await this.#ensureIndexes();
      if (maxItems !== undefined && maxItems <= 0) {
        return [];
      }

      return this.#client.withSession(
        { causalConsistency: true },
        async (session) => {
          try {
            return await this.#readHistory(maxItems, session);
          } catch (error) {
            if (!this.#canFallbackToLocal(error)) {
              throw error;
            }
            return this.#readHistory(maxItems, session, LOCAL_READ_CONCERN);
          }
        },
      );
    } catch (error) {
      throw sanitizeSessionError(error, this.sessionId);
    }
  }

  async #readHistory(
    limit: number | undefined,
    session: ClientSession,
    readConcern?: ReadConcernLike,
  ): Promise<AgentInputItem[]> {
    let position = await this.#readPosition(session, readConcern);
    let snapshotUnavailable = false;
    while (true) {
      const generation = integerOr(position?._generation, 0);
      const nextSeq = position?._seq;
      const items = await this.#readItems(
        generation,
        limit,
        session,
        readConcern,
      );
      // A causal reread detects a publication seen by a scan that straddled commit.
      position = await this.#readPosition(session, readConcern);
      if (integerOr(position?._generation, 0) !== generation) {
        continue;
      }
      if (position?._seq === nextSeq) {
        return items;
      }
      if (snapshotUnavailable) {
        throw new UserError(
          "Could not read stable MongoDB session history during concurrent writes. Enable majority reads or retry when writers are idle.",
        );
      }
      // A standalone scan already sees complete groups: each append writes one document.
      try {
        const snapshot = await this.#tryTransaction(
          async (transaction) => {
            const metadata = await this.#readPosition(transaction);
            return this.#readItems(
              integerOr(metadata?._generation, 0),
              limit,
              transaction,
            );
          },
          "snapshot",
          session,
        );
        return snapshot ?? items;
      } catch (error) {
        if (
          !(error instanceof MongoServerError) ||
          error.code !== 72 ||
          !(await this.#getTopology()).sharded
        ) {
          throw error;
        }
        snapshotUnavailable = true;
      }
    }
  }

  async #readItems(
    generation: number,
    limit: number | undefined,
    session: ClientSession,
    readConcern?: ReadConcernLike,
  ): Promise<AgentInputItem[]> {
    const query: Filter<MessageDocument> = {
      session_id: this.sessionId,
      ...generationQuery(generation),
    };

    if (limit === undefined) {
      const docs = await this.#messages
        .find(query, { session, readConcern })
        .sort({ seq: 1 })
        .toArray();
      return decodeDocuments(docs);
    }

    // Read the newest documents and restore chronological order. Widen the window while
    // malformed documents sit among the newest ones, so the limit counts valid items.
    let window = limit;
    while (true) {
      const docs = await this.#messages
        .find(query, { session, readConcern })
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
    try {
      this.#assertOpen();
      if (items.length === 0) {
        return;
      }
      const chunks = chunkItems(items.map(serializeItem), this.sessionId);
      await this.#ensureIndexes();
      if (chunks.length === 1) {
        await this.#writeChunks(chunks, "append");
      } else if (
        (await this.#tryTransaction((session) =>
          this.#writeChunks(chunks, "append", session),
        )) === undefined
      ) {
        throw new UserError(TRANSACTIONS_REQUIRED);
      }
    } catch (error) {
      throw sanitizeSessionError(error, this.sessionId);
    }
  }

  /**
   * Publish a leading compaction marker and its suffix without resetting the session identity.
   * Standalone servers append the replay window instead of retiring the existing records.
   */
  async replaceHistoryWithCompaction(items: AgentInputItem[]): Promise<void> {
    try {
      this.#assertOpen();
      if (items[0]?.type !== "compaction") {
        throw new UserError(
          "Compaction history must start with a compaction marker.",
        );
      }

      if (
        items.some(
          (item) =>
            item?.type === "compaction" &&
            !protocol.CompactionItem.safeParse(item).success,
        )
      ) {
        throw new UserError(
          "Invalid compaction marker; check its ID and encrypted_content.",
        );
      }
      const chunks = chunkItems(items.map(serializeItem), this.sessionId);
      await this.#ensureIndexes();
      const generation = await this.#tryTransaction((session) =>
        this.#writeChunks(chunks, "replace", session),
      );
      if (generation === undefined) {
        if (chunks.length > 1) {
          throw new UserError(TRANSACTIONS_REQUIRED);
        }
        await this.#writeChunks(chunks, "append");
        return;
      }
      await this.#deleteOlderGenerations(generation);
    } catch (error) {
      throw sanitizeSessionError(error, this.sessionId);
    }
  }

  async #tryTransaction<T>(
    operation: (session: ClientSession) => Promise<T>,
    readConcern: "local" | "snapshot" = "local",
    causalSession?: ClientSession,
  ): Promise<T | undefined> {
    if (!(await this.#getTopology()).transactions) {
      return undefined;
    }
    const run = (session: ClientSession) =>
      session.withTransaction(() => operation(session), {
        readPreference: "primary",
        readConcern: { level: readConcern },
        // A replacement must survive failover before cleanup can delete older generations.
        writeConcern: { ...this.#sessions.writeConcern, w: "majority" },
      });
    return causalSession ? run(causalSession) : this.#client.withSession(run);
  }

  #getTopology(): Promise<{ transactions: boolean; sharded: boolean }> {
    let topology = clientTopologies.get(this.#client);
    if (!topology) {
      const client = this.#client;
      topology = (async () => {
        const admin = client.db("admin");
        let hello: Document;
        try {
          hello = await admin.command(
            { hello: 1 },
            { readPreference: "primary" },
          );
        } catch (error) {
          if (!(error instanceof MongoServerError) || error.code !== 59) {
            throw error;
          }
          hello = await admin.command(
            { isMaster: 1 },
            { readPreference: "primary" },
          );
        }
        client.once("serverDescriptionChanged", () => {
          clientTopologies.delete(client);
        });
        const sharded = hello.msg === "isdbgrid";
        return { transactions: Boolean(hello.setName) || sharded, sharded };
      })();
      clientTopologies.set(client, topology);
      void topology.catch(() => clientTopologies.delete(client));
    }
    return topology;
  }

  async #writeChunks(
    chunks: string[][],
    mode: "append" | "replace",
    session?: ClientSession,
  ): Promise<number> {
    const now = new Date();
    const replacing = mode === "replace";
    const count = chunks.reduce((total, chunk) => total + chunk.length, 0);

    // Reserve a block of sequence numbers. The counter orders groups across writers and
    // processes, which insertion time and ObjectIds cannot do reliably.
    const metadata = await this.#sessions.findOneAndUpdate(
      { session_id: this.sessionId },
      {
        $setOnInsert: {
          session_id: this.sessionId,
          created_at: now,
          ...(replacing ? {} : { _generation: 0 }),
        },
        $set: { updated_at: now },
        $inc: { _seq: count, ...(replacing ? { _generation: 1 } : {}) },
      },
      { upsert: true, returnDocument: "after", session },
    );
    const generation = integerOr(metadata?._generation, replacing ? 1 : 0);
    let seq = integerOr(metadata?._seq, count) - count - 1;
    const documents = chunks.map((chunk) => ({
      session_id: this.sessionId,
      seq: (seq += chunk.length),
      generation,
      message_data: chunk,
    }));
    if (documents.length === 1) {
      await this.#messages.insertOne(documents[0], { session });
    } else {
      await this.#messages.insertMany(documents, { session });
    }
    return generation;
  }

  async popItem(): Promise<AgentInputItem | undefined> {
    try {
      await this.#ensureIndexes();
      return this.#client.withSession({ causalConsistency: true }, (session) =>
        this.#popItem(session),
      );
    } catch (error) {
      throw sanitizeSessionError(error, this.sessionId);
    }
  }

  async #popItem(session: ClientSession): Promise<AgentInputItem | undefined> {
    const { position, readConcern } = await this.#startHistoryRead(session);
    let generation = integerOr(position?._generation, 0);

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
        { sort: { seq: -1 }, returnDocument: "before", session },
      );
      if (!doc) {
        // A replacement may have removed the generation selected before this claim.
        const current = integerOr(
          (await this.#readPosition(session, readConcern))?._generation,
          0,
        );
        if (current === generation) {
          return undefined;
        }
        generation = current;
        continue;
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
    try {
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
        {
          upsert: true,
          returnDocument: "after",
          writeConcern: { ...this.#sessions.writeConcern, w: "majority" },
        },
      );
      await this.#deleteOlderGenerations(integerOr(session?._generation, 1));
    } catch (error) {
      throw sanitizeSessionError(error, this.sessionId);
    }
  }

  async #deleteOlderGenerations(generation: number): Promise<void> {
    // The hidden documents are no longer readable, so deleting them is best effort.
    await ignoreFailure(
      this.#messages.deleteMany({
        session_id: this.sessionId,
        $or: [
          { generation: { $lt: generation } },
          { generation: { $in: [null] } },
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

  async #startHistoryRead(session: ClientSession): Promise<{
    position: SessionDocument | null;
    readConcern?: ReadConcernLike;
  }> {
    try {
      return { position: await this.#readPosition(session) };
    } catch (error) {
      if (!this.#canFallbackToLocal(error)) {
        throw error;
      }
      return {
        position: await this.#readPosition(session, LOCAL_READ_CONCERN),
        readConcern: LOCAL_READ_CONCERN,
      };
    }
  }

  #canFallbackToLocal(error: unknown): boolean {
    return (
      !this.#client.readConcern?.level &&
      error instanceof MongoServerError &&
      error.code === 148 // ReadConcernMajorityNotEnabled on older servers.
    );
  }

  #readPosition(
    session: ClientSession,
    readConcern?: ReadConcernLike,
  ): Promise<SessionDocument | null> {
    return this.#sessions.findOne(
      { session_id: this.sessionId },
      { projection: { _id: 0, _generation: 1, _seq: 1 }, session, readConcern },
    );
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

function sanitizeSessionError(error: unknown, sessionId: string): unknown {
  if (!sessionId || !containsValue(error, sessionId, new Set())) {
    return error;
  }
  if (error instanceof MongoServerError) {
    return new MongoServerError({
      message: "MongoDB session operation failed; details were redacted.",
      code: error.code,
      codeName: error.codeName,
      errorLabels: [...error.errorLabels],
    });
  }
  return new Error("MongoDB session operation failed; details were redacted.");
}

function containsValue(
  value: unknown,
  needle: string,
  visited: Set<object>,
): boolean {
  if (typeof value === "string") {
    return value.includes(needle);
  }
  if (value === null || typeof value !== "object" || visited.has(value)) {
    return false;
  }
  visited.add(value);
  for (const child of Reflect.ownKeys(value)) {
    try {
      if (containsValue(Reflect.get(value, child), needle, visited)) {
        return true;
      }
    } catch {
      // Accessor-backed error properties are not safe to inspect.
    }
  }
  return false;
}

function resolveDatabaseName(database: unknown): string {
  const name = resolveNamespaceOption("database", database, DEFAULT_DATABASE);
  if (
    /[/\\."$\0 ]/.test(name) ||
    Buffer.byteLength(name, "utf8") > 63 ||
    RESERVED_DATABASES.has(name.toLowerCase())
  ) {
    throw new UserError(
      "MongoDBSession database must be a non-reserved MongoDB database name.",
    );
  }
  return name;
}

function resolveNamespace(options: {
  database?: unknown;
  sessionsCollection?: unknown;
  messagesCollection?: unknown;
}): {
  database: string;
  sessionsCollection: string;
  messagesCollection: string;
} {
  const database = resolveDatabaseName(options.database);
  const sessionsCollection = resolveCollectionName(
    "sessionsCollection",
    options.sessionsCollection,
    DEFAULT_SESSIONS_COLLECTION,
  );
  const messagesCollection = resolveCollectionName(
    "messagesCollection",
    options.messagesCollection,
    DEFAULT_MESSAGES_COLLECTION,
  );
  if (sessionsCollection === messagesCollection) {
    throw new UserError(
      "MongoDBSession sessionsCollection and messagesCollection must be different.",
    );
  }
  return { database, sessionsCollection, messagesCollection };
}

function resolveCollectionName(
  option: "sessionsCollection" | "messagesCollection",
  collection: unknown,
  fallback: string,
): string {
  const name = resolveNamespaceOption(option, collection, fallback);
  if (
    name.includes("\0") ||
    name.includes("$") ||
    name.toLowerCase().startsWith("system.")
  ) {
    throw new UserError(
      `MongoDBSession ${option} must be a non-system MongoDB collection name.`,
    );
  }
  return name;
}

function resolveNamespaceOption(
  option: "database" | "sessionsCollection" | "messagesCollection",
  value: unknown,
  fallback: string,
): string {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new UserError(`MongoDBSession ${option} must be a non-empty string.`);
  }
  return value;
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

function chunkItems(serialized: string[], sessionId: string): string[][] {
  const overhead = BSON.calculateObjectSize({
    _id: new BSON.ObjectId(),
    session_id: sessionId,
    seq: Number.MAX_SAFE_INTEGER,
    generation: Number.MAX_SAFE_INTEGER,
    message_data: [],
  });
  // A BSON string array entry adds type, index, length and string terminators.
  const sizes = serialized.map((item) => Buffer.byteLength(item) + 7);
  const total = sizes.reduce(
    (bytes, size, index) => bytes + size + String(index).length,
    overhead,
  );
  if (total <= MAX_DOCUMENT_BYTES) {
    return [serialized];
  }

  const chunks: string[][] = [];
  let chunk: string[] = [];
  let bytes = overhead;
  for (const [index, item] of serialized.entries()) {
    const size = sizes[index];
    if (overhead + size + 1 > MAX_DOCUMENT_BYTES) {
      throw new UserError(
        "A single session item exceeds MongoDB's 16 MB document limit. Pass images and files by file ID or URL instead of inline base64.",
      );
    }
    if (
      chunk.length > 0 &&
      bytes + size + String(chunk.length).length > TARGET_CHUNK_BYTES
    ) {
      chunks.push(chunk);
      chunk = [];
      bytes = overhead;
    }
    bytes += size + String(chunk.length).length;
    chunk.push(item);
  }
  chunks.push(chunk);
  return chunks;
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
