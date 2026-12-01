import { describe, it } from "node:test";
import assert from "node:assert/strict";
import amqp from "amqplib";
import {
  handleBlogSyncMessage,
  BlogSyncDependencies,
  MAX_SYNC_RETRIES,
} from "../consumer";
import { EXCHANGE_NAME } from "../interactionPublisher";

describe("Author-to-Blog Synchronization Reliability Tests", () => {
  function createInMemorySyncDeps(overrides?: Partial<BlogSyncDependencies>) {
    const mongoDocs = new Map<string, any>();
    const chromaDocs = new Map<string, any>();
    let globalVersion = 1;

    const deps: BlogSyncDependencies = {
      generateEmbedding: async () => new Array(384).fill(0.05),
      upsertBlogMongo: async (id, fields) => {
        mongoDocs.set(id, { ...(mongoDocs.get(id) || {}), ...fields, _id: id });
      },
      deleteBlogMongo: async (id) => {
        mongoDocs.delete(id);
      },
      upsertBlogChroma: async (id, embedding, metadata) => {
        chromaDocs.set(id, { id, embedding, metadata });
      },
      deleteBlogChroma: async (id) => {
        chromaDocs.delete(id);
      },
      invalidateGlobalCache: async () => {
        globalVersion += 1;
        return globalVersion;
      },
      ...overrides,
    };

    return {
      deps,
      mongoDocs,
      chromaDocs,
      getGlobalVersion: () => globalVersion,
    };
  }

  function createMockConfirmChannel(options?: { shouldNackRetry?: boolean }) {
    const published: Array<{ exchange: string; routingKey: string; options: any }> = [];
    const acks: any[] = [];
    const nacks: Array<{ msg: any; allUpTo: boolean; requeue: boolean }> = [];

    const mockChannel = {
      publish: (
        exchange: string,
        routingKey: string,
        _content: Buffer,
        opts: any,
        cb?: (err: any) => void
      ) => {
        published.push({ exchange, routingKey, options: opts });
        if (options?.shouldNackRetry) {
          cb?.(new Error("Broker NACK on retry"));
        } else {
          cb?.(null);
        }
        return true;
      },
      ack: (msg: any) => acks.push(msg),
      nack: (msg: any, allUpTo = false, requeue = true) =>
        nacks.push({ msg, allUpTo, requeue }),
    } as unknown as amqp.ConfirmChannel;

    return { mockChannel, published, acks, nacks };
  }

  function createSyncMessage(payload: any, headers: Record<string, any> = {}): amqp.Message {
    return {
      content: Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload)),
      fields: { routingKey: "blog.event", exchange: EXCHANGE_NAME, deliveryTag: 1 },
      properties: { headers },
    } as unknown as amqp.Message;
  }

  it("1. BLOG_CREATED, BLOG_UPDATED, and BLOG_DELETED sync MongoDB, ChromaDB, and invalidate cache idempotently", async () => {
    const { deps, mongoDocs, chromaDocs, getGlobalVersion } = createInMemorySyncDeps();
    const { mockChannel, acks, nacks } = createMockConfirmChannel();

    const createdEvt = {
      eventType: "BLOG_CREATED",
      data: {
        _id: "blog-sync-1",
        title: "Initial Title",
        description: "Desc",
        content: "Body",
        category: "Tech",
        tags: ["ts"],
        authorId: "auth-1",
        authorName: "Alice",
        isPublished: true,
      },
    };

    // Deliver BLOG_CREATED twice (duplicate delivery)
    await handleBlogSyncMessage(mockChannel, createSyncMessage(createdEvt), { deps });
    await handleBlogSyncMessage(mockChannel, createSyncMessage(createdEvt), { deps });

    assert.equal(mongoDocs.size, 1);
    assert.equal(chromaDocs.size, 1);
    assert.equal(mongoDocs.get("blog-sync-1").embedding.length, 384);

    // Deliver BLOG_UPDATED twice
    const updatedEvt = {
      eventType: "BLOG_UPDATED",
      data: { ...createdEvt.data, title: "Updated Title" },
    };
    await handleBlogSyncMessage(mockChannel, createSyncMessage(updatedEvt), { deps });
    await handleBlogSyncMessage(mockChannel, createSyncMessage(updatedEvt), { deps });

    assert.equal(mongoDocs.get("blog-sync-1").title, "Updated Title");
    assert.equal(chromaDocs.get("blog-sync-1").metadata.title, "Updated Title");

    // Deliver BLOG_DELETED twice
    const deletedEvt = { eventType: "BLOG_DELETED", data: { _id: "blog-sync-1" } };
    await handleBlogSyncMessage(mockChannel, createSyncMessage(deletedEvt), { deps });
    await handleBlogSyncMessage(mockChannel, createSyncMessage(deletedEvt), { deps });

    assert.equal(mongoDocs.size, 0);
    assert.equal(chromaDocs.size, 0);
    assert.equal(acks.length, 6);
    assert.equal(nacks.length, 0);
    assert.ok(getGlobalVersion() > 1);
  });

  it("2. ChromaDB transient failure: triggers confirmed retry instead of silently ACKing half-synced state", async () => {
    const { deps } = createInMemorySyncDeps({
      upsertBlogChroma: async () => {
        throw new Error("ChromaDB 503 Service Unavailable");
      },
    });
    const { mockChannel, published, acks, nacks } = createMockConfirmChannel();

    const msg = createSyncMessage({
      eventType: "BLOG_CREATED",
      data: { _id: "blog-chroma-err", title: "Test", authorId: "a1" },
    });

    await handleBlogSyncMessage(mockChannel, msg, { deps, backoffBaseMs: 1 });

    // Republished retry with incremented count and persistent flag
    assert.equal(published.length, 1);
    assert.equal(published[0].options.headers["x-retry-count"], 1);
    assert.equal(published[0].options.persistent, true);
    assert.equal(published[0].options.deliveryMode, 2);

    // Original ACKed only after confirmed retry republish
    assert.equal(acks.length, 1);
    assert.equal(nacks.length, 0);
  });

  it("3. MongoDB transient failure + retry publish failure: does NOT ACK original (requeue=true)", async () => {
    const { deps } = createInMemorySyncDeps({
      upsertBlogMongo: async () => {
        throw new Error("MongoNetworkTimeoutError");
      },
    });
    const { mockChannel, acks, nacks } = createMockConfirmChannel({
      shouldNackRetry: true,
    });

    const msg = createSyncMessage({
      eventType: "BLOG_UPDATED",
      data: { _id: "blog-mongo-err", title: "Test" },
    });

    await handleBlogSyncMessage(mockChannel, msg, { deps, backoffBaseMs: 1 });

    assert.equal(acks.length, 0, "Must not ACK if retry publish confirmation failed");
    assert.equal(nacks.length, 1);
    assert.equal(nacks[0].requeue, true);
  });

  it("4. Retry exhaustion & malformed payloads: route directly to DLQ (nack requeue=false)", async () => {
    const { deps } = createInMemorySyncDeps({
      deleteBlogChroma: async () => {
        throw new Error("Chroma persistent failure");
      },
    });
    const { mockChannel, published, acks, nacks } = createMockConfirmChannel();

    const exhaustedMsg = createSyncMessage(
      { eventType: "BLOG_DELETED", data: { _id: "blog-dead" } },
      { "x-retry-count": MAX_SYNC_RETRIES }
    );
    const malformedMsg = createSyncMessage("{broken_json");
    const missingIdMsg = createSyncMessage({ eventType: "BLOG_CREATED", data: {} });

    await handleBlogSyncMessage(mockChannel, exhaustedMsg, { deps, backoffBaseMs: 1 });
    await handleBlogSyncMessage(mockChannel, malformedMsg, { deps });
    await handleBlogSyncMessage(mockChannel, missingIdMsg, { deps });

    assert.equal(published.length, 0);
    assert.equal(acks.length, 0);
    assert.equal(nacks.length, 3);
    assert.equal(nacks[0].requeue, false);
    assert.equal(nacks[1].requeue, false);
    assert.equal(nacks[2].requeue, false);
  });
});
