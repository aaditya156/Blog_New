import mongoose, { Document, Schema } from "mongoose";

export type InteractionType = "READ" | "LIKE" | "UNLIKE";

export interface IUserInteraction extends Document {
  userId: string;
  blogId: string;
  interactionType: InteractionType;
  timestamp: Date;
  metadata?: {
    dwellTimeMs?: number;
    scrollDepth?: number;
  };
  createdAt: Date;
  updatedAt: Date;
}

const userInteractionSchema = new Schema<IUserInteraction>(
  {
    userId: {
      type: String,
      required: [true, "userId is required"],
      index: true,
    },
    blogId: {
      type: String,
      required: [true, "blogId is required"],
      index: true,
    },
    interactionType: {
      type: String,
      enum: ["READ", "LIKE", "UNLIKE"],
      required: [true, "interactionType is required"],
      index: true,
    },
    timestamp: {
      type: Date,
      default: Date.now,
      index: true,
    },
    metadata: {
      dwellTimeMs: { type: Number, default: 0 },
      scrollDepth: { type: Number, default: 0 },
    },
  },
  {
    timestamps: true,
  }
);

// Compound indexes for user timeline queries and duplicate checking
userInteractionSchema.index({ userId: 1, timestamp: -1 });
userInteractionSchema.index({ userId: 1, blogId: 1, interactionType: 1 });
userInteractionSchema.index({ userId: 1, blogId: 1, timestamp: -1 });

export const UserInteraction = mongoose.model<IUserInteraction>(
  "UserInteraction",
  userInteractionSchema
);
