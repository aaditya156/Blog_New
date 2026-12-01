import mongoose, { Document, Schema } from "mongoose";

export type OutboxStatus = "PENDING" | "PUBLISHED" | "FAILED";
export type NotificationEventType = "BLOG_LIKED" | "BLOG_PUBLISHED" | "SYSTEM";

export interface INotificationOutboxPayload {
  eventId: string;
  eventType: NotificationEventType;
  actorId: string;
  actorName?: string;
  recipientId: string;
  blogId: string;
  blogTitle?: string;
  timestamp: string;
}

export interface INotificationOutbox extends Document {
  eventId: string;
  eventType: NotificationEventType;
  routingKey: string;
  payload: INotificationOutboxPayload;
  status: OutboxStatus;
  attempts: number;
  lastError?: string;
  nextRetryAt: Date;
  publishedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const notificationOutboxSchema = new Schema<INotificationOutbox>(
  {
    eventId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    eventType: {
      type: String,
      enum: ["BLOG_LIKED", "BLOG_PUBLISHED", "SYSTEM"],
      required: true,
    },
    routingKey: {
      type: String,
      required: true,
      trim: true,
    },
    payload: {
      eventId: { type: String, required: true },
      eventType: { type: String, required: true },
      actorId: { type: String, required: true },
      actorName: { type: String },
      recipientId: { type: String, required: true },
      blogId: { type: String, required: true },
      blogTitle: { type: String },
      timestamp: { type: String, required: true },
    },
    status: {
      type: String,
      enum: ["PENDING", "PUBLISHED", "FAILED"],
      default: "PENDING",
      index: true,
    },
    attempts: {
      type: Number,
      default: 0,
    },
    lastError: {
      type: String,
      default: "",
    },
    nextRetryAt: {
      type: Date,
      default: Date.now,
    },
    publishedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Compound index for background outbox relay queries
notificationOutboxSchema.index({ status: 1, nextRetryAt: 1 });

export const NotificationOutbox = mongoose.model<INotificationOutbox>(
  "NotificationOutbox",
  notificationOutboxSchema
);
