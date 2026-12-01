import { describe, it } from "node:test";
import assert from "node:assert/strict";
import amqp from "amqplib";
import {
  buildBlogLikedNotificationEvent,
  enqueueAndPublishNotification,
  processPendingNotificationOutbox,
  publishNotificationEvent,
  NotificationOutboxStore,
  BlogNotificationEvent,
  MAX_OUTBOX_ATTEMPTS,
} from "../notificationPublisher";
import { EXCHANGE_NAME } from "../interactionPublisher";

describe("Blog Service Notification Publishing & Outbox Integration Tests", () => {
  function createInMemoryOutboxStore(): NotificationOutboxStore & {
    rows: Map<string, any>;
  } {
    const rows = new Map<string, any>();

    return {
      rows,
      create: async (doc) => {
        if (rows.has(doc.eventId)) {
          const dup: any = new Error(`E11000 duplicate key: ${doc.eventId}`);
          dup.code = 11000;
          throw dup;
        }
        const entry = { ...doc, publishedAt: null as Date | null, lastError: "" };
        rows.set(doc.eventId, entry);
        return entry;
      },
      markPublished: async (eventId) => {
        const entry = rows.get(eventId);
        if (entry) {
          entry.status = "PUBLISHED";
          entry.publishedAt = new Date();
          entry.lastError = "";
        }
      },
      markRetry: async (eventId, attempts, errMsg, nextRetryAt) => {
        const entry = rows.get(eventId);
        if (entry) {
          entry.status = "PENDING";
          entry.attempts = attempts;
          entry.lastError = errMsg;
          entry.nextRetryAt = nextRetryAt;
        }
      },
      markFailed: async (eventId, errMsg) => {
        const entry = rows.get(eventId);
        if (entry) {
          entry.status = "FAILED";
          entry.lastError = errMsg;
        }
      },
      findPending: async (limit) => {
        const now = Date.now();
        return Array.from(rows.values())
          .filter(
            (r) =>
              r.status === "PENDING" &&
              r.attempts < MAX_OUTBOX_ATTEMPTS &&
              new Date(r.nextRetryAt).getTime() <= now
          )
          .slice(0, limit);
      },
    };
  }

  function createMockConfirmChannel(options?: {
    shouldNack?: boolean;
    throwOnPublish?: boolean;
  }) {
    const published: Array<{
      exchange: string;
      routingKey: string;
      payload: BlogNotificationEvent;
      options: any;
    }> = [];

    const channel = {
      publish: (
        exchange: string,
        routingKey: string,
        content: Buffer,
        publishOpts: any,
        callback?: (err: any, ok?: any) => void
      ) => {
        if (options?.throwOnPublish) {
          throw new Error("Connection lost");
        }
        published.push({
          exchange,
          routingKey,
          payload: JSON.parse(content.toString()),
          options: publishOpts,
        });
        if (options?.shouldNack) {
          callback?.(new Error("Broker NACK"));
        } else {
          callback?.(null, {});
        }
        return true;
      },
    } as unknown as amqp.ConfirmChannel;

    return { channel, published };
  }

  it("Successful blog-like event: constructs valid event, persists to outbox, confirms publish, and marks PUBLISHED", async () => {
    const store = createInMemoryOutboxStore();
    const { channel, published } = createMockConfirmChannel();

    const event = buildBlogLikedNotificationEvent({
      actorId: "reader-user-1",
      actorName: "Alice",
      recipientId: "author-user-2",
      blogId: "blog-abc",
      blogTitle: "Microservice Reliability",
    });

    assert.ok(event);
    assert.equal(event.eventType, "BLOG_LIKED");
    assert.equal(event.actorId, "reader-user-1");
    assert.equal(event.recipientId, "author-user-2");
    assert.equal(event.blogId, "blog-abc");

    const res = await enqueueAndPublishNotification(event, {
      store,
      channelOverride: channel,
      timeoutMs: 500,
    });

    assert.equal(res.queued, true);
    assert.equal(res.published, true);
    assert.equal(published.length, 1);
    assert.equal(published[0].exchange, EXCHANGE_NAME);
    assert.equal(published[0].routingKey, "notification.blog_liked");
    assert.equal(published[0].options.persistent, true);
    assert.equal(published[0].options.deliveryMode, 2);

    const outboxRow = store.rows.get(event.eventId);
    assert.equal(outboxRow.status, "PUBLISHED");
    assert.ok(outboxRow.publishedAt instanceof Date);
  });

  it("Self-like suppression: returns null and never publishes when actorId equals recipientId", async () => {
    const { channel, published } = createMockConfirmChannel();

    const selfEvent = buildBlogLikedNotificationEvent({
      actorId: "author-user-1",
      recipientId: "author-user-1",
      blogId: "blog-self",
    });

    assert.equal(selfEvent, null);

    // Also verify publishNotificationEvent independently drops forged self-events
    const directResult = await publishNotificationEvent(
      {
        eventId: "forged-self-evt",
        eventType: "BLOG_LIKED",
        actorId: "same-user",
        recipientId: "same-user",
        blogId: "blog-self",
        timestamp: new Date().toISOString(),
      },
      { channelOverride: channel }
    );

    assert.equal(directResult, false);
    assert.equal(published.length, 0);
  });

  it("RabbitMQ disconnection: keeps outbox PENDING and reliably publishes via relay once broker recovers", async () => {
    const store = createInMemoryOutboxStore();

    const event = buildBlogLikedNotificationEvent({
      actorId: "reader-9",
      recipientId: "author-5",
      blogId: "blog-outbox",
    })!;

    // 1. Simulate RabbitMQ disconnected (channelOverride: null)
    const initialRes = await enqueueAndPublishNotification(event, {
      store,
      channelOverride: null,
    });

    assert.equal(initialRes.queued, true);
    assert.equal(initialRes.published, false);

    const pendingRow = store.rows.get(event.eventId);
    assert.equal(pendingRow.status, "PENDING");
    assert.equal(pendingRow.attempts, 1);

    // 2. Make entry immediately eligible for relay and simulate RabbitMQ reconnection
    pendingRow.nextRetryAt = new Date(Date.now() - 100);
    const { channel: recoveredChannel, published } = createMockConfirmChannel();

    const relayRes = await processPendingNotificationOutbox({
      store,
      channelOverride: recoveredChannel,
    });

    assert.equal(relayRes.processed, 1);
    assert.equal(relayRes.published, 1);
    assert.equal(published.length, 1);
    assert.equal(store.rows.get(event.eventId).status, "PUBLISHED");
  });

  it("Outbox retry exhaustion: marks outbox entry FAILED after MAX_OUTBOX_ATTEMPTS", async () => {
    const store = createInMemoryOutboxStore();
    const { channel: failingChannel } = createMockConfirmChannel({ shouldNack: true });

    const event = buildBlogLikedNotificationEvent({
      actorId: "reader-10",
      recipientId: "author-10",
      blogId: "blog-fail",
    })!;

    await store.create({
      eventId: event.eventId,
      eventType: event.eventType,
      routingKey: "notification.blog_liked",
      payload: event,
      status: "PENDING",
      attempts: MAX_OUTBOX_ATTEMPTS - 1,
      nextRetryAt: new Date(Date.now() - 100),
    });

    const relayRes = await processPendingNotificationOutbox({
      store,
      channelOverride: failingChannel,
    });

    assert.equal(relayRes.processed, 1);
    assert.equal(relayRes.published, 0);
    assert.equal(relayRes.failed, 1);
    assert.equal(store.rows.get(event.eventId).status, "FAILED");
  });
});
