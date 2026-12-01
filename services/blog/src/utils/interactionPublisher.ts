import amqp from "amqplib";

/**
 * ============================================================================
 * MESSAGE DELIVERY GUARANTEES:
 * 
 * Transport Layer: AT-LEAST-ONCE DELIVERY
 * - Publisher Confirms: Uses RabbitMQ ConfirmChannel. Messages are written with
 *   deliveryMode: 2 (persistent) and publishInteractionEvent() waits for the
 *   broker to acknowledge disk sync/routing before returning true.
 * - Connection Resilience: Channels and connections are monitored for 'error'
 *   and 'close' events. In-flight requests safely fail with false or error,
 *   and channels are lazily recreated on subsequent requests.
 * - Notice: Network partitions or connection resets during ACK transmission can
 *   cause the producer or broker to retry, leading to duplicate deliveries.
 *   This is NOT exactly-once at the transport layer; end-to-end deduplication
 *   is handled idempotently by the consumer.
 * ============================================================================
 */

type ConnectionModel = Awaited<ReturnType<typeof amqp.connect>>;

let connection: ConnectionModel | null = null;
let confirmChannel: amqp.ConfirmChannel | null = null;
let connectingPromise: Promise<amqp.ConfirmChannel | null> | null = null;

export const EXCHANGE_NAME = "blog_exchange";
export const DEFAULT_CONFIRM_TIMEOUT_MS = 5000;

export interface InteractionEventMessage {
  eventId: string;
  userId: string;
  blogId: string;
  interactionType: "READ" | "LIKE" | "UNLIKE";
  timestamp: string;
  metadata?: {
    dwellTimeMs?: number;
    scrollDepth?: number;
    [key: string]: any;
  };
}

/**
 * Publishes a message to a ConfirmChannel and waits for broker confirmation.
 * Returns a Promise that resolves on broker ACK and rejects on NACK, timeout, or channel failure.
 */
export function publishWithConfirmation(
  channel: amqp.ConfirmChannel,
  exchange: string,
  routingKey: string,
  content: Buffer,
  options: amqp.Options.Publish = {},
  timeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Publisher confirmation timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
    }

    try {
      channel.publish(
        exchange,
        routingKey,
        content,
        {
          persistent: true,
          deliveryMode: 2,
          ...options,
        },
        (err: any) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (err) {
            return reject(err instanceof Error ? err : new Error(String(err) || "Broker nack received"));
          }
          resolve();
        }
      );
    } catch (publishErr) {
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        reject(publishErr);
      }
    }
  });
}

/**
 * Lazily initializes and returns a shared ConfirmChannel.
 * Prevents concurrent redundant channel creation.
 */
export const getRabbitConfirmChannel = async (): Promise<amqp.ConfirmChannel | null> => {
  if (confirmChannel) {
    return confirmChannel;
  }

  if (connectingPromise) {
    return connectingPromise;
  }

  const rabbitUrl = process.env.RABBITMQ_URL || "amqp://guest:guest@127.0.0.1:5672";

  connectingPromise = (async () => {
    try {
      connection = await amqp.connect(rabbitUrl);
      const ch = await connection.createConfirmChannel();

      await ch.assertExchange(EXCHANGE_NAME, "topic", { durable: true });

      connection.on("error", (err) => {
        console.error("[Blog Interaction Publisher] RabbitMQ connection error:", err);
        confirmChannel = null;
        connection = null;
      });

      connection.on("close", () => {
        console.warn("[Blog Interaction Publisher] RabbitMQ connection closed.");
        confirmChannel = null;
        connection = null;
      });

      ch.on("error", (err) => {
        console.error("[Blog Interaction Publisher] Confirm channel error:", err);
        confirmChannel = null;
      });

      ch.on("close", () => {
        console.warn("[Blog Interaction Publisher] Confirm channel closed.");
        confirmChannel = null;
      });

      confirmChannel = ch;
      return ch;
    } catch (err) {
      console.error("[Blog Interaction Publisher] Failed to initialize RabbitMQ confirm channel:", err);
      confirmChannel = null;
      connection = null;
      return null;
    } finally {
      connectingPromise = null;
    }
  })();

  return connectingPromise;
};

// Backwards-compatible alias for existing callers
export const getRabbitChannel = getRabbitConfirmChannel;

/**
 * Helper to close and reset publisher connection/channel (used during test teardown).
 */
export async function resetRabbitConfirmChannel(): Promise<void> {
  try {
    if (confirmChannel) {
      await confirmChannel.close().catch(() => {});
    }
    if (connection) {
      await connection.close().catch(() => {});
    }
  } finally {
    confirmChannel = null;
    connection = null;
    connectingPromise = null;
  }
}

/**
 * Publishes an interaction event to RabbitMQ using dedicated interaction namespace routing keys
 * and confirms safe delivery to broker before returning true.
 */
export async function publishInteractionEvent(
  event: InteractionEventMessage,
  options?: { channelOverride?: amqp.ConfirmChannel; timeoutMs?: number }
): Promise<boolean> {
  try {
    if (!event.userId || !event.blogId || !event.interactionType) {
      console.warn("[Blog Interaction Publisher] Invalid event payload dropped:", event);
      return false;
    }

    const ch = options?.channelOverride || (await getRabbitConfirmChannel());
    if (!ch) {
      console.error("[Blog Interaction Publisher] Channel unavailable, cannot publish event.");
      return false;
    }

    const routingKey = `interaction.${event.interactionType.toLowerCase()}`;
    const payload = Buffer.from(JSON.stringify(event));

    await publishWithConfirmation(
      ch,
      EXCHANGE_NAME,
      routingKey,
      payload,
      {
        persistent: true,
        deliveryMode: 2,
        messageId: event.eventId,
        timestamp: new Date(event.timestamp).getTime(),
      },
      options?.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
    );

    return true;
  } catch (error) {
    console.error("[Blog Interaction Publisher] Error publishing interaction event with confirmation:", error);
    return false;
  }
}
