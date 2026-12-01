import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  executeTransactionalLike,
  executeTransactionalUnlike,
  TransactionalLikeDeps,
} from "../transactionalLike";
import { processPendingNotificationOutbox } from "../notificationPublisher";

describe("Transactional Like + Outbox Atomicity Tests (In-Memory Transaction Harness)", () => {
  function createTransactionalStore(overrides?: Partial<TransactionalLikeDeps>) {
    let blogs = new Map<string, { _id: string; authorId: string; title: string; likes: string[]; likesCount: number }>([
      ["blog-1", { _id: "blog-1", authorId: "author-A", title: "ACID Outbox", likes: [], likesCount: 0 }],
    ]);
    let interactions: any[] = [];
    let interactionOutbox: any[] = [];
    let notificationOutbox: any[] = [];

    const deps: TransactionalLikeDeps = {
      runInTransaction: async (fn) => {
        // Snapshot state to simulate MongoDB multi-document transaction rollback on abort
        const snapBlogs = new Map(
          Array.from(blogs.entries()).map(([k, v]) => [k, { ...v, likes: [...v.likes] }])
        );
        const snapInteractions = [...interactions];
        const snapIntOutbox = [...interactionOutbox];
        const snapNotifOutbox = [...notificationOutbox];

        try {
          return await fn(null);
        } catch (err) {
          blogs = snapBlogs;
          interactions = snapInteractions;
          interactionOutbox = snapIntOutbox;
          notificationOutbox = snapNotifOutbox;
          throw err;
        }
      },
      addLikeIfAbsent: async (blogId, userId) => {
        const b = blogs.get(blogId);
        if (!b || b.likes.includes(userId)) return null;
        b.likes.push(userId);
        b.likesCount += 1;
        return { authorId: b.authorId, title: b.title, likesCount: b.likesCount };
      },
      removeLikeIfPresent: async (blogId, userId) => {
        const b = blogs.get(blogId);
        if (!b || !b.likes.includes(userId)) return null;
        b.likes = b.likes.filter((id) => id !== userId);
        b.likesCount = Math.max(0, b.likesCount - 1);
        return { likesCount: b.likesCount };
      },
      getBlogLikeState: async (blogId, userId) => {
        const b = blogs.get(blogId);
        return { isLiked: Boolean(b?.likes.includes(userId)), likesCount: b?.likesCount ?? 0 };
      },
      insertInteraction: async (doc) => {
        const id = `int-${interactions.length + 1}`;
        interactions.push({ _id: id, ...doc });
        return id;
      },
      insertInteractionOutbox: async (doc) => {
        interactionOutbox.push({ ...doc, status: "PENDING" });
      },
      insertNotificationOutbox: async (doc) => {
        notificationOutbox.push({ ...doc, status: "PENDING", attempts: 0, nextRetryAt: new Date(0) });
      },
      publishInteraction: async () => true,
      publishNotification: async () => true,
      markInteractionPublished: async (eventId) => {
        const row = interactionOutbox.find((r) => r.eventId === eventId);
        if (row) row.status = "PUBLISHED";
      },
      markInteractionRetry: async (eventId) => {
        const row = interactionOutbox.find((r) => r.eventId === eventId);
        if (row) row.status = "PENDING";
      },
      markNotificationPublished: async (eventId) => {
        const row = notificationOutbox.find((r) => r.eventId === eventId);
        if (row) row.status = "PUBLISHED";
      },
      markNotificationRetry: async (eventId) => {
        const row = notificationOutbox.find((r) => r.eventId === eventId);
        if (row) row.status = "PENDING";
      },
      ...overrides,
    };

    return {
      deps,
      getState: () => ({
        blog: blogs.get("blog-1")!,
        interactions,
        interactionOutbox,
        notificationOutbox,
      }),
    };
  }

  it("1. Blog update, interaction, and both PENDING outbox records commit together without calling RabbitMQ", async () => {
    let rabbitCalled = false;
    const { deps, getState } = createTransactionalStore({
      publishInteraction: async () => {
        rabbitCalled = true;
        return true;
      },
      publishNotification: async () => {
        rabbitCalled = true;
        return true;
      },
    });
    const res = await executeTransactionalLike(
      { blogId: "blog-1", userId: "reader-B", actorName: "Reader B" },
      deps
    );

    assert.equal(rabbitCalled, false, "Like API must NOT call RabbitMQ directly");
    assert.equal(res.changed, true);
    assert.equal(res.isLiked, true);
    assert.equal(res.likesCount, 1);

    const state = getState();
    assert.deepEqual(state.blog.likes, ["reader-B"]);
    assert.equal(state.interactions.length, 1);
    assert.equal(state.interactionOutbox[0].status, "PENDING");
    assert.equal(state.notificationOutbox[0].status, "PENDING");
  });

  it("2. Outbox insertion failure rolls back the Blog like update and UserInteraction", async () => {
    const { deps, getState } = createTransactionalStore({
      insertNotificationOutbox: async () => {
        throw new Error("Simulated NotificationOutbox write failure");
      },
    });

    await assert.rejects(
      () => executeTransactionalLike({ blogId: "blog-1", userId: "reader-B" }, deps),
      /Simulated NotificationOutbox write failure/
    );

    const state = getState();
    assert.deepEqual(state.blog.likes, [], "Blog likes must roll back on outbox failure");
    assert.equal(state.blog.likesCount, 0, "Blog likesCount must roll back");
    assert.equal(state.interactions.length, 0, "UserInteraction must roll back");
    assert.equal(state.interactionOutbox.length, 0, "InteractionOutbox must roll back");
    assert.equal(state.notificationOutbox.length, 0);
  });

  it("3. Blog update failure does not create interaction or outbox events", async () => {
    const { deps, getState } = createTransactionalStore({
      addLikeIfAbsent: async () => {
        throw new Error("Blog write conflict");
      },
    });

    await assert.rejects(
      () => executeTransactionalLike({ blogId: "blog-1", userId: "reader-B" }, deps),
      /Blog write conflict/
    );

    const state = getState();
    assert.equal(state.interactions.length, 0);
    assert.equal(state.interactionOutbox.length, 0);
    assert.equal(state.notificationOutbox.length, 0);
  });

  it("4. Duplicate & concurrent likes on the same blog produce only 1 like and 1 notification", async () => {
    const { deps, getState } = createTransactionalStore();

    const [r1, r2] = await Promise.all([
      executeTransactionalLike({ blogId: "blog-1", userId: "reader-B" }, deps),
      executeTransactionalLike({ blogId: "blog-1", userId: "reader-B" }, deps),
    ]);

    assert.equal([r1.changed, r2.changed].filter(Boolean).length, 1);
    const state = getState();
    assert.equal(state.blog.likesCount, 1);
    assert.equal(state.interactions.length, 1);
    assert.equal(state.notificationOutbox.length, 1);
  });

  it("5. Self-like and unlike never generate BLOG_LIKED notifications", async () => {
    const { deps, getState } = createTransactionalStore();

    // Author likes own blog -> interaction saved, NO notification outbox created
    const selfRes = await executeTransactionalLike(
      { blogId: "blog-1", userId: "author-A" },
      deps
    );
    assert.equal(selfRes.changed, true);
    assert.equal(getState().notificationOutbox.length, 0);

    // Reader likes then unlikes -> unlike never creates BLOG_LIKED notification
    await executeTransactionalLike({ blogId: "blog-1", userId: "reader-B" }, deps);
    assert.equal(getState().notificationOutbox.length, 1);

    const unlikeRes = await executeTransactionalUnlike(
      { blogId: "blog-1", userId: "reader-B" },
      deps
    );
    assert.equal(unlikeRes.isLiked, false);
    assert.equal(unlikeRes.likesCount, 1); // author-A still likes
    assert.equal(getState().notificationOutbox.length, 1);
  });

  it("6. Committed outbox records left PENDING during RabbitMQ outage are recovered by relay", async () => {
    const { deps, getState } = createTransactionalStore({
      publishNotification: async () => false,
    });

    await executeTransactionalLike({ blogId: "blog-1", userId: "reader-B" }, deps);
    const pendingRow = getState().notificationOutbox[0];
    assert.equal(pendingRow.status, "PENDING");

    // Simulate relay recovery after restart
    const relayStore: any = {
      create: async () => {},
      findPending: async () => [pendingRow],
      markPublished: async (id: string) => {
        if (pendingRow.eventId === id) pendingRow.status = "PUBLISHED";
      },
      markRetry: async () => {},
      markFailed: async () => {},
    };

    const relayRes = await processPendingNotificationOutbox({
      store: relayStore,
      channelOverride: {
        publish: (_e: any, _r: any, _c: any, _o: any, cb: any) => cb(null),
      } as any,
    });

    assert.equal(relayRes.published, 1);
    assert.equal(pendingRow.status, "PUBLISHED");
  });
});
