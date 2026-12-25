#!/usr/bin/env bash
# scripts/vm-integration-tests/lib/lab-state.sh — the lab's persistent state file.
#
# The lab's services keep their credentials for life (unlike a throw-away run,
# whose services VM regenerates them per run): a PowerDNS API key that a cluster's
# DNS provider row holds, S3 keys a backup target holds, the step-ca password, the
# clusters' admin passwords. They are generated ONCE and kept in LAB_STATE_FILE
# (0600, never committed). Values are shell-quoted (`%q`), so the file is sourced.
#
# With a secret store (LAB_SECRETS_RUN in lab.env) the credentials come from the
# environment instead and the file holds only what the lab records about itself
# (installed clusters, each VM's OS). They are then never generated: a new value
# would lock the scripts out of the services and clusters that hold the old one.

# Every credential of the lab — what the store has to provide.
LAB_SECRET_NAMES=(LAB_PDNS_API_KEY LAB_STEPCA_PASSWORD LAB_S3_USER_SUFFIX LAB_S3_PW LAB_SFTP_PW LAB_SMB_PW
                  LAB_DEV_ADMIN_PASSWORD LAB_STG_ADMIN_PASSWORD)

# With a store, only what it put in the environment counts, and it is not passed on to
# every child process. Without one the file is the only source: a leftover variable in
# the caller's shell must not replace it.
declare -A _LAB_GIVEN=()
[[ -z "${LAB_SECRETS_RUN:-}" ]] || for _n in "${LAB_SECRET_NAMES[@]}"; do
  if [[ -n "${!_n:-}" ]]; then _LAB_GIVEN[$_n]="${!_n}"; export -n "${_n?}"; fi
done
unset _n

lab_state_load() {
  # shellcheck source=/dev/null
  [[ -r "$LAB_STATE_FILE" ]] && source "$LAB_STATE_FILE"
  [[ -n "${LAB_SECRETS_RUN:-}" ]] || return 0
  local n   # a credential still in the file does not stand in for a missing one
  for n in "${LAB_SECRET_NAMES[@]}"; do printf -v "$n" '%s' "${_LAB_GIVEN[$n]:-}"; done
  return 0
}

# lab_state_get <name> — the stored value, empty when unset.
lab_state_get() {
  lab_state_load
  printf '%s' "${!1:-}"
}

# lab_state_set <name> <value> — set (or replace) one entry, keep the file 0600.
lab_state_set() {
  local name="$1" value="$2" tmp
  mkdir -p "$(dirname "$LAB_STATE_FILE")"
  tmp="$(mktemp "${LAB_STATE_FILE}.XXXXXX")"
  chmod 0600 "$tmp"
  # grep exits 1 when every line was filtered out — not an error here.
  if [[ -r "$LAB_STATE_FILE" ]]; then grep -v "^${name}=" "$LAB_STATE_FILE" > "$tmp" || true; fi
  printf '%s=%q\n' "$name" "$value" >> "$tmp"
  mv -f "$tmp" "$LAB_STATE_FILE"
  printf -v "$name" '%s' "$value"
}

# lab_secrets_require — every credential is there, or say which are not. Called before
# a command that uses them: a failing $(lab_state_secret …) inside a printf is not fatal.
lab_secrets_require() {
  [[ -n "${LAB_SECRETS_RUN:-}" ]] || return 0   # no store: generated on first use
  local n missing=()
  lab_state_load
  for n in "${LAB_SECRET_NAMES[@]}"; do [[ -n "${!n:-}" ]] || missing+=("$n"); done
  (( ${#missing[@]} == 0 )) && return 0
  echo "lab: the secret store did not provide: ${missing[*]}" >&2
  echo "  LAB_SECRETS_RUN is '${LAB_SECRETS_RUN}'. Add them there; they are not generated." >&2
  return 1
}

# lab_key_require — the retained VMs accept one SSH key. A new one is only right
# before the first VM exists; after that it would lock the scripts out. Asks the VM
# host, not the state file, which may be the thing that is lost.
lab_key_require() {
  [[ -f "$VMTEST_SSH_KEY" ]] && return 0
  local vms
  vms="$(VIRSH list --all --name)" \
    || { echo "lab: ${VMTEST_SSH_KEY} is missing, and the VM host does not say whether lab VMs exist — no new key" >&2; return 1; }
  if grep -q '^lab-' <<<"$vms"; then
    echo "lab: ${VMTEST_SSH_KEY} is missing, and the existing lab VMs accept only that key — restore it" >&2
    return 1
  fi
  ssh-keygen -t ed25519 -N '' -f "$VMTEST_SSH_KEY" -q
}

# lab_state_secret <name> [hex-chars] — the stored value, generated on first use
# (never with a secret store).
lab_state_secret() {
  local name="$1" len="${2:-32}"
  lab_state_load
  if [[ -z "${!name:-}" ]]; then
    [[ -z "${LAB_SECRETS_RUN:-}" ]] || { echo "lab: ${name} is not in the secret store" >&2; return 1; }
    lab_state_set "$name" "$(openssl rand -hex "$(( (len + 1) / 2 ))" | cut -c1-"$len")"
  fi
  printf '%s' "${!name}"
}
