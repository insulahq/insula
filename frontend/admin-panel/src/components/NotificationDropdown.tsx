import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell, Info, AlertTriangle, XCircle, CheckCircle, CheckCheck } from 'lucide-react';
import { useNotifications, useUnreadCount, useMarkAllNotificationsRead, useMarkNotificationsRead } from '@/hooks/use-notifications';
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

  const notifications = data?.data ?? [];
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

  // Clicking a notification takes the operator straight to the page where they
  // act on it (server-resolved `actionPath`), and marks it read on the way.
  // Falls back to the full notifications list for the legacy family.
  const handleItemClick = (item: { id: string; isRead: number; actionPath: string | null }) => {
    if (!item.isRead) {
      markRead.mutate([item.id]);
    }
    setOpen(false);
    navigate(item.actionPath ?? '/platform/notifications');
  };

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((prev) => !prev)}
        className="relative rounded-md p-2 text-gray-500 hover:bg-gray-100 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-100 transition-colors"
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
          className="fixed inset-x-2 top-16 sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-80 rounded-xl border border-gray-200 bg-white shadow-lg z-50 dark:border-gray-700 dark:bg-gray-800"
          data-testid="notification-dropdown"
        >
          <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3 dark:border-gray-700">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Notifications</h3>
            {unreadCount > 0 && (
              <button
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
              <div className="px-4 py-6 text-center text-sm text-gray-500 dark:text-gray-400">No notifications</div>
            )}
            {!isLoading &&
              notifications.map((item) => {
                const Icon = typeIcons[item.type] ?? Info;
                const color = typeColors[item.type] ?? 'text-gray-500 dark:text-gray-400';
                // Secondary destinations render as their own controls. The row
                // itself stays one button (the primary action), so these have
                // to sit OUTSIDE it — a button nested in a button is invalid
                // markup and the inner one stops working.
                const secondary = (item.links ?? []).filter((l) => l.style !== 'primary');
                return (
                  <div
                    key={item.id}
                    className={`border-b border-gray-50 last:border-b-0 dark:border-gray-700 ${!item.isRead ? 'bg-brand-50/30 dark:bg-brand-900/10' : ''}`}
                  >
                    <button
                      type="button"
                      onClick={() => handleItemClick(item)}
                      className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-gray-50 dark:hover:bg-gray-700/60"
                      data-testid="notification-item"
                    >
                      <Icon size={16} className={`mt-0.5 shrink-0 ${color}`} />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-gray-800 dark:text-gray-200">{item.title}</p>
                        <p className="whitespace-pre-line text-xs text-gray-500 dark:text-gray-400">{item.message}</p>
                        <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{formatRelativeTime(item.createdAt)}</p>
                      </div>
                    </button>
                    {secondary.length > 0 && (
                      <div className="flex flex-wrap gap-2 px-4 pb-2.5 pl-11">
                        {secondary.map((link) => (
                          <button
                            key={link.path}
                            type="button"
                            data-testid="notification-secondary-link"
                            onClick={() => {
                              setOpen(false);
                              if (!item.isRead) markRead.mutate([item.id]);
                              navigate(link.path);
                            }}
                            className="rounded-md border border-gray-200 px-2 py-1 text-xs font-medium text-gray-600 transition-colors hover:border-brand-300 hover:text-brand-700 dark:border-gray-600 dark:text-gray-300 dark:hover:border-brand-600 dark:hover:text-brand-300"
                          >
                            {link.text}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>

          <div className="border-t border-gray-100 px-4 py-2 dark:border-gray-700">
            <button
              onClick={() => {
                setOpen(false);
                // The operator's own history, not the configuration page.
                navigate('/notifications');
              }}
              className="w-full rounded-lg py-1.5 text-center text-xs font-medium text-brand-600 hover:bg-brand-50 dark:text-brand-400 dark:hover:bg-brand-900/20"
              data-testid="notification-view-all"
            >
              View all notifications
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
