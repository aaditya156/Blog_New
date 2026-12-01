import express, { Request, Response, NextFunction } from "express";
import dotenv from "dotenv";
import cors from "cors";
import mongoose from "mongoose";
import { connectDB, disconnectDB } from "./utils/db";
import { closeRabbitConnection, startNotificationConsumer } from "./utils/rabbitmq";
import { wsManager } from "./utils/websocket";
import { validateStartupEnv } from "./utils/env";
import notificationRoutes from "./routes/notificationRoutes";

dotenv.config();
validateStartupEnv("Notification Service");

const app = express();
const PORT = process.env.PORT || 4004;

// Initialize Database Connection & RabbitMQ Notification Consumer
connectDB();
startNotificationConsumer();

// Middlewares
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(
  cors({
    origin: process.env.CLIENT_URL || "http://localhost:3000",
    credentials: true,
  })
);

// Health Check Route
app.get("/health", (req: Request, res: Response) => {
  const isDbConnected = mongoose.connection.readyState === 1;
  res.status(200).json({
    status: "healthy",
    service: "notification-service",
    database: isDbConnected ? "connected" : "disconnected",
    websocket: wsManager.getStats(),
    timestamp: new Date().toISOString(),
  });
});

// API Routes
app.use("/api/v1/notifications", notificationRoutes);

// Global Error Handler
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error("[Notification Service Error]:", err);
  const status = err.statusCode || 500;
  const message = err.message || "Internal Server Error";
  res.status(status).json({
    success: false,
    message,
  });
});

const server = app.listen(PORT, () => {
  console.log(`🔔 [Notification Service] running on http://localhost:${PORT}`);
});

wsManager.attachToServer(server, { path: "/ws" });

// Graceful Shutdown Handlers
const gracefulShutdown = async (signal: string) => {
  console.log(`[Notification Service] Received ${signal}. Initiating graceful shutdown...`);

  await wsManager.close().catch((err) => {
    console.error("[Notification Service] Error closing WebSocket server:", err);
  });

  server.close(async () => {
    console.log("[Notification Service] HTTP server closed.");
    try {
      await disconnectDB();
      await closeRabbitConnection();
      console.log("[Notification Service] All connections closed cleanly. Exiting.");
      process.exit(0);
    } catch (err) {
      console.error("[Notification Service] Error during graceful shutdown:", err);
      process.exit(1);
    }
  });

  // Force shutdown if cleanup takes longer than 10 seconds
  setTimeout(() => {
    console.error("[Notification Service] Forcefully terminating after timeout.");
    process.exit(1);
  }, 10000);
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

export { app, server };
