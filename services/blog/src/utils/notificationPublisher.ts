import crypto from "crypto";
import amqp from "amqplib";
import {
  NotificationOutbox,
  INotificationOutboxPayload,
  NotificationEventType,
} from "../model/NotificationOutbox";
import {
  EXCHANGE_NAME,
  DEFAULT_CONFIRM_TIMEOUT_MS,
  getRabbitConfirmChannel,
  publishWithConfirmation,
} from "./interactionPublisher";

/**
 * ============================================================================
 * NOTIFICATION EVENT PUBLISHER & OUTBOX RELAY
 *
 * Routing Key Namespace: notification.<event_type_lowercase>
 *   e.g. notification.blog_liked
 *
 * Delivery Guarantees:
 * - Outbox Pattern: Notification events are written to MongoDB (NotificationOutbox)
 *   only AFTER the authoritative Blog update commits cleanly.
 * - Publisher Confirms: Messages use persistent delivery (deliveryMode: 2) on
 *   RabbitMQ ConfirmChannel and await broker ACK before marking the outbox row
 *   as PUBLISHED.
 * - Relay Recovery: If RabbitMQ is disconnected or times out during the HTTP
 *   request, the outbox record stays PENDING and is retried asynchronously with
 *   exponential backoff by the outbox relay worker.
 *
 * Limitation (Standalone MongoDB):
 * - Because docker-compose runs standalone mongo:6.0 (not a replica set),
 *   Blog update and NotificationOutbox creation execute sequentially rather than
 *   in a multi-document ACID transaction. Enabling a MongoDB replica set allows
 *   wrapping both in a single ClientSession transaction without changing the
 *   outbox relay architecture.
 * ============================================================================
 */

export type BlogNotificationEvent = INotificationOutboxPayload;

export const NOTIFICATION_ROUTING_PREFIX = "notification";
export const MAX_OUTBOX_ATTEMPTS = 10;

let relayTimer: NodeJS.Timeout | null = null;
let isRelayRunning = false;

export interface NotificationOutboxStore {
  create: (doc: {
    eventId: string;
    eventType: NotificationEventType;
    routingKey: string;
    payload: BlogNotificationEvent;
    status: "PENDING";
    attempts: number;
    nextRetryAt: Date;
  }) => Promise<any>;
  markPublished: (eventId: string) => Promise<void>;
  markRetry: (eventId: string, attempts: number, errMsg: string, nextRetryAt: Date) => Promise<void>;
  markFailed: (eventId: string, errMsg: string) => Promise<void>;
  findPending: (limit: number) => Promise<Array<{ eventId: string; routingKey: string; payload: BlogNotificationEvent; attempts: number }>>;
}

const defaultOutboxStore: NotificationOutboxStore = {
  create: async (doc) => NotificationOutbox.create(doc),
  markPublished: async (eventId) => {
    await NotificationOutbox.updateOne(
      { eventId },
      {
        $set: {
          status: "PUBLISHED",
          publishedAt: new Date(),
          lastError: "",
        },
      }
    );
  },
  markRetry: async (eventId, attempts, errMsg, nextRetryAt) => {
    await NotificationOutbox.updateOne(
      { eventId },
      {
        $set: {
          status: "PENDING",
          attempts,
          lastError: errMsg,
          nextRetryAt,
        },
      }
    );
  },
  markFailed: async (eventId, errMsg) => {
    await NotificationOutbox.updateOne(
      { eventId },
      {
        $set: {
          status: "FAILED",
          lastError: errMsg,
        },
      }
    );
  },
  findPending: async (limit) => {
    return NotificationOutbox.find({
      status: "PENDING",
      attempts: { $lt: MAX_OUTBOX_ATTEMPTS },
      nextRetryAt: { $lte: new Date() },
    })
      .sort({ nextRetryAt: 1 })
      .limit(limit)
      .lean();
  },
};

export function getNotificationRoutingKey(eventType: NotificationEventType): string {
  return `${NOTIFICATION_ROUTING_PREFIX}.${eventType.toLowerCase()}`;
}

/**
 * Constructs a validated BLOG_LIKED notification event.
 * Returns null if recipient === actor (self-like suppression) or required IDs are missing.
 */
export function buildBlogLikedNotificationEvent(params: {
  actorId: string;
  actorName?: string;
  recipientId: string;
  blogId: string;
  blogTitle?: string;
  eventId?: string;
  timestamp?: string;
}): BlogNotificationEvent | null {
  const actorId = params.actorId?.trim();
  const recipientId = params.recipientId?.trim();
  const blogId = params.blogId?.trim();

  if (!actorId || !recipientId || !blogId) {
    return null;
  }

  // Self-like suppression rule
  if (actorId === recipientId) {
    return null;
  }

  return {
    eventId: params.eventId || `${actorId}_${blogId}_BLOG_LIKED_${crypto.randomUUID()}`,
    eventType: "BLOG_LIKED",
    actorId,
    actorName: params.actorName || undefined,
    recipientId,
    blogId,
    blogTitle: params.blogTitle || undefined,
    timestamp: params.timestamp || new Date().toISOString(),
  };
}

/**
 * Validates notification event payload before broker publication.
 */
export function validateNotificationEvent(event: any): event is BlogNotificationEvent {
  return Boolean(
    event &&
      typeof event === "object" &&
      typeof event.eventId === "string" &&
      event.eventId.trim().length > 0 &&
      ["BLOG_LIKED", "BLOG_PUBLISHED", "SYSTEM"].includes(event.eventType) &&
      typeof event.actorId === "string" &&
      event.actorId.trim().length > 0 &&
      typeof event.recipientId === "string" &&
      event.recipientId.trim().length > 0 &&
      typeof event.blogId === "string" &&
      event.blogId.trim().length > 0 &&
      typeof event.timestamp === "string" &&
      event.actorId !== event.recipientId
  );
}

/**
 * Publishes a notification event directly to RabbitMQ using a ConfirmChannel and persistent delivery.
 * Returns true ONLY if the broker confirms receipt.
 */
export async function publishNotificationEvent(
  event: BlogNotificationEvent,
  options?: { channelOverride?: amqp.ConfirmChannel | null; timeoutMs?: number }
): Promise<boolean> {
  if (!validateNotificationEvent(event)) {
    console.warn("[Notification Publisher] Invalid or self-targeted event dropped:", event);
    return false;
  }

  const ch =
    options && "channelOverride" in options
      ? options.channelOverride
      : await getRabbitConfirmChannel();

  if (!ch) {
    console.error("[Notification Publisher] ConfirmChannel unavailable; event remains in outbox.");
    return false;
  }

  const routingKey = getNotificationRoutingKey(event.eventType);
  const payload = Buffer.from(JSON.stringify(event));

  try {
    await publishWithConfirmation(
      ch,
      EXCHANGE_NAME,
      routingKey,
      payload,
      {
        persistent: true,
        deliveryMode: 2,
        messageId: event.eventId,
        type: event.eventType,
        timestamp: new Date(event.timestamp).getTime() || Date.now(),
      },
      options?.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
    );
    return true;
  } catch (err: any) {
    console.error(
      `[Notification Publisher] Broker confirmation failed for ${event.eventId}:`,
      err?.message || err
    );
    return false;
  }
}

/**
 * Records the notification event in the MongoDB outbox first, then attempts immediate
 * confirmed RabbitMQ delivery. Leaves status PENDING for the outbox relay if RabbitMQ fails.
 */
export async function enqueueAndPublishNotification(
  event: BlogNotificationEvent,
  deps?: {
    store?: NotificationOutboxStore;
    channelOverride?: amqp.ConfirmChannel | null;
    timeoutMs?: number;
  }
): Promise<{ queued: boolean; published: boolean; eventId: string }> {
  if (!validateNotificationEvent(event)) {
    const rawEventId = (event as Partial<BlogNotificationEvent>)?.eventId || "";
    return { queued: false, published: false, eventId: rawEventId };
  }

  const store = deps?.store || defaultOutboxStore;
  const routingKey = getNotificationRoutingKey(event.eventType);

  // 1. Persist outbox entry
  await store.create({
    eventId: event.eventId,
    eventType: event.eventType,
    routingKey,
    payload: event,
    status: "PENDING",
    attempts: 0,
    nextRetryAt: new Date(),
  });

  // 2. Attempt immediate confirmed RabbitMQ publish
  const published = await publishNotificationEvent(event, {
    ...(deps && "channelOverride" in deps ? { channelOverride: deps.channelOverride } : {}),
    timeoutMs: deps?.timeoutMs,
  });

  if (published) {
    await store.markPublished(event.eventId);
  } else {
    const nextRetry = new Date(Date.now() + 2000);
    await store.markRetry(event.eventId, 1, "Broker unavailable or confirmation failed", nextRetry);
  }

  return { queued: true, published, eventId: event.eventId };
}

/**
 * Processes pending outbox entries once. Safe for background relay and unit tests.
 */
export async function processPendingNotificationOutbox(deps?: {
  store?: NotificationOutboxStore;
  channelOverride?: amqp.ConfirmChannel | null;
  timeoutMs?: number;
  limit?: number;
}): Promise<{ processed: number; published: number; failed: number }> {
  const store = deps?.store || defaultOutboxStore;
  const pending = await store.findPending(deps?.limit ?? 20);

  let published = 0;
  let failed = 0;

  for (const item of pending) {
    const ok = await publishNotificationEvent(item.payload, {
      ...(deps && "channelOverride" in deps ? { channelOverride: deps.channelOverride } : {}),
      timeoutMs: deps?.timeoutMs,
    });

    if (ok) {
      await store.markPublished(item.eventId);
      published++;
    } else {
      const nextAttempts = (item.attempts || 0) + 1;
      if (nextAttempts >= MAX_OUTBOX_ATTEMPTS) {
        await store.markFailed(item.eventId, "Exceeded maximum outbox retry attempts");
        failed++;
      } else {
        const delayMs = Math.min(2000 * Math.pow(2, nextAttempts - 1), 60000);
        await store.markRetry(
          item.eventId,
          nextAttempts,
          "Retry confirmation failed",
          new Date(Date.now() + delayMs)
        );
      }
    }
  }

  return { processed: pending.length, published, failed };
}

export function startNotificationOutboxRelay(intervalMs = 5000): void {
  if (relayTimer) return;
  relayTimer = setInterval(async () => {
    if (isRelayRunning) return;
    isRelayRunning = true;
    try {
      await processPendingNotificationOutbox();
    } catch (err: any) {
      console.warn("[Notification Outbox Relay] Cycle error:", err?.message || err);
    } finally {
      isRelayRunning = false;
    }
  }, intervalMs);
}

export function stopNotificationOutboxRelay(): void {
  if (relayTimer) {
    clearInterval(relayTimer);
    relayTimer = null;
  }
}
