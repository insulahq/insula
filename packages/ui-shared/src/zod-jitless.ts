/**
 * Imported FIRST by each panel's main.tsx, before any schema module loads.
 *
 * Zod v4 probes for eval support (`Function('')`) when it builds an object
 * schema, to compile a faster parser. The panels' Content-Security-Policy
 * (frontend/spa-csp.conf) forbids eval, so the probe fails — Zod falls back
 * to its interpreter, but every page load reports a CSP violation. jitless
 * makes Zod skip the probe and use the interpreter from the start. The flag
 * lives on globalThis, shared with @insula/api-contracts' copy of Zod.
 */
import { config } from 'zod';

config({ jitless: true });
