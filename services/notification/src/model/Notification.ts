import mongoose, { Document, Schema } from "mongoose";

export const NOTIFICATION_TYPES = ["BLOG_LIKED", "BLOG_PUBLISHED", "SYSTEM"] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface INotification extends Document {
  recipientId: string;
  actorId: string;
  notificationType: NotificationType;
  message: string;
  relatedBlogId?: string | null;
  isRead: boolean;
  eventId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const notificationSchema = new Schema<INotification>(
  {
    recipientId: {
      type: String,
      required: [true, "recipientId is required"],
      trim: true,
      index: true,
    },
    actorId: {
      type: String,
      required: [true, "actorId is required"],
      trim: true,
      index: true,
    },
    notificationType: {
      type: String,
      enum: {
        values: NOTIFICATION_TYPES,
        message: "Invalid notificationType: {VALUE}. Must be one of: " + NOTIFICATION_TYPES.join(", "),
      },
      required: [true, "notificationType is required"],
      index: true,
    },
    message: {
      type: String,
      required: [true, "message is required"],
      trim: true,
    },
    relatedBlogId: {
      type: String,
      default: null,
      trim: true,
    },
    isRead: {
      type: Boolean,
      default: false,
      index: true,
    },
    eventId: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

// Compound indexes for timeline retrieval and unread filtering
notificationSchema.index({ recipientId: 1, createdAt: -1 });
notificationSchema.index({ recipientId: 1, isRead: 1, createdAt: -1 });

export const Notification = mongoose.model<INotification>(
  "Notification",
  notificationSchema
);
