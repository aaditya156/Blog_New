import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import jwt from "jsonwebtoken";
import amqp from "amqplib";
import WebSocket from "ws";
import { NotificationWebSocketManager } from "../utils/websocket";
import {
  handleNotificationMessage,
  NotificationPersistenceAdapter,
  NotificationEventPayload,
  EXCHANGE_NAME,
} from "../utils/rabbitmq";

describe("Notification WebSocket Real-Time Delivery Tests", () => {
  const TEST_SECRET = "supersecretjwtkey123";
  let server: http.Server;
  let baseUrl: string;
  let wsManager: NotificationWebSocketManager;
  let storedNotifications: any[];

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_SECRET;
    storedNotifications = [];

    wsManager = new NotificationWebSocketManager({
      maxConnectionsPerUser: 3,
      heartbeatIntervalMs: 0, // Disabled unless explicitly tested
      unreadFetcher: async (userId: string) => {
        const unread = storedNotifications.filter(
          (n) => n.recipientId === userId && !n.isRead
        );
        return {
          unreadCount: unread.length,
          notifications: unread,
        };
      },
    });

    server = http.createServer();
    wsManager.attachToServer(server, { path: "/ws" });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        baseUrl = `ws://127.0.0.1:${addr.port}/ws`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await wsManager.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function signToken(userId: string, expiresIn: string | number = "1h"): string {
    return jwt.sign({ id: userId }, TEST_SECRET, { expiresIn: expiresIn as any });
  }

  function connectAndCollectMessages(url: string, headers?: Record<string, string>) {
    const messages: any[] = [];
    const ws = new WebSocket(url, headers ? { headers } : undefined);

    ws.on("message", (data) => {
      try {
        messages.push(JSON.parse(data.toString()));
      } catch {
        messages.push(data.toString());
      }
    });

    const opened = new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));
      ws.once("unexpected-response", (_req, res) => {
        reject(new Error(`HTTP_${res.statusCode}`));
      });
    });

    return { ws, messages, opened };
  }

  async function waitForEvent(messages: any[], eventName: string, timeoutMs = 1000): Promise<any> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = messages.find((m) => m?.event === eventName);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for WS event "${eventName}". Received: ${JSON.stringify(messages)}`);
  }

  function createConsumerAdapter(): NotificationPersistenceAdapter {
    return {
      createNotification: async (doc) => {
        const saved = { _id: `notif-${storedNotifications.length + 1}`, ...doc };
        storedNotifications.push(saved);
        return saved;
      },
    };
  }

  function createMockChannel() {
    const acks: any[] = [];
    const mockChannel = {
      ack: (msg: any) => acks.push(msg),
      nack: () => {},
    } as unknown as amqp.ConfirmChannel;
    return { mockChannel, acks };
  }

  it("1. Successful authenticated connection: authenticates JWT, registers user, and sends CONNECTION_ESTABLISHED", async () => {
    const token = signToken("user-alice");
    const { ws, messages, opened } = connectAndCollectMessages(`${baseUrl}?token=${token}`);

    await opened;
    const established = await waitForEvent(messages, "CONNECTION_ESTABLISHED");

    assert.equal(established.userId, "user-alice");
    assert.equal(wsManager.getUserConnectionCount("user-alice"), 1);
    assert.deepEqual(wsManager.getStats(), { activeUsers: 1, totalConnections: 1 });

    ws.close();
  });

  it("2. Invalid JWT: rejects connection upgrade with HTTP 401 and registers zero sockets", async () => {
    const { opened } = connectAndCollectMessages(`${baseUrl}?token=not.a.valid.jwt`);

    await assert.rejects(opened, /HTTP_401/);
    assert.deepEqual(wsManager.getStats(), { activeUsers: 0, totalConnections: 0 });
  });

  it("3. Expired JWT: rejects expired token with HTTP 401 and does not authenticate connection", async () => {
    const expiredToken = jwt.sign({ id: "user-expired" }, TEST_SECRET, {
      expiresIn: -10, // Already expired 10 seconds ago
    });

    const { opened } = connectAndCollectMessages(`${baseUrl}?token=${expiredToken}`);

    await assert.rejects(opened, /HTTP_401/);
    assert.equal(wsManager.getUserConnectionCount("user-expired"), 0);
  });

  it("4. Online notification delivery: RabbitMQ persistence triggers immediate WebSocket push to connected recipient", async () => {
    const token = signToken("user-author-1");
    const { ws, messages, opened } = connectAndCollectMessages(`${baseUrl}?token=${token}`);
    await opened;
    await waitForEvent(messages, "CONNECTION_ESTABLISHED");

    const adapter = createConsumerAdapter();
    const { mockChannel, acks } = createMockChannel();

    const event: NotificationEventPayload = {
      eventId: "evt-live-101",
      eventType: "BLOG_LIKED",
      actorId: "user-reader-9",
      actorName: "Bob",
      recipientId: "user-author-1",
      blogId: "blog-live-1",
      blogTitle: "Real-Time Architecture",
      timestamp: new Date().toISOString(),
    };

    const msg = {
      content: Buffer.from(JSON.stringify(event)),
      fields: { routingKey: "notification.blog_liked", exchange: EXCHANGE_NAME },
      properties: { headers: {} },
    } as unknown as amqp.Message;

    await handleNotificationMessage(mockChannel, msg, {
      adapter,
      notifier: (recipientId, notif) => wsManager.deliverToUser(recipientId, notif),
    });

    const received = await waitForEvent(messages, "NOTIFICATION_RECEIVED");
    assert.equal(received.data.recipientId, "user-author-1");
    assert.equal(received.data.relatedBlogId, "blog-live-1");
    assert.match(received.data.message, /Bob liked your blog/);
    assert.equal(acks.length, 1);

    ws.close();
  });

  it("5. Offline notification persistence & WS fault isolation: persists when offline and ACKs even if WS throws", async () => {
    const adapter = createConsumerAdapter();
    const { mockChannel, acks } = createMockChannel();

    const offlineEvent: NotificationEventPayload = {
      eventId: "evt-offline-202",
      eventType: "BLOG_LIKED",
      actorId: "user-reader-2",
      actorName: "Charlie",
      recipientId: "user-offline-author",
      blogId: "blog-offline",
      timestamp: new Date().toISOString(),
    };

    const msg = {
      content: Buffer.from(JSON.stringify(offlineEvent)),
      fields: { routingKey: "notification.blog_liked", exchange: EXCHANGE_NAME },
      properties: { headers: {} },
    } as unknown as amqp.Message;

    // Case A: User is completely offline (0 active connections)
    await handleNotificationMessage(mockChannel, msg, {
      adapter,
      notifier: (recipientId, notif) => wsManager.deliverToUser(recipientId, notif),
    });

    assert.equal(storedNotifications.length, 1);
    assert.equal(storedNotifications[0].isRead, false);
    assert.equal(acks.length, 1);

    // Case B: Real-time notifier throws unexpectedly -> must NOT lose notification or fail ACK
    const throwingEvent: NotificationEventPayload = {
      ...offlineEvent,
      eventId: "evt-ws-throw-203",
    };
    const msg2 = {
      content: Buffer.from(JSON.stringify(throwingEvent)),
      fields: { routingKey: "notification.blog_liked", exchange: EXCHANGE_NAME },
      properties: { headers: {} },
    } as unknown as amqp.Message;

    await handleNotificationMessage(mockChannel, msg2, {
      adapter,
      notifier: () => {
        throw new Error("Unexpected socket buffer overflow");
      },
    });

    assert.equal(storedNotifications.length, 2);
    assert.equal(acks.length, 2);
  });

  it("6. Multiple connections for one user: delivers notification to every active device/tab", async () => {
    const token = signToken("user-multidevice");
    const tab1 = connectAndCollectMessages(`${baseUrl}?token=${token}`);
    const tab2 = connectAndCollectMessages(`${baseUrl}?token=${token}`);

    await Promise.all([tab1.opened, tab2.opened]);
    await Promise.all([
      waitForEvent(tab1.messages, "CONNECTION_ESTABLISHED"),
      waitForEvent(tab2.messages, "CONNECTION_ESTABLISHED"),
    ]);

    assert.equal(wsManager.getUserConnectionCount("user-multidevice"), 2);

    const delivery = wsManager.deliverToUser("user-multidevice", {
      _id: "notif-multi-1",
      recipientId: "user-multidevice",
      message: "Hello across all tabs",
    });

    assert.deepEqual(delivery, { deliveredCount: 2, totalConnections: 2 });

    const [msg1, msg2] = await Promise.all([
      waitForEvent(tab1.messages, "NOTIFICATION_RECEIVED"),
      waitForEvent(tab2.messages, "NOTIFICATION_RECEIVED"),
    ]);

    assert.equal(msg1.data._id, "notif-multi-1");
    assert.equal(msg2.data._id, "notif-multi-1");

    tab1.ws.close();
    tab2.ws.close();
  });

  it("7. Disconnect cleanup: removes closed sockets cleanly and enforces per-user connection limits", async () => {
    const token = signToken("user-cleanup");
    const c1 = connectAndCollectMessages(`${baseUrl}?token=${token}`);
    const c2 = connectAndCollectMessages(`${baseUrl}?token=${token}`);
    const c3 = connectAndCollectMessages(`${baseUrl}?token=${token}`);

    await Promise.all([c1.opened, c2.opened, c3.opened]);
    assert.equal(wsManager.getUserConnectionCount("user-cleanup"), 3);

    // 4th connection exceeds maxConnectionsPerUser (3) -> rejected with 429
    const c4 = connectAndCollectMessages(`${baseUrl}?token=${token}`);
    await assert.rejects(c4.opened, /HTTP_429/);

    // Close one socket -> count drops to 2
    const closed1 = new Promise<void>((resolve) => c1.ws.once("close", () => resolve()));
    c1.ws.close();
    await closed1;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(wsManager.getUserConnectionCount("user-cleanup"), 2);

    // Close remaining sockets -> user entry completely removed
    const closed2 = new Promise<void>((resolve) => c2.ws.once("close", () => resolve()));
    const closed3 = new Promise<void>((resolve) => c3.ws.once("close", () => resolve()));
    c2.ws.close();
    c3.ws.close();
    await Promise.all([closed2, closed3]);
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(wsManager.getStats(), { activeUsers: 0, totalConnections: 0 });
  });

  it("8. Reconnection and unread retrieval: offline notifications are synced upon reconnect", async () => {
    // Seed offline unread notifications created while user-reconnect was offline
    storedNotifications.push(
      {
        _id: "n-off-1",
        recipientId: "user-reconnect",
        message: "Missed notification 1",
        isRead: false,
      },
      {
        _id: "n-off-2",
        recipientId: "user-reconnect",
        message: "Already read notification",
        isRead: true,
      },
      {
        _id: "n-other-user",
        recipientId: "user-someone-else",
        message: "Private to someone else",
        isRead: false,
      }
    );

    const token = signToken("user-reconnect");
    const { ws, messages, opened } = connectAndCollectMessages(`${baseUrl}?token=${token}`);
    await opened;

    const syncEvent = await waitForEvent(messages, "UNREAD_SYNC");
    assert.equal(syncEvent.unreadCount, 1);
    assert.equal(syncEvent.notifications.length, 1);
    assert.equal(syncEvent.notifications[0]._id, "n-off-1");

    ws.close();
  });

  it("9. Cross-user isolation & untrusted client message protection", async () => {
    const tokenA = signToken("user-A");
    const tokenB = signToken("user-B");

    const clientA = connectAndCollectMessages(`${baseUrl}?token=${tokenA}`);
    const clientB = connectAndCollectMessages(`${baseUrl}?token=${tokenB}`);

    await Promise.all([clientA.opened, clientB.opened]);
    await Promise.all([
      waitForEvent(clientA.messages, "CONNECTION_ESTABLISHED"),
      waitForEvent(clientB.messages, "CONNECTION_ESTABLISHED"),
    ]);

    // Seed an unread notification belonging ONLY to user-B
    storedNotifications.push({
      _id: "secret-B-1",
      recipientId: "user-B",
      message: "Secret for B only",
      isRead: false,
    });

    // User A sends a malicious message attempting to spoof userId = "user-B"
    clientA.ws.send(JSON.stringify({ type: "SYNC_UNREAD", userId: "user-B" }));
    await new Promise((r) => setTimeout(r, 50));

    // User A's sync response must still have 0 notifications (only User A's unread items)
    const userASyncs = clientA.messages.filter((m) => m.event === "UNREAD_SYNC");
    assert.ok(userASyncs.length >= 1);
    for (const sync of userASyncs) {
      assert.equal(sync.notifications.length, 0);
    }

    // Deliver a notification to user-B -> User A must NOT receive it
    wsManager.deliverToUser("user-B", {
      _id: "notif-for-B",
      recipientId: "user-B",
      message: "Only for User B",
    });

    // Guard against mismatched recipientId even if deliverToUser called directly with wrong user
    const blockedCrossDelivery = wsManager.deliverToUser("user-A", {
      _id: "mismatched",
      recipientId: "user-B",
      message: "Should be blocked",
    });
    assert.deepEqual(blockedCrossDelivery, { deliveredCount: 0, totalConnections: 0 });

    const bReceived = await waitForEvent(clientB.messages, "NOTIFICATION_RECEIVED");
    assert.equal(bReceived.data._id, "notif-for-B");

    const aReceived = clientA.messages.filter((m) => m.event === "NOTIFICATION_RECEIVED");
    assert.equal(aReceived.length, 0, "User A must NEVER receive User B notifications");

    clientA.ws.close();
    clientB.ws.close();
  });

  it("10. Heartbeat zombie cleanup, Bearer header auth, and graceful shutdown", async () => {
    const hbManager = new NotificationWebSocketManager({
      heartbeatIntervalMs: 30,
      unreadFetcher: async () => ({ unreadCount: 0, notifications: [] }),
    });
    const hbServer = http.createServer();
    hbManager.attachToServer(hbServer, { path: "/ws" });

    let hbUrl = "";
    await new Promise<void>((resolve) => {
      hbServer.listen(0, "127.0.0.1", () => {
        const addr = hbServer.address() as { port: number };
        hbUrl = `ws://127.0.0.1:${addr.port}/ws`;
        resolve();
      });
    });

    try {
      const token = signToken("user-heartbeat");
      // Connect using Authorization: Bearer header instead of query string
      const { ws, opened } = connectAndCollectMessages(hbUrl, {
        Authorization: `Bearer ${token}`,
      });
      await opened;
      assert.equal(hbManager.getUserConnectionCount("user-heartbeat"), 1);

      // Suppress automatic pong response on client to simulate a dead/zombie socket
      (ws as any).pong = () => {};
      ws.ping = () => {};
      // Override internal socket emit or pause so ws doesn't auto-pong
      (ws as any)._sender.pong = () => {};

      // Wait up to ~200ms for two 30ms heartbeat ticks to detect missing pong and terminate
      const closedPromise = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      await closedPromise;
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(hbManager.getUserConnectionCount("user-heartbeat"), 0);
    } finally {
      await hbManager.close();
      await new Promise<void>((resolve) => hbServer.close(() => resolve()));
    }
  });

  it("11. In-band first-message AUTH keeps JWT out of WebSocket URLs and blocks unauthenticated messages", async () => {
    const token = signToken("user-inband-auth");
    // Connect to bare URL with zero query parameters
    const { ws, messages, opened } = connectAndCollectMessages(baseUrl);
    await opened;

    // Socket is not registered yet until AUTH completes
    assert.equal(wsManager.getUserConnectionCount("user-inband-auth"), 0);

    // Authenticate via in-band message
    ws.send(JSON.stringify({ type: "AUTH", token }));

    const established = await waitForEvent(messages, "CONNECTION_ESTABLISHED");
    assert.equal(established.userId, "user-inband-auth");
    assert.equal(wsManager.getUserConnectionCount("user-inband-auth"), 1);

    // Reject unauthenticated non-AUTH first message with 4401
    const unauth = connectAndCollectMessages(baseUrl);
    await unauth.opened;
    const closedPromise = new Promise<number>((resolve) =>
      unauth.ws.once("close", (code) => resolve(code))
    );
    unauth.ws.send(JSON.stringify({ type: "SYNC_UNREAD", userId: "user-inband-auth" }));
    const closeCode = await closedPromise;
    assert.equal(closeCode, 4401);

    ws.close();
  });
});
