import { useState, useEffect, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Bell, Info, AlertTriangle, XCircle, CheckCircle, CheckCheck } from 'lucide-react';
import {
  useNotifications,
  useUnreadCount,
  useMarkAllNotificationsRead,
  useMarkNotificationsRead,
  type NotificationEntry,
} from '@/hooks/use-notifications';
import { formatRelativeTime } from '@insula/ui-shared/lib/format-relative-time';

const typeIcons = {
  info: Info,
  warning: AlertTriangle,
  error: XCircle,
  success: CheckCircle,
} as const;

const typeColors = {
  info: 'text-blue-400',
  warning: 'text-amber-400',
  error: 'text-red-400',
  success: 'text-green-400',
} as const;

export default function NotificationDropdown() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { data, isLoading } = useNotifications(10);
  const { data: unreadData } = useUnreadCount();
  const markAllRead = useMarkAllNotificationsRead();
  const markRead = useMarkNotificationsRead();
  const navigate = useNavigate();

  const notifications: readonly NotificationEntry[] = data?.data ?? [];
  const unreadCount = unreadData?.data?.count ?? 0;

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    if (open) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [open]);

  const handleMarkAllRead = () => {
    if (unreadCount > 0) {
      markAllRead.mutate();
    }
  };

  // Click-through: open the page this notification is about (server-resolved
  // `actionPath`) and mark it read. Legacy rows with no page fall back to the
  // full notifications list.
  const handleItemClick = (item: NotificationEntry) => {
    if (item.isRead === 0) {
      markRead.mutate([item.id]);
    }
    setOpen(false);
    navigate(item.actionPath ?? '/notifications');
  };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="relative rounded-md p-2 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 hover:text-gray-700 dark:hover:text-gray-100 transition-colors"
        aria-label="Notifications"
        data-testid="notification-bell"
      >
        <Bell size={20} />
        {unreadCount > 0 && (
          <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-red-500 text-[10px] font-bold text-white">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div
          className="fixed inset-x-2 top-16 sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-80 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-lg z-50"
          data-testid="notification-dropdown"
        >
          <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-700 px-4 py-3">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Notifications</h3>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={handleMarkAllRead}
                disabled={markAllRead.isPending}
                className="inline-flex items-center gap-1.5 rounded-md border border-brand-200 dark:border-brand-700 bg-brand-50 dark:bg-brand-900/30 px-2.5 py-1 text-xs font-medium text-brand-700 dark:text-brand-300 hover:bg-brand-100 dark:hover:bg-brand-800/40 transition-colors disabled:opacity-50"
                title="Mark all as read"
                data-testid="mark-all-read"
              >
                <CheckCheck size={14} />
                Mark all read ({unreadCount})
              </button>
            )}
          </div>

          <div className="max-h-72 overflow-y-auto">
            {isLoading && (
              <div className="px-4 py-6 text-center text-sm text-gray-500 dark:text-gray-400">Loading...</div>
            )}
            {!isLoading && notifications.length === 0 && (
              <div className="px-4 py-6 text-center text-sm text-gray-500 dark:text-gray-400">
                No new notifications
              </div>
            )}
            {!isLoading
              && notifications.map((item) => {
                const Icon = typeIcons[item.type] ?? Info;
                const color = typeColors[item.type] ?? 'text-gray-500 dark:text-gray-400';
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleItemClick(item)}
                    className={`flex w-full items-start gap-3 border-b border-gray-50 px-4 py-3 text-left last:border-b-0 hover:bg-gray-50 dark:border-gray-700 dark:hover:bg-gray-700/60 transition-colors ${
                      !item.isRead ? 'bg-brand-50/30 dark:bg-brand-900/10' : ''
                    }`}
                    data-testid="notification-item"
                  >
                    <Icon size={16} className={`mt-0.5 shrink-0 ${color}`} />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-gray-800 dark:text-gray-200">{item.title}</p>
                      <p className="whitespace-pre-line text-xs text-gray-500 dark:text-gray-400">{item.message}</p>
                      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{formatRelativeTime(item.createdAt)}</p>
                    </div>
                  </button>
                );
              })}
          </div>

          <div className="border-t border-gray-100 dark:border-gray-700 px-4 py-2 text-center">
            <Link
              to="/notifications"
              onClick={() => setOpen(false)}
              className="text-xs font-medium text-brand-600 hover:text-brand-700 dark:text-brand-400 dark:hover:text-brand-300"
              data-testid="notification-view-all"
            >
              View all notifications
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
