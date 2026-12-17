#!/usr/bin/env bash
# run-integration-tests.sh — start a throwaway Postgres in Docker, run the
# backend integration suites against it the way CI does
# (scripts/ci-integration-tests.sh, zero skipped tests), and remove it again.
#
# ENV
#   TEST_DB_PORT   host port to publish (default: 5433, or a free port of the
#                  range a DinD passes on — see scripts/lib/docker-ports.sh)
#   PDNS_API_URL   reuse a PowerDNS instead of starting one
set -euo pipefail

BACKEND_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "${BACKEND_DIR}/.." && pwd)"
# shellcheck source=scripts/lib/docker-ports.sh
source "${REPO_ROOT}/scripts/lib/docker-ports.sh"

log() { echo "[$(date '+%H:%M:%S')] $*"; }

# One project per run: worktrees and other projects share the Docker daemon.
PROJECT="insula-integration-$$"
compose() { docker compose -p "${PROJECT}" -f "${BACKEND_DIR}/docker-compose.test.yml" "$@"; }

TEST_DB_PORT="${TEST_DB_PORT:-$(docker_publish_port 5433)}"
# The published port can be reachable from the LAN, so no fixed password.
TEST_DB_PASSWORD="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
export TEST_DB_PORT TEST_DB_PASSWORD

trap 'compose down --volumes >/dev/null 2>&1 || true' EXIT

log "Starting the test PostgreSQL..."
compose up -d --wait --wait-timeout 90 || {
  compose logs >&2
  log "ERROR: PostgreSQL did not become ready"
  exit 1
}

DATABASE_URL="postgresql://platform:${TEST_DB_PASSWORD}@$(docker_published_host):${TEST_DB_PORT}/platform_test"
export DATABASE_URL
export JWT_SECRET="test-secret-key-for-testing-only"
export NODE_ENV="test"
# CI runs in UTC, and some suites judge times of day.
export TZ=UTC

log "Running the integration suites..."
"${REPO_ROOT}/scripts/ci-integration-tests.sh"
