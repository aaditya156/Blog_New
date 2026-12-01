import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  recordInteractionWithOutbox,
  recordAndPublishInteraction,
  processPendingInteractionOutbox,
  InteractionOutboxStore,
  MAX_INTERACTION_OUTBOX_RETRIES,
  STALE_LOCK_MS,
} from "../interactionOutbox";

describe("Interaction Outbox & Relay Reliability Tests", () => {
  function createInMemoryInteractionOutboxStore(): InteractionOutboxStore & {
    interactions: any[];
    outbox: Map<string, any>;
  } {
    const interactions: any[] = [];
    const outbox = new Map<string, any>();

    return {
      interactions,
      outbox,
      persistWithOutbox: async (params) => {
        const interactionId = `int-${interactions.length + 1}`;
        interactions.push({
          _id: interactionId,
          userId: params.userId,
          blogId: params.blogId,
          interactionType: params.interactionType,
          timestamp: params.timestamp,
        });
        outbox.set(params.eventId, {
          eventId: params.eventId,
          userId: params.userId,
          interactionId,
          eventType: params.interactionType,
          routingKey: params.routingKey,
          payload: params.payload,
          status: "PENDING",
          retryCount: 0,
          nextAttemptAt: new Date(0),
          lockedAt: null as Date | null,
          publishedAt: null as Date | null,
        });
        return { interactionId, eventId: params.eventId };
      },
      claimNextPending: async (now, staleBefore) => {
        const claimed: any[] = [];
        for (const doc of outbox.values()) {
          const isPendingDue =
            doc.status === "PENDING" &&
            new Date(doc.nextAttemptAt).getTime() <= now.getTime() &&
            doc.retryCount < MAX_INTERACTION_OUTBOX_RETRIES;
          const isStaleLock =
            doc.status === "PROCESSING" &&
            doc.lockedAt &&
            new Date(doc.lockedAt).getTime() <= staleBefore.getTime() &&
            doc.retryCount < MAX_INTERACTION_OUTBOX_RETRIES;

          if (isPendingDue || isStaleLock) {
            // Atomic claim transitions status -> PROCESSING
            doc.status = "PROCESSING";
            doc.lockedAt = now;
            claimed.push({
              eventId: doc.eventId,
              payload: doc.payload,
              retryCount: doc.retryCount,
            });
          }
        }
        return claimed;
      },
      markPublished: async (eventId) => {
        const doc = outbox.get(eventId);
        if (doc) {
          doc.status = "PUBLISHED";
          doc.publishedAt = new Date();
          doc.lockedAt = null;
        }
      },
      markRetry: async (eventId, retryCount, errMsg, nextAttemptAt) => {
        const doc = outbox.get(eventId);
        if (doc) {
          doc.status = "PENDING";
          doc.retryCount = retryCount;
          doc.lastError = errMsg;
          doc.nextAttemptAt = nextAttemptAt;
          doc.lockedAt = null;
        }
      },
      markFailed: async (eventId, errMsg) => {
        const doc = outbox.get(eventId);
        if (doc) {
          doc.status = "FAILED";
          doc.lastError = errMsg;
          doc.lockedAt = null;
        }
      },
    };
  }

  it("1. Persists interaction + PENDING outbox record without calling RabbitMQ publisher, then relay publishes", async () => {
    const store = createInMemoryInteractionOutboxStore();
    let publisherCallCount = 0;

    const res = await recordAndPublishInteraction(
      {
        userId: "user-1",
        blogId: "blog-1",
        interactionType: "LIKE",
        eventId: "evt-like-fixed-1",
      },
      {
        store,
        publisher: async () => {
          publisherCallCount++;
          return true;
        },
      }
    );

    // API path must NOT invoke RabbitMQ publisher
    assert.equal(publisherCallCount, 0);
    assert.equal(res.published, false);
    assert.equal(res.eventId, "evt-like-fixed-1");
    assert.equal(store.interactions.length, 1);
    assert.equal(store.outbox.get("evt-like-fixed-1").status, "PENDING");

    // Background relay publishes the pending event
    const publishedEvents: any[] = [];
    const relayRes = await processPendingInteractionOutbox({
      store,
      now: new Date(Date.now() + 1000),
      publisher: async (evt) => {
        publishedEvents.push(evt);
        return true;
      },
    });

    assert.deepEqual(relayRes, { claimed: 1, published: 1, failed: 0 });
    assert.equal(publishedEvents.length, 1);
    assert.equal(store.outbox.get("evt-like-fixed-1").status, "PUBLISHED");
    assert.ok(store.outbox.get("evt-like-fixed-1").publishedAt instanceof Date);
  });

  it("2. RabbitMQ unavailable during relay: keeps outbox PENDING and preserves eventId until relay recovers", async () => {
    const store = createInMemoryInteractionOutboxStore();

    const res = await recordInteractionWithOutbox(
      {
        userId: "user-2",
        blogId: "blog-9",
        interactionType: "READ",
        eventId: "evt-read-outage-1",
      },
      { store }
    );

    assert.equal(res.published, false);
    const row = store.outbox.get("evt-read-outage-1");
    assert.equal(row.status, "PENDING");
    assert.equal(row.retryCount, 0);

    // First relay cycle fails (RabbitMQ down) -> increments retryCount
    const failedRelay = await processPendingInteractionOutbox({
      store,
      now: new Date(Date.now() + 100),
      publisher: async () => false,
    });
    assert.deepEqual(failedRelay, { claimed: 1, published: 0, failed: 0 });
    assert.equal(row.status, "PENDING");
    assert.equal(row.retryCount, 1);

    // Relay runs after RabbitMQ recovers (advance time past backoff)
    const futureNow = new Date(Date.now() + 5000);
    const relayedEvents: string[] = [];
    const relayRes = await processPendingInteractionOutbox({
      store,
      now: futureNow,
      publisher: async (evt) => {
        relayedEvents.push(evt.eventId);
        return true;
      },
    });

    assert.deepEqual(relayRes, { claimed: 1, published: 1, failed: 0 });
    assert.deepEqual(relayedEvents, ["evt-read-outage-1"]);
    assert.equal(store.outbox.get("evt-read-outage-1").status, "PUBLISHED");
  });

  it("3. Concurrent relay workers do not double-claim the same PENDING event", async () => {
    const store = createInMemoryInteractionOutboxStore();
    await store.persistWithOutbox({
      userId: "u1",
      blogId: "b1",
      interactionType: "UNLIKE",
      timestamp: new Date(),
      eventId: "evt-concurrent-claim",
      routingKey: "interaction.unlike",
      payload: {
        eventId: "evt-concurrent-claim",
        userId: "u1",
        blogId: "b1",
        interactionType: "UNLIKE",
        timestamp: new Date().toISOString(),
      },
    });

    const now = new Date();
    const staleBefore = new Date(now.getTime() - STALE_LOCK_MS);

    // Worker A claims first -> status becomes PROCESSING
    const workerAClaim = await store.claimNextPending(now, staleBefore);
    // Worker B runs immediately -> sees PROCESSING with fresh lockedAt, claims 0 items
    const workerBClaim = await store.claimNextPending(now, staleBefore);

    assert.equal(workerAClaim.length, 1);
    assert.equal(workerBClaim.length, 0);
  });

  it("4. Service restart recovery: reclaims stale PROCESSING locks older than STALE_LOCK_MS", async () => {
    const store = createInMemoryInteractionOutboxStore();
    await store.persistWithOutbox({
      userId: "u1",
      blogId: "b1",
      interactionType: "LIKE",
      timestamp: new Date(),
      eventId: "evt-stale-crash",
      routingKey: "interaction.like",
      payload: {
        eventId: "evt-stale-crash",
        userId: "u1",
        blogId: "b1",
        interactionType: "LIKE",
        timestamp: new Date().toISOString(),
      },
    });

    // Simulate process crashing mid-flight 90s ago
    const row = store.outbox.get("evt-stale-crash");
    row.status = "PROCESSING";
    row.lockedAt = new Date(Date.now() - STALE_LOCK_MS - 30_000);

    const relayRes = await processPendingInteractionOutbox({
      store,
      publisher: async () => true,
    });

    assert.deepEqual(relayRes, { claimed: 1, published: 1, failed: 0 });
    assert.equal(store.outbox.get("evt-stale-crash").status, "PUBLISHED");
  });

  it("5. Bounded retry exhaustion: marks outbox FAILED after MAX_INTERACTION_OUTBOX_RETRIES", async () => {
    const store = createInMemoryInteractionOutboxStore();
    await store.persistWithOutbox({
      userId: "u1",
      blogId: "b1",
      interactionType: "READ",
      timestamp: new Date(),
      eventId: "evt-max-outbox",
      routingKey: "interaction.read",
      payload: {
        eventId: "evt-max-outbox",
        userId: "u1",
        blogId: "b1",
        interactionType: "READ",
        timestamp: new Date().toISOString(),
      },
    });

    store.outbox.get("evt-max-outbox").retryCount = MAX_INTERACTION_OUTBOX_RETRIES - 1;

    const relayRes = await processPendingInteractionOutbox({
      store,
      publisher: async () => false,
    });

    assert.deepEqual(relayRes, { claimed: 1, published: 0, failed: 1 });
    assert.equal(store.outbox.get("evt-max-outbox").status, "FAILED");
  });
});
