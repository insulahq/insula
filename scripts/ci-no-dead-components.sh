#!/usr/bin/env bash
# ci-no-dead-components.sh — a panel component that nothing imports is dead
# code, and dead code in a UI is invisible: it typechecks, it passes its own
# tests, and the bundler drops it silently.
#
# WHY THIS EXISTS
# ---------------
# SystemStorageCard — the only way to grow the platform database's volume from
# the panel — was mounted on the old SystemBackupPage's `storage` tab and was
# deleted, import and mount together, when that page was consolidated into
# SystemBackupsPage. Nothing failed. The card kept compiling, its backend routes
# (`GET/POST /admin/system/pvc/storage`) kept answering, and the operator simply
# had no route to them for four months. It was found by accident, while checking
# that a CHANGELOG line naming the screen was true.
#
# A unit test cannot catch this: the regression is the ABSENCE of a reference,
# and there is nothing left to assert on. Reachability is the only thing that
# distinguishes a live component from a dead one.
#
# THE RULE
# --------
# Every *.tsx under frontend/*/src/components/ must be named by at least one
# other source file in the same panel; one under packages/ui-shared/src/components/
# (code both panels share) by a file in either panel or in the shared package. Test files are entry points, so they are
# subjects of the rule, not references for it — a component whose only mention
# is its own test is still unreachable from the product.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# Known-dead, awaiting triage. Each needs a decision — mount it or delete it —
# and neither is a release-blocking change. Listing them keeps the guard green
# for everything else instead of leaving it off entirely; REMOVE an entry when
# the component is wired or deleted, never to quiet a new failure.
ALLOWLIST=(
  "frontend/admin-panel/src/components/MailSslStatusModal.tsx"
  "frontend/admin-panel/src/components/ResizeStorageModal.tsx"
  "frontend/admin-panel/src/components/system-backup/LonghornSnapshotsTab.tsx"
)

# Kept on purpose, switched off. Not "awaiting triage": the decision was made —
# the feature is off and its code stays so it can be switched on again. Each
# entry is "<component>=<file that holds the switch>", and the guard fails if
# that file is gone or no longer names the component: an entry here has to keep
# pointing at the thing that would bring the component back.
DORMANT=(
  "frontend/admin-panel/src/components/MailArchiveCard.tsx=backend/src/modules/mail-admin/archive-dormant.ts"
)

echo "── dead-component guard ───────────────────────────────────────────"
DORMANT_LIST="$(IFS=,; echo "${DORMANT[*]}")" python3 - "${ALLOWLIST[@]}" <<'PY'
import glob, os, re, sys

allow = set(sys.argv[1:])
dormant = dict(e.split('=', 1) for e in os.environ.get('DORMANT_LIST', '').split(',') if e)
dead, checked = [], 0

stale = []
for comp, switch in dormant.items():
    stem = os.path.splitext(os.path.basename(comp))[0]
    if not os.path.isfile(comp):
        stale.append(f"{comp}: listed as dormant but the file is gone — remove the entry")
    elif not os.path.isfile(switch) or stem not in open(switch, encoding='utf-8').read():
        stale.append(f"{comp}: its switch {switch} is missing or no longer names {stem}")
if stale:
    print("ci-no-dead-components: stale DORMANT entr(y/ies):")
    for line in stale:
        print(f"  - {line}")
    raise SystemExit(1)

def sources(*roots):
    return [p for r in roots for ext in ('ts', 'tsx')
            for p in glob.glob(os.path.join(r, '**', f'*.{ext}'), recursive=True)]

SHARED = 'packages/ui-shared/src'
# (where the components live, the trees that may reference them)
scopes = [(panel, [panel]) for panel in sorted(glob.glob('frontend/*/src'))]
scopes.append((SHARED, sorted(glob.glob('frontend/*/src')) + [SHARED]))
for panel, roots in scopes:
    comps = [p for p in glob.glob(os.path.join(panel, 'components', '**', '*.tsx'), recursive=True)
             if not p.endswith('.test.tsx')]
    srcs = sources(*roots)
    # Read once: this runs over ~450 files per panel.
    blob = {p: open(p, encoding='utf-8', errors='replace').read() for p in srcs}
    for c in comps:
        checked += 1
        name = os.path.splitext(os.path.basename(c))[0]
        # Word-boundary match on the FILE stem, which is the component name by
        # convention here. A substring match would let `Foo` be satisfied by
        # `FooBar` and hide exactly the case this guard is for.
        pat = re.compile(r'\b' + re.escape(name) + r'\b')
        if any(pat.search(t) for p, t in blob.items() if p != c):
            continue
        if c in allow:
            print(f"  allowlisted (awaiting triage): {c}")
            continue
        if c in dormant:
            print(f"  dormant (kept on purpose, switch in {dormant[c]}): {c}")
            continue
        dead.append(c)

if dead:
    print()
    print("ci-no-dead-components: component(s) no other file references:")
    for d in dead:
        print(f"  - {d}")
    print()
    print("A component nothing imports is not shipped — the bundler drops it and")
    print("no test fails. Either mount it on the page it belongs to, or delete it")
    print("along with any hooks and routes that exist only to serve it.")
    raise SystemExit(1)

print(f"ci-no-dead-components: OK — {checked} component(s) checked, all reachable.")
PY
