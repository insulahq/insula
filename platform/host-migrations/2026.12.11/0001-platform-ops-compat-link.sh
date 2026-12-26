#!/usr/bin/env bash
# description: Adds the `platform-ops` command as a link to `insula` on servers that were installed without it.
# idempotent: creates the link only when /usr/local/bin/platform-ops does not exist (or is a dangling link); a node that has it, as a link or as a file, is left alone.
# allow-paths: /usr/local/bin/platform-ops
# blocks-on-failure: no    # ADR-056: a convenience name; nothing later depends on it.
# phase: before-services    # ADR-064: a link on the host, independent of the running release.
# interrupts: none
set -euo pipefail

# ADR-055 renamed the operator CLI to `insula` and keeps `platform-ops` as a
# compatibility link. The rebrand migration (2026.7.4/0001) creates it only where
# the old binary existed, and bootstrap created it only after fetching a release,
# so a node installed with `insula bootstrap` has neither and `platform-ops …`
# from an older runbook fails with "command not found". Bootstrap makes the link
# on every path now; this is the same for nodes that are already installed.

MIG="platform-ops-compat-link"
BIN=/usr/local/bin/insula
LINK=/usr/local/bin/platform-ops

if [[ ! -x "$BIN" ]]; then
  echo "${MIG}: no ${BIN} on this node — nothing to link to."
  exit 0
fi
# -e follows the link, so a dangling one is replaced; anything that resolves stays.
if [[ -e "$LINK" ]]; then
  echo "${MIG}: ${LINK} already exists — nothing to do."
  exit 0
fi
ln -sfn insula "$LINK"
echo "${MIG}: ${LINK} -> insula."
