import amqp from "amqplib";
import { Blog } from "../model/Blog";
import { UserInteraction } from "../model/UserInteraction";
import { UserPreference } from "../model/UserPreference";
import { calculateWeightedPreferenceVector } from "./preferenceAggregation";
import { InteractionEventMessage } from "./interactionPublisher";
import { bumpUserFeedVersion } from "./redis";

type ChannelModel = Awaited<ReturnType<typeof amqp.connect>>;

let connection: ChannelModel | null = null;
let channel: amqp.Channel | null = null;

const EXCHANGE_NAME = "blog_exchange";
const DLX_EXCHANGE_NAME = "blog_dlx";
const QUEUE_NAME = "user_interaction_queue";
const DLQ_QUEUE_NAME = "user_interaction_dlq";
const ROUTING_KEY_PATTERN = "interaction.#";
const DLQ_ROUTING_KEY = "interaction.dead";

const MAX_RETRIES = 3;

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
 * Core business logic: Updates user preference representation asynchronously.
 * Idempotent: checks processedEventIds and maintains exact weighted vector.
 */
export async function processUserPreferenceUpdate(event: InteractionEventMessage): Promise<void> {
  const { userId, eventId } = event;

  // 1. Fetch or create UserPreference document
  let preference = await UserPreference.findOne({ userId });
  if (!preference) {
    preference = new UserPreference({
      userId,
      interestVector: [],
      interactedBlogIds: [],
      processedEventIds: [],
      likeCount: 0,
      readCount: 0,
    });
  }

  // 2. Idempotency check: if eventId is already processed, skip duplicate computation
  if (eventId && preference.processedEventIds.includes(eventId)) {
    console.log(`[Interaction Consumer] Duplicate event detected and skipped: ${eventId}`);
    return;
  }

  // 3. Fetch recent user interactions from MongoDB (last 50 interactions for active profile)
  const recentInteractions = await UserInteraction.find({ userId })
    .sort({ timestamp: -1 })
    .limit(50)
    .lean();

  if (recentInteractions.length === 0) {
    return;
  }

  const distinctBlogIds = Array.from(new Set(recentInteractions.map((i) => i.blogId)));

  // 4. Fetch embeddings for those blogs from MongoDB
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

  // 5. Compute normalized weighted preference vector
  const { interestVector, interactedBlogIds } = calculateWeightedPreferenceVector(
    recentInteractions.map((i) => ({
      blogId: i.blogId,
      interactionType: i.interactionType,
      timestamp: i.timestamp,
    })),
    blogEmbeddingMap
  );

  // 6. Update document state
  preference.interestVector = interestVector;
  preference.interactedBlogIds = interactedBlogIds.slice(0, 100);

  if (eventId) {
    // Keep max 500 recent event IDs for idempotency deduplication
    preference.processedEventIds = [eventId, ...preference.processedEventIds].slice(0, 500);
  }

  // Update counts
  const likeCount = recentInteractions.filter((i) => i.interactionType === "LIKE").length;
  const readCount = recentInteractions.filter((i) => i.interactionType === "READ").length;
  preference.likeCount = likeCount;
  preference.readCount = readCount;
  preference.lastUpdated = new Date();

  await preference.save();
  await bumpUserFeedVersion(userId);
  console.log(`[Interaction Consumer] Updated preference vector for user ${userId} (dims: ${interestVector.length}, blogs: ${interactedBlogIds.length})`);
}

/**
 * Initializes RabbitMQ Consumer for interaction events with Dead Letter Exchange.
 */
export async function startInteractionConsumer(): Promise<void> {
  const rabbitUrl = process.env.RABBITMQ_URL || "amqp://guest:guest@127.0.0.1:5672";

  try {
    connection = await amqp.connect(rabbitUrl);
    channel = await connection.createChannel();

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
      async (msg: amqp.Message | null) => {
        if (!msg) return;

        try {
          const raw = msg.content.toString();
          const content = JSON.parse(raw);

          // Validate payload schema
          if (!validateInteractionPayload(content)) {
            console.error("[Interaction Consumer] Payload validation failed, routing to DLQ:", raw);
            channel?.nack(msg, false, false); // Nack without requeue -> dead letter queue
            return;
          }

          // Process preference update
          await processUserPreferenceUpdate(content);

          channel?.ack(msg);
        } catch (err) {
          console.error("[Interaction Consumer] Processing failure:", err);

          // Check retry count via message headers
          const headers = msg.properties.headers || {};
          const currentRetries = (headers["x-retry-count"] as number) || 0;

          if (currentRetries < MAX_RETRIES) {
            console.warn(`[Interaction Consumer] Re-queueing event for retry ${currentRetries + 1}/${MAX_RETRIES}`);
            // Re-publish with incremented retry count before acking current delivery
            try {
              channel?.publish(EXCHANGE_NAME, msg.fields.routingKey, msg.content, {
                ...msg.properties,
                headers: {
                  ...headers,
                  "x-retry-count": currentRetries + 1,
                },
              });
              channel?.ack(msg);
            } catch (retryErr) {
              channel?.nack(msg, false, false);
            }
          } else {
            console.error(`[Interaction Consumer] Exceeded max retries (${MAX_RETRIES}). Routing to DLQ.`);
            channel?.nack(msg, false, false); // Sent to dead letter queue
          }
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
  } catch (error) {
    console.error("[Interaction Consumer] Startup failed:", error);
    setTimeout(startInteractionConsumer, 5000);
  }
}
