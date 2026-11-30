import amqp from "amqplib";

type ChannelModel = Awaited<ReturnType<typeof amqp.connect>>;

let connection: ChannelModel | null = null;
let channel: amqp.Channel | null = null;

const EXCHANGE_NAME = "blog_exchange";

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

export const getRabbitChannel = async (): Promise<amqp.Channel | null> => {
  if (channel) return channel;

  const rabbitUrl = process.env.RABBITMQ_URL || "amqp://guest:guest@127.0.0.1:5672";

  try {
    connection = await amqp.connect(rabbitUrl);
    channel = await connection.createChannel();

    await channel.assertExchange(EXCHANGE_NAME, "topic", { durable: true });

    connection.on("error", (err) => {
      console.error("[Blog Interaction Publisher] RabbitMQ connection error:", err);
      channel = null;
      connection = null;
    });

    connection.on("close", () => {
      console.warn("[Blog Interaction Publisher] RabbitMQ closed. Reconnecting in 5s...");
      channel = null;
      connection = null;
      setTimeout(getRabbitChannel, 5000);
    });

    return channel;
  } catch (err) {
    console.error("[Blog Interaction Publisher] Failed to connect to RabbitMQ:", err);
    return null;
  }
};

/**
 * Publishes an interaction event to RabbitMQ using dedicated interaction namespace routing keys.
 */
export async function publishInteractionEvent(event: InteractionEventMessage): Promise<boolean> {
  try {
    if (!event.userId || !event.blogId || !event.interactionType) {
      console.warn("[Blog Interaction Publisher] Invalid event payload dropped:", event);
      return false;
    }

    const ch = await getRabbitChannel();
    if (!ch) {
      console.error("[Blog Interaction Publisher] Channel unavailable, cannot publish event.");
      return false;
    }

    const routingKey = `interaction.${event.interactionType.toLowerCase()}`;
    const payload = Buffer.from(JSON.stringify(event));

    const published = ch.publish(EXCHANGE_NAME, routingKey, payload, {
      persistent: true,
      messageId: event.eventId,
      timestamp: new Date(event.timestamp).getTime(),
    });

    return published;
  } catch (error) {
    console.error("[Blog Interaction Publisher] Error publishing interaction event:", error);
    return false;
  }
}
