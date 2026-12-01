import { describe, it } from "node:test";
import assert from "node:assert/strict";
import amqp from "amqplib";
import { publishBlogEvent, EXCHANGE_NAME, ROUTING_KEY } from "../utils/rabbitmq";

describe("Author Service ConfirmChannel Publisher Tests", () => {
  function createMockConfirmChannel(options?: { shouldNack?: boolean; timeout?: boolean }) {
    const published: Array<{ exchange: string; routingKey: string; content: any; options: any }> = [];

    const channel = {
      publish: (
        exchange: string,
        routingKey: string,
        content: Buffer,
        opts: any,
        cb?: (err: any) => void
      ) => {
        published.push({
          exchange,
          routingKey,
          content: JSON.parse(content.toString()),
          options: opts,
        });
        if (options?.timeout) return true;
        if (options?.shouldNack) {
          cb?.(new Error("Broker NACK"));
        } else {
          cb?.(null);
        }
        return true;
      },
    } as unknown as amqp.ConfirmChannel;

    return { channel, published };
  }

  it("1. Publishes persistent BLOG_CREATED/UPDATED/DELETED events via ConfirmChannel and returns true on ACK", async () => {
    const { channel, published } = createMockConfirmChannel();

    const ok = await publishBlogEvent(
      {
        eventType: "BLOG_CREATED",
        data: { _id: "blog-100", title: "Confirm Test" },
        timestamp: new Date().toISOString(),
      },
      { channelOverride: channel }
    );

    assert.equal(ok, true);
    assert.equal(published.length, 1);
    assert.equal(published[0].exchange, EXCHANGE_NAME);
    assert.equal(published[0].routingKey, ROUTING_KEY);
    assert.equal(published[0].options.persistent, true);
    assert.equal(published[0].options.deliveryMode, 2);
    assert.ok(published[0].content.eventId);
  });

  it("2. Returns false on broker NACK, timeout, or unavailable RabbitMQ channel", async () => {
    const { channel: nackChannel } = createMockConfirmChannel({ shouldNack: true });
    const { channel: timeoutChannel } = createMockConfirmChannel({ timeout: true });

    const evt = {
      eventType: "BLOG_UPDATED" as const,
      data: { _id: "blog-101" },
      timestamp: new Date().toISOString(),
    };

    assert.equal(await publishBlogEvent(evt, { channelOverride: nackChannel }), false);
    assert.equal(
      await publishBlogEvent(evt, { channelOverride: timeoutChannel, timeoutMs: 25 }),
      false
    );
    assert.equal(await publishBlogEvent(evt, { channelOverride: null }), false);
  });
});
