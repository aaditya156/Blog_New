import amqp from "amqplib";
import { Notification, NOTIFICATION_TYPES, NotificationType } from "../model/Notification";
import { wsManager } from "./websocket";

/**
 * ============================================================================
 * NOTIFICATION CONSUMER RELIABILITY & DELIVERY GUARANTEES:
 *
 * Transport Layer: AT-LEAST-ONCE DELIVERY
 * - Durable topic exchange ('blog_exchange') & durable queue ('notification_service_queue')
 *   bound to 'notification.#'.
 * - Manual acknowledgements (noAck: false): message is ACKed ONLY after MongoDB
 *   persistence succeeds or a duplicate eventId is safely detected.
 * - Confirmed Retries: Transient failures (e.g., MongoDB disconnection) trigger
 *   republish with exponential backoff via ConfirmChannel. The original message
 *   is ACKed ONLY after broker confirmation of the retry message. If retry
 *   publication fails, the original is nack'd with requeue=true.
 * - Dead-Letter Routing: Poison pills (invalid JSON/schema) or messages exceeding
 *   MAX_RETRIES (3) are nack'd with requeue=false to 'blog_dlx' -> 'notification_service_dlq'.
 *
 * Application Layer: IDEMPOTENT PERSISTENCE
 * - Unique sparse index on Notification.eventId guarantees duplicate deliveries
 *   (code 11000) never create duplicate notifications in MongoDB.
 * ============================================================================
 */

type ConnectionModel = Awaited<ReturnType<typeof amqp.connect>>;

let connection: ConnectionModel | null = null;
let channel: amqp.ConfirmChannel | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let isShuttingDown = false;

export const EXCHANGE_NAME = "blog_exchange";
export const DLX_EXCHANGE_NAME = "blog_dlx";
export const QUEUE_NAME = "notification_service_queue";
export const DLQ_QUEUE_NAME = "notification_service_dlq";
export const ROUTING_KEY_PATTERN = "notification.#";
export const DLQ_ROUTING_KEY = "notification.dead";
export const MAX_RETRIES = 3;
export const DEFAULT_CONFIRM_TIMEOUT_MS = 5000;

export interface NotificationEventPayload {
  eventId: string;
  eventType: NotificationType;
  actorId: string;
  actorName?: string;
  recipientId: string;
  blogId: string;
  blogTitle?: string;
  timestamp: string;
  message?: string;
}

export interface NotificationPersistenceAdapter {
  createNotification: (doc: {
    eventId: string;
    recipientId: string;
    actorId: string;
    notificationType: NotificationType;
    message: string;
    relatedBlogId: string;
    isRead: boolean;
    createdAt: Date;
  }) => Promise<any>;
}

const defaultPersistenceAdapter: NotificationPersistenceAdapter = {
  createNotification: async (doc) => {
    return Notification.create(doc);
  },
};

/**
 * Validates incoming RabbitMQ notification payload schema.
 */
export function validateNotificationPayload(
  content: any
): content is NotificationEventPayload {
  return Boolean(
    content &&
      typeof content === "object" &&
      typeof content.eventId === "string" &&
      content.eventId.trim().length > 0 &&
      typeof content.eventType === "string" &&
      (NOTIFICATION_TYPES as readonly string[]).includes(content.eventType) &&
      typeof content.actorId === "string" &&
      content.actorId.trim().length > 0 &&
      typeof content.recipientId === "string" &&
      content.recipientId.trim().length > 0 &&
      typeof content.blogId === "string" &&
      content.blogId.trim().length > 0 &&
      typeof content.timestamp === "string" &&
      !Number.isNaN(new Date(content.timestamp).getTime())
  );
}

/**
 * Builds a readable notification message from event metadata.
 */
export function formatNotificationMessage(event: NotificationEventPayload): string {
  if (event.message && typeof event.message === "string" && event.message.trim()) {
    return event.message.trim();
  }

  const actorLabel = event.actorName?.trim() || "Someone";
  const blogLabel = event.blogTitle?.trim() ? ` "${event.blogTitle.trim()}"` : "";

  switch (event.eventType) {
    case "BLOG_LIKED":
      return `${actorLabel} liked your blog${blogLabel}`;
    case "BLOG_PUBLISHED":
      return `${actorLabel} published a new blog${blogLabel}`;
    default:
      return `New notification regarding${blogLabel || " your blog"}`;
  }
}

/**
 * Publishes to a ConfirmChannel and waits for broker confirmation.
 */
export function publishWithConfirmation(
  targetChannel: amqp.ConfirmChannel,
  exchange: string,
  routingKey: string,
  content: Buffer,
  options: amqp.Options.Publish = {},
  timeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Retry publisher confirmation timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
    }

    try {
      targetChannel.publish(
        exchange,
        routingKey,
        content,
        {
          persistent: true,
          deliveryMode: 2,
          ...options,
        },
        (err: any) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (err) {
            return reject(
              err instanceof Error ? err : new Error(String(err) || "Broker NACK received")
            );
          }
          resolve();
        }
      );
    } catch (publishErr) {
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        reject(publishErr);
      }
    }
  });
}

/**
 * Persists a validated notification event to MongoDB idempotently.
 * Handles duplicate eventIds (MongoDB E11000) safely without throwing.
 */
export async function persistNotificationFromEvent(
  event: NotificationEventPayload,
  adapter: NotificationPersistenceAdapter = defaultPersistenceAdapter,
  onPersisted?: (notification: any) => void
): Promise<{ persisted: boolean; duplicate: boolean; suppressedSelfLike: boolean }> {
  // Defense-in-depth self-like suppression
  if (event.actorId === event.recipientId) {
    return { persisted: false, duplicate: false, suppressedSelfLike: true };
  }

  try {
    const created = await adapter.createNotification({
      eventId: event.eventId,
      recipientId: event.recipientId,
      actorId: event.actorId,
      notificationType: event.eventType,
      message: formatNotificationMessage(event),
      relatedBlogId: event.blogId,
      isRead: false,
      createdAt: new Date(event.timestamp),
    });

    onPersisted?.(created);
    return { persisted: true, duplicate: false, suppressedSelfLike: false };
  } catch (err: any) {
    // E11000 duplicate key on unique eventId means event was already processed
    if (err && (err.code === 11000 || err.name === "DuplicateEventError")) {
      console.log(`[Notification Consumer] Duplicate event skipped idempotently: ${event.eventId}`);
      return { persisted: false, duplicate: true, suppressedSelfLike: false };
    }
    throw err;
  }
}

/**
 * Handles transient processing failures using confirmed retry republishing and DLQ routing.
 */
export async function handleNotificationProcessingFailure(
  targetChannel: amqp.ConfirmChannel,
  msg: amqp.Message,
  event: NotificationEventPayload,
  options?: { backoffBaseMs?: number; publishTimeoutMs?: number }
): Promise<void> {
  const headers = msg.properties.headers || {};
  const currentRetries =
    typeof headers["x-retry-count"] === "number" ? headers["x-retry-count"] : 0;

  if (currentRetries >= MAX_RETRIES) {
    console.error(
      `[Notification Consumer] Exceeded max retries (${MAX_RETRIES}) for ${event.eventId}. Routing to DLQ.`
    );
    targetChannel.nack(msg, false, false);
    return;
  }

  const nextRetryCount = currentRetries + 1;
  const baseDelay = options?.backoffBaseMs ?? (process.env.NODE_ENV === "test" ? 20 : 1000);
  const delayMs = Math.min(baseDelay * Math.pow(2, currentRetries), 10000);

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
      options?.publishTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
    );
    retryConfirmed = true;
  } catch (retryErr) {
    console.error(
      `[Notification Consumer] Retry publish confirmation failed for ${event.eventId}:`,
      retryErr
    );
    retryConfirmed = false;
  }

  if (retryConfirmed) {
    // Acknowledge original ONLY after replacement retry is confirmed accepted by broker
    targetChannel.ack(msg);
  } else {
    // Requeue original to avoid message loss
    targetChannel.nack(msg, false, true);
  }
}

/**
 * Entry point for processing an individual AMQP message.
 */
export async function handleNotificationMessage(
  targetChannel: amqp.ConfirmChannel,
  msg: amqp.Message | null,
  options?: {
    adapter?: NotificationPersistenceAdapter;
    notifier?: (recipientId: string, notification: any) => void;
    backoffBaseMs?: number;
    publishTimeoutMs?: number;
  }
): Promise<void> {
  if (!msg) return;

  let content: any = null;
  let valid = false;

  try {
    content = JSON.parse(msg.content.toString());
    valid = validateNotificationPayload(content);
  } catch {
    valid = false;
  }

  if (!valid) {
    console.error(
      "[Notification Consumer] Invalid notification payload, routing directly to DLQ:",
      msg.content.toString()
    );
    targetChannel.nack(msg, false, false);
    return;
  }

  try {
    let persistedDoc: any = null;
    const persistResult = await persistNotificationFromEvent(
      content,
      options?.adapter,
      (doc) => {
        persistedDoc = doc;
      }
    );

    if (persistResult.persisted && persistedDoc) {
      const deliver =
        options?.notifier ||
        ((recipientId: string, notif: any) => wsManager.deliverToUser(recipientId, notif));
      try {
        deliver(persistedDoc.recipientId || content.recipientId, persistedDoc);
      } catch (wsErr: any) {
        // Real-time WebSocket failure must NOT fail ACK or lose persisted notification
        console.warn(
          `[Notification Consumer] WebSocket delivery error for event ${content.eventId}:`,
          wsErr?.message || wsErr
        );
      }
    }

    targetChannel.ack(msg);
  } catch (err) {
    console.error(
      `[Notification Consumer] Persistence failed for event ${content.eventId}:`,
      err
    );
    await handleNotificationProcessingFailure(targetChannel, msg, content, {
      backoffBaseMs: options?.backoffBaseMs,
      publishTimeoutMs: options?.publishTimeoutMs,
    });
  }
}

function scheduleReconnect(): void {
  if (isShuttingDown || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startNotificationConsumer();
  }, 5000);
}

/**
 * Connects to RabbitMQ, asserts durable notification queue + DLQ, and begins consuming.
 */
export async function startNotificationConsumer(): Promise<void> {
  if (isShuttingDown) return;

  const rabbitUrl = process.env.RABBITMQ_URL || "amqp://guest:guest@127.0.0.1:5672";

  try {
    connection = await amqp.connect(rabbitUrl);
    channel = await connection.createConfirmChannel();

    // 1. Assert DLX & DLQ
    await channel.assertExchange(DLX_EXCHANGE_NAME, "topic", { durable: true });
    await channel.assertQueue(DLQ_QUEUE_NAME, { durable: true });
    await channel.bindQueue(DLQ_QUEUE_NAME, DLX_EXCHANGE_NAME, DLQ_ROUTING_KEY);

    // 2. Assert Main Exchange & Notification Queue with DLX
    await channel.assertExchange(EXCHANGE_NAME, "topic", { durable: true });
    const q = await channel.assertQueue(QUEUE_NAME, {
      durable: true,
      deadLetterExchange: DLX_EXCHANGE_NAME,
      deadLetterRoutingKey: DLQ_ROUTING_KEY,
    });

    await channel.bindQueue(q.queue, EXCHANGE_NAME, ROUTING_KEY_PATTERN);
    await channel.prefetch(10);

    console.log(
      `[Notification Consumer] Listening on queue "${q.queue}" (routing: "${ROUTING_KEY_PATTERN}", DLQ: "${DLQ_QUEUE_NAME}")`
    );

    channel.consume(
      q.queue,
      (msg) => {
        if (channel) {
          handleNotificationMessage(channel, msg).catch((err) => {
            console.error("[Notification Consumer] Unhandled message error:", err);
          });
        }
      },
      { noAck: false }
    );

    connection.on("error", (err) => {
      console.error("[Notification RabbitMQ] Connection error:", err);
      channel = null;
      connection = null;
    });

    connection.on("close", () => {
      console.warn("[Notification RabbitMQ] Connection closed.");
      channel = null;
      connection = null;
      scheduleReconnect();
    });

    channel.on("error", (err) => {
      console.error("[Notification RabbitMQ] Channel error:", err);
      channel = null;
    });

    channel.on("close", () => {
      console.warn("[Notification RabbitMQ] Channel closed.");
      channel = null;
    });
  } catch (err) {
    console.error("[Notification RabbitMQ] Failed to start consumer:", err);
    channel = null;
    connection = null;
    scheduleReconnect();
  }
}

export const closeRabbitConnection = async (): Promise<void> => {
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
};
