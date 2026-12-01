import { Router } from "express";
import { isAuth } from "../middleware/isAuth";
import {
  getNotifications,
  getUnreadNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
} from "../controllers/notificationController";

const router = Router();

// All notification routes are protected with JWT authentication
router.use(isAuth);

router.get("/", getNotifications);
router.get("/unread", getUnreadNotifications);
router.patch("/:id/read", markNotificationAsRead);
router.patch("/read-all", markAllNotificationsAsRead);

export default router;
