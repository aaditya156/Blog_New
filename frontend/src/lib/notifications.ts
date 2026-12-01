/**
 * Reusable WebSocket Notification Client & state synchronization utilities.
 *
 * Security & Reliability:
 * - Connects to bare WebSocket endpoint without placing JWTs in URLs or logs.
 * - Authenticates via post-open in-band { type: "AUTH", token } frame.
 * - Prevents duplicate concurrent sockets.
 * - Reconnects automatically with exponential backoff and random jitter.
 * - Cleanly disconnects and cancels pending timers on logout/unmount.
 */

export type NotificationType = "BLOG_LIKED" | "BLOG_PUBLISHED" | "SYSTEM";

export interface NotificationItem {
  _id: string;
  recipientId: string;
  actorId: string;
  notificationType: NotificationType;
  message: string;
  relatedBlogId?: string | null;
  isRead: boolean;
  eventId?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export type WebSocketConnectionStatus =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "connected"
  | "reconnecting";

export interface WebSocketFactory {
  (url: string): WebSocketLike;
}

export interface WebSocketLike {
  readyState: number;
  onopen: ((ev: any) => void) | null;
  onmessage: ((ev: { data: any }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: any) => void) | null;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
}

export const WS_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const;

/**
 * Computes bounded exponential backoff delay with randomized equal jitter
 * to avoid thundering-herd reconnect spikes.
 */
export function computeReconnectDelay(
  attempt: number,
  baseDelayMs = 1000,
  maxDelayMs = 30000,
  randomFn: () => number = Math.random
): number {
  const safeAttempt = Math.max(0, attempt);
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, safeAttempt));
  const jitterFactor = 0.5 + 0.5 * Math.min(1, Math.max(0, randomFn()));
  return Math.round(exp * jitterFactor);
}

/**
 * Merges incoming server notifications with existing client state,
 * eliminating duplicates (by _id or eventId) and ordering newest-first.
 */
export function mergeNotifications(
  existing: NotificationItem[],
  incoming: NotificationItem[],
  maxItems = 50
): NotificationItem[] {
  const byKey = new Map<string, NotificationItem>();

  const getKey = (item: NotificationItem): string =>
    item._id || item.eventId || `${item.actorId}:${item.createdAt}:${item.message}`;

  for (const item of existing) {
    if (!item) continue;
    byKey.set(getKey(item), item);
  }

  for (const item of incoming) {
    if (!item) continue;
    const key = getKey(item);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, item);
    } else {
      // Preserve read=true if either side has already marked it read unless server explicitly updates
      byKey.set(key, {
        ...prev,
        ...item,
        isRead: prev.isRead || item.isRead,
      });
    }
  }

  return Array.from(byKey.values())
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, maxItems);
}

/**
 * Formats a notification timestamp cleanly into a short human-readable relative label.
 */
export function formatNotificationTime(isoDate: string): string {
  const time = new Date(isoDate).getTime();
  if (Number.isNaN(time)) return "";

  const diffSeconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (diffSeconds < 60) return "Just now";

  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;

  return new Date(isoDate).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

export interface NotificationClientCallbacks {
  wsUrl: string;
  getToken: () => string | null;
  onNotification: (notification: NotificationItem) => void;
  onUnreadSync?: (payload: { unreadCount: number; notifications: NotificationItem[] }) => void;
  onReconnected?: () => void;
  onStatusChange?: (status: WebSocketConnectionStatus) => void;
  onAuthError?: (message: string) => void;
  wsFactory?: WebSocketFactory;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export class NotificationWebSocketClient {
  private ws: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private manuallyDisconnected = true;
  private hasConnectedOnce = false;
  private status: WebSocketConnectionStatus = "disconnected";
  private readonly callbacks: NotificationClientCallbacks;

  constructor(callbacks: NotificationClientCallbacks) {
    this.callbacks = callbacks;
  }

  public getStatus(): WebSocketConnectionStatus {
    return this.status;
  }

  private setStatus(next: WebSocketConnectionStatus): void {
    this.status = next;
    this.callbacks.onStatusChange?.(next);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * Establishes an authenticated WebSocket connection if authenticated and not already open/connecting.
   */
  public connect(): void {
    const token = this.callbacks.getToken();
    if (!token) {
      this.disconnect();
      return;
    }

    // Prevent duplicate connections if a socket is already connecting or open
    if (
      this.ws &&
      (this.ws.readyState === WS_READY_STATE.CONNECTING ||
        this.ws.readyState === WS_READY_STATE.OPEN)
    ) {
      return;
    }

    this.manuallyDisconnected = false;
    this.clearReconnectTimer();
    this.setStatus(this.attempt > 0 ? "reconnecting" : "connecting");

    const createWs: WebSocketFactory =
      this.callbacks.wsFactory ||
      ((url: string) => {
        if (typeof WebSocket === "undefined") {
          throw new Error("WebSocket is not available in this environment");
        }
        return new WebSocket(url) as unknown as WebSocketLike;
      });

    // Connect strictly to base wsUrl — NEVER append JWT tokens to URL query parameters
    let socket: WebSocketLike;
    try {
      socket = createWs(this.callbacks.wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket || this.manuallyDisconnected) {
        socket.close(1000, "Stale connection");
        return;
      }

      const freshToken = this.callbacks.getToken();
      if (!freshToken) {
        this.disconnect();
        return;
      }

      this.setStatus("authenticating");
      try {
        // Authenticate cleanly via in-band frame so tokens never appear in URLs
        socket.send(JSON.stringify({ type: "AUTH", token: freshToken }));
      } catch {
        socket.close();
      }
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) return;

      let parsed: any;
      try {
        parsed = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
      } catch {
        return;
      }

      if (!parsed || typeof parsed !== "object") return;

      switch (parsed.event) {
        case "CONNECTION_ESTABLISHED": {
          const isReconnect = this.hasConnectedOnce;
          this.hasConnectedOnce = true;
          this.attempt = 0;
          this.setStatus("connected");
          if (isReconnect) {
            this.callbacks.onReconnected?.();
          }
          break;
        }
        case "UNREAD_SYNC": {
          const notifications = Array.isArray(parsed.notifications)
            ? (parsed.notifications as NotificationItem[])
            : [];
          const unreadCount =
            typeof parsed.unreadCount === "number" ? parsed.unreadCount : notifications.length;
          this.callbacks.onUnreadSync?.({ unreadCount, notifications });
          break;
        }
        case "NOTIFICATION_RECEIVED": {
          if (parsed.data && typeof parsed.data === "object") {
            this.callbacks.onNotification(parsed.data as NotificationItem);
          }
          break;
        }
        case "AUTH_ERROR": {
          this.callbacks.onAuthError?.(parsed.message || "Authentication failed");
          break;
        }
        default:
          break;
      }
    };

    socket.onerror = () => {
      // Errors trigger onclose automatically in standard WebSocket; handled in onclose
    };

    socket.onclose = (closeEvent) => {
      if (this.ws === socket) {
        this.ws = null;
      }

      if (this.manuallyDisconnected) {
        this.setStatus("disconnected");
        return;
      }

      // 4401 = Invalid or expired JWT — do not spin-reconnect until re-authenticated
      if (closeEvent?.code === 4401) {
        this.manuallyDisconnected = true;
        this.setStatus("disconnected");
        this.callbacks.onAuthError?.(closeEvent.reason || "Session authentication expired");
        return;
      }

      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.manuallyDisconnected || !this.callbacks.getToken()) {
      this.setStatus("disconnected");
      return;
    }

    this.clearReconnectTimer();
    const delay = computeReconnectDelay(
      this.attempt,
      this.callbacks.baseDelayMs ?? 1000,
      this.callbacks.maxDelayMs ?? 30000
    );
    this.attempt += 1;
    this.setStatus("reconnecting");

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyDisconnected && this.callbacks.getToken()) {
        this.connect();
      }
    }, delay);
  }

  /**
   * Manually closes active socket and stops any scheduled reconnects.
   */
  public disconnect(): void {
    this.manuallyDisconnected = true;
    this.clearReconnectTimer();
    this.attempt = 0;
    this.hasConnectedOnce = false;

    const current = this.ws;
    this.ws = null;
    if (current) {
      try {
        current.onopen = null;
        current.onmessage = null;
        current.onclose = null;
        current.onerror = null;
        if (
          current.readyState === WS_READY_STATE.CONNECTING ||
          current.readyState === WS_READY_STATE.OPEN
        ) {
          current.close(1000, "Client disconnected");
        }
      } catch {
        // Ignore close errors
      }
    }

    this.setStatus("disconnected");
  }
}
