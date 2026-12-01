import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  NotificationWebSocketClient,
  NotificationItem,
  WebSocketLike,
  WS_READY_STATE,
  computeReconnectDelay,
  mergeNotifications,
  formatNotificationTime,
} from "../lib/notifications";

describe("Frontend Notification Client & State Merge Tests", () => {
  function createMockSocketFactory() {
    const sockets: Array<WebSocketLike & { url: string; sent: string[]; closedWith?: { code?: number; reason?: string } }> = [];

    const factory = (url: string): WebSocketLike => {
      const sock: any = {
        url,
        readyState: WS_READY_STATE.CONNECTING,
        sent: [],
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (data: string) => {
          sock.sent.push(data);
        },
        close: (code?: number, reason?: string) => {
          sock.closedWith = { code, reason };
          sock.readyState = WS_READY_STATE.CLOSED;
          sock.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
        },
      };
      sockets.push(sock);
      return sock;
    };

    return { factory, sockets };
  }

  it("1. Connects without putting JWT in URL, sends AUTH frame on open, and prevents duplicate connections", () => {
    const { factory, sockets } = createMockSocketFactory();
    const statuses: string[] = [];
    let currentToken: string | null = "jwt.secret.token.123";

    const client = new NotificationWebSocketClient({
      wsUrl: "ws://localhost:4004/ws",
      getToken: () => currentToken,
      onNotification: () => {},
      onStatusChange: (s) => statuses.push(s),
      wsFactory: factory,
    });

    client.connect();
    // Attempt duplicate connect while CONNECTING -> must NOT open second socket
    client.connect();

    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].url, "ws://localhost:4004/ws");
    assert.ok(!sockets[0].url.includes("jwt.secret.token.123"), "URL must NEVER expose JWT");

    // Simulate open -> must send in-band AUTH frame
    sockets[0].readyState = WS_READY_STATE.OPEN;
    sockets[0].onopen?.({});

    // Duplicate connect while OPEN -> still must NOT open second socket
    client.connect();
    assert.equal(sockets.length, 1);

    assert.equal(sockets[0].sent.length, 1);
    assert.deepEqual(JSON.parse(sockets[0].sent[0]), {
      type: "AUTH",
      token: "jwt.secret.token.123",
    });

    // Server confirms auth
    sockets[0].onmessage?.({
      data: JSON.stringify({ event: "CONNECTION_ESTABLISHED", userId: "user-1" }),
    });
    assert.equal(client.getStatus(), "connected");

    // Disconnect on logout
    currentToken = null;
    client.disconnect();
    assert.equal(client.getStatus(), "disconnected");
    assert.equal(sockets[0].readyState, WS_READY_STATE.CLOSED);
  });

  it("2. Does not connect when unauthenticated and stops reconnecting cleanly on 4401 expired token", () => {
    const { factory, sockets } = createMockSocketFactory();
    const authErrors: string[] = [];
    let token: string | null = null;

    const client = new NotificationWebSocketClient({
      wsUrl: "ws://localhost:4004/ws",
      getToken: () => token,
      onNotification: () => {},
      onAuthError: (msg) => authErrors.push(msg),
      wsFactory: factory,
    });

    // Unauthenticated -> no socket created
    client.connect();
    assert.equal(sockets.length, 0);

    // Authenticated -> connect then receive 4401 close
    token = "expired.token";
    client.connect();
    assert.equal(sockets.length, 1);
    sockets[0].close(4401, "Token expired");

    assert.equal(authErrors.length, 1);
    assert.equal(authErrors[0], "Token expired");
    assert.equal(client.getStatus(), "disconnected");
  });

  it("3. Reconnects with exponential backoff + jitter and fires onReconnected after recovery", async () => {
    const { factory, sockets } = createMockSocketFactory();
    let reconnectCallbacks = 0;

    const client = new NotificationWebSocketClient({
      wsUrl: "ws://localhost:4004/ws",
      getToken: () => "valid.jwt",
      onNotification: () => {},
      onReconnected: () => {
        reconnectCallbacks++;
      },
      wsFactory: factory,
      baseDelayMs: 10,
      maxDelayMs: 40,
    });

    client.connect();
    sockets[0].readyState = WS_READY_STATE.OPEN;
    sockets[0].onopen?.({});
    sockets[0].onmessage?.({
      data: JSON.stringify({ event: "CONNECTION_ESTABLISHED", userId: "user-1" }),
    });
    assert.equal(reconnectCallbacks, 0);

    // Simulate unexpected network drop (code 1006)
    sockets[0].readyState = WS_READY_STATE.CLOSED;
    sockets[0].onclose?.({ code: 1006, reason: "Abnormal closure" });
    assert.equal(client.getStatus(), "reconnecting");

    // Wait briefly for backoff timer to open second socket
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(sockets.length, 2);

    sockets[1].readyState = WS_READY_STATE.OPEN;
    sockets[1].onopen?.({});
    sockets[1].onmessage?.({
      data: JSON.stringify({ event: "CONNECTION_ESTABLISHED", userId: "user-1" }),
    });

    assert.equal(client.getStatus(), "connected");
    assert.equal(reconnectCallbacks, 1, "Must trigger offline recovery sync after reconnect");

    client.disconnect();
  });

  it("4. computeReconnectDelay respects exponential backoff and jitter bounds", () => {
    // At min jitter (random = 0) -> 0.5x of capped exponential
    assert.equal(computeReconnectDelay(0, 1000, 30000, () => 0), 500);
    assert.equal(computeReconnectDelay(1, 1000, 30000, () => 0), 1000);
    assert.equal(computeReconnectDelay(2, 1000, 30000, () => 0), 2000);

    // At max jitter (random = 1) -> 1.0x of capped exponential
    assert.equal(computeReconnectDelay(0, 1000, 30000, () => 1), 1000);
    assert.equal(computeReconnectDelay(10, 1000, 30000, () => 1), 30000);
  });

  it("5. mergeNotifications deduplicates across offline sync + live WS arrivals and preserves read states", () => {
    const existing: NotificationItem[] = [
      {
        _id: "n-1",
        recipientId: "u-1",
        actorId: "u-2",
        notificationType: "BLOG_LIKED",
        message: "Alice liked your post",
        relatedBlogId: "b-1",
        isRead: true, // Already marked read on client
        eventId: "evt-1",
        createdAt: "2026-12-01T10:00:00.000Z",
      },
    ];

    const incoming: NotificationItem[] = [
      // Duplicate of n-1 arriving from stale REST/sync with isRead: false
      {
        _id: "n-1",
        recipientId: "u-1",
        actorId: "u-2",
        notificationType: "BLOG_LIKED",
        message: "Alice liked your post",
        relatedBlogId: "b-1",
        isRead: false,
        eventId: "evt-1",
        createdAt: "2026-12-01T10:00:00.000Z",
      },
      // Brand new notification missed while offline
      {
        _id: "n-2",
        recipientId: "u-1",
        actorId: "u-3",
        notificationType: "BLOG_LIKED",
        message: "Bob liked your post",
        relatedBlogId: "b-2",
        isRead: false,
        eventId: "evt-2",
        createdAt: "2026-12-01T10:05:00.000Z",
      },
    ];

    const merged = mergeNotifications(existing, incoming);

    assert.equal(merged.length, 2, "Must deduplicate n-1");
    assert.equal(merged[0]._id, "n-2", "Newest notification sorted first");
    assert.equal(merged[1]._id, "n-1");
    assert.equal(merged[1].isRead, true, "Must preserve local read=true status");
  });

  it("6. Real-time NOTIFICATION_RECEIVED & UNREAD_SYNC callbacks update list without duplicates", () => {
    const { factory, sockets } = createMockSocketFactory();
    const received: NotificationItem[] = [];
    let syncedUnread = 0;
    let syncedItems: NotificationItem[] = [];

    const client = new NotificationWebSocketClient({
      wsUrl: "ws://localhost:4004/ws",
      getToken: () => "valid.jwt",
      onNotification: (item) => received.push(item),
      onUnreadSync: ({ unreadCount, notifications }) => {
        syncedUnread = unreadCount;
        syncedItems = notifications;
      },
      wsFactory: factory,
    });

    client.connect();
    sockets[0].readyState = WS_READY_STATE.OPEN;
    sockets[0].onopen?.({});

    const missed: NotificationItem = {
      _id: "n-missed",
      recipientId: "u-1",
      actorId: "u-2",
      notificationType: "BLOG_LIKED",
      message: "Offline like",
      relatedBlogId: "b-1",
      isRead: false,
      createdAt: new Date(Date.now() - 120_000).toISOString(),
    };

    sockets[0].onmessage?.({
      data: JSON.stringify({
        event: "UNREAD_SYNC",
        unreadCount: 1,
        notifications: [missed],
      }),
    });

    const live: NotificationItem = {
      _id: "n-live",
      recipientId: "u-1",
      actorId: "u-3",
      notificationType: "BLOG_LIKED",
      message: "Live like",
      relatedBlogId: "b-2",
      isRead: false,
      createdAt: new Date().toISOString(),
    };

    sockets[0].onmessage?.({
      data: JSON.stringify({ event: "NOTIFICATION_RECEIVED", data: live }),
    });

    const state = mergeNotifications(syncedItems, received);
    assert.equal(syncedUnread, 1);
    assert.equal(state.length, 2);
    assert.equal(state[0]._id, "n-live");
    assert.equal(formatNotificationTime(missed.createdAt), "2m ago");
    assert.equal(formatNotificationTime(live.createdAt), "Just now");

    client.disconnect();
  });
});
