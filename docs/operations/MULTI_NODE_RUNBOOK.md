# Multi-Node Runbook (M8 + M9)

Field manual for growing a running cluster from 1 → 3 → 5 servers and
adding worker nodes. Pairs with ADR-031 (architecture) and
`NODE_ROLE_TAXONOMY.md` (label/taint schema).

## Glossary

- **Server**: k3s control plane node. Runs etcd, platform-api,
  admin/tenant-panel, Postgres, Stalwart. Carries the
  `insula.host/node-role=server` label.
- **Worker**: tenant workload node. Runs the per-tenant pods,
  ingress-nginx DaemonSet, Longhorn replica.
- **Quorum**: etcd requires a majority of servers to accept writes.
  3 servers tolerate 1 failure; 5 servers tolerate 2. Never run an
  even count — it can't form a quorum on partition, and 2 servers are
  strictly *less* available than 1 (see below).

## Growing the cluster

> Node-join commands below run through the signed `insula` binary
> (`insula bootstrap …`, ADR-055) — either on the new node itself (what the
> admin panel's *Get bootstrap command* renders), or from your workstation,
> where `--remote` copies the binary to the target over SSH; no repo clone.
> Either way, use the binary of **the release the cluster runs** (`insula
> version` on an existing server), never `latest`: the installer pins k3s per
> release, so a newer binary installs a different k3s than the cluster runs.
> A checkout's `./scripts/bootstrap.sh` is the dev-path equivalent with
> identical flags.

### Create vs join — two different commands

`insula bootstrap` has exactly two modes, and they never mix:

| Mode | Command | What it touches |
|------|---------|-----------------|
| **Create** (first server only) | `insula bootstrap --domain <apex> [cluster flags…]` — **no** `--join-as`, `--server` or `--token` | Everything: k3s `--cluster-init`, cluster config, Flux, manifests, cert issuers, the admin seed, databases |
| **Join** (every other node) | `insula bootstrap --join-as server\|worker --server <existing-node-ip> --token <node-token> [node flags…]` | **Node-local only**: host hardening, firewall, k3s join, node labels/taints, Longhorn node tag (servers), the operator CLI. Never cluster-wide state |

- `--join-as` **requires** both `--server` and `--token`; `--server`/`--token`
  without `--join-as` is an error.
- A join accepts only node-scoped flags: `--host-tenant-workloads`,
  `--k3s-version`, `--k3s-installer-sha256`, `--cluster-network-cidr[-v6]`,
  `--dual-stack`/`--no-dual-stack`, `--pod-cidr-v6`, `--service-cidr-v6`,
  `--allow-source`, `--ssh-via-mesh`, `--skip-hardening`, `--skip-vpn`,
  `--dry-run`, `--plain`, `--platform-ops-release-base`, plus
  `--remote`/`--ssh-key`/`--ssh-user`. `--dual-stack` must match how the
  cluster was created.
- A join **refuses, loudly**, every cluster-scoped flag — `--domain`, `--env`,
  `--release-tag` (it sets the cluster's Flux source), `--acme-*`,
  `--trust-ca`, `--stalwart-*`, `--calico-*`, `--with-monitoring`,
  `--skip-monitoring`/`--skip-flux`/`--skip-longhorn`/`--skip-cnpg`, the smoke
  flags, the operator-key / secrets-bundle / restore flags,
  `--backup-target-*`, `--pre-enroll-peer`. Those belong to the first server;
  `insula bootstrap --help-full` is the authoritative list. (Before this split
  a server join re-ran the full cluster install against the live cluster —
  rewriting cluster config, re-applying manifests, seeding a second
  super_admin and resetting operator settings.)
- **Pre-enroll first.** Create a `ClusterPendingPeer` for the new node's IP
  (admin UI → Security → Network Trust → Pending Peers → *Pre-Enroll Node*, or
  the CR) **before** running the join. Do not `peer-firewall-add` by hand: the
  firewall reconciler reverts it within seconds, and the pending peer already
  opens the firewall.
- **Admin panel → *Get bootstrap command*** (`POST
  /api/v1/admin/cluster/bootstrap-command/<peer>`, super_admin, audited as
  `cluster.bootstrap_command.generate`) renders ONE line to run **on the new
  node as root**:

  ```bash
  curl -fsSL --proto '=https' --proto-redir '=https' -o join-node.sh 'https://raw.githubusercontent.com/<repo>/<ref>/scripts/join-node.sh' \
    && echo '<sha256>  join-node.sh' | sha256sum -c - \
    && bash join-node.sh --release '<version>' [--repo '<fork>' | --release-base '<mirror>'] [--cli-sha256-amd64 <hex> --cli-sha256-arm64 <hex>] --join-as <role> --server '<server-ipv4>' [--dual-stack] [--check-dns '<host:port>']... [--token '<worker token>']
  ```

  `<ref>` is the tag (or, on DEV, the commit) the platform-api was built from,
  and `<sha256>` is the hash of the platform-api's own copy of
  [`scripts/join-node.sh`](../../scripts/join-node.sh), baked into its image —
  so GitHub cannot hand out a different script. The script downloads the
  cluster's own release of `insula`, verifies it with `openssl` against the
  release key written into the script (the key the cluster pins,
  `platform/cosign.pub`) and, for a release whose signed manifest names its
  files, against the SHA-256 the manifest gives for the CLI (`--cli-sha256-*`,
  read and verified by the platform-api when it renders the line; a manifest
  that cannot be verified renders nothing, `JOIN_RELEASE_UNVERIFIED`). It then
  installs it, and runs `insula bootstrap --join-as
  <role> --server '<server-ipv4>' --token …`. Without `--token` it asks for the
  token (hidden input). Further flags go through to `insula bootstrap`.
  `--dual-stack` (and any non-default `--pod-cidr-v6`/`--service-cidr-v6`) comes
  from the `platform-cluster-cidrs` ConfigMap, falling back to the Nodes'
  `podCIDRs`. On a private-underlay cluster (server ExternalIP ≠ InternalIP) the
  panel tells you to append `--cluster-network-cidr <cidr>` instead of guessing
  it — the cluster does not record that CIDR.
  - **Release source (R49):** the downloads follow the cluster's release
    source (Platform Settings → Updates). A GitHub fork adds `--repo`. An https
    mirror adds `--release-base`, and the script and the CLI both come from
    `<mirror>/v<version>/`; the line is rendered only when the release's manifest
    names this cluster's own `join-node.sh`, since a mirror can only serve the
    copy the release publishes (`JOIN_SCRIPT_NOT_ON_SOURCE` otherwise, e.g. a
    DEV build whose script changed since its release).
  - **DNS server API reachability (`--check-dns`):** the line carries the
    host:port of every enabled DNS server's management API (never a
    credential). Before installing anything, `join-node.sh` opens a TCP
    connection to each from the new host; if one does not answer it warns and
    asks *Join anyway? [y/N]* (without a terminal it warns and goes on). The
    platform writes DNS from whichever server runs a platform-api pod, so a
    server that cannot reach the DNS API makes those writes fail. Production
    case: a new server was on the NetBird mesh the PowerDNS API sits behind,
    but its peers never connected — NetBird's *lazy connections* never woke
    up on that host. `netbird status` showed every peer `Idle` with no
    handshake. Fix: `netbird service reconfigure --service-env
    NB_LAZY_CONN=off` on the server (overrides the account setting for that
    host only); keep it off on every cluster server — a server's mesh link
    carries the platform's DNS writes, and a connection that fails to wake
    fails them without a trace.
  - **Which server it joins through:** any Ready server works — every server
    holds the same server token, and the cluster forwards the new etcd member
    to its leader. The panel defaults to a Ready, uncordoned server whose API
    port answered just now (a server that just went down still reads Ready for
    about a minute), lists every server under *Joins via*, and re-renders the
    steps for the one you pick (request body `{"server": "<ipv4>"}`).
  - **Worker:** the platform mints a k3s **agent bootstrap token**
    (`kube-system/bootstrap-token-<id>`, exactly what `k3s token create`
    writes, TTL 2 h, owned by the `ClusterPendingPeer` so it dies with the
    pre-enrolment — at the latest 5 min after the node is claimed). `k3s token
    list` on a server shows it. A joined worker keeps working after expiry: it
    authenticates with its node certificate from then on.
  - **Server:** k3s bootstrap tokens join agents only (the supervisor serves
    `/v1-k3s/server-bootstrap` to the server token alone, and the server token
    also decrypts the bootstrap data). The root server token is not readable
    through the kube API and the platform never serves it, so the first step
    reads it on an existing server and the join step prompts for it (hidden
    input, out of shell history).
- **A join checks the cluster before touching the host.** It fails up front —
  with nothing on the new node changed — when `https://<server>:6443/cacerts`
  is unreachable (usually: the node was not pre-enrolled, so the firewall drops
  it), when the token's `K10<hash>` prefix does not match that cluster's CA
  (a token from a different cluster), or when the server does not accept the
  token's secret — a wrong or stale token, the worker (agent) token on a server
  join, or an expired panel token. It asks the same endpoint k3s asks next:
  `/db/info` for a server (the etcd member list, server token only),
  `/v1-k3s/apiservers` for a worker. The token travels on stdin, never on a
  command line. A server join is also refused while the cluster holds another
  host's unfinished join (an etcd **learner**): etcd admits one learner at a
  time, so the join would fail after installing k3s. Remove it with
  `insula etcd remove-learner <id>` on an existing server, or wait if that
  server is joining right now.
- **A server join probes every etcd member's `:2380` first.** A member that
  does not answer is a warning, not a stop — a server that is down is fine to
  join around — but one that is up and still drops the new node has not applied
  its pre-enrolment yet, and if it leads etcd, the join stalls.
- **The new node admits every peer before k3s starts.** The answer above
  lists the cluster's etcd members (servers) or API servers (workers), and
  bootstrap adds them to the new node's own `cluster_peers` set next to the
  join target. Earlier releases admitted only the `--server` node, so a server
  join hung at `systemd: Starting k3s` whenever the etcd leader was another
  server: the leader could not reach the newcomer's `:2380` to replicate to
  it. The workaround then was `peer-firewall-add <other-server-ip>` on the NEW
  node (safe there: its firewall reconciler starts only after the join).
- **A failed join cleans up after itself.** When the join times out, bootstrap
  shows k3s's last errors and removes the k3s it installed in that run, so
  re-running the same command starts clean (a leftover install would keep its
  old token and flags: a re-run skips the install when the version matches). A
  run that is interrupted (Ctrl-C, dropped SSH) leaves a marker, and the next
  run removes the unfinished install first. When the new server's etcd had
  already started, the cluster lists it as an etcd learner; bootstrap removes
  that learner first (`insula etcd remove-learner --address <this host>`,
  through an existing server's etcd, with the client certificate k3s wrote on
  the new node), then k3s. A learner has no vote, so this cannot touch quorum.
  Two cases stay in place on purpose: a server whose etcd member already votes
  (its etcd join finished — fix what k3s reports), and a worker whose kubelet
  has already run pods (a registered node). If no server's etcd can be asked,
  bootstrap says so and leaves k3s in place — see
  [A server join that did not finish](#a-server-join-that-did-not-finish).

> **Dual-stack clusters: `--dual-stack` goes on EVERY node, not just the first.**
> A node that registers only IPv4 cannot join a cluster whose `--cluster-cidr`
> carries both families — kubelet is rejected outright. So if the first server
> was installed with `--dual-stack`, every `insula bootstrap` below needs it
> too, and each node needs its own usable IPv6 address (bootstrap refuses the
> flag without one). On a pinned/mesh underlay also pass
> `--cluster-network-cidr-v6` so the v6 node address comes from the mesh rather
> than the public interface — bootstrap refuses rather than splitting pod
> traffic across two underlays. Cluster CIDRs cannot be changed after install,
> so a single-stack cluster cannot gain IPv6 by adding a dual-stack node; that
> needs a rebuild (see [R13](../roadmap/ROADMAP.md#r13--ipv6-completion)).

### Add servers (1 → 3; never stop at 2)

> **⚠ A 2-member etcd is LESS available than one server.** Every k3s server
> is an etcd member and etcd needs a majority, so with 2 members:
>
> - **either** node down = no quorum — the control plane stops (twice the
>   failure surface of a single server, with no tolerance gained);
> - a node lost **permanently** leaves the survivor unable to recover on its
>   own — it needs `k3s server --cluster-reset` on the survivor to become a
>   1-member cluster again;
> - **every** reboot or k3s upgrade of either node blips the control plane.
>
> So add servers to reach **3** (1 → 3, joining the second and third back to
> back, typically the same provisioning day), or add **workers** instead —
> workers add capacity without touching etcd.

**When adding servers, add at least TWO more at once (1 → 3), so the cluster
keeps quorum when any one server fails.**

```bash
# 0. Pre-enroll each new node's IP (admin UI → Security → Network Trust → Pre-Enroll Node).
#    Its "Get bootstrap command" renders steps 1–2 to run on the node itself.

# 1. On any existing server — the cluster's release and the join token
#    (every server holds the same token):
ssh root@<server-1> insula version
# → insula <version>   (use exactly this release's binary below)
ssh root@<server-1> cat /var/lib/rancher/k3s/server/node-token
# → K10<ca-hash>::server:<password>

# 2. Provision the new VPSes, then JOIN them (node-scoped flags only —
#    no --domain / --env / --acme-*; the cluster already has those):
insula bootstrap \
  --remote <server-2-ip> --ssh-key ~/hosting-platform.key \
  --join-as server \
  --server <server-1-ipv4> \
  --token '<node-token>' \
  --dual-stack   # ONLY if the cluster was created with --dual-stack — otherwise drop this line

# 3. Immediately join the third — 2 servers is a transitional state only:
insula bootstrap \
  --remote <server-3-ip> --ssh-key ~/hosting-platform.key \
  --join-as server \
  --server <server-1-ipv4> \
  --token '<node-token>' \
  --dual-stack   # ONLY if the cluster was created with --dual-stack — otherwise drop this line
```

Each new server joins the etcd cluster. You can verify with:

```bash
ssh root@<server-1> kubectl get nodes -L insula.host/node-role
```

New server appears with the `server` label applied automatically by
`apply_node_labels_and_taints`. `canHostClientWorkloads` defaults to
`false` — the server is production-safe by default.

### At 3 servers: full HA

Once the third server has joined, the cluster has real HA:

- etcd tolerates the loss of any 1 server.
- The admin panel's "Cluster Nodes" page shows 3 servers with the
  last-seen badge.
- The M11 Load Balancer HA gate (`enforceHaGate`) now unlocks —
  operators can enable an LB if desired.
- The M10 CNPG activation runbook becomes applicable.

### Add a worker

Workers don't join etcd; they just take tenant workloads. Pre-enroll the
worker's IP first. The admin panel's *Get bootstrap command* then hands you a
complete, run-on-the-node command with a freshly minted 2-hour worker token —
no need to touch the server token at all. By hand:

```bash
insula bootstrap \
  --remote <worker-ip> --ssh-key ~/hosting-platform.key \
  --join-as worker \
  --server <any-server-ipv4> \
  --token '<node-token>' \
  --dual-stack   # ONLY if the cluster was created with --dual-stack — otherwise drop this line
```

After the script completes, from the control plane:

```bash
ssh root@<server-1> kubectl label node <worker-hostname> \
  insula.host/node-role=worker --overwrite
ssh root@<server-1> kubectl label node <worker-hostname> \
  insula.host/host-client-workloads=true --overwrite
```

Workers default to `host-client-workloads=true` via the bootstrap
message; this explicit label is only needed if you want a specific
value. The node-sync reconciler (M1) picks up the labels within 60s
and the node appears in the admin UI.

#### Workers get the operator CLI too

Bootstrap installs the cosign-verified `insula` binary and both of its
timers on **workers as well as servers**. This is not cosmetic: a worker
is a host like any other — same kernel knobs, same firewall shape, same
packages — and `platform-ops-host-config.timer` is what applies
**host-migrations**. A worker without it keeps whatever host state it was
bootstrapped with while the control plane moves on, silently (a timer that
was never installed reports no failures).

Confirm after a join:

```bash
ssh root@<worker-ip> insula version
ssh root@<worker-ip> systemctl is-active platform-ops-host-config.timer
ssh root@<worker-ip> insula host-config status   # read-only converge report
```

> **Workers bootstrapped before this landed have no CLI**, and no
> host-migration can install one — the migration runner *is* the binary.
> Re-run the same `insula bootstrap … --join-as worker` command against the
> node; it is idempotent, keeps the node joined, and installs the CLI plus
> both timers. (A worker joined with a panel-minted token: that token has
> expired — re-run with the server's node-token instead.) Verify with the three commands above. A node that reports
> `insula: command not found` has never applied a host-migration.

## Common tasks

### Give a node a display name

A node's Kubernetes name is whatever the host was called when it was installed
(`sv2.cluster.example.test`). Give it a display name under **Cluster → Nodes → Edit →
Display name** and the admin panel uses that name everywhere it shows the node: Monitoring,
the dashboard, tenant placement, mail placement, node pickers, the outage banner, terminals,
and the text of notifications, dashboard alerts and task progress. Clear the field to go
back to the Kubernetes name.

The Kubernetes name is still one hover away on every display name, and it stays wherever
you have to type or paste it: typed confirmations, `kubectl` commands shown in the panel,
and links. All staff roles can read display names (`GET /api/v1/admin/node-labels`);
only admins can change them.

### Drain a node for maintenance

```bash
kubectl drain <nodename> --ignore-daemonsets --delete-emptydir-data
```

The drain:
- Evicts tenant pods; the scheduler rebinds them on other eligible
  nodes (workers with spare capacity, or a server if
  `host-client-workloads=true`).
- Ignores DaemonSets (ingress-nginx, longhorn-manager).
- Waits for graceful shutdown.

Once maintenance is done:

```bash
kubectl uncordon <nodename>
```

### Keep a node for pinned tenants

Cluster → Nodes → Edit → Tenant hosting → **PINNED TENANTS ONLY**: only tenants
placed there by hand run on the node, and Auto placement never picks it. It
covers Local-tier tenants only; an HA-tier tenant cannot be pinned there.

HA-tier **data copies** stay off it too. Every node that takes all tenants
carries the Longhorn node tag `tenant-ha`, and every HA-tier tenant volume
selects it, so Longhorn builds new copies only there. While fewer than two
tagged nodes are ready in Longhorn (one down, say, on a three-server cluster
with one pinned-only server), the volumes do not select the tag: a copy on a
pinned-only server is better than a volume left with one copy. The rule is
lifted only after the shortfall has lasted 5 minutes, so one server's reboot
does not rewrite every HA volume. The API log says when that happens and when
the rule is back. Copies already on a node
when it becomes pinned-only are moved by the placement tick
(`tenant-placement/ha-copy-fence.ts`), one volume at a time:

1. the volume's copy count goes up by one, and Longhorn builds the new copy on
   a tagged node with room;
2. once the volume is healthy at the higher count, with its other copies
   complete and each on its own server that takes all tenants, the copy on
   the pinned-only node is deleted by name, and the count goes back.

The tenant keeps its full number of copies throughout. A move only starts on an
attached, healthy volume whose tenant has no storage operation running, and
when some tagged node has room for the volume
(`scheduled + size ≤ (max − reserved) × over-provisioning`). It gives up after
6 hours, or when the volume detaches, a storage operation starts, the node is
set back to all tenants, or Longhorn builds the new copy beside another one;
it tries again after 24 hours. Every write of the copy count is conditional on
the volume being unchanged since it was read, so a tier change, restore or
resize meanwhile wins and the move is dropped. The API log names every move
and every skip (`[ha-copy-fence]`).

The switch to pinned-only is refused while HA-tier tenants exist and fewer
than two other nodes take all tenants and are ready in Longhorn: each copy
needs its own node.

Platform pods in an HA tenant's namespace (the private-worker server, the
ingress auth proxy, the network-access agent) prefer the node the tenant's
pods run on, so one node's outage does not split the tenant.

### Remove a node permanently

1. `kubectl drain` as above (wait for tenants to reschedule).
2. `kubectl delete node <nodename>` — removes from the cluster.
3. `ssh root@<node> /usr/local/bin/k3s-uninstall.sh` — if it was a
   server — or `k3s-agent-uninstall.sh` for workers.
4. Remove the platform's host firewall and timers. k3s's uninstall leaves
   both: the host keeps a `policy drop` input chain built for cluster
   membership (and, on releases before 2026.10.10, one that drops DHCPv6
   replies — a DHCPv6-addressed host then loses its IPv6), reloaded at every
   boot, and `platform-ops` keeps converging host config for a cluster it has
   left. The firewall reconciler's saved peer list
   (`/etc/nftables.d/10-cluster-peers.conf`) stays too, and bootstrap does NOT
   rewrite it — it loads it, so a re-used host keeps trusting its old
   cluster's peers on etcd/API ports until its reconciler runs again. Remove it
   even when the host is re-bootstrapped right away (bootstrap rewrites the
   ruleset and the timers, not that list).

   ```bash
   ssh root@<node> '
     systemctl disable --now platform-ops-update.timer platform-ops-host-config.timer 2>/dev/null
     nft delete table inet filter 2>/dev/null
     rm -f /etc/nftables.d/10-cluster-peers.conf
     mv /etc/nftables.conf /etc/nftables.conf.insula-removed
     printf "#!/usr/sbin/nft -f\nflush ruleset\n" > /etc/nftables.conf
     # RHEL family: drop the boot-time include of the old ruleset.
     [ -f /etc/sysconfig/nftables.conf ] && sed -i "/^# Insula platform firewall/d; /^include \"\/etc\/nftables.conf\"$/d" /etc/sysconfig/nftables.conf
     true'
   ```

   The host is then back to an empty ruleset. bootstrap.sh masked
   `firewalld` (RHEL family) and `ufw`; unmask them if the host should run
   its distribution's firewall again (`systemctl unmask --now firewalld`).
5. Release the VPS — or keep it for a later join.

The node-sync reconciler drops the stale `cluster_nodes` row on the
next tick (it upserts from `kubectl get nodes`; anything missing
there is eventually cleaned up).

### Handle an unhealthy server

If etcd on a server misbehaves:

```bash
kubectl logs -n kube-system -l app=k3s --tail=200
journalctl -u k3s -n 200 --no-pager   # on the affected host
```

When an etcd quorum is at risk (2 of 3 servers healthy):
1. Don't drain the healthy one.
2. Investigate logs on the unhealthy host.
3. If unrecoverable: remove the unhealthy member from etcd first:

```bash
# On a healthy server (`insula etcd members` lists them too, no etcdctl needed):
E=(etcdctl --endpoints=https://127.0.0.1:2379
   --cert=/var/lib/rancher/k3s/server/tls/etcd/server-client.crt
   --key=/var/lib/rancher/k3s/server/tls/etcd/server-client.key
   --cacert=/var/lib/rancher/k3s/server/tls/etcd/server-ca.crt)
ETCDCTL_API=3 "${E[@]}" member list -w table
ETCDCTL_API=3 "${E[@]}" member remove <unhealthy-member-id>   # the hex ID from the list
```

`insula etcd` removes learners only, so removing a voting member stays
etcdctl's job: k3s ships none, but any etcdctl 3.4+ works with k3s's etcd 3.6
(Debian/Ubuntu `apt-get install etcd-client`; elsewhere the binary from an
[etcd release](https://github.com/etcd-io/etcd/releases) tarball). k3s's etcd
serves gRPC only — its HTTP gateway answers 415.

Then `kubectl delete node <unhealthy-nodename>` from the k8s side,
replace the VPS, pre-enroll its IP, and run `insula bootstrap --join-as
server --server <healthy-server-ip> --token …` to join a fresh etcd member.

### A server join that did not finish

A server join whose etcd started but never caught up leaves the new node in
the cluster as an etcd **learner**. Bootstrap normally removes it itself (see
*A failed join cleans up after itself* above). It cannot when no existing
server's etcd answered, when the host has no `insula` CLI to ask with (a bare
`scripts/bootstrap.sh` run), or when the host was wiped before a re-run (its
etcd client certificate is gone). The preflight then refuses the next attempt
— naming the member and its ID — because k3s would refuse it with
`duplicate node name found`, and etcd admits only one learner at a time. Do not
wait for k3s to evict the learner by itself: measured on lab staging, its
leader kept retrying the promotion ("learner is not ready") for 30 minutes and
never removed it. Deleting the Node does not help either when the learner never
registered one.

**First make sure it is not a healthy server's member.** On the new node,
`systemctl is-active k3s` must not say `active`, and the node must not be
`Ready` in `kubectl get nodes`. A re-run on a joined server is never refused
this way — that host has its own etcd data — so if the node is up, stop.

```bash
# On a healthy existing server, as root:
insula etcd members
# → the row whose PEER ADDRESS carries the new node's IP; ROLE learner
insula etcd remove-learner <ID>
kubectl get node <new-node>        # registered? then also: kubectl delete node <new-node>
```

`remove-learner` refuses a voting member (exit 3) — that is a server whose etcd
join finished; remove it as in *Remove a node permanently* instead. Then, on the
new node, `/usr/local/bin/k3s-uninstall.sh` (if k3s is still installed) and
re-run the same join command. A member that never started (`(never started)` in
the list) at the new node's own address needs none of this: k3s takes it over
on the next attempt.

### A 2-server cluster lost one server for good

With only 2 etcd members the survivor has no quorum and cannot recover on
its own. On the **surviving** server:

```bash
systemctl stop k3s
k3s server --cluster-reset        # shrinks etcd to this single member
systemctl start k3s
```

Then delete the dead Node object (`kubectl delete node <dead-nodename>`)
and grow straight to 3 servers as above. This is the scenario the "never
stop at 2" rule exists to avoid.

### Changing a node's role (server ↔ worker)

The admin UI's node **role** edit (Cluster Nodes) changes only the platform
label `insula.host/node-role` and the matching taints — i.e. *scheduling*.
It does **not** change what k3s runs on the host: a node bootstrapped as a
server stays a k3s server and an etcd member whatever its label says, and a
worker never gains a control plane.

A real **server → worker demotion** is a remove-and-rejoin:

1. Make sure the remaining servers keep an odd count ≥ 3 (or exactly 1) —
   demoting one of 3 servers leaves a 2-member etcd (see the warning above).
2. `kubectl drain <node> --ignore-daemonsets --delete-emptydir-data`.
3. `kubectl delete node <node>` — k3s removes the node's etcd member on
   delete; confirm with `insula etcd members` on a remaining server (and
   etcdctl `member remove <id>` if it is still listed, as in *Handle an
   unhealthy server*).
4. `ssh root@<node> /usr/local/bin/k3s-uninstall.sh`.
5. Pre-enroll the node's IP again and re-join it with
   `insula bootstrap --join-as worker --server <server-ip> --token …`.

Worker → server is the same in reverse (`k3s-agent-uninstall.sh`, then
`--join-as server`), with the same odd-count rule.

## Monitoring

### Essential dashboards

Enable at bootstrap (`--with-monitoring`) or via Flux:

- **Node health**: `kubectl get nodes -o wide` + Prometheus
  `kube_node_status_condition`. Alert when Ready=False for >5 min.
- **etcd health**: `etcd_server_has_leader` per endpoint. Alert when
  any server reports 0 for >1 min (leader lost).
- **Server count**: `cluster_nodes` table `COUNT(*) WHERE role='server'
  AND last_seen_at > NOW() - INTERVAL '5 min'`. Should be 1, 3, or 5.
  Alert on even numbers (operator error — odd quorum required).
- **Tenant pod placement**: `count by (node) (kube_pod_info{namespace=~"client-.*"})`.
  Alert when a single node hosts >70% of tenants (bad distribution).

### Log aggregation

- platform-api: `kubectl logs -n platform deploy/platform-api`
  (or via Loki if `--with-monitoring` was set).
- Node-sync reconciler: grep `[node-sync]` in the platform-api logs —
  60s cadence, last_seen lag.
- Ingress-nginx: per-node access logs (each DaemonSet pod has its
  own).

### Node sync staleness

The admin-panel Cluster Nodes page surfaces `last_seen_at` as a
coloured badge:

- **green** < 5 min (healthy)
- **amber** 5–30 min (stale — investigate but not urgent)
- **red**   > 30 min (dead — likely removed or offline)

## Known gotchas

- **Longhorn replica rebalance on new worker**: replicas don't
  migrate automatically. On adding a worker, run
  `kubectl patch settings replica-auto-balance -n longhorn-system
  --type=json -p='[{"op":"replace","path":"/value","value":"best-effort"}]'`
  or use the Longhorn UI to rebalance manually. Watch disk I/O — the
  replica copy saturates network for the duration.
- **cert-manager + ACME challenges**: when ingress-nginx runs on
  every node (DaemonSet) and DNS points at worker-N, ACME's
  http-01 challenge must hit THAT worker. The `externalTrafficPolicy:
  Local` on the ingress-nginx Service preserves the client IP
  (needed for rate limits) AND means each worker serves only the
  hosts for which its node has a backend pod. Don't switch to
  `Cluster` without re-checking the ACME flow.
- **Flux reconciles on every server**: since Flux runs on the
  control plane, each server tries to reconcile. With 3 servers
  there can be 3 simultaneous applies on the same cluster.
  Kustomize-server-side-apply makes this idempotent, but Flux events
  get spammy. Acceptable.
- **Joining a server without `--cluster-init` fails with "etcd not
  available"**: the first server bootstrapped with sqlite can't
  upgrade to etcd without a full rebuild. Check
  `/var/lib/rancher/k3s/server/db/state.db` — if that file exists
  and `/var/lib/rancher/k3s/server/db/etcd/` does NOT, you're on
  sqlite. Rebootstrap per DISASTER_RECOVERY.md before growing.
