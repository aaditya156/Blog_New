import { describe, it } from "node:test";
import assert from "node:assert/strict";
import amqp from "amqplib";
import {
  handleNotificationMessage,
  persistNotificationFromEvent,
  validateNotificationPayload,
  NotificationPersistenceAdapter,
  NotificationEventPayload,
  EXCHANGE_NAME,
  MAX_RETRIES,
} from "../utils/rabbitmq";

describe("Notification Consumer Integration Tests", () => {
  function createInMemoryNotificationAdapter() {
    const docs: any[] = [];
    const eventIds = new Set<string>();

    const adapter: NotificationPersistenceAdapter = {
      createNotification: async (doc) => {
        if (eventIds.has(doc.eventId)) {
          const dupErr: any = new Error(`E11000 duplicate key error eventId: ${doc.eventId}`);
          dupErr.code = 11000;
          throw dupErr;
        }
        eventIds.add(doc.eventId);
        const saved = { _id: `notif-${docs.length + 1}`, ...doc };
        docs.push(saved);
        return saved;
      },
    };

    return { adapter, docs };
  }

  function createMockConfirmChannel(options?: {
    shouldNackRetryPublish?: boolean;
    throwOnPublish?: boolean;
  }) {
    const published: Array<{
      exchange: string;
      routingKey: string;
      content: Buffer;
      options: any;
    }> = [];
    const acks: any[] = [];
    const nacks: Array<{ msg: any; allUpTo: boolean; requeue: boolean }> = [];

    const mockChannel = {
      publish: (
        exchange: string,
        routingKey: string,
        content: Buffer,
        publishOpts: any,
        callback?: (err: any, ok?: any) => void
      ) => {
        if (options?.throwOnPublish) {
          throw new Error("AMQP channel closed");
        }
        published.push({
          exchange,
          routingKey,
          content,
          options: publishOpts,
        });
        if (options?.shouldNackRetryPublish) {
          callback?.(new Error("Broker rejected retry publish"));
        } else {
          callback?.(null, {});
        }
        return true;
      },
      ack: (msg: any) => {
        acks.push(msg);
      },
      nack: (msg: any, allUpTo = false, requeue = true) => {
        nacks.push({ msg, allUpTo, requeue });
      },
    } as unknown as amqp.ConfirmChannel;

    return { mockChannel, published, acks, nacks };
  }

  function createAmqpMessage(payload: any, headers: Record<string, any> = {}): amqp.Message {
    return {
      content: Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload)),
      fields: {
        routingKey: "notification.blog_liked",
        exchange: EXCHANGE_NAME,
        deliveryTag: 1,
      },
      properties: {
        messageId: payload?.eventId || "evt-1",
        headers,
      },
    } as unknown as amqp.Message;
  }

  it("1. Successful blog-like event: validates payload, persists to MongoDB, and ACKs message", async () => {
    const { adapter, docs } = createInMemoryNotificationAdapter();
    const { mockChannel, acks, nacks } = createMockConfirmChannel();

    const event: NotificationEventPayload = {
      eventId: "evt-like-success-1",
      eventType: "BLOG_LIKED",
      actorId: "user-liker-10",
      actorName: "Alice",
      recipientId: "user-author-20",
      blogId: "blog-999",
      blogTitle: "Event-Driven Microservices",
      timestamp: new Date().toISOString(),
    };

    const msg = createAmqpMessage(event);
    await handleNotificationMessage(mockChannel, msg, { adapter });

    assert.equal(docs.length, 1);
    assert.equal(docs[0].eventId, "evt-like-success-1");
    assert.equal(docs[0].recipientId, "user-author-20");
    assert.equal(docs[0].actorId, "user-liker-10");
    assert.equal(docs[0].notificationType, "BLOG_LIKED");
    assert.equal(docs[0].relatedBlogId, "blog-999");
    assert.equal(docs[0].isRead, false);
    assert.match(docs[0].message, /Alice liked your blog "Event-Driven Microservices"/);

    // Must ACK after persistence
    assert.equal(acks.length, 1);
    assert.equal(nacks.length, 0);
  });

  it("2. Self-like suppression: consumer defensively skips persistence and ACKs without creating notification", async () => {
    const { adapter, docs } = createInMemoryNotificationAdapter();
    const { mockChannel, acks, nacks } = createMockConfirmChannel();

    const selfLikeEvent: NotificationEventPayload = {
      eventId: "evt-self-like",
      eventType: "BLOG_LIKED",
      actorId: "user-same-50",
      recipientId: "user-same-50",
      blogId: "blog-123",
      timestamp: new Date().toISOString(),
    };

    const msg = createAmqpMessage(selfLikeEvent);
    await handleNotificationMessage(mockChannel, msg, { adapter });

    assert.equal(docs.length, 0);
    assert.equal(acks.length, 1);
    assert.equal(nacks.length, 0);
  });

  it("3. Duplicate event delivery: deduplicates on eventId (E11000) without creating duplicate notifications and ACKs", async () => {
    const { adapter, docs } = createInMemoryNotificationAdapter();
    const { mockChannel, acks, nacks } = createMockConfirmChannel();

    const event: NotificationEventPayload = {
      eventId: "evt-duplicate-555",
      eventType: "BLOG_LIKED",
      actorId: "actor-1",
      recipientId: "recipient-2",
      blogId: "blog-555",
      timestamp: new Date().toISOString(),
    };

    // First delivery
    await handleNotificationMessage(mockChannel, createAmqpMessage(event), { adapter });
    // Second redelivery of same eventId
    await handleNotificationMessage(mockChannel, createAmqpMessage(event), { adapter });

    assert.equal(docs.length, 1, "Must store only 1 notification for duplicate deliveries");
    assert.equal(acks.length, 2, "Must ACK both deliveries once safely deduplicated");
    assert.equal(nacks.length, 0);
  });

  it("4. MongoDB transient failure + retry confirmation: republishes with incremented retry count and ACKs original only after broker confirm", async () => {
    const failingAdapter: NotificationPersistenceAdapter = {
      createNotification: async () => {
        throw new Error("MongoNetworkError: topology closed");
      },
    };
    const { mockChannel, published, acks, nacks } = createMockConfirmChannel();

    const event: NotificationEventPayload = {
      eventId: "evt-mongo-transient-1",
      eventType: "BLOG_LIKED",
      actorId: "actor-1",
      recipientId: "recipient-2",
      blogId: "blog-777",
      timestamp: new Date().toISOString(),
    };

    const msg = createAmqpMessage(event, { "x-retry-count": 0 });
    await handleNotificationMessage(mockChannel, msg, {
      adapter: failingAdapter,
      backoffBaseMs: 1,
    });

    // Must have republished retry with persistent flag & incremented retry header
    assert.equal(published.length, 1);
    assert.equal(published[0].exchange, EXCHANGE_NAME);
    assert.equal(published[0].options.persistent, true);
    assert.equal(published[0].options.deliveryMode, 2);
    assert.equal(published[0].options.headers["x-retry-count"], 1);

    // Original message ACKed only after confirmed retry publish
    assert.equal(acks.length, 1);
    assert.equal(nacks.length, 0);
  });

  it("5. RabbitMQ retry publish failure: does NOT ACK original message when retry confirmation fails (requeue=true)", async () => {
    const failingAdapter: NotificationPersistenceAdapter = {
      createNotification: async () => {
        throw new Error("MongoTimeoutError");
      },
    };
    const { mockChannel, acks, nacks } = createMockConfirmChannel({
      shouldNackRetryPublish: true,
    });

    const event: NotificationEventPayload = {
      eventId: "evt-rabbit-fail-1",
      eventType: "BLOG_LIKED",
      actorId: "actor-1",
      recipientId: "recipient-2",
      blogId: "blog-888",
      timestamp: new Date().toISOString(),
    };

    const msg = createAmqpMessage(event, { "x-retry-count": 1 });
    await handleNotificationMessage(mockChannel, msg, {
      adapter: failingAdapter,
      backoffBaseMs: 1,
    });

    assert.equal(acks.length, 0, "Must NOT ack original if broker rejected retry");
    assert.equal(nacks.length, 1);
    assert.equal(nacks[0].requeue, true, "Must requeue original to avoid message loss");
  });

  it("6. Retry exhaustion & DLQ routing: permanently nacks (requeue=false) once MAX_RETRIES reached", async () => {
    const failingAdapter: NotificationPersistenceAdapter = {
      createNotification: async () => {
        throw new Error("Persistent DB outage");
      },
    };
    const { mockChannel, published, acks, nacks } = createMockConfirmChannel();

    const event: NotificationEventPayload = {
      eventId: "evt-dlq-exhausted",
      eventType: "BLOG_LIKED",
      actorId: "actor-1",
      recipientId: "recipient-2",
      blogId: "blog-dead",
      timestamp: new Date().toISOString(),
    };

    const msg = createAmqpMessage(event, { "x-retry-count": MAX_RETRIES });
    await handleNotificationMessage(mockChannel, msg, {
      adapter: failingAdapter,
      backoffBaseMs: 1,
    });

    assert.equal(published.length, 0);
    assert.equal(acks.length, 0);
    assert.equal(nacks.length, 1);
    assert.equal(nacks[0].requeue, false, "Exhausted retries must route to DLQ");
  });

  it("7. Malformed event payloads: routes immediately to DLQ without retrying", async () => {
    const { adapter } = createInMemoryNotificationAdapter();
    const { mockChannel, published, acks, nacks } = createMockConfirmChannel();

    const invalidPayloadMsg = createAmqpMessage({
      eventId: "evt-bad",
      eventType: "UNKNOWN_TYPE",
      actorId: "",
    });
    const brokenJsonMsg = createAmqpMessage("{not_valid_json");

    await handleNotificationMessage(mockChannel, invalidPayloadMsg, { adapter });
    await handleNotificationMessage(mockChannel, brokenJsonMsg, { adapter });

    assert.equal(published.length, 0);
    assert.equal(acks.length, 0);
    assert.equal(nacks.length, 2);
    assert.equal(nacks[0].requeue, false);
    assert.equal(nacks[1].requeue, false);
  });

  it("8. Payload validation helper verifies timestamp and required identifiers", () => {
    assert.equal(
      validateNotificationPayload({
        eventId: "e1",
        eventType: "BLOG_LIKED",
        actorId: "a1",
        recipientId: "r1",
        blogId: "b1",
        timestamp: new Date().toISOString(),
      }),
      true
    );

    assert.equal(
      validateNotificationPayload({
        eventId: "e1",
        eventType: "BLOG_LIKED",
        actorId: "a1",
        recipientId: "r1",
        blogId: "b1",
        timestamp: "not-a-date",
      }),
      false
    );
  });

  it("9. Direct persistNotificationFromEvent returns structured deduplication flags", async () => {
    const { adapter } = createInMemoryNotificationAdapter();
    const evt: NotificationEventPayload = {
      eventId: "evt-flag-test",
      eventType: "BLOG_LIKED",
      actorId: "a1",
      recipientId: "r1",
      blogId: "b1",
      timestamp: new Date().toISOString(),
    };

    const first = await persistNotificationFromEvent(evt, adapter);
    const second = await persistNotificationFromEvent(evt, adapter);

    assert.deepEqual(first, {
      persisted: true,
      duplicate: false,
      suppressedSelfLike: false,
    });
    assert.deepEqual(second, {
      persisted: false,
      duplicate: true,
      suppressedSelfLike: false,
    });
  });
});
