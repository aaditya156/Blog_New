import express, { Request, Response, NextFunction } from "express";
import dotenv from "dotenv";
import cors from "cors";
import mongoose from "mongoose";
import { connectDB } from "./utils/db";
import { startRabbitMQConsumer } from "./utils/consumer";
import { startInteractionConsumer } from "./utils/interactionConsumer";
import { startNotificationOutboxRelay, stopNotificationOutboxRelay } from "./utils/notificationPublisher";
import { startInteractionOutboxRelay, stopInteractionOutboxRelay } from "./utils/interactionOutbox";
import { getRedisClient, isRedisHealthy, closeRedisClient } from "./utils/redis";
import { validateStartupEnv } from "./utils/env";
import blogRoutes from "./routes/blogRoutes";

dotenv.config();
validateStartupEnv("Blog Service");

const app = express();
const PORT = process.env.PORT || 4003;

// Initialize Database connection, Redis Client, and RabbitMQ Consumers
connectDB();
getRedisClient();
startRabbitMQConsumer();
startInteractionConsumer();
startNotificationOutboxRelay();
startInteractionOutboxRelay();

// Middlewares
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(
  cors({
    origin: process.env.CLIENT_URL || "http://localhost:3000",
    credentials: true,
  })
);

// Health check route with Redis status
app.get("/health", async (req: Request, res: Response) => {
  const redisHealthy = await isRedisHealthy();
  res.status(200).json({
    status: "healthy",
    service: "blog-service",
    redis: redisHealthy ? "connected" : "disconnected",
  });
});

// API Routes
app.use("/api/v1/blog", blogRoutes);

// Global Error Handler
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error("[Blog Service Error]:", err);
  const status = err.statusCode || 500;
  const message = err.message || "Internal Server Error";
  res.status(status).json({
    success: false,
    message,
  });
});

const server = app.listen(PORT, () => {
  console.log(`📖 [Blog Service] running on http://localhost:${PORT}`);
});

const gracefulShutdown = async (signal: string) => {
  console.log(`[Blog Service] Received ${signal}. Shutting down cleanly...`);
  stopNotificationOutboxRelay();
  stopInteractionOutboxRelay();
  server.close(async () => {
    try {
      await closeRedisClient();
      await mongoose.disconnect().catch(() => {});
      process.exit(0);
    } catch {
      process.exit(1);
    }
  });
  setTimeout(() => process.exit(1), 10000);
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
