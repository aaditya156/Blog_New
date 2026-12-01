import mongoose from "mongoose";

export const connectDB = async (): Promise<void> => {
  try {
    const mongoUri =
      process.env.MONGO_URI || "mongodb://127.0.0.1:27017/blog_notification_db";
    const conn = await mongoose.connect(mongoUri);
    console.log(`[Notification Service] MongoDB Connected: ${conn.connection.host}`);
  } catch (error) {
    console.error("[Notification Service] MongoDB connection error:", error);
    process.exit(1);
  }
};

export const disconnectDB = async (): Promise<void> => {
  try {
    await mongoose.disconnect();
    console.log("[Notification Service] MongoDB disconnected cleanly.");
  } catch (error) {
    console.error("[Notification Service] Error disconnecting MongoDB:", error);
  }
};
