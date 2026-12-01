import http, { IncomingMessage } from "http";
import { Duplex } from "stream";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { WebSocketServer, WebSocket } from "ws";
import { Notification } from "../model/Notification";

export interface TrackedWebSocket extends WebSocket {
  userId?: string;
  isAlive?: boolean;
  authTimer?: NodeJS.Timeout | null;
}

const DEFAULT_AUTH_TIMEOUT_MS = 5000;

export interface UnreadSyncResult {
  unreadCount: number;
  notifications: any[];
}

export type UnreadNotificationFetcher = (userId: string) => Promise<UnreadSyncResult>;

export interface WebSocketAuthResult {
  valid: boolean;
  userId?: string;
  expired?: boolean;
  reason?: string;
}

const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_MAX_CONNECTIONS_PER_USER = 10;
const DEFAULT_MAX_TOTAL_CONNECTIONS = 5000;
const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024; // 16 KB client control messages limit

/**
 * Verifies a JWT token using the exact same secret and claims contract as REST middleware.
 */
export function verifyWebSocketToken(token: string | null | undefined): WebSocketAuthResult {
  if (!token || typeof token !== "string" || token.trim().length === 0) {
    return { valid: false, reason: "Missing authentication token" };
  }

  const jwtSecret = process.env.JWT_SECRET || "your_jwt_super_secret_key_123";

  try {
    const decoded = jwt.verify(token.trim(), jwtSecret) as {
      id?: string;
      _id?: string;
    };

    const userId = decoded?.id || decoded?._id;
    if (!userId || typeof userId !== "string" || userId.trim().length === 0) {
      return { valid: false, reason: "Invalid token claims: missing user ID" };
    }

    return { valid: true, userId: userId.trim() };
  } catch (err: any) {
    if (err?.name === "TokenExpiredError") {
      return { valid: false, expired: true, reason: "Token expired" };
    }
    return { valid: false, reason: "Invalid authentication token" };
  }
}

/**
 * Extracts JWT from either '?token=...' query parameter or 'Authorization: Bearer ...' header.
 */
export function extractTokenFromUpgradeRequest(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }

  if (req.url) {
    try {
      const parsedUrl = new URL(req.url, "http://localhost");
      const queryToken = parsedUrl.searchParams.get("token");
      if (queryToken && queryToken.trim().length > 0) {
        return queryToken.trim();
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Default unread notification fetcher backed by MongoDB when connected.
 */
export const defaultUnreadFetcher: UnreadNotificationFetcher = async (userId: string) => {
  if (mongoose.connection.readyState !== 1) {
    return { unreadCount: 0, notifications: [] };
  }

  const filter = { recipientId: userId, isRead: false };
  const [notifications, unreadCount] = await Promise.all([
    Notification.find(filter).sort({ createdAt: -1 }).limit(50).lean(),
    Notification.countDocuments(filter),
  ]);

  return { unreadCount, notifications };
};

function rejectUpgradeSocket(socket: Duplex, statusCode: number, reason: string): void {
  const statusText = statusCode === 401 ? "Unauthorized" : statusCode === 429 ? "Too Many Requests" : "Bad Request";
  const body = JSON.stringify({ success: false, message: reason });
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n` +
      body
  );
  socket.destroy();
}

export class NotificationWebSocketManager {
  private wss: WebSocketServer | null = null;
  private connectionRegistry = new Map<string, Set<TrackedWebSocket>>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private attachedServer: http.Server | null = null;
  private upgradeListener: ((req: IncomingMessage, socket: Duplex, head: Buffer) => void) | null = null;

  private readonly maxConnectionsPerUser: number;
  private readonly maxTotalConnections: number;
  private readonly heartbeatIntervalMs: number;
  private readonly authTimeoutMs: number;
  private unreadFetcher: UnreadNotificationFetcher;

  constructor(options?: {
    maxConnectionsPerUser?: number;
    maxTotalConnections?: number;
    heartbeatIntervalMs?: number;
    authTimeoutMs?: number;
    unreadFetcher?: UnreadNotificationFetcher;
  }) {
    this.maxConnectionsPerUser = options?.maxConnectionsPerUser ?? DEFAULT_MAX_CONNECTIONS_PER_USER;
    this.maxTotalConnections = options?.maxTotalConnections ?? DEFAULT_MAX_TOTAL_CONNECTIONS;
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.authTimeoutMs = options?.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.unreadFetcher = options?.unreadFetcher ?? defaultUnreadFetcher;
  }

  public setUnreadFetcher(fetcher: UnreadNotificationFetcher): void {
    this.unreadFetcher = fetcher;
  }

  public getStats(): { activeUsers: number; totalConnections: number } {
    let totalConnections = 0;
    for (const sockets of this.connectionRegistry.values()) {
      totalConnections += sockets.size;
    }
    return {
      activeUsers: this.connectionRegistry.size,
      totalConnections,
    };
  }

  public getUserConnectionCount(userId: string): number {
    return this.connectionRegistry.get(userId)?.size ?? 0;
  }

  /**
   * Attaches authenticated WebSocket handling to an HTTP server.
   */
  public attachToServer(
    server: http.Server,
    options?: { path?: string }
  ): void {
    if (this.wss) {
      throw new Error("WebSocket server is already attached");
    }

    const wsPath = options?.path ?? "/ws";

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: DEFAULT_MAX_PAYLOAD_BYTES,
    });

    this.attachedServer = server;
    this.upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      let pathname = "/";
      try {
        pathname = new URL(req.url || "/", "http://localhost").pathname;
      } catch {
        rejectUpgradeSocket(socket, 400, "Malformed request URL");
        return;
      }

      if (pathname !== wsPath) {
        socket.destroy();
        return;
      }

      // 1. Check global connection limit upfront
      const stats = this.getStats();
      if (stats.totalConnections >= this.maxTotalConnections) {
        rejectUpgradeSocket(socket, 429, "Global WebSocket connection limit reached");
        return;
      }

      // 2. If token was sent in Authorization header or query string, authenticate immediately
      const upgradeToken = extractTokenFromUpgradeRequest(req);
      if (upgradeToken !== null) {
        const auth = verifyWebSocketToken(upgradeToken);
        if (!auth.valid || !auth.userId) {
          rejectUpgradeSocket(socket, 401, auth.reason || "Unauthorized WebSocket connection");
          return;
        }

        const existingCount = this.getUserConnectionCount(auth.userId);
        if (existingCount >= this.maxConnectionsPerUser) {
          rejectUpgradeSocket(socket, 429, "Maximum concurrent connections per user exceeded");
          return;
        }

        this.wss?.handleUpgrade(req, socket, head, (rawWs) => {
          const ws = rawWs as TrackedWebSocket;
          ws.userId = auth.userId;
          ws.isAlive = true;
          this.registerSocket(auth.userId!, ws);
          this.setupSocketLifecycle(ws);
        });
        return;
      }

      // 3. No token in URL/header (preferred browser flow to keep JWT out of URLs):
      //    Upgrade into unauthenticated pending state and require first-message AUTH frame.
      this.wss?.handleUpgrade(req, socket, head, (rawWs) => {
        const ws = rawWs as TrackedWebSocket;
        ws.isAlive = true;
        this.setupPendingAuthLifecycle(ws);
      });
    };

    server.on("upgrade", this.upgradeListener);
    this.startHeartbeat();
  }

  private registerSocket(userId: string, ws: TrackedWebSocket): void {
    let userSockets = this.connectionRegistry.get(userId);
    if (!userSockets) {
      userSockets = new Set<TrackedWebSocket>();
      this.connectionRegistry.set(userId, userSockets);
    }
    userSockets.add(ws);
  }

  private unregisterSocket(ws: TrackedWebSocket): void {
    const userId = ws.userId;
    if (!userId) return;

    const userSockets = this.connectionRegistry.get(userId);
    if (!userSockets) return;

    userSockets.delete(ws);
    if (userSockets.size === 0) {
      this.connectionRegistry.delete(userId);
    }
  }

  private setupPendingAuthLifecycle(ws: TrackedWebSocket): void {
    const clearAuthTimer = () => {
      if (ws.authTimer) {
        clearTimeout(ws.authTimer);
        ws.authTimer = null;
      }
    };

    ws.authTimer = setTimeout(() => {
      clearAuthTimer();
      if (!ws.userId && ws.readyState === WebSocket.OPEN) {
        ws.close(4401, "Authentication timeout");
      }
    }, this.authTimeoutMs);

    const onPendingMessage = (rawData: any) => {
      let parsed: any;
      try {
        const text = typeof rawData === "string" ? rawData : rawData.toString("utf8");
        parsed = JSON.parse(text);
      } catch {
        clearAuthTimer();
        ws.close(4401, "Invalid authentication payload");
        return;
      }

      if (!parsed || parsed.type !== "AUTH" || typeof parsed.token !== "string") {
        clearAuthTimer();
        ws.close(4401, "First message must be AUTH");
        return;
      }

      const auth = verifyWebSocketToken(parsed.token);
      if (!auth.valid || !auth.userId) {
        clearAuthTimer();
        this.safeSend(ws, { event: "AUTH_ERROR", message: auth.reason || "Unauthorized" });
        ws.close(4401, auth.reason || "Unauthorized");
        return;
      }

      const existingCount = this.getUserConnectionCount(auth.userId);
      if (existingCount >= this.maxConnectionsPerUser) {
        clearAuthTimer();
        ws.close(4429, "Maximum concurrent connections per user exceeded");
        return;
      }

      clearAuthTimer();
      ws.off("message", onPendingMessage);
      ws.userId = auth.userId;
      this.registerSocket(auth.userId, ws);
      this.setupSocketLifecycle(ws);
    };

    ws.on("message", onPendingMessage);
    ws.on("close", clearAuthTimer);
    ws.on("error", clearAuthTimer);
  }

  private setupSocketLifecycle(ws: TrackedWebSocket): void {
    const authenticatedUserId = ws.userId!;

    ws.on("pong", () => {
      ws.isAlive = true;
    });

    ws.on("message", (rawData) => {
      this.handleClientMessage(ws, rawData);
    });

    ws.on("error", (err) => {
      console.warn(`[WebSocket] Socket error for user ${authenticatedUserId}:`, err.message);
      this.unregisterSocket(ws);
    });

    ws.on("close", () => {
      this.unregisterSocket(ws);
    });

    // Send initial connection acknowledgement strictly for authenticatedUserId
    this.safeSend(ws, {
      event: "CONNECTION_ESTABLISHED",
      userId: authenticatedUserId,
      timestamp: new Date().toISOString(),
    });

    // Automatically push missed offline unread notifications upon connect/reconnect
    this.syncUnreadForSocket(ws, authenticatedUserId).catch((err) => {
      console.warn(
        `[WebSocket] Failed initial unread sync for user ${authenticatedUserId}:`,
        err?.message || err
      );
    });
  }

  private async syncUnreadForSocket(ws: TrackedWebSocket, userId: string): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN) return;
    const result = await this.unreadFetcher(userId);
    if (ws.readyState !== WebSocket.OPEN) return;

    // Cross-user isolation filter as defense-in-depth
    const isolatedNotifications = (result.notifications || []).filter(
      (n) => !n?.recipientId || n.recipientId === userId
    );

    this.safeSend(ws, {
      event: "UNREAD_SYNC",
      unreadCount: result.unreadCount,
      notifications: isolatedNotifications,
    });
  }

  /**
   * Validates client messages. Never trusts any userId supplied by the client.
   */
  private handleClientMessage(ws: TrackedWebSocket, rawData: any): void {
    if (!ws.userId) return;

    let parsed: any;
    try {
      const text = typeof rawData === "string" ? rawData : rawData.toString("utf8");
      parsed = JSON.parse(text);
    } catch {
      this.safeSend(ws, { event: "ERROR", message: "Invalid JSON payload" });
      return;
    }

    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      this.safeSend(ws, { event: "ERROR", message: "Invalid message structure" });
      return;
    }

    switch (parsed.type) {
      case "PING":
        this.safeSend(ws, { event: "PONG", timestamp: new Date().toISOString() });
        break;
      case "SYNC_UNREAD":
        // Always derive user identity exclusively from authenticated ws.userId, NEVER parsed.userId
        this.syncUnreadForSocket(ws, ws.userId).catch((err) => {
          console.warn(`[WebSocket] SYNC_UNREAD failed for ${ws.userId}:`, err?.message || err);
        });
        break;
      default:
        this.safeSend(ws, { event: "ERROR", message: "Unsupported client message type" });
    }
  }

  private safeSend(ws: TrackedWebSocket, payload: unknown): boolean {
    if (ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (err: any) {
      console.warn(`[WebSocket] Send failed for user ${ws.userId}:`, err?.message || err);
      this.unregisterSocket(ws);
      return false;
    }
  }

  /**
   * Sends a persisted notification strictly to active WebSocket connections belonging to userId.
   * Never broadcasts globally and never throws on broken sockets.
   */
  public deliverToUser(
    userId: string,
    notification: any
  ): { deliveredCount: number; totalConnections: number } {
    if (!userId || !notification) {
      return { deliveredCount: 0, totalConnections: 0 };
    }

    // Strict cross-user protection: refuse to send if recipientId mismatches target userId
    if (notification.recipientId && notification.recipientId !== userId) {
      console.error(
        `[WebSocket SECURITY] Blocked cross-user notification delivery attempt: target=${userId}, recipientId=${notification.recipientId}`
      );
      return { deliveredCount: 0, totalConnections: 0 };
    }

    const userSockets = this.connectionRegistry.get(userId);
    if (!userSockets || userSockets.size === 0) {
      return { deliveredCount: 0, totalConnections: 0 };
    }

    const totalConnections = userSockets.size;
    let deliveredCount = 0;

    for (const ws of Array.from(userSockets)) {
      // Double-check socket identity matches recipient
      if (ws.userId !== userId) {
        this.unregisterSocket(ws);
        continue;
      }

      const sent = this.safeSend(ws, {
        event: "NOTIFICATION_RECEIVED",
        data: notification,
      });

      if (sent) {
        deliveredCount++;
      }
    }

    return { deliveredCount, totalConnections };
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer || this.heartbeatIntervalMs <= 0) return;

    this.heartbeatTimer = setInterval(() => {
      for (const userSockets of this.connectionRegistry.values()) {
        for (const ws of Array.from(userSockets)) {
          if (ws.isAlive === false) {
            this.unregisterSocket(ws);
            ws.terminate();
            continue;
          }
          ws.isAlive = false;
          try {
            ws.ping();
          } catch {
            this.unregisterSocket(ws);
            ws.terminate();
          }
        }
      }
    }, this.heartbeatIntervalMs);
  }

  /**
   * Gracefully closes all active WebSocket connections and detaches listeners.
   */
  public async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.attachedServer && this.upgradeListener) {
      this.attachedServer.off("upgrade", this.upgradeListener);
      this.attachedServer = null;
      this.upgradeListener = null;
    }

    for (const userSockets of this.connectionRegistry.values()) {
      for (const ws of userSockets) {
        if (ws.authTimer) {
          clearTimeout(ws.authTimer);
          ws.authTimer = null;
        }
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1001, "Server shutting down");
          }
        } catch {
          ws.terminate();
        }
      }
    }
    this.connectionRegistry.clear();

    if (this.wss) {
      const serverToClose = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => {
        serverToClose.close(() => resolve());
      });
    }
  }
}

export const wsManager = new NotificationWebSocketManager();
