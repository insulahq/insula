# syntax=docker/dockerfile:1.7

# ─── deps: install from the LOCKFILE, in the real workspace layout ──────────
#
# WHY (2026-08-06): this image used to run `npm install` from package.json with
# NO lockfile in the build context, so every build re-resolved `^` ranges against
# the live registry and package-lock.json did not govern what shipped — the exact
# gap the 2026-08 keyv/@adminide-stack hijack-and-republish wave exploits.
# `npm ci` installs the locked tree or fails.
#
# All five workspace manifests are copied because npm ci requires the same
# workspace set the lockfile was generated from. The three workspaces this panel
# actually needs are selected explicitly, so their dependencies are installed
# rather than just symlinked.
# glibc (slim), NOT alpine/musl. package-lock.json is generated on glibc, so it
# records @rolldown/binding-linux-x64-gnu and no musl variant. The previous
# `npm install` hid this by re-resolving on alpine and quietly picking the musl
# binding — which is exactly the non-reproducibility this change removes. Under
# `npm ci` the locked gnu binding is installed faithfully and then cannot load
# on musl ("MODULE_NOT_FOUND … rolldown/dist/shared/binding"). Building on glibc
# makes the lockfile and the build platform agree. The RUNTIME image below is
# untouched (nginx:alpine) — only static assets cross the stage boundary.
FROM node:22-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da AS deps
WORKDIR /repo
COPY package.json package-lock.json ./
COPY packages/api-contracts/package.json packages/api-contracts/
COPY packages/ui-restore-cart/package.json packages/ui-restore-cart/
COPY backend/package.json backend/
COPY frontend/admin-panel/package.json frontend/admin-panel/
COPY frontend/tenant-panel/package.json frontend/tenant-panel/
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --include-workspace-root \
           --workspace @insula/admin-panel \
           --workspace @insula/ui-restore-cart \
           --workspace @insula/api-contracts \
           --ignore-scripts --prefer-offline --no-audit --no-fund
# The old build had to `rm -rf packages/ui-restore-cart/node_modules/react*`
# after installing that package standalone: a second React copy made Vite bundle
# two dispatchers and /backups/restore died on "Cannot read properties of null
# (reading 'useState')". A workspaces install hoists ONE react to the root, so
# the duplicate cannot arise — asserted here rather than assumed, because the
# failure mode is a runtime crash on one page, not a build error.
RUN test ! -e packages/ui-restore-cart/node_modules/react \
    && test ! -e frontend/admin-panel/node_modules/react \
    || { echo "ERROR: react was NOT hoisted — a duplicate copy would crash /backups/restore"; exit 1; }

# ─── builder: shared contracts → shared UI → panel ─────────────────────────
#
# The workspace layout matches the repo, so every "@insula/*": "*" reference
# resolves natively. The three `sed` rewrites the flattened layout needed (and
# their drift-detection guards) are gone.
FROM deps AS builder
# --build --force: a stale tsbuildinfo restored from a layer cache otherwise
# makes tsc emit ZERO files while exiting 0 (feedback_api_contracts_build_force).
COPY packages/api-contracts/ packages/api-contracts/
RUN npx tsc --build --force packages/api-contracts
COPY packages/ui-restore-cart/ packages/ui-restore-cart/
RUN npx tsc --build --force packages/ui-restore-cart
# Code both panels share: plain source behind the @insula/ui-shared alias in
# vite.config.ts, so there is nothing to build, only to copy.
COPY packages/ui-shared/ packages/ui-shared/
COPY frontend/admin-panel/index.html frontend/admin-panel/tsconfig.json frontend/admin-panel/vite.config.ts frontend/admin-panel/postcss.config.js frontend/admin-panel/
COPY frontend/admin-panel/src/ frontend/admin-panel/src/
COPY frontend/admin-panel/public/ frontend/admin-panel/public/
RUN cd frontend/admin-panel && npx vite build

# nginx mainline (odd minor), the line tenants' static sites also run on.
# Stable gets only critical fixes; nginx recommends mainline unless third-party
# modules are loaded, and the panels load none.
# The platform's other nginx pods (error pages, Roundcube) run this exact image:
# after a bump, scripts/ci-nginx-image-sync.sh --write carries it to k8s/.
FROM nginx:1.31-alpine@sha256:0563c36f94a6d3ec3584161b77859f740f7e20b4853f52c796a864ce6908e8ea
# Package fixes published after the base image was built (an image is only
# rebuilt when its sources change): take them at build time.
RUN apk upgrade --no-cache
COPY --from=builder /repo/frontend/admin-panel/dist/ /usr/share/nginx/html/
# Nginx config template — BACKEND_HOST/BACKEND_PORT substituted at startup
COPY frontend/admin-panel/nginx.conf.template /etc/nginx/conf.d/default.conf.template
COPY frontend/admin-panel/nginx.conf /etc/nginx/conf.d/default.conf
COPY frontend/admin-panel/config.template.js /usr/share/nginx/html/config.template.js
COPY frontend/security-headers.conf /etc/nginx/security-headers.conf
COPY frontend/access-log.conf /etc/nginx/conf.d/access-log.conf
COPY frontend/spa-csp.conf /etc/nginx/spa-csp.conf
COPY frontend/docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

# Runtime config defaults (same-origin API, k8s service DNS for proxy backend)
ENV API_URL=""
ENV TENANT_PANEL_URL=""
ENV STALWART_ADMIN_URL=""
ENV LONGHORN_URL=""
ENV BACKEND_HOST="platform-api.platform.svc.cluster.local"
ENV BACKEND_PORT="3000"

EXPOSE 80
ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["nginx", "-g", "daemon off;"]

HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -q --spider http://localhost/health || exit 1
