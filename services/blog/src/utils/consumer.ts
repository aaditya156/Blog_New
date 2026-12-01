import amqp from "amqplib";
import { Blog } from "../model/Blog";
import { generateEmbedding } from "./embeddings";
import { upsertBlogToChroma, deleteBlogFromChroma } from "./chroma";
import { bumpGlobalFeedVersion } from "./redis";
import { publishWithConfirmation, EXCHANGE_NAME } from "./interactionPublisher";

/**
 * ============================================================================
 * BLOG SYNCHRONIZATION CONSUMER RELIABILITY
 *
 * Transport Layer: AT-LEAST-ONCE DELIVERY
 * - Durable topic exchange ('blog_exchange') & durable queue ('blog_sync_queue')
 *   bound to 'blog.#', paired with DLX ('blog_dlx') -> 'blog_sync_dlq'.
 * - Manual acknowledgements (noAck: false): ACK is sent ONLY after MongoDB
 *   write, embedding generation, ChromaDB sync, and cache invalidation succeed.
 * - Confirmed Retries: Transient failures (MongoDB, ChromaDB, embedding)
 *   republish with exponential backoff via ConfirmChannel. Original message is
 *   ACKed ONLY after broker confirmation of the retry; otherwise nack(requeue=true).
 * - Dead-Letter Routing: Poison pills or retries > MAX_RETRIES (3) route to DLQ.
 *
 * Read-Side Idempotency:
 * - BLOG_CREATED / BLOG_UPDATED use idempotent MongoDB upsert + ChromaDB upsert.
 * - BLOG_DELETED uses idempotent findByIdAndDelete + ChromaDB delete.
 * ============================================================================
 */

type ConnectionModel = Awaited<ReturnType<typeof amqp.connect>>;

let connection: ConnectionModel | null = null;
let channel: amqp.ConfirmChannel | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let isShuttingDown = false;

export const DLX_EXCHANGE_NAME = "blog_dlx";
export const QUEUE_NAME = "blog_sync_queue";
export const DLQ_QUEUE_NAME = "blog_sync_dlq";
export const ROUTING_KEY = "blog.#";
export const DLQ_ROUTING_KEY = "blog.dead";
export const MAX_SYNC_RETRIES = 3;

export interface BlogSyncDependencies {
  generateEmbedding: (text: string) => Promise<number[]>;
  upsertBlogMongo: (blogId: string, fields: Record<string, any>) => Promise<void>;
  deleteBlogMongo: (blogId: string) => Promise<void>;
  upsertBlogChroma: (
    blogId: string,
    embedding: number[],
    metadata: {
      title?: string;
      category?: string;
      authorId?: string;
      authorName?: string;
      isPublished?: boolean;
    },
    documentText?: string
  ) => Promise<void>;
  deleteBlogChroma: (blogId: string) => Promise<void>;
  invalidateGlobalCache: () => Promise<number>;
}

const defaultDeps: BlogSyncDependencies = {
  generateEmbedding,
  upsertBlogMongo: async (blogId, fields) => {
    await Blog.findByIdAndUpdate(
      blogId,
      { $set: fields },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  },
  deleteBlogMongo: async (blogId) => {
    await Blog.findByIdAndDelete(blogId);
  },
  upsertBlogChroma: upsertBlogToChroma,
  deleteBlogChroma: deleteBlogFromChroma,
  invalidateGlobalCache: bumpGlobalFeedVersion,
};

/**
 * Builds a concatenated text representation of the blog for semantic embedding generation.
 */
export const buildTextForEmbedding = (data: any): string => {
  const tagsText = Array.isArray(data?.tags)
    ? data.tags.join(" ")
    : typeof data?.tags === "string"
    ? data.tags
    : "";

  return [data?.title, data?.description, data?.category, tagsText]
    .filter(Boolean)
    .join(" ")
    .trim();
};

/**
 * Validates incoming blog sync event payload.
 */
export function validateBlogSyncPayload(content: any): boolean {
  if (!content || typeof content !== "object") return false;
  const { eventType, data } = content;
  if (!["BLOG_CREATED", "BLOG_UPDATED", "BLOG_DELETED"].includes(eventType)) {
    return false;
  }
  const rawId = data?._id || data?.id;
  if (!rawId || String(rawId).trim().length === 0) {
    return false;
  }
  return true;
}

/**
 * Executes idempotent read-side synchronization for a validated blog event.
 */
export async function processBlogSyncEvent(
  content: { eventType: "BLOG_CREATED" | "BLOG_UPDATED" | "BLOG_DELETED"; data: any },
  deps: BlogSyncDependencies = defaultDeps
): Promise<void> {
  const { eventType, data } = content;
  const blogId = (data._id || data.id).toString();

  switch (eventType) {
    case "BLOG_CREATED": {
      const textToEmbed = buildTextForEmbedding(data);
      const embedding = await deps.generateEmbedding(textToEmbed);

      const blogFields = {
        ...data,
        _id: blogId,
        embedding,
        likesCount: data.likesCount ?? (Array.isArray(data.likes) ? data.likes.length : 0),
        score: data.score ?? 0,
      };

      await deps.upsertBlogMongo(blogId, blogFields);
      await deps.upsertBlogChroma(
        blogId,
        embedding,
        {
          title: data.title,
          category: data.category,
          authorId: data.authorId,
          authorName: data.authorName,
          isPublished: data.isPublished,
        },
        textToEmbed
      );
      await deps.invalidateGlobalCache();
      console.log(`[Blog Service] Synced BLOG_CREATED ${blogId} to MongoDB & ChromaDB`);
      break;
    }

    case "BLOG_UPDATED": {
      const textToEmbed = buildTextForEmbedding(data);
      const embedding = await deps.generateEmbedding(textToEmbed);

      const updateFields: Record<string, any> = {
        title: data.title,
        description: data.description,
        content: data.content,
        category: data.category,
        tags: data.tags,
        banner: data.banner,
        isPublished: data.isPublished,
        embedding,
        likesCount: data.likesCount ?? (Array.isArray(data.likes) ? data.likes.length : 0),
        score: data.score ?? 0,
        updatedAt: data.updatedAt || new Date(),
      };
      if (data.authorId) updateFields.authorId = data.authorId;
      if (data.authorName) updateFields.authorName = data.authorName;

      await deps.upsertBlogMongo(blogId, updateFields);
      await deps.upsertBlogChroma(
        blogId,
        embedding,
        {
          title: data.title,
          category: data.category,
          authorId: data.authorId,
          authorName: data.authorName,
          isPublished: data.isPublished,
        },
        textToEmbed
      );
      await deps.invalidateGlobalCache();
      console.log(`[Blog Service] Synced BLOG_UPDATED ${blogId} to MongoDB & ChromaDB`);
      break;
    }

    case "BLOG_DELETED": {
      await deps.deleteBlogMongo(blogId);
      await deps.deleteBlogChroma(blogId);
      await deps.invalidateGlobalCache();
      console.log(`[Blog Service] Synced BLOG_DELETED ${blogId} from MongoDB & ChromaDB`);
      break;
    }
  }
}

/**
 * Handles transient blog sync failures with confirmed retry republishing and DLQ routing.
 */
export async function handleBlogSyncFailure(
  targetChannel: amqp.ConfirmChannel,
  msg: amqp.Message,
  options?: { backoffBaseMs?: number; publishTimeoutMs?: number }
): Promise<void> {
  const headers = msg.properties.headers || {};
  const currentRetries =
    typeof headers["x-retry-count"] === "number" ? headers["x-retry-count"] : 0;

  if (currentRetries >= MAX_SYNC_RETRIES) {
    console.error(`[Blog Sync Consumer] Exceeded max retries (${MAX_SYNC_RETRIES}). Routing to DLQ.`);
    targetChannel.nack(msg, false, false);
    return;
  }

  const nextRetryCount = currentRetries + 1;
  const baseDelay = options?.backoffBaseMs ?? (process.env.NODE_ENV === "test" ? 20 : 1000);
  const delayMs = Math.min(baseDelay * Math.pow(2, currentRetries), 10000);

  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  let retryConfirmed = false;
  try {
    await publishWithConfirmation(
      targetChannel,
      EXCHANGE_NAME,
      msg.fields.routingKey,
      msg.content,
      {
        ...msg.properties,
        persistent: true,
        deliveryMode: 2,
        headers: {
          ...headers,
          "x-retry-count": nextRetryCount,
          "x-retry-timestamp": Date.now(),
        },
      },
      options?.publishTimeoutMs ?? 5000
    );
    retryConfirmed = true;
  } catch (err) {
    console.error("[Blog Sync Consumer] Confirmed retry publish failed:", err);
    retryConfirmed = false;
  }

  if (retryConfirmed) {
    targetChannel.ack(msg);
  } else {
    targetChannel.nack(msg, false, true);
  }
}

/**
 * Message handler for blog synchronization queue.
 */
export async function handleBlogSyncMessage(
  targetChannel: amqp.ConfirmChannel,
  msg: amqp.Message | null,
  options?: {
    deps?: BlogSyncDependencies;
    backoffBaseMs?: number;
    publishTimeoutMs?: number;
  }
): Promise<void> {
  if (!msg) return;

  let content: any = null;
  let isValid = false;

  try {
    content = JSON.parse(msg.content.toString());
    isValid = validateBlogSyncPayload(content);
  } catch {
    isValid = false;
  }

  if (!isValid) {
    console.error("[Blog Sync Consumer] Malformed payload, routing to DLQ:", msg.content.toString());
    targetChannel.nack(msg, false, false);
    return;
  }

  try {
    await processBlogSyncEvent(content, options?.deps);
    targetChannel.ack(msg);
  } catch (err) {
    console.error(`[Blog Sync Consumer] Processing failure for ${content.eventType}:`, err);
    await handleBlogSyncFailure(targetChannel, msg, {
      backoffBaseMs: options?.backoffBaseMs,
      publishTimeoutMs: options?.publishTimeoutMs,
    });
  }
}

function scheduleReconnect(): void {
  if (isShuttingDown || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startRabbitMQConsumer();
  }, 5000);
}

export const startRabbitMQConsumer = async (): Promise<void> => {
  if (isShuttingDown) return;

  const rabbitUrl = process.env.RABBITMQ_URL || "amqp://127.0.0.1:5672";

  try {
    connection = await amqp.connect(rabbitUrl);
    channel = await connection.createConfirmChannel();

    await channel.assertExchange(DLX_EXCHANGE_NAME, "topic", { durable: true });
    await channel.assertQueue(DLQ_QUEUE_NAME, { durable: true });
    await channel.bindQueue(DLQ_QUEUE_NAME, DLX_EXCHANGE_NAME, DLQ_ROUTING_KEY);

    await channel.assertExchange(EXCHANGE_NAME, "topic", { durable: true });
    const q = await channel.assertQueue(QUEUE_NAME, {
      durable: true,
      deadLetterExchange: DLX_EXCHANGE_NAME,
      deadLetterRoutingKey: DLQ_ROUTING_KEY,
    });

    await channel.bindQueue(q.queue, EXCHANGE_NAME, ROUTING_KEY);
    await channel.prefetch(1);

    console.log(`[Blog Service] RabbitMQ Confirm Consumer listening on queue "${q.queue}" (DLQ: "${DLQ_QUEUE_NAME}")`);

    channel.consume(
      q.queue,
      (msg: amqp.Message | null) => {
        if (channel) {
          handleBlogSyncMessage(channel, msg).catch((err) => {
            console.error("[Blog Sync Consumer] Unhandled message error:", err);
          });
        }
      },
      { noAck: false }
    );

    connection.on("error", (err) => {
      console.error("[Blog Service] RabbitMQ connection error:", err);
      channel = null;
      connection = null;
    });

    connection.on("close", () => {
      console.warn("[Blog Service] RabbitMQ connection closed.");
      channel = null;
      connection = null;
      scheduleReconnect();
    });

    channel.on("error", (err) => {
      console.error("[Blog Service] ConfirmChannel error:", err);
      channel = null;
    });

    channel.on("close", () => {
      console.warn("[Blog Service] ConfirmChannel closed.");
      channel = null;
    });
  } catch (error) {
    console.error("[Blog Service] RabbitMQ Consumer startup failed:", error);
    channel = null;
    connection = null;
    scheduleReconnect();
  }
};

export async function stopRabbitMQConsumer(): Promise<void> {
  isShuttingDown = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    if (channel) {
      await channel.close().catch(() => {});
    }
    if (connection) {
      await connection.close().catch(() => {});
    }
  } finally {
    channel = null;
    connection = null;
  }
}
