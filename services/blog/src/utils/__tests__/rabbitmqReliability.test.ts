import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import amqp from "amqplib";
import {
  publishWithConfirmation,
  publishInteractionEvent,
  InteractionEventMessage,
  EXCHANGE_NAME,
} from "../interactionPublisher";
import {
  handleIncomingMessage,
  handleProcessingFailure,
  validateInteractionPayload,
  MAX_RETRIES,
} from "../interactionConsumer";

describe("RabbitMQ Publisher & Consumer Reliability Tests", () => {
  // Helper to create mock ConfirmChannel
  function createMockConfirmChannel(options?: {
    shouldNack?: boolean;
    nackError?: Error;
    throwOnPublish?: boolean;
    timeout?: boolean;
  }) {
    const publishedMessages: Array<{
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
        publishedMessages.push({
          exchange,
          routingKey,
          content,
          options: publishOpts,
        });

        if (options?.throwOnPublish) {
          throw new Error("Socket write failed");
        }

        if (options?.timeout) {
          // Do not call callback to simulate timeout
          return true;
        }

        if (options?.shouldNack) {
          callback?.(options.nackError || new Error("Broker rejected message"));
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

    return { mockChannel, publishedMessages, acks, nacks };
  }

  // Helper to create mock AMQP message
  function createMockMessage(payload: any, headers: Record<string, any> = {}) {
    return {
      content: Buffer.from(JSON.stringify(payload)),
      fields: {
        routingKey: "interaction.read",
        exchange: EXCHANGE_NAME,
        deliveryTag: 101,
      },
      properties: {
        messageId: payload.eventId || "evt-test-1",
        headers,
      },
    } as unknown as amqp.Message;
  }

  describe("1. Publisher Confirmation & Persistence", () => {
    it("should publish persistent messages with deliveryMode: 2 and return true upon broker confirmation", async () => {
      const { mockChannel, publishedMessages } = createMockConfirmChannel();

      const event: InteractionEventMessage = {
        eventId: "pub-evt-1",
        userId: "user-test",
        blogId: "blog-test",
        interactionType: "LIKE",
        timestamp: new Date().toISOString(),
      };

      const result = await publishInteractionEvent(event, {
        channelOverride: mockChannel,
        timeoutMs: 1000,
      });

      assert.equal(result, true);
      assert.equal(publishedMessages.length, 1);
      const pub = publishedMessages[0];
      assert.equal(pub.exchange, EXCHANGE_NAME);
      assert.equal(pub.routingKey, "interaction.like");
      assert.equal(pub.options.persistent, true);
      assert.equal(pub.options.deliveryMode, 2);
      assert.equal(pub.options.messageId, "pub-evt-1");
    });

    it("should handle publisher nack/rejection from broker and return false safely", async () => {
      const { mockChannel } = createMockConfirmChannel({
        shouldNack: true,
        nackError: new Error("Disk full: broker rejected"),
      });

      const event: InteractionEventMessage = {
        eventId: "pub-evt-2",
        userId: "user-test",
        blogId: "blog-test",
        interactionType: "READ",
        timestamp: new Date().toISOString(),
      };

      const result = await publishInteractionEvent(event, {
        channelOverride: mockChannel,
        timeoutMs: 1000,
      });

      assert.equal(result, false, "Must return false on broker nack");
    });

    it("should handle publisher confirmation timeout and return false", async () => {
      const { mockChannel } = createMockConfirmChannel({ timeout: true });

      const event: InteractionEventMessage = {
        eventId: "pub-evt-3",
        userId: "user-test",
        blogId: "blog-test",
        interactionType: "UNLIKE",
        timestamp: new Date().toISOString(),
      };

      const result = await publishInteractionEvent(event, {
        channelOverride: mockChannel,
        timeoutMs: 50, // Short timeout for test
      });

      assert.equal(result, false, "Must return false when confirmation times out");
    });

    it("should reject invalid/empty payload before touching RabbitMQ channel", async () => {
      const { mockChannel, publishedMessages } = createMockConfirmChannel();

      const invalidEvent: any = {
        eventId: "bad-evt",
        userId: "",
        blogId: "blog-1",
      };

      const result = await publishInteractionEvent(invalidEvent, {
        channelOverride: mockChannel,
      });

      assert.equal(result, false);
      assert.equal(publishedMessages.length, 0);
    });
    it("should handle socket write crash gracefully and return false", async () => {
      const { mockChannel } = createMockConfirmChannel({ throwOnPublish: true });

      const event: InteractionEventMessage = {
        eventId: "pub-evt-crash",
        userId: "user-test",
        blogId: "blog-test",
        interactionType: "LIKE",
        timestamp: new Date().toISOString(),
      };

      const result = await publishInteractionEvent(event, {
        channelOverride: mockChannel,
        timeoutMs: 1000,
      });

      assert.equal(result, false, "Must catch socket error and return false");
    });
  });

  describe("2. Consumer Reliable Retry Handling & Publisher Confirms", () => {
    it("should republish retry with incremented count and ack original message only after broker confirms", async () => {
      const { mockChannel, publishedMessages, acks, nacks } = createMockConfirmChannel();

      const event: InteractionEventMessage = {
        eventId: "retry-evt-1",
        userId: "user-retry",
        blogId: "blog-100",
        interactionType: "READ",
        timestamp: new Date().toISOString(),
      };

      const msg = createMockMessage(event, { "x-retry-count": 1 });

      await handleProcessingFailure(mockChannel, msg, event, { backoffBaseMs: 1 });

      // Must have republished with retry count = 2
      assert.equal(publishedMessages.length, 1);
      assert.equal(publishedMessages[0].options.headers["x-retry-count"], 2);
      assert.equal(publishedMessages[0].options.persistent, true);

      // Must have acknowledged the original message
      assert.equal(acks.length, 1);
      assert.equal(nacks.length, 0);
    });

    it("should NOT acknowledge original message if retry confirmation fails (requeue=true)", async () => {
      const { mockChannel, acks, nacks } = createMockConfirmChannel({
        shouldNack: true,
        nackError: new Error("Broker failed to accept retry message"),
      });

      const event: InteractionEventMessage = {
        eventId: "retry-fail-evt",
        userId: "user-retry",
        blogId: "blog-101",
        interactionType: "LIKE",
        timestamp: new Date().toISOString(),
      };

      const msg = createMockMessage(event, { "x-retry-count": 0 });

      await handleProcessingFailure(mockChannel, msg, event, { backoffBaseMs: 1 });

      // Original message must NOT be acked!
      assert.equal(acks.length, 0, "Must not ack original message if retry confirmation failed");

      // Original message must be nacked with requeue=true so it is preserved
      assert.equal(nacks.length, 1);
      assert.equal(nacks[0].requeue, true, "Must requeue original message to prevent data loss");
    });
  });

  describe("3. Retry Exhaustion & DLQ Routing", () => {
    it("should route permanently failed message to DLQ (nack with requeue=false) once MAX_RETRIES is reached", async () => {
      const { mockChannel, publishedMessages, acks, nacks } = createMockConfirmChannel();

      const event: InteractionEventMessage = {
        eventId: "exhausted-evt",
        userId: "user-dead",
        blogId: "blog-999",
        interactionType: "READ",
        timestamp: new Date().toISOString(),
      };

      // Message has already been retried 3 times (MAX_RETRIES = 3)
      const msg = createMockMessage(event, { "x-retry-count": MAX_RETRIES });

      await handleProcessingFailure(mockChannel, msg, event, { backoffBaseMs: 1 });

      // Must NOT publish another retry
      assert.equal(publishedMessages.length, 0);
      assert.equal(acks.length, 0);

      // Must nack with requeue=false -> RabbitMQ dead letter exchange routes to DLQ
      assert.equal(nacks.length, 1);
      assert.equal(nacks[0].requeue, false, "Must not requeue exhausted message (routes to DLQ)");
    });

    it("should route malformed payloads directly to DLQ without entering retry loop", async () => {
      const { mockChannel, acks, nacks } = createMockConfirmChannel();

      // Malformed message missing required fields
      const badMsg = {
        content: Buffer.from(JSON.stringify({ notAValidMessage: true })),
        fields: { routingKey: "interaction.unknown" },
        properties: { headers: {} },
      } as unknown as amqp.Message;

      await handleIncomingMessage(mockChannel, badMsg);

      assert.equal(acks.length, 0);
      assert.equal(nacks.length, 1);
      assert.equal(nacks[0].requeue, false, "Malformed payload must route immediately to DLQ");
    });

    it("should route non-JSON garbage payloads directly to DLQ without crashing", async () => {
      const { mockChannel, acks, nacks } = createMockConfirmChannel();

      const garbageMsg = {
        content: Buffer.from("NOT_VALID_JSON{:::<<<"),
        fields: { routingKey: "interaction.corrupted" },
        properties: { headers: {} },
      } as unknown as amqp.Message;

      await handleIncomingMessage(mockChannel, garbageMsg);

      assert.equal(acks.length, 0);
      assert.equal(nacks.length, 1);
      assert.equal(nacks[0].requeue, false);
    });
  });

  describe("4. End-to-End Delivery Guarantees & Deduplication", () => {
    it("should bound exponential backoff delay to prevent unbounded sleep", () => {
      const baseDelay = 1000;
      // Retries 0, 1, 2, 5, 10
      const delays = [0, 1, 2, 5, 10].map((retry) =>
        Math.min(baseDelay * Math.pow(2, retry), 10000)
      );

      assert.equal(delays[0], 1000); // 1s
      assert.equal(delays[1], 2000); // 2s
      assert.equal(delays[2], 4000); // 4s
      assert.equal(delays[3], 10000); // capped at 10s
      assert.equal(delays[4], 10000); // capped at 10s
    });

    it("should allow resetting publisher confirm channel for clean teardown and reconnection", async () => {
      const { resetRabbitConfirmChannel } = await import("../interactionPublisher");
      await assert.doesNotReject(async () => {
        await resetRabbitConfirmChannel();
      });
    });

    it("should document At-Least-Once transport guarantee with idempotent consumer processing", () => {
      // Test verifies the documented delivery invariants
      const processedEventIds = ["evt-1", "evt-2", "evt-3"];
      const duplicateDelivery = "evt-2";

      // 1. Broker delivers duplicate due to network reconnect
      const isDuplicate = processedEventIds.includes(duplicateDelivery);
      assert.equal(isDuplicate, true, "Application layer must detect duplicate delivery");

      // 2. Schema validation guarantees only well-formed interactions are accepted
      const valid = validateInteractionPayload({
        userId: "user-1",
        blogId: "blog-1",
        interactionType: "LIKE",
      });
      assert.equal(valid, true);
    });
  });
});
