"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  ReactNode,
} from "react";
import axios from "axios";
import { useApp } from "./AppContext";
import {
  NotificationItem,
  NotificationWebSocketClient,
  WebSocketConnectionStatus,
  mergeNotifications,
} from "../lib/notifications";

interface NotificationContextType {
  notifications: NotificationItem[];
  unreadCount: number;
  isLoading: boolean;
  error: string | null;
  wsStatus: WebSocketConnectionStatus;
  hasNewPulse: boolean;
  latestArrival: NotificationItem | null;
  dismissLatestArrival: () => void;
  refreshNotifications: () => Promise<void>;
  markAsRead: (notificationId: string) => Promise<void>;
  markAllAsRead: () => Promise<void>;
}

const NotificationContext = createContext<NotificationContextType | undefined>(undefined);

export const NotificationProvider = ({ children }: { children: ReactNode }) => {
  const { user, token, NOTIFICATION_API, NOTIFICATION_WS_URL } = useApp();

  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [wsStatus, setWsStatus] = useState<WebSocketConnectionStatus>("disconnected");
  const [hasNewPulse, setHasNewPulse] = useState<boolean>(false);
  const [latestArrival, setLatestArrival] = useState<NotificationItem | null>(null);

  const tokenRef = useRef<string | null>(token);
  const clientRef = useRef<NotificationWebSocketClient | null>(null);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seenKeysRef = useRef<Set<string>>(new Set());

  const recordSeenItems = useCallback((items: NotificationItem[]) => {
    for (const item of items) {
      if (item._id) seenKeysRef.current.add(item._id);
      if (item.eventId) seenKeysRef.current.add(item.eventId);
    }
  }, []);

  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  const triggerNewIndicator = useCallback((item: NotificationItem) => {
    setHasNewPulse(true);
    setLatestArrival(item);
    if (pulseTimerRef.current) {
      clearTimeout(pulseTimerRef.current);
    }
    pulseTimerRef.current = setTimeout(() => {
      setHasNewPulse(false);
    }, 5000);
  }, []);

  const dismissLatestArrival = useCallback(() => {
    setLatestArrival(null);
    setHasNewPulse(false);
  }, []);

  /**
   * Fetches latest notifications + unread count via REST and merges safely without duplicates.
   */
  const fetchAndMergeNotifications = useCallback(async () => {
    const activeToken = tokenRef.current;
    if (!activeToken) return;

    setIsLoading(true);
    setError(null);

    try {
      const [listRes, unreadRes] = await Promise.all([
        axios.get(`${NOTIFICATION_API}?page=1&limit=20`, {
          headers: { Authorization: `Bearer ${activeToken}` },
          timeout: 6000,
        }),
        axios.get(`${NOTIFICATION_API}/unread?page=1&limit=20`, {
          headers: { Authorization: `Bearer ${activeToken}` },
          timeout: 6000,
        }),
      ]);

      const listItems: NotificationItem[] = Array.isArray(listRes.data?.notifications)
        ? listRes.data.notifications
        : [];
      const unreadItems: NotificationItem[] = Array.isArray(unreadRes.data?.notifications)
        ? unreadRes.data.notifications
        : [];
      const serverUnreadCount: number =
        typeof unreadRes.data?.count === "number"
          ? unreadRes.data.count
          : typeof listRes.data?.unreadCount === "number"
          ? listRes.data.unreadCount
          : unreadItems.length;

      const combined = [...unreadItems, ...listItems];
      recordSeenItems(combined);
      setNotifications((prev) => mergeNotifications(prev, combined));
      setUnreadCount(serverUnreadCount);
    } catch (err: any) {
      setError(err?.response?.data?.message || "Unable to load notifications");
    } finally {
      setIsLoading(false);
    }
  }, [NOTIFICATION_API]);

  /**
   * Synchronizes missed unread notifications upon WebSocket reconnection.
   */
  const recoverOfflineUnread = useCallback(async () => {
    const activeToken = tokenRef.current;
    if (!activeToken) return;

    try {
      const unreadRes = await axios.get(`${NOTIFICATION_API}/unread?page=1&limit=50`, {
        headers: { Authorization: `Bearer ${activeToken}` },
        timeout: 6000,
      });
      const unreadItems: NotificationItem[] = Array.isArray(unreadRes.data?.notifications)
        ? unreadRes.data.notifications
        : [];
      const count: number =
        typeof unreadRes.data?.count === "number" ? unreadRes.data.count : unreadItems.length;

      recordSeenItems(unreadItems);
      setNotifications((prev) => mergeNotifications(prev, unreadItems));
      setUnreadCount(count);
      setError(null);
    } catch {
      // Retain existing state if background sync fails transiently
    }
  }, [NOTIFICATION_API]);

  const userId = user?._id;

  useEffect(() => {
    // Cleanup & clear state immediately if unauthenticated / logged out
    if (!userId || !token) {
      if (clientRef.current) {
        clientRef.current.disconnect();
        clientRef.current = null;
      }
      if (pulseTimerRef.current) {
        clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
      seenKeysRef.current.clear();
      setNotifications([]);
      setUnreadCount(0);
      setError(null);
      setHasNewPulse(false);
      setLatestArrival(null);
      setWsStatus("disconnected");
      return;
    }

    // 1. Initial REST load
    fetchAndMergeNotifications();

    // 2. Establish WebSocket client (single instance per authenticated session)
    const client = new NotificationWebSocketClient({
      wsUrl: NOTIFICATION_WS_URL,
      getToken: () => tokenRef.current,
      onStatusChange: (status) => {
        setWsStatus(status);
      },
      onNotification: (incoming) => {
        const isDuplicate =
          (incoming._id && seenKeysRef.current.has(incoming._id)) ||
          (incoming.eventId && seenKeysRef.current.has(incoming.eventId));

        if (!isDuplicate) {
          recordSeenItems([incoming]);
          if (!incoming.isRead) {
            setUnreadCount((count) => count + 1);
            triggerNewIndicator(incoming);
          }
        }
        setNotifications((prev) => mergeNotifications(prev, [incoming]));
      },
      onUnreadSync: ({ unreadCount: syncCount, notifications: syncItems }) => {
        recordSeenItems(syncItems);
        setNotifications((prev) => mergeNotifications(prev, syncItems));
        setUnreadCount(syncCount);
      },
      onReconnected: () => {
        // Explicit REST recovery to merge any notifications missed offline
        recoverOfflineUnread();
      },
      onAuthError: (msg) => {
        setError(msg || "Notification session expired");
      },
    });

    clientRef.current = client;
    client.connect();

    return () => {
      client.disconnect();
      if (clientRef.current === client) {
        clientRef.current = null;
      }
      if (pulseTimerRef.current) {
        clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
    };
  }, [
    userId,
    token,
    NOTIFICATION_WS_URL,
    fetchAndMergeNotifications,
    recoverOfflineUnread,
    triggerNewIndicator,
    recordSeenItems,
  ]);

  const markAsRead = useCallback(
    async (notificationId: string) => {
      const activeToken = tokenRef.current;
      if (!activeToken || !notificationId) return;

      const target = notifications.find((n) => n._id === notificationId);
      const wasUnread = target ? !target.isRead : false;

      // Optimistic state update
      if (wasUnread) {
        setNotifications((prev) =>
          prev.map((n) => (n._id === notificationId ? { ...n, isRead: true } : n))
        );
        setUnreadCount((c) => Math.max(0, c - 1));
      }

      try {
        await axios.patch(
          `${NOTIFICATION_API}/${notificationId}/read`,
          {},
          { headers: { Authorization: `Bearer ${activeToken}` } }
        );
      } catch (err: any) {
        // Revert optimistic update on failure
        if (wasUnread) {
          setNotifications((prev) =>
            prev.map((n) => (n._id === notificationId ? { ...n, isRead: false } : n))
          );
          setUnreadCount((c) => c + 1);
        }
        setError(err?.response?.data?.message || "Failed to mark notification as read");
      }
    },
    [NOTIFICATION_API, notifications]
  );

  const markAllAsRead = useCallback(async () => {
    const activeToken = tokenRef.current;
    if (!activeToken || unreadCount === 0) return;

    const prevSnapshot = notifications;
    const prevUnread = unreadCount;

    // Optimistic update
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
    setUnreadCount(0);
    setHasNewPulse(false);

    try {
      await axios.patch(
        `${NOTIFICATION_API}/read-all`,
        {},
        { headers: { Authorization: `Bearer ${activeToken}` } }
      );
    } catch (err: any) {
      setNotifications(prevSnapshot);
      setUnreadCount(prevUnread);
      setError(err?.response?.data?.message || "Failed to mark all notifications as read");
    }
  }, [NOTIFICATION_API, notifications, unreadCount]);

  return (
    <NotificationContext.Provider
      value={{
        notifications,
        unreadCount,
        isLoading,
        error,
        wsStatus,
        hasNewPulse,
        latestArrival,
        dismissLatestArrival,
        refreshNotifications: fetchAndMergeNotifications,
        markAsRead,
        markAllAsRead,
      }}
    >
      {children}
    </NotificationContext.Provider>
  );
};

export const useNotifications = () => {
  const context = useContext(NotificationContext);
  if (!context) {
    throw new Error("useNotifications must be used within a NotificationProvider");
  }
  return context;
};
