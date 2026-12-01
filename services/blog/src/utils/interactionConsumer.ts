import amqp from "amqplib";
import { Blog } from "../model/Blog";
import { UserInteraction } from "../model/UserInteraction";
import { UserPreference } from "../model/UserPreference";
import { calculateWeightedPreferenceVector } from "./preferenceAggregation";
import {
  InteractionEventMessage,
  publishWithConfirmation,
  EXCHANGE_NAME,
} from "./interactionPublisher";
import { bumpUserFeedVersion } from "./redis";

/**
 * ============================================================================
 * MESSAGE DELIVERY & PROCESSING GUARANTEES:
 * 
 * Transport Layer: AT-LEAST-ONCE DELIVERY
 * - Manual acknowledgements (noAck: false) ensure no message is dropped if the
 *   worker crashes during processing.
 * - Retry with Publisher Confirms: Failed messages are republished with an
 *   incremented 'x-retry-count'. The original message is acknowledged ONLY AFTER
 *   the broker has confirmed receipt of the retry message.
 * - If republishing the retry fails, the original message is NOT acknowledged;
 *   it is nack'd with requeue=true to prevent message loss.
 * - Retry Exhaustion: If retries reach MAX_RETRIES (3), the message is nack'd
 *   with requeue=false, directly routing to the Dead Letter Queue (DLQ).
 * - Malformed Payloads: Payload schema failures are permanently rejected to DLQ
 *   immediately, avoiding poison-pill retry loops.
 * 
 * Application Layer: EFFECTIVELY-ONCE (IDEMPOTENT) CONVERGENCE
 * - Per-User In-Process Serialization: Events for the same user are processed
 *   sequentially, avoiding in-memory race conditions.
 * - Optimistic Concurrency: Document versioning with CAS updates prevents stale
 *   updates across multi-replica deployments.
 * - Event Deduplication: processedEventIds array (bounded to 500) prevents
 *   duplicate processing of the same eventId.
 * - Out-of-Order Safety: Stale events (timestamp < lastEventTimestamp) are
 *   recorded in processedEventIds without modifying the newer preference vector.
 * ============================================================================
 */

type ConnectionModel = Awaited<ReturnType<typeof amqp.connect>>;

let connection: ConnectionModel | null = null;
let channel: amqp.ConfirmChannel | null = null;

export const DLX_EXCHANGE_NAME = "blog_dlx";
export const QUEUE_NAME = "user_interaction_queue";
export const DLQ_QUEUE_NAME = "user_interaction_dlq";
export const ROUTING_KEY_PATTERN = "interaction.#";
export const DLQ_ROUTING_KEY = "interaction.dead";

export const MAX_RETRIES = 3;
export const MAX_CONCURRENT_RETRIES = 3;

/**
 * Validates the schema of incoming interaction messages.
 */
export function validateInteractionPayload(content: any): content is InteractionEventMessage {
  return (
    content &&
    typeof content === "object" &&
    typeof content.userId === "string" &&
    content.userId.trim().length > 0 &&
    typeof content.blogId === "string" &&
    content.blogId.trim().length > 0 &&
    ["READ", "LIKE", "UNLIKE"].includes(content.interactionType)
  );
}

/**
 * In-memory per-user promise queue.
 * Ensures that multiple events for the same userId are executed sequentially in-process,
 * while events for different users execute concurrently in parallel.
 */
const userTaskQueues = new Map<string, Promise<any>>();

export function getUserQueueSize(): number {
  return userTaskQueues.size;
}

export function clearUserQueues(): void {
  userTaskQueues.clear();
}

export function runSerializedForUser<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const tail = userTaskQueues.get(userId) || Promise.resolve();

  const run = async (): Promise<T> => {
    try {
      await tail;
    } catch {
      // Continue next task even if the previous one threw an error
    }
    return task();
  };

  const currentPromise = run();
  // Attach catch handler to stored promise to prevent unhandledRejection in queue chain
  const swallowed = currentPromise.catch(() => {});
  userTaskQueues.set(userId, swallowed);

  swallowed.finally(() => {
    if (userTaskQueues.get(userId) === swallowed) {
      userTaskQueues.delete(userId);
    }
  });

  return currentPromise;
}

/**
 * Internal execution logic for updating user preference.
 * Protected against cross-instance concurrency using optimistic locking (version)
 * and atomic upsert initialization.
 */
async function executePreferenceUpdate(event: InteractionEventMessage): Promise<void> {
  const { userId, eventId } = event;
  const eventDate = event.timestamp ? new Date(event.timestamp) : new Date();

  for (let attempt = 1; attempt <= MAX_CONCURRENT_RETRIES; attempt++) {
    // 1. Safe concurrent first-time creation via atomic upsert
    try {
      await UserPreference.updateOne(
        { userId },
        {
          $setOnInsert: {
            userId,
            interestVector: [],
            interactedBlogIds: [],
            processedEventIds: [],
            version: 0,
            lastEventTimestamp: new Date(0),
            likeCount: 0,
            readCount: 0,
          },
        },
        { upsert: true }
      );
    } catch (upsertErr: any) {
      // Ignore duplicate key error (E11000) during concurrent first-time insertion
      if (upsertErr && upsertErr.code !== 11000) {
        throw upsertErr;
      }
    }

    // 2. Read latest state
    const preference = await UserPreference.findOne({ userId });
    if (!preference) {
      throw new Error(`Failed to locate UserPreference for user ${userId}`);
    }

    // 3. Idempotency check: duplicate event delivery
    if (eventId && preference.processedEventIds.includes(eventId)) {
      console.log(`[Interaction Consumer] Duplicate event detected and skipped: ${eventId}`);
      return;
    }

    // 4. Out-of-order check: do not allow older events to overwrite newer preference state
    if (
      eventDate &&
      preference.lastEventTimestamp &&
      eventDate.getTime() < preference.lastEventTimestamp.getTime()
    ) {
      console.warn(
        `[Interaction Consumer] Out-of-order event detected for user ${userId}. Recording eventId without overwriting newer vector.`
      );
      if (eventId) {
        await UserPreference.updateOne(
          { userId },
          {
            $push: {
              processedEventIds: { $each: [eventId], $slice: -500 },
            },
          }
        );
      }
      return;
    }

    // 5. Fetch recent interactions from UserInteraction collection
    const recentInteractions = await UserInteraction.find({ userId })
      .sort({ timestamp: -1 })
      .limit(50)
      .lean();

    if (recentInteractions.length === 0) {
      if (eventId) {
        await UserPreference.updateOne(
          { userId },
          {
            $push: {
              processedEventIds: { $each: [eventId], $slice: -500 },
            },
          }
        );
      }
      return;
    }

    const distinctBlogIds = Array.from(new Set(recentInteractions.map((i) => i.blogId)));

    // 6. Fetch blog embeddings
    const blogs = await Blog.find({
      _id: { $in: distinctBlogIds },
      isPublished: true,
    })
      .select("_id embedding")
      .lean();

    const blogEmbeddingMap = new Map<string, number[]>();
    for (const b of blogs) {
      if (b.embedding && Array.isArray(b.embedding) && b.embedding.length === 384) {
        blogEmbeddingMap.set(b._id.toString(), b.embedding);
      }
    }

    // 7. Calculate normalized weighted preference vector
    const { interestVector, interactedBlogIds } = calculateWeightedPreferenceVector(
      recentInteractions.map((i) => ({
        blogId: i.blogId,
        interactionType: i.interactionType,
        timestamp: i.timestamp,
      })),
      blogEmbeddingMap
    );

    const likeCount = recentInteractions.filter((i) => i.interactionType === "LIKE").length;
    const readCount = recentInteractions.filter((i) => i.interactionType === "READ").length;

    const currentVersion = preference.version ?? 0;
    const newTimestamp =
      eventDate.getTime() > preference.lastEventTimestamp.getTime()
        ? eventDate
        : preference.lastEventTimestamp;

    const updateOps: any = {
      $set: {
        interestVector,
        interactedBlogIds: interactedBlogIds.slice(0, 100),
        lastEventTimestamp: newTimestamp,
        lastUpdated: new Date(),
        likeCount,
        readCount,
      },
      $inc: { version: 1 },
    };

    if (eventId) {
      updateOps.$push = {
        processedEventIds: { $each: [eventId], $slice: -500 },
      };
    }

    // 8. Optimistic concurrency check: update only if version matches currentVersion
    const updated = await UserPreference.findOneAndUpdate(
      { userId, version: currentVersion },
      updateOps,
      { new: true }
    );

    if (updated) {
      await bumpUserFeedVersion(userId);
      console.log(
        `[Interaction Consumer] Updated preference vector for user ${userId} (version: ${updated.version}, dims: ${interestVector.length}, blogs: ${interactedBlogIds.length})`
      );
      return;
    }

    console.warn(
      `[Interaction Consumer] Optimistic lock conflict for user ${userId} at version ${currentVersion}. Retrying (${attempt}/${MAX_CONCURRENT_RETRIES})...`
    );
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 50 * attempt));
  }

  throw new Error(
    `Failed to update UserPreference for user ${userId} after ${MAX_CONCURRENT_RETRIES} attempts due to concurrent updates.`
  );
}

/**
 * Public function to update user preference.
 * Automatically wraps in per-user in-memory queue to guarantee sequential execution per user.
 */
export function processUserPreferenceUpdate(event: InteractionEventMessage): Promise<void> {
  return runSerializedForUser(event.userId, () => executePreferenceUpdate(event));
}

/**
 * Handles consumer message failure with reliable publisher-confirmed retry and DLQ routing.
 */
export async function handleProcessingFailure(
  targetChannel: amqp.ConfirmChannel,
  msg: amqp.Message,
  content: InteractionEventMessage,
  options?: { backoffBaseMs?: number; publishTimeoutMs?: number }
): Promise<void> {
  const headers = msg.properties.headers || {};
  const currentRetries = typeof headers["x-retry-count"] === "number" ? headers["x-retry-count"] : 0;

  if (currentRetries >= MAX_RETRIES) {
    console.error(
      `[Interaction Consumer] Exceeded max retries (${MAX_RETRIES}) for event ${content.eventId}. Routing to DLQ.`
    );
    // Nack without requeue routes directly to dead-letter exchange / queue
    targetChannel.nack(msg, false, false);
    return;
  }

  const nextRetryCount = currentRetries + 1;
  const baseDelay = options?.backoffBaseMs ?? (process.env.NODE_ENV === "test" ? 30 : 1000);
  const delayMs = Math.min(baseDelay * Math.pow(2, currentRetries), 10000);

  console.warn(
    `[Interaction Consumer] Re-queueing event ${content.eventId} for retry ${nextRetryCount}/${MAX_RETRIES} after ${delayMs}ms delay...`
  );
  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  const retryHeaders = {
    ...headers,
    "x-retry-count": nextRetryCount,
    "x-retry-timestamp": Date.now(),
  };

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
        headers: retryHeaders,
      },
      options?.publishTimeoutMs ?? 5000
    );
    retryConfirmed = true;
  } catch (publishErr) {
    console.error(
      `[Interaction Consumer] Failed to publish confirmed retry for event ${content.eventId}:`,
      publishErr
    );
    retryConfirmed = false;
  }

  if (retryConfirmed) {
    // CRITICAL: Acknowledge the original message ONLY after replacement is confirmed accepted by broker
    targetChannel.ack(msg);
    console.log(
      `[Interaction Consumer] Original delivery acknowledged after confirmed retry publish: ${content.eventId}`
    );
  } else {
    // CRITICAL: If retry publish failed, DO NOT acknowledge the original message.
    // Requeue original message so it is not lost.
    console.warn(
      `[Interaction Consumer] Retry confirmation failed. Requeueing original message (requeue=true): ${content.eventId}`
    );
    targetChannel.nack(msg, false, true);
  }
}

/**
 * Processes an incoming AMQP message with schema validation, execution, and reliable retry/DLQ handling.
 */
export async function handleIncomingMessage(
  targetChannel: amqp.ConfirmChannel,
  msg: amqp.Message | null,
  options?: { backoffBaseMs?: number; publishTimeoutMs?: number }
): Promise<void> {
  if (!msg) return;

  let content: any = null;
  let isValid = false;

  try {
    const raw = msg.content.toString();
    content = JSON.parse(raw);
    isValid = validateInteractionPayload(content);
  } catch {
    isValid = false;
  }

  // Malformed payload: permanently reject immediately to DLQ without retry loop
  if (!isValid) {
    console.error(
      "[Interaction Consumer] Payload validation failed, routing directly to DLQ:",
      msg.content.toString()
    );
    targetChannel.nack(msg, false, false);
    return;
  }

  try {
    await processUserPreferenceUpdate(content);
    targetChannel.ack(msg);
  } catch (err) {
    console.error("[Interaction Consumer] Processing failure for user", content.userId, ":", err);
    await handleProcessingFailure(targetChannel, msg, content, options);
  }
}

/**
 * Initializes RabbitMQ Consumer for interaction events with Dead Letter Exchange and ConfirmChannel.
 */
export async function startInteractionConsumer(): Promise<void> {
  const rabbitUrl = process.env.RABBITMQ_URL || "amqp://guest:guest@127.0.0.1:5672";

  try {
    connection = await amqp.connect(rabbitUrl);
    // Use ConfirmChannel so retry republishing uses broker confirmations
    channel = await connection.createConfirmChannel();

    // 1. Assert Dead Letter Exchange & Queue
    await channel.assertExchange(DLX_EXCHANGE_NAME, "topic", { durable: true });
    await channel.assertQueue(DLQ_QUEUE_NAME, { durable: true });
    await channel.bindQueue(DLQ_QUEUE_NAME, DLX_EXCHANGE_NAME, DLQ_ROUTING_KEY);

    // 2. Assert Main Topic Exchange & Queue with DLX configuration
    await channel.assertExchange(EXCHANGE_NAME, "topic", { durable: true });
    const q = await channel.assertQueue(QUEUE_NAME, {
      durable: true,
      deadLetterExchange: DLX_EXCHANGE_NAME,
      deadLetterRoutingKey: DLQ_ROUTING_KEY,
    });

    await channel.bindQueue(q.queue, EXCHANGE_NAME, ROUTING_KEY_PATTERN);
    await channel.prefetch(5);

    console.log(`[Interaction Consumer] Listening on queue "${q.queue}" (DLQ: "${DLQ_QUEUE_NAME}")`);

    channel.consume(
      q.queue,
      (msg) => {
        if (channel) {
          handleIncomingMessage(channel, msg).catch((err) => {
            console.error("[Interaction Consumer] Unexpected message processing error:", err);
          });
        }
      },
      { noAck: false }
    );

    connection.on("error", (err) => {
      console.error("[Interaction Consumer] RabbitMQ error:", err);
      channel = null;
      connection = null;
    });

    connection.on("close", () => {
      console.warn("[Interaction Consumer] RabbitMQ connection closed. Reconnecting in 5s...");
      channel = null;
      connection = null;
      setTimeout(startInteractionConsumer, 5000);
    });

    channel.on("error", (err) => {
      console.error("[Interaction Consumer] Channel error:", err);
      channel = null;
    });

    channel.on("close", () => {
      console.warn("[Interaction Consumer] Channel closed.");
      channel = null;
    });
  } catch (error) {
    console.error("[Interaction Consumer] Startup failed:", error);
    setTimeout(startInteractionConsumer, 5000);
  }
}

/**
 * Shuts down consumer connection and channel (used in tests and graceful shutdown).
 */
export async function stopInteractionConsumer(): Promise<void> {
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
