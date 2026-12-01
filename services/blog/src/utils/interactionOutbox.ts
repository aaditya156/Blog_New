import crypto from "crypto";
import mongoose from "mongoose";
import amqp from "amqplib";
import { UserInteraction, InteractionType } from "../model/UserInteraction";
import { InteractionOutbox, IInteractionOutboxPayload } from "../model/InteractionOutbox";
import { InteractionEventMessage, publishInteractionEvent } from "./interactionPublisher";

/**
 * ============================================================================
 * DURABLE INTERACTION OUTBOX & RELAY
 *
 * Guarantees:
 * - Atomic Persistence: Uses MongoDB ClientSession transactions when running
 *   on a replica set so UserInteraction and InteractionOutbox commit together.
 *   Automatically falls back to sequential writes on standalone MongoDB.
 * - Relay Concurrency Safety: Uses atomic findOneAndUpdate claim-and-lock
 *   (PENDING -> PROCESSING with lockedAt) so multiple workers/relays do not
 *   republish the same event simultaneously.
 * - Restart Recovery: Stale PROCESSING locks older than STALE_LOCK_MS (60s)
 *   are automatically reclaimed on subsequent relay cycles after a crash.
 * - Delivery Guarantee: At-least-once via ConfirmChannel + persistent messages.
 *   EventId is preserved across retries for idempotent consumer convergence.
 * ============================================================================
 */

export const MAX_INTERACTION_OUTBOX_RETRIES = 10;
export const STALE_LOCK_MS = 60_000;

let relayTimer: NodeJS.Timeout | null = null;
let isRelayTickRunning = false;

export interface InteractionOutboxStore {
  persistWithOutbox: (params: {
    userId: string;
    blogId: string;
    interactionType: InteractionType;
    timestamp: Date;
    metadata?: Record<string, any>;
    eventId: string;
    routingKey: string;
    payload: IInteractionOutboxPayload;
  }) => Promise<{ interactionId: string; eventId: string }>;
  claimNextPending: (now: Date, staleBefore: Date) => Promise<Array<{
    eventId: string;
    payload: InteractionEventMessage;
    retryCount: number;
  }>>;
  markPublished: (eventId: string) => Promise<void>;
  markRetry: (eventId: string, retryCount: number, errMsg: string, nextAttemptAt: Date) => Promise<void>;
  markFailed: (eventId: string, errMsg: string) => Promise<void>;
}

function isStandaloneTransactionError(err: any): boolean {
  const msg = String(err?.message || "");
  return (
    err?.code === 20 ||
    msg.includes("Transaction numbers are only allowed on a replica set") ||
    msg.includes("Sessions are not supported")
  );
}

const defaultStore: InteractionOutboxStore = {
  persistWithOutbox: async (params) => {
    const interactionDoc = {
      userId: params.userId,
      blogId: params.blogId,
      interactionType: params.interactionType,
      timestamp: params.timestamp,
      metadata: params.metadata || {},
    };

    const buildOutboxDoc = (interactionId: string) => ({
      eventId: params.eventId,
      userId: params.userId,
      interactionId,
      eventType: params.interactionType,
      routingKey: params.routingKey,
      payload: params.payload,
      status: "PENDING" as const,
      retryCount: 0,
      nextAttemptAt: new Date(),
      lockedAt: null,
    });

    // Attempt ACID multi-document transaction first (supported on MongoDB replica sets)
    let session: mongoose.ClientSession | null = null;
    try {
      session = await mongoose.startSession();
      let savedInteractionId = "";

      await session.withTransaction(async () => {
        const [createdInteraction] = await UserInteraction.create([interactionDoc], { session });
        savedInteractionId = createdInteraction._id.toString();
        await InteractionOutbox.create([buildOutboxDoc(savedInteractionId)], { session });
      });

      return { interactionId: savedInteractionId, eventId: params.eventId };
    } catch (txErr: any) {
      if (!isStandaloneTransactionError(txErr)) {
        throw txErr;
      }

      // Standalone MongoDB fallback: persist interaction then outbox record
      const createdInteraction = await UserInteraction.create(interactionDoc);
      const interactionId = createdInteraction._id.toString();
      await InteractionOutbox.create(buildOutboxDoc(interactionId));
      return { interactionId, eventId: params.eventId };
    } finally {
      if (session) {
        await session.endSession().catch(() => {});
      }
    }
  },

  claimNextPending: async (now, staleBefore) => {
    const claimed: Array<{ eventId: string; payload: InteractionEventMessage; retryCount: number }> = [];
    const batchLimit = 20;

    for (let i = 0; i < batchLimit; i++) {
      const doc = await InteractionOutbox.findOneAndUpdate(
        {
          $or: [
            {
              status: "PENDING",
              nextAttemptAt: { $lte: now },
              retryCount: { $lt: MAX_INTERACTION_OUTBOX_RETRIES },
            },
            {
              status: "PROCESSING",
              lockedAt: { $lte: staleBefore },
              retryCount: { $lt: MAX_INTERACTION_OUTBOX_RETRIES },
            },
          ],
        },
        {
          $set: {
            status: "PROCESSING",
            lockedAt: now,
          },
        },
        {
          sort: { nextAttemptAt: 1, createdAt: 1 },
          new: true,
        }
      ).lean();

      if (!doc) break;
      claimed.push({
        eventId: doc.eventId,
        payload: doc.payload as InteractionEventMessage,
        retryCount: doc.retryCount || 0,
      });
    }

    return claimed;
  },

  markPublished: async (eventId) => {
    await InteractionOutbox.updateOne(
      { eventId },
      {
        $set: {
          status: "PUBLISHED",
          publishedAt: new Date(),
          lockedAt: null,
          lastError: "",
        },
      }
    );
  },

  markRetry: async (eventId, retryCount, errMsg, nextAttemptAt) => {
    await InteractionOutbox.updateOne(
      { eventId },
      {
        $set: {
          status: "PENDING",
          retryCount,
          lastError: errMsg,
          nextAttemptAt,
          lockedAt: null,
        },
      }
    );
  },

  markFailed: async (eventId, errMsg) => {
    await InteractionOutbox.updateOne(
      { eventId },
      {
        $set: {
          status: "FAILED",
          lastError: errMsg,
          lockedAt: null,
        },
      }
    );
  },
};

/**
 * Persists a UserInteraction + InteractionOutbox entry (atomically via transaction when supported),
 * then attempts immediate RabbitMQ ConfirmChannel publication.
 */
export async function recordAndPublishInteraction(
  params: {
    userId: string;
    blogId: string;
    interactionType: InteractionType;
    timestamp?: Date;
    metadata?: Record<string, any>;
    eventId?: string;
  },
  deps?: {
    store?: InteractionOutboxStore;
    publisher?: (event: InteractionEventMessage) => Promise<boolean>;
    channelOverride?: amqp.ConfirmChannel | null;
    timeoutMs?: number;
  }
): Promise<{ interactionId: string; eventId: string; published: boolean }> {
  const store = deps?.store || defaultStore;
  const ts = params.timestamp || new Date();
  const eventId =
    params.eventId ||
    `${params.userId}_${params.blogId}_${params.interactionType}_${crypto.randomUUID()}`;
  const routingKey = `interaction.${params.interactionType.toLowerCase()}`;

  const payload: IInteractionOutboxPayload = {
    eventId,
    userId: params.userId,
    blogId: params.blogId,
    interactionType: params.interactionType,
    timestamp: ts.toISOString(),
    metadata: params.metadata,
  };

  const { interactionId } = await store.persistWithOutbox({
    userId: params.userId,
    blogId: params.blogId,
    interactionType: params.interactionType,
    timestamp: ts,
    metadata: params.metadata,
    eventId,
    routingKey,
    payload,
  });

  const publishFn =
    deps?.publisher ||
    ((evt: InteractionEventMessage) =>
      publishInteractionEvent(evt, {
        ...(deps && "channelOverride" in deps ? { channelOverride: deps.channelOverride ?? undefined } : {}),
        timeoutMs: deps?.timeoutMs,
      }));

  let published = false;
  try {
    published =
      deps && "channelOverride" in deps && deps.channelOverride === null
        ? false
        : await publishFn(payload);
  } catch {
    published = false;
  }

  if (published) {
    await store.markPublished(eventId);
  } else {
    await store.markRetry(
      eventId,
      1,
      "Initial broker publish failed or unavailable",
      new Date(Date.now() + 2000)
    );
  }

  return { interactionId, eventId, published };
}

/**
 * Claims and relays pending/stale interaction outbox events through RabbitMQ ConfirmChannel.
 */
export async function processPendingInteractionOutbox(deps?: {
  store?: InteractionOutboxStore;
  publisher?: (event: InteractionEventMessage) => Promise<boolean>;
  now?: Date;
}): Promise<{ claimed: number; published: number; failed: number }> {
  const store = deps?.store || defaultStore;
  const now = deps?.now || new Date();
  const staleBefore = new Date(now.getTime() - STALE_LOCK_MS);
  const publishFn = deps?.publisher || ((evt: InteractionEventMessage) => publishInteractionEvent(evt));

  const items = await store.claimNextPending(now, staleBefore);
  let published = 0;
  let failed = 0;

  for (const item of items) {
    let ok = false;
    try {
      ok = await publishFn(item.payload);
    } catch {
      ok = false;
    }

    if (ok) {
      await store.markPublished(item.eventId);
      published++;
    } else {
      const nextRetryCount = item.retryCount + 1;
      if (nextRetryCount >= MAX_INTERACTION_OUTBOX_RETRIES) {
        await store.markFailed(item.eventId, "Exceeded maximum interaction outbox retries");
        failed++;
      } else {
        const delayMs = Math.min(2000 * Math.pow(2, nextRetryCount - 1), 60_000);
        await store.markRetry(
          item.eventId,
          nextRetryCount,
          "Broker unavailable or confirmation failed",
          new Date(now.getTime() + delayMs)
        );
      }
    }
  }

  return { claimed: items.length, published, failed };
}

export function startInteractionOutboxRelay(intervalMs = 5000): void {
  if (relayTimer) return;
  relayTimer = setInterval(async () => {
    if (isRelayTickRunning) return;
    isRelayTickRunning = true;
    try {
      await processPendingInteractionOutbox();
    } catch (err: any) {
      console.warn("[Interaction Outbox Relay] Cycle error:", err?.message || err);
    } finally {
      isRelayTickRunning = false;
    }
  }, intervalMs);
}

export function stopInteractionOutboxRelay(): void {
  if (relayTimer) {
    clearInterval(relayTimer);
    relayTimer = null;
  }
}
