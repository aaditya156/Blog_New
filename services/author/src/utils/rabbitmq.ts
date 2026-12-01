import amqp from "amqplib";

/**
 * ============================================================================
 * AUTHOR-TO-BLOG EVENT PUBLISHER
 *
 * Delivery Guarantees:
 * - Transport Layer: AT-LEAST-ONCE DELIVERY
 *   Uses RabbitMQ ConfirmChannel with persistent messages (deliveryMode: 2).
 *   publishBlogEvent() waits for broker publisher confirmation (ACK) before
 *   returning true; returns false on NACK, timeout, or connection loss.
 * - Retains existing exchange ('blog_exchange') and routing key ('blog.event').
 * ============================================================================
 */

type ConnectionModel = Awaited<ReturnType<typeof amqp.connect>>;

let connection: ConnectionModel | null = null;
let confirmChannel: amqp.ConfirmChannel | null = null;
let connectingPromise: Promise<amqp.ConfirmChannel | null> | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let isShuttingDown = false;

export const EXCHANGE_NAME = "blog_exchange";
export const ROUTING_KEY = "blog.event";
export const DEFAULT_CONFIRM_TIMEOUT_MS = 5000;

export interface BlogEventMessage {
  eventId?: string;
  eventType: "BLOG_CREATED" | "BLOG_UPDATED" | "BLOG_DELETED";
  data: any;
  timestamp: string;
}

/**
 * Publishes a buffer to a ConfirmChannel and waits for broker confirmation.
 */
export function publishWithConfirmation(
  targetChannel: amqp.ConfirmChannel,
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
          reject(new Error(`Author publisher confirmation timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
    }

    try {
      targetChannel.publish(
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
            return reject(
              err instanceof Error ? err : new Error(String(err) || "Broker NACK received")
            );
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

function scheduleReconnect(): void {
  if (isShuttingDown || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectRabbitMQ();
  }, 5000);
}

export const connectRabbitMQ = async (): Promise<amqp.ConfirmChannel | null> => {
  if (isShuttingDown) return null;
  if (confirmChannel) return confirmChannel;
  if (connectingPromise) return connectingPromise;

  const rabbitUrl = process.env.RABBITMQ_URL || "amqp://127.0.0.1:5672";

  connectingPromise = (async () => {
    try {
      connection = await amqp.connect(rabbitUrl);
      const ch = await connection.createConfirmChannel();

      await ch.assertExchange(EXCHANGE_NAME, "topic", { durable: true });
      console.log("[Author Service] Connected to RabbitMQ ConfirmChannel Publisher Exchange");

      connection.on("error", (err: Error) => {
        console.error("[Author Service] RabbitMQ Connection error:", err);
        confirmChannel = null;
        connection = null;
      });

      connection.on("close", () => {
        console.warn("[Author Service] RabbitMQ Connection closed.");
        confirmChannel = null;
        connection = null;
        scheduleReconnect();
      });

      ch.on("error", (err: Error) => {
        console.error("[Author Service] ConfirmChannel error:", err);
        confirmChannel = null;
      });

      ch.on("close", () => {
        console.warn("[Author Service] ConfirmChannel closed.");
        confirmChannel = null;
      });

      confirmChannel = ch;
      return ch;
    } catch (error) {
      console.error("[Author Service] RabbitMQ Connection failed:", error);
      confirmChannel = null;
      connection = null;
      scheduleReconnect();
      return null;
    } finally {
      connectingPromise = null;
    }
  })();

  return connectingPromise;
};

export const publishBlogEvent = async (
  event: BlogEventMessage,
  options?: { channelOverride?: amqp.ConfirmChannel | null; timeoutMs?: number }
): Promise<boolean> => {
  try {
    const ch =
      options && "channelOverride" in options
        ? options.channelOverride
        : await connectRabbitMQ();

    if (!ch) {
      console.error("[Author Service] RabbitMQ ConfirmChannel unavailable, cannot publish event.");
      return false;
    }

    const blogId = (event.data?._id || event.data?.id || "unknown").toString();
    const eventId = event.eventId || `${event.eventType}_${blogId}_${Date.now()}`;
    const enrichedEvent: BlogEventMessage = { ...event, eventId };
    const payload = Buffer.from(JSON.stringify(enrichedEvent));

    await publishWithConfirmation(
      ch,
      EXCHANGE_NAME,
      ROUTING_KEY,
      payload,
      {
        persistent: true,
        deliveryMode: 2,
        messageId: eventId,
        type: event.eventType,
        timestamp: new Date(event.timestamp).getTime() || Date.now(),
      },
      options?.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
    );

    console.log(
      `[Author Service] Confirmed event [${event.eventType}] for blog ID: ${blogId}`
    );
    return true;
  } catch (error) {
    console.error("[Author Service] Error publishing RabbitMQ event with confirmation:", error);
    return false;
  }
};

export async function closeAuthorRabbitMQ(): Promise<void> {
  isShuttingDown = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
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
