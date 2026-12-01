import mongoose, { Document, Schema } from "mongoose";
import { InteractionType } from "./UserInteraction";

export type InteractionOutboxStatus = "PENDING" | "PROCESSING" | "PUBLISHED" | "FAILED";

export interface IInteractionOutboxPayload {
  eventId: string;
  userId: string;
  blogId: string;
  interactionType: InteractionType;
  timestamp: string;
  metadata?: {
    dwellTimeMs?: number;
    scrollDepth?: number;
    [key: string]: any;
  };
}

export interface IInteractionOutbox extends Document {
  eventId: string;
  userId: string;
  interactionId: string;
  eventType: InteractionType;
  routingKey: string;
  payload: IInteractionOutboxPayload;
  status: InteractionOutboxStatus;
  retryCount: number;
  nextAttemptAt: Date;
  lockedAt?: Date | null;
  lastError?: string;
  publishedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const interactionOutboxSchema = new Schema<IInteractionOutbox>(
  {
    eventId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    userId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    interactionId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    eventType: {
      type: String,
      enum: ["READ", "LIKE", "UNLIKE"],
      required: true,
    },
    routingKey: {
      type: String,
      required: true,
      trim: true,
    },
    payload: {
      eventId: { type: String, required: true },
      userId: { type: String, required: true },
      blogId: { type: String, required: true },
      interactionType: { type: String, enum: ["READ", "LIKE", "UNLIKE"], required: true },
      timestamp: { type: String, required: true },
      metadata: { type: Schema.Types.Mixed, default: {} },
    },
    status: {
      type: String,
      enum: ["PENDING", "PROCESSING", "PUBLISHED", "FAILED"],
      default: "PENDING",
      index: true,
    },
    retryCount: {
      type: Number,
      default: 0,
    },
    nextAttemptAt: {
      type: Date,
      default: Date.now,
    },
    lockedAt: {
      type: Date,
      default: null,
    },
    lastError: {
      type: String,
      default: "",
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

// Indexes for outbox relay polling, stale lock recovery, and user diagnostics
interactionOutboxSchema.index({ status: 1, nextAttemptAt: 1 });
interactionOutboxSchema.index({ status: 1, lockedAt: 1 });
interactionOutboxSchema.index({ userId: 1, createdAt: -1 });

export const InteractionOutbox = mongoose.model<IInteractionOutbox>(
  "InteractionOutbox",
  interactionOutboxSchema
);
