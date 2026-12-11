-- Sign-in hand-off codes: how a browser that finished a sign-in somewhere else
-- (the OIDC callback, an operator's "Login as tenant") receives its session.
--
-- Both used to put the access JWT itself in the redirect URL
-- (`/login?token=<jwt>&user=…`). A URL is the wrong place for a credential: it
-- lands in browser history, proxy and ingress access logs and Referer headers,
-- and the OIDC callback sent it to whatever redirect_uri the authorize request
-- named. Now the redirect carries a random single-use code, and the panel trades
-- it for the session with a POST (auth/login-handoff.ts).
--
--   code_hash             sha256 of the code; the code itself is never stored
--   purpose               'oidc' | 'impersonation'
--   user_id               who the session is for
--   impersonator_id       the staff member, for 'impersonation'
--   tenant_id             the tenant, for 'impersonation'
--   binding_hash          sha256 of the browser-binding cookie the OIDC flow set
--                         at /authorize; the code is redeemed only together with
--                         that cookie. NULL for 'impersonation' (the code crosses
--                         from the admin host to the tenant host, where no cookie
--                         of the admin host exists).
--   binding_cookie        the name of that cookie
--   expires_at            short: the browser redeems it within seconds
--   consumed_at           set atomically on redemption; a second redemption fails
CREATE TABLE IF NOT EXISTS "login_handoff_codes" (
  "code_hash" text PRIMARY KEY,
  "purpose" text NOT NULL CHECK ("purpose" IN ('oidc', 'impersonation')),
  "user_id" varchar(36) NOT NULL,
  "impersonator_id" varchar(36),
  "tenant_id" varchar(36),
  "binding_hash" text,
  "binding_cookie" text,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "login_handoff_codes_expires_at_idx" ON "login_handoff_codes" ("expires_at");

-- The OIDC flow is bound to the browser that started it: /authorize sets a
-- random cookie and stores its hash with the state; the callback refuses a
-- state that arrives without it. Without the binding an attacker could start a
-- flow and have a victim's browser complete it (login CSRF).
ALTER TABLE "oidc_pkce_state" ADD COLUMN IF NOT EXISTS "browser_binding_hash" text;

-- Link an OIDC sign-in to an existing account by e-mail address only when the
-- IdP says it verified that address (`email_verified: true`). Some IdPs never
-- send the claim (Microsoft Entra ID among them); a provider whose operator
-- knows its addresses are trustworthy can opt in here. Default: off.
ALTER TABLE "oidc_providers" ADD COLUMN IF NOT EXISTS "trust_unverified_email" integer DEFAULT 0 NOT NULL;

-- A provider that auto-provisions creates operator accounts with its
-- default_role. super_admin was never offered by the panel, but the API took
-- any string; an account the IdP creates is never a super_admin.
UPDATE "oidc_providers" SET "default_role" = 'read_only' WHERE "default_role" = 'super_admin';
