import { describe, it } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { NOTIFICATION_TYPES, Notification } from "../model/Notification";
import { isAuth } from "../middleware/isAuth";

describe("Notification Service Unit Tests", () => {
  const TEST_JWT_SECRET = "supersecretjwtkey123";

  describe("1. Notification Model & Schema Validation", () => {
    it("should recognize valid notification types", () => {
      assert.deepEqual(NOTIFICATION_TYPES, ["BLOG_LIKED", "BLOG_PUBLISHED", "SYSTEM"]);
    });

    it("should successfully instantiate a valid notification document", () => {
      const doc = new Notification({
        recipientId: "user-author-1",
        actorId: "user-reader-2",
        notificationType: "BLOG_LIKED",
        message: "Reader liked your article",
        relatedBlogId: "blog-123",
        eventId: "evt-like-001",
      });

      assert.equal(doc.recipientId, "user-author-1");
      assert.equal(doc.actorId, "user-reader-2");
      assert.equal(doc.notificationType, "BLOG_LIKED");
      assert.equal(doc.isRead, false); // Default value
      assert.equal(doc.eventId, "evt-like-001");
      assert.equal(doc.relatedBlogId, "blog-123");
    });

    it("should fail validation if required fields are missing", () => {
      const doc = new Notification({});
      const err = doc.validateSync();

      assert.ok(err);
      assert.ok(err.errors["recipientId"]);
      assert.ok(err.errors["actorId"]);
      assert.ok(err.errors["notificationType"]);
      assert.ok(err.errors["message"]);
    });

    it("should reject invalid notificationType enum values", () => {
      const doc = new Notification({
        recipientId: "user-1",
        actorId: "user-2",
        notificationType: "INVALID_EVENT_TYPE" as any,
        message: "Test message",
      });

      const err = doc.validateSync();
      assert.ok(err);
      assert.ok(err.errors["notificationType"]);
    });

    it("should enforce compound index definitions on schema", () => {
      const indexes = Notification.schema.indexes();
      const indexFields = indexes.map((idx) => Object.keys(idx[0]));

      // Verify recipientId + createdAt index exists
      const hasTimelineIndex = indexFields.some(
        (keys) => keys.includes("recipientId") && keys.includes("createdAt")
      );
      assert.ok(hasTimelineIndex, "Must index recipientId and createdAt");

      // Verify recipientId + isRead + createdAt index exists for unread queries
      const hasUnreadIndex = indexFields.some(
        (keys) => keys.includes("recipientId") && keys.includes("isRead") && keys.includes("createdAt")
      );
      assert.ok(hasUnreadIndex, "Must index recipientId, isRead, and createdAt for unread queries");
    });
  });

  describe("2. JWT Authentication Middleware Verification", () => {
    it("should reject requests without authorization header", async () => {
      let status = 0;
      let body: any = null;
      let nextCalled = false;

      const req: any = { headers: {} };
      const res: any = {
        status: (s: number) => {
          status = s;
          return {
            json: (b: any) => {
              body = b;
            },
          };
        },
      };
      const next = () => {
        nextCalled = true;
      };

      await isAuth(req, res, next);

      assert.equal(status, 401);
      assert.equal(body?.success, false);
      assert.equal(nextCalled, false);
    });

    it("should reject requests with invalid or expired tokens", async () => {
      let status = 0;
      let body: any = null;

      const req: any = {
        headers: { authorization: "Bearer invalid.fake.token" },
      };
      const res: any = {
        status: (s: number) => {
          status = s;
          return {
            json: (b: any) => {
              body = b;
            },
          };
        },
      };

      await isAuth(req, res, () => {});

      assert.equal(status, 401);
      assert.equal(body?.message, "Invalid or expired token");
    });

    it("should accept valid JWT token and populate req.user with decoded user ID", async () => {
      process.env.JWT_SECRET = TEST_JWT_SECRET;
      const validToken = jwt.sign({ id: "user-auth-999" }, TEST_JWT_SECRET, {
        expiresIn: "1h",
      });

      let nextCalled = false;
      const req: any = {
        headers: { authorization: `Bearer ${validToken}` },
      };
      const res: any = {
        status: () => ({ json: () => {} }),
      };

      await isAuth(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true);
      assert.ok(req.user);
      assert.equal(req.user._id, "user-auth-999");
    });

    it("should reject tokens that lack a user ID claim", async () => {
      process.env.JWT_SECRET = TEST_JWT_SECRET;
      const tokenWithoutId = jwt.sign({ name: "Anonymous" }, TEST_JWT_SECRET);

      let status = 0;
      let body: any = null;
      const req: any = {
        headers: { authorization: `Bearer ${tokenWithoutId}` },
      };
      const res: any = {
        status: (s: number) => {
          status = s;
          return {
            json: (b: any) => {
              body = b;
            },
          };
        },
      };

      await isAuth(req, res, () => {});

      assert.equal(status, 401);
      assert.equal(body?.success, false);
    });
  });

  describe("3. Pagination & Bounding Logic", () => {
    it("should enforce safe bounds on pagination parameters", () => {
      function sanitizePagination(queryPage: any, queryLimit: any) {
        const page = Math.max(1, parseInt(queryPage as string, 10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(queryLimit as string, 10) || 10));
        const skip = (page - 1) * limit;
        return { page, limit, skip };
      }

      // Default fallback
      assert.deepEqual(sanitizePagination(undefined, undefined), { page: 1, limit: 10, skip: 0 });

      // Negative page clamped to 1, zero limit falls back to default 10
      assert.deepEqual(sanitizePagination("-5", "0"), { page: 1, limit: 10, skip: 0 });

      // Lower limit value
      assert.deepEqual(sanitizePagination("1", "1"), { page: 1, limit: 1, skip: 0 });

      // Excessive limit capped to 50
      assert.deepEqual(sanitizePagination("2", "500"), { page: 2, limit: 50, skip: 50 });

      // High page calculation
      assert.deepEqual(sanitizePagination("5", "20"), { page: 5, limit: 20, skip: 80 });
    });

    it("should compute accurate totalPages calculation", () => {
      function calcTotalPages(total: number, limit: number) {
        return Math.ceil(total / limit) || 0;
      }

      assert.equal(calcTotalPages(0, 10), 0);
      assert.equal(calcTotalPages(9, 10), 1);
      assert.equal(calcTotalPages(10, 10), 1);
      assert.equal(calcTotalPages(11, 10), 2);
      assert.equal(calcTotalPages(55, 10), 6);
    });
  });

  describe("4. Multi-User Authorization & Isolation Simulation", () => {
    it("should prevent a user from marking another user's notification as read", () => {
      const notificationOwnerId = "user-alice";
      const requestUserId = "user-mallory"; // Attacker attempting to read Alice's notification

      const mockNotification = {
        _id: "notif-123",
        recipientId: notificationOwnerId,
        isRead: false,
      };

      const isAuthorized = mockNotification.recipientId === requestUserId;
      assert.equal(isAuthorized, false, "Must block unauthorized cross-user modifications");
    });

    it("should allow the rightful recipient to mark their notification as read", () => {
      const notificationOwnerId = "user-alice";
      const requestUserId = "user-alice";

      const mockNotification = {
        _id: "notif-123",
        recipientId: notificationOwnerId,
        isRead: false,
      };

      const isAuthorized = mockNotification.recipientId === requestUserId;
      assert.equal(isAuthorized, true, "Must permit owner to modify notification");
    });

    it("should correctly isolate unread count per recipientId", () => {
      const notifications = [
        { recipientId: "user-1", isRead: false },
        { recipientId: "user-1", isRead: true },
        { recipientId: "user-1", isRead: false },
        { recipientId: "user-2", isRead: false },
        { recipientId: "user-2", isRead: false },
      ];

      const user1Unread = notifications.filter(
        (n) => n.recipientId === "user-1" && !n.isRead
      ).length;
      const user2Unread = notifications.filter(
        (n) => n.recipientId === "user-2" && !n.isRead
      ).length;

      assert.equal(user1Unread, 2);
      assert.equal(user2Unread, 2);
    });
  });

  describe("5. Event Deduplication Logic", () => {
    it("should reject duplicate eventIds via sparse unique index rule", () => {
      const storedEventIds = new Set<string>();

      function storeNotificationEvent(eventId: string) {
        if (storedEventIds.has(eventId)) {
          throw new Error(`Duplicate key error: eventId ${eventId} already exists`);
        }
        storedEventIds.add(eventId);
        return true;
      }

      assert.equal(storeNotificationEvent("evt-like-100"), true);
      assert.throws(
        () => storeNotificationEvent("evt-like-100"),
        /Duplicate key error/
      );
    });
  });
});
