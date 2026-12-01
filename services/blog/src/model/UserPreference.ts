import mongoose, { Document, Schema } from "mongoose";

export interface IUserPreference extends Document {
  userId: string;
  interestVector: number[]; // 384-dimensional normalized vector
  interactedBlogIds: string[]; // List of consumed blog IDs for exclusion
  processedEventIds: string[]; // Set of recently processed event IDs for idempotency
  version: number; // Monotonically increasing version counter for optimistic concurrency
  lastEventTimestamp: Date; // Timestamp of latest processed interaction event
  likeCount: number;
  readCount: number;
  lastUpdated: Date;
  createdAt: Date;
  updatedAt: Date;
}

const userPreferenceSchema = new Schema<IUserPreference>(
  {
    userId: {
      type: String,
      required: true,
      unique: true,
    },
    interestVector: {
      type: [Number],
      default: [],
    },
    interactedBlogIds: {
      type: [String],
      default: [],
    },
    processedEventIds: {
      type: [String],
      default: [],
    },
    version: {
      type: Number,
      default: 0,
    },
    lastEventTimestamp: {
      type: Date,
      default: () => new Date(0),
    },
    likeCount: {
      type: Number,
      default: 0,
    },
    readCount: {
      type: Number,
      default: 0,
    },
    lastUpdated: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  }
);

export const UserPreference = mongoose.model<IUserPreference>(
  "UserPreference",
  userPreferenceSchema
);
