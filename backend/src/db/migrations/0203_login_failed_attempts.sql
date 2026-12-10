-- Per-account password sign-in throttle (auth/login-throttle.ts): failed
-- attempts in the current window, whichever address they come from. The
-- per-IP rate limit alone let a botnet spread guesses across addresses.
ALTER TABLE users ADD COLUMN IF NOT EXISTS login_failed_attempts integer DEFAULT 0 NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS login_failed_window_started_at timestamp with time zone;
