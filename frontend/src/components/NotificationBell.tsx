"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Bell,
  Check,
  CheckCheck,
  Heart,
  FileText,
  AlertCircle,
  RefreshCw,
  X,
} from "lucide-react";
import { useApp } from "../context/AppContext";
import { useNotifications } from "../context/NotificationContext";
import { formatNotificationTime, NotificationItem } from "../lib/notifications";

export const NotificationBell = () => {
  const { user } = useApp();
  const {
    notifications,
    unreadCount,
    isLoading,
    error,
    wsStatus,
    hasNewPulse,
    latestArrival,
    dismissLatestArrival,
    refreshNotifications,
    markAsRead,
    markAllAsRead,
  } = useNotifications();

  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const router = useRouter();

  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };

    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("keydown", handleEscape);
    };
  }, []);

  // Do not render any notification UI for unauthenticated users
  if (!user) return null;

  const handleNotificationClick = async (item: NotificationItem) => {
    if (!item.isRead) {
      await markAsRead(item._id);
    }
    setOpen(false);
    dismissLatestArrival();
    if (item.relatedBlogId) {
      router.push(`/blog/${item.relatedBlogId}`);
    }
  };

  const renderTypeIcon = (type: NotificationItem["notificationType"]) => {
    switch (type) {
      case "BLOG_LIKED":
        return (
          <div className="w-8 h-8 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
            <Heart className="w-4 h-4 fill-current" />
          </div>
        );
      case "BLOG_PUBLISHED":
        return (
          <div className="w-8 h-8 rounded-full bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
            <FileText className="w-4 h-4" />
          </div>
        );
      default:
        return (
          <div className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 flex items-center justify-center shrink-0">
            <Bell className="w-4 h-4" />
          </div>
        );
    }
  };

  const statusIndicatorClass =
    wsStatus === "connected"
      ? "bg-emerald-500"
      : wsStatus === "reconnecting" || wsStatus === "connecting" || wsStatus === "authenticating"
      ? "bg-amber-400 animate-pulse"
      : "bg-slate-300";

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-label="Notifications"
        aria-expanded={open}
        className="relative p-2 text-slate-600 hover:text-indigo-600 hover:bg-slate-100 rounded-xl transition focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
      >
        <Bell className={`w-5 h-5 ${hasNewPulse ? "animate-bounce text-indigo-600" : ""}`} />
        {unreadCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-indigo-600 text-white text-[10px] font-bold flex items-center justify-center shadow-sm">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {/* Dropdown Panel */}
      {open && (
        <div className="fixed sm:absolute left-4 right-4 sm:left-auto sm:right-0 top-16 sm:top-full sm:mt-2 sm:w-96 bg-white rounded-2xl border border-slate-200 shadow-xl z-50 overflow-hidden">
          {/* Header */}
          <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-slate-900">Notifications</span>
              <span
                title={`Live status: ${wsStatus}`}
                className={`w-2 h-2 rounded-full ${statusIndicatorClass}`}
              />
              {unreadCount > 0 && (
                <span className="text-xs font-medium text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-full">
                  {unreadCount} new
                </span>
              )}
            </div>

            {unreadCount > 0 && (
              <button
                type="button"
                onClick={markAllAsRead}
                className="flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-700 hover:bg-indigo-50 px-2 py-1 rounded-lg transition"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                Mark all read
              </button>
            )}
          </div>

          {/* Error Banner */}
          {error && (
            <div className="px-4 py-2.5 bg-rose-50 border-b border-rose-100 flex items-center justify-between gap-2 text-xs text-rose-700">
              <div className="flex items-center gap-1.5 min-w-0">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span className="truncate">{error}</span>
              </div>
              <button
                type="button"
                onClick={refreshNotifications}
                className="flex items-center gap-1 font-semibold hover:underline shrink-0"
              >
                <RefreshCw className="w-3 h-3" />
                Retry
              </button>
            </div>
          )}

          {/* Content List */}
          <div className="max-h-96 overflow-y-auto divide-y divide-slate-100">
            {isLoading && notifications.length === 0 ? (
              <div className="p-4 space-y-3">
                {[1, 2, 3].map((idx) => (
                  <div key={idx} className="flex items-start gap-3 animate-pulse">
                    <div className="w-8 h-8 rounded-full bg-slate-200 shrink-0" />
                    <div className="flex-1 space-y-2">
                      <div className="h-3 bg-slate-200 rounded w-3/4" />
                      <div className="h-2.5 bg-slate-100 rounded w-1/3" />
                    </div>
                  </div>
                ))}
              </div>
            ) : notifications.length === 0 ? (
              <div className="py-10 px-6 text-center">
                <div className="w-10 h-10 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center mx-auto mb-2.5">
                  <Bell className="w-5 h-5" />
                </div>
                <p className="text-sm font-medium text-slate-700">You&apos;re all caught up</p>
                <p className="text-xs text-slate-400 mt-1">
                  New activity on your blogs will appear here in real time.
                </p>
              </div>
            ) : (
              notifications.map((item) => (
                <div
                  key={item._id}
                  onClick={() => handleNotificationClick(item)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleNotificationClick(item);
                    }
                  }}
                  className={`px-4 py-3 flex items-start gap-3 cursor-pointer transition ${
                    item.isRead
                      ? "bg-white hover:bg-slate-50"
                      : "bg-indigo-50/45 hover:bg-indigo-50/80"
                  }`}
                >
                  {renderTypeIcon(item.notificationType)}

                  <div className="flex-1 min-w-0">
                    <p
                      className={`text-sm leading-snug ${
                        item.isRead ? "text-slate-600" : "text-slate-900 font-medium"
                      }`}
                    >
                      {item.message}
                    </p>
                    <div className="mt-1 flex items-center gap-2 text-xs text-slate-400">
                      <span>{formatNotificationTime(item.createdAt)}</span>
                      {item.relatedBlogId && (
                        <>
                          <span>•</span>
                          <span className="text-indigo-600 font-medium">View blog</span>
                        </>
                      )}
                    </div>
                  </div>

                  {!item.isRead && (
                    <button
                      type="button"
                      title="Mark as read"
                      onClick={(e) => {
                        e.stopPropagation();
                        markAsRead(item._id);
                      }}
                      className="p-1 text-indigo-600 hover:bg-indigo-100 rounded-md transition shrink-0"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Subtle Real-Time Toast Indicator for Fresh WebSocket Arrivals */}
      {latestArrival && !open && (
        <div
          role="status"
          onClick={() => handleNotificationClick(latestArrival)}
          className="fixed bottom-5 right-5 z-50 max-w-xs w-full bg-white border border-indigo-200 shadow-lg shadow-indigo-500/10 rounded-xl p-3 flex items-start gap-3 cursor-pointer hover:border-indigo-300 transition"
        >
          {renderTypeIcon(latestArrival.notificationType)}
          <div className="flex-1 min-w-0">
            <p className="text-xs font-semibold text-indigo-600 uppercase tracking-wide">
              New notification
            </p>
            <p className="text-sm text-slate-800 line-clamp-2 mt-0.5">
              {latestArrival.message}
            </p>
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={(e) => {
              e.stopPropagation();
              dismissLatestArrival();
            }}
            className="p-1 text-slate-400 hover:text-slate-600 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
};
