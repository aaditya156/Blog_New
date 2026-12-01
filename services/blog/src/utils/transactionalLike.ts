import crypto from "crypto";
import mongoose from "mongoose";
import { Blog } from "../model/Blog";
import { UserInteraction } from "../model/UserInteraction";
import { InteractionOutbox } from "../model/InteractionOutbox";
import { NotificationOutbox } from "../model/NotificationOutbox";
import { publishInteractionEvent, InteractionEventMessage } from "./interactionPublisher";
import {
  buildBlogLikedNotificationEvent,
  publishNotificationEvent,
  BlogNotificationEvent,
  getNotificationRoutingKey,
} from "./notificationPublisher";

export interface TransactionalLikeResult {
  changed: boolean;
  isLiked: boolean;
  likesCount: number;
  interactionEventId?: string;
  notificationEventId?: string;
}

export interface TransactionalLikeDeps {
  runInTransaction: <T>(fn: (session: mongoose.ClientSession | null) => Promise<T>) => Promise<T>;
  addLikeIfAbsent: (
    blogId: string,
    userId: string,
    session: mongoose.ClientSession | null
  ) => Promise<{ authorId: string; title: string; likesCount: number } | null>;
  removeLikeIfPresent: (
    blogId: string,
    userId: string,
    session: mongoose.ClientSession | null
  ) => Promise<{ likesCount: number } | null>;
  getBlogLikeState: (blogId: string, userId: string) => Promise<{ isLiked: boolean; likesCount: number }>;
  insertInteraction: (
    doc: { userId: string; blogId: string; interactionType: "LIKE" | "UNLIKE"; timestamp: Date },
    session: mongoose.ClientSession | null
  ) => Promise<string>;
  insertInteractionOutbox: (
    doc: {
      eventId: string;
      userId: string;
      interactionId: string;
      eventType: "LIKE" | "UNLIKE";
      routingKey: string;
      payload: InteractionEventMessage;
    },
    session: mongoose.ClientSession | null
  ) => Promise<void>;
  insertNotificationOutbox: (
    doc: {
      eventId: string;
      eventType: "BLOG_LIKED";
      routingKey: string;
      payload: BlogNotificationEvent;
    },
    session: mongoose.ClientSession | null
  ) => Promise<void>;
  publishInteraction: (event: InteractionEventMessage) => Promise<boolean>;
  publishNotification: (event: BlogNotificationEvent) => Promise<boolean>;
  markInteractionPublished: (eventId: string) => Promise<void>;
  markInteractionRetry: (eventId: string) => Promise<void>;
  markNotificationPublished: (eventId: string) => Promise<void>;
  markNotificationRetry: (eventId: string) => Promise<void>;
}

const defaultDeps: TransactionalLikeDeps = {
  runInTransaction: async (fn) => {
    const session = await mongoose.startSession();
    try {
      let result!: any;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    } finally {
      await session.endSession().catch(() => {});
    }
  },
  addLikeIfAbsent: async (blogId, userId, session) => {
    const updated = await Blog.findOneAndUpdate(
      { _id: blogId, likes: { $ne: userId } },
      { $addToSet: { likes: userId }, $inc: { likesCount: 1 } },
      { new: true, session: session ?? undefined }
    ).lean();
    if (!updated) return null;
    return {
      authorId: updated.authorId,
      title: updated.title,
      likesCount: updated.likesCount ?? updated.likes.length,
    };
  },
  removeLikeIfPresent: async (blogId, userId, session) => {
    const updated = await Blog.findOneAndUpdate(
      { _id: blogId, likes: userId },
      { $pull: { likes: userId }, $inc: { likesCount: -1 } },
      { new: true, session: session ?? undefined }
    ).lean();
    if (!updated) return null;
    return {
      likesCount: Math.max(0, updated.likesCount ?? updated.likes.length),
    };
  },
  getBlogLikeState: async (blogId, userId) => {
    const latest = await Blog.findById(blogId).lean();
    return {
      isLiked: latest ? latest.likes.includes(userId) : false,
      likesCount: latest ? Math.max(0, latest.likesCount ?? latest.likes.length) : 0,
    };
  },
  insertInteraction: async (doc, session) => {
    const [created] = await UserInteraction.create([doc], { session: session ?? undefined });
    return created._id.toString();
  },
  insertInteractionOutbox: async (doc, session) => {
    await InteractionOutbox.create(
      [
        {
          ...doc,
          status: "PENDING",
          retryCount: 0,
          nextAttemptAt: new Date(),
          lockedAt: null,
        },
      ],
      { session: session ?? undefined }
    );
  },
  insertNotificationOutbox: async (doc, session) => {
    await NotificationOutbox.create(
      [
        {
          ...doc,
          status: "PENDING",
          attempts: 0,
          nextRetryAt: new Date(),
        },
      ],
      { session: session ?? undefined }
    );
  },
  publishInteraction: (event) => publishInteractionEvent(event, { timeoutMs: 2000 }),
  publishNotification: (event) => publishNotificationEvent(event, { timeoutMs: 2000 }),
  markInteractionPublished: async (eventId) => {
    await InteractionOutbox.updateOne(
      { eventId },
      { $set: { status: "PUBLISHED", publishedAt: new Date(), lockedAt: null, lastError: "" } }
    );
  },
  markInteractionRetry: async (eventId) => {
    await InteractionOutbox.updateOne(
      { eventId },
      { $set: { status: "PENDING", retryCount: 1, nextAttemptAt: new Date(Date.now() + 2000) } }
    );
  },
  markNotificationPublished: async (eventId) => {
    await NotificationOutbox.updateOne(
      { eventId },
      { $set: { status: "PUBLISHED", publishedAt: new Date(), lastError: "" } }
    );
  },
  markNotificationRetry: async (eventId) => {
    await NotificationOutbox.updateOne(
      { eventId },
      { $set: { status: "PENDING", attempts: 1, nextRetryAt: new Date(Date.now() + 2000) } }
    );
  },
};

/**
 * Atomically updates Blog like state, inserts UserInteraction, inserts InteractionOutbox,
 * and inserts NotificationOutbox (unless self-like or duplicate) inside one MongoDB transaction.
 * Only AFTER commit does it attempt RabbitMQ ConfirmChannel publication.
 */
export async function executeTransactionalLike(
  params: { blogId: string; userId: string; actorName?: string },
  deps: TransactionalLikeDeps = defaultDeps
): Promise<TransactionalLikeResult> {
  const { blogId, userId, actorName } = params;
  const now = new Date();
  const interactionEventId = `${userId}_${blogId}_LIKE_${crypto.randomUUID()}`;

  let committedInteractionEvent: InteractionEventMessage | null = null;
  let committedNotificationEvent: BlogNotificationEvent | null = null;
  let finalLikesCount = 0;
  let changed = false;

  await deps.runInTransaction(async (session) => {
    // Reset per-attempt in case MongoDB retries TransientTransactionError
    committedInteractionEvent = null;
    committedNotificationEvent = null;
    changed = false;

    const updatedBlog = await deps.addLikeIfAbsent(blogId, userId, session);
    if (!updatedBlog) {
      return;
    }

    changed = true;
    finalLikesCount = updatedBlog.likesCount;

    const interactionId = await deps.insertInteraction(
      { userId, blogId, interactionType: "LIKE", timestamp: now },
      session
    );

    const interactionPayload: InteractionEventMessage = {
      eventId: interactionEventId,
      userId,
      blogId,
      interactionType: "LIKE",
      timestamp: now.toISOString(),
    };

    await deps.insertInteractionOutbox(
      {
        eventId: interactionEventId,
        userId,
        interactionId,
        eventType: "LIKE",
        routingKey: "interaction.like",
        payload: interactionPayload,
      },
      session
    );
    committedInteractionEvent = interactionPayload;

    // Self-like suppression inside transaction: actorId === recipientId produces null
    const notifEvent = buildBlogLikedNotificationEvent({
      actorId: userId,
      actorName,
      recipientId: updatedBlog.authorId,
      blogId,
      blogTitle: updatedBlog.title,
      timestamp: now.toISOString(),
    });

    if (notifEvent) {
      await deps.insertNotificationOutbox(
        {
          eventId: notifEvent.eventId,
          eventType: "BLOG_LIKED",
          routingKey: getNotificationRoutingKey("BLOG_LIKED"),
          payload: notifEvent,
        },
        session
      );
      committedNotificationEvent = notifEvent;
    }
  });

  if (!changed) {
    const latest = await deps.getBlogLikeState(blogId, userId);
    return { changed: false, isLiked: latest.isLiked, likesCount: latest.likesCount };
  }

  // Post-commit RabbitMQ dispatch (best-effort immediate; outbox relays handle outages)
  if (committedInteractionEvent) {
    const evt = committedInteractionEvent as InteractionEventMessage;
    const ok = await deps.publishInteraction(evt).catch(() => false);
    if (ok) await deps.markInteractionPublished(evt.eventId).catch(() => {});
    else await deps.markInteractionRetry(evt.eventId).catch(() => {});
  }

  if (committedNotificationEvent) {
    const evt = committedNotificationEvent as BlogNotificationEvent;
    const ok = await deps.publishNotification(evt).catch(() => false);
    if (ok) await deps.markNotificationPublished(evt.eventId).catch(() => {});
    else await deps.markNotificationRetry(evt.eventId).catch(() => {});
  }

  return {
    changed: true,
    isLiked: true,
    likesCount: finalLikesCount,
    interactionEventId,
    notificationEventId: (committedNotificationEvent as BlogNotificationEvent | null)?.eventId,
  };
}

/**
 * Atomically removes a like, inserts UNLIKE UserInteraction + InteractionOutbox.
 * Never creates a BLOG_LIKED notification.
 */
export async function executeTransactionalUnlike(
  params: { blogId: string; userId: string },
  deps: TransactionalLikeDeps = defaultDeps
): Promise<TransactionalLikeResult> {
  const { blogId, userId } = params;
  const now = new Date();
  const interactionEventId = `${userId}_${blogId}_UNLIKE_${crypto.randomUUID()}`;

  let committedInteractionEvent: InteractionEventMessage | null = null;
  let finalLikesCount = 0;
  let changed = false;

  await deps.runInTransaction(async (session) => {
    committedInteractionEvent = null;
    changed = false;

    const updatedBlog = await deps.removeLikeIfPresent(blogId, userId, session);
    if (!updatedBlog) {
      return;
    }

    changed = true;
    finalLikesCount = updatedBlog.likesCount;

    const interactionId = await deps.insertInteraction(
      { userId, blogId, interactionType: "UNLIKE", timestamp: now },
      session
    );

    const interactionPayload: InteractionEventMessage = {
      eventId: interactionEventId,
      userId,
      blogId,
      interactionType: "UNLIKE",
      timestamp: now.toISOString(),
    };

    await deps.insertInteractionOutbox(
      {
        eventId: interactionEventId,
        userId,
        interactionId,
        eventType: "UNLIKE",
        routingKey: "interaction.unlike",
        payload: interactionPayload,
      },
      session
    );
    committedInteractionEvent = interactionPayload;
  });

  if (!changed) {
    const latest = await deps.getBlogLikeState(blogId, userId);
    return { changed: false, isLiked: latest.isLiked, likesCount: latest.likesCount };
  }

  if (committedInteractionEvent) {
    const evt = committedInteractionEvent as InteractionEventMessage;
    const ok = await deps.publishInteraction(evt).catch(() => false);
    if (ok) await deps.markInteractionPublished(evt.eventId).catch(() => {});
    else await deps.markInteractionRetry(evt.eventId).catch(() => {});
  }

  return {
    changed: true,
    isLiked: false,
    likesCount: finalLikesCount,
    interactionEventId,
  };
}
