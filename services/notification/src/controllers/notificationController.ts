import { Response } from "express";
import mongoose from "mongoose";
import { AuthenticatedRequest } from "../middleware/isAuth";
import { Notification } from "../model/Notification";
import { TryCatch } from "../utils/TryCatch";

// @desc   Get paginated notifications for the authenticated user
// @route  GET /api/v1/notifications
export const getNotifications = TryCatch(
  async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, parseInt(req.query.limit as string, 10) || 10)
    );
    const skip = (page - 1) * limit;
    const unreadOnly = req.query.unreadOnly === "true";

    const filter: Record<string, any> = { recipientId: userId };
    if (unreadOnly) {
      filter.isRead = false;
    }

    const [notifications, total, unreadCount] = await Promise.all([
      Notification.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Notification.countDocuments(filter),
      Notification.countDocuments({ recipientId: userId, isRead: false }),
    ]);

    return res.status(200).json({
      success: true,
      total,
      unreadCount,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 0,
      notifications,
    });
  }
);

// @desc   Get unread notifications and accurate count for authenticated user
// @route  GET /api/v1/notifications/unread
export const getUnreadNotifications = TryCatch(
  async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, parseInt(req.query.limit as string, 10) || 10)
    );
    const skip = (page - 1) * limit;

    const filter = { recipientId: userId, isRead: false };

    const [notifications, count] = await Promise.all([
      Notification.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Notification.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      count,
      page,
      limit,
      totalPages: Math.ceil(count / limit) || 0,
      notifications,
    });
  }
);

// @desc   Mark a specific notification as read (with authorization check)
// @route  PATCH /api/v1/notifications/:id/read
export const markNotificationAsRead = TryCatch(
  async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?._id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid notification ID format",
      });
    }

    const notification = await Notification.findById(id);
    if (!notification) {
      return res.status(404).json({
        success: false,
        message: "Notification not found",
      });
    }

    // Authorization check: User can only modify their own notifications
    if (notification.recipientId !== userId) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to modify this notification",
      });
    }

    if (!notification.isRead) {
      notification.isRead = true;
      await notification.save();
    }

    return res.status(200).json({
      success: true,
      message: "Notification marked as read",
      notification,
    });
  }
);

// @desc   Mark all unread notifications as read for authenticated user
// @route  PATCH /api/v1/notifications/read-all
export const markAllNotificationsAsRead = TryCatch(
  async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const result = await Notification.updateMany(
      { recipientId: userId, isRead: false },
      { $set: { isRead: true } }
    );

    return res.status(200).json({
      success: true,
      message: "All notifications marked as read",
      modifiedCount: result.modifiedCount,
    });
  }
);
