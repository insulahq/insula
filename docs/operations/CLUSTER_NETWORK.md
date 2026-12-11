# Cluster Network — Always-On Set Mode

`scripts/bootstrap.sh` configures the host nftables ruleset for an
**always-on set-mode** firewall. Every cluster, every install, ships
the same four nft sets and a deterministic input chain. CRD-driven
trust changes converge onto every node via the
`firewall-reconciler` DaemonSet. Day-2 trust management is via
the admin panel under **Security → Network Trust** — no
per-node SSH, no firewall flags after bootstrap.

> The legacy `cidr` / `set` / `single` modes are retained at the end
> of this page as historical reference.

## The four nft sets

| Set                    | Source-of-truth                                                                  | Use                                          |
|------------------------|----------------------------------------------------------------------------------|----------------------------------------------|
| `cluster_peers_v4`     | kube-API Node InternalIPs ∪ non-expired `ClusterPendingPeer.spec.ip`             | Cluster-internal control-plane ports         |
| `cluster_peers_v6`     | (same, IPv6)                                                                     | (same)                                       |
| `trusted_ranges_v4`    | `ClusterTrustedRange.spec.cidr` ∪ bootstrap-time `--allow-source`                | Full TCP/UDP from operator-blessed sources   |
| `trusted_ranges_v6`    | (same, IPv6)                                                                     | (same)                                       |

Cluster-internal ports gated to `cluster_peers`:
`6443` (kube-API), `8443` (ingress-nginx admission), `10250` (kubelet),
`5473` (Calico Typha), `2379-2380` (etcd peers).

`trusted_ranges` opens **all** TCP/UDP from the listed source CIDRs —
operator workstation IPs, monitoring scrapers, partner systems, private
LANs. /0 is rejected at every layer (CRD CEL rule, bootstrap regex,
reconciler net/netip).

## CRDs

Two cluster-scoped `networking.insula.host/v1alpha1`
resources, defined in `k8s/base/cluster-network/`:

- `ClusterTrustedRange` (`ctr` / `trustedrange`) — permanent trust entry.
- `ClusterPendingPeer` (`cpp` / `pendingpeer`) — pre-authorise a node
  about to bootstrap. TTL-enforced; auto-deleted on TTL expiry or 5 min
  after the node joins (`status.claimedAt` set when the matching
  InternalIP appears).

Operator path: **Security → Network Trust** in the admin panel
writes both CRD families. The reconciler converges them into the four
nft sets within ~30 s.

## Bootstrap-time trust seed

Operator passes their workstation IP at first install so they can
`kubectl` before the admin UI exists:

```
# First server — creates the cluster (no --join-as):
sudo insula bootstrap \
  --domain example.test --acme-email ops@... \
  --allow-source 198.51.100.7    # operator workstation
```

> `insula bootstrap` is the signed installer binary (ADR-055); a repo
> checkout's `./scripts/bootstrap.sh` takes the same flags.

`--allow-source` is repeatable, comma-tolerant, and accepts IPv4/v6
single addresses (auto-normalized to `/32` or `/128`) or CIDRs.
`--cluster-network-cidr` continues to pin k3s `--node-ip` for mesh
underlays and is mirrored into `--allow-source` as a convenience.

## PRIVATE NODE feature

A node label `insula.host/exposure=private` (set via the
admin API or `kubectl label`) drives:

- **Scheduler isolation** — `ingress-nginx` controllers and
  cert-manager solver pods refuse to schedule on private nodes
  (`nodeAffinity` includes `exposure NotIn [private]`). Public ingress
  traffic terminates on public-exposure nodes only.
- **Reconciler firewall chain** *(Phase 6.5, deferred)* — private nodes
  will additionally drop public-internet traffic on workload ports
  (80/443/mail) at the host firewall, falling through to `cluster_peers`
  + `trusted_ranges` only.

## Operator workflow — pre-enroll a new node

1. **Security → Network Trust → Pending Peers → Pre-Enroll Node.**
   Paste the new node's public IP, role (server/worker), TTL.
2. Platform-api creates a `ClusterPendingPeer` CR. Reconciler propagates
   the IP into every existing peer's `cluster_peers` nft set within ~30 s.
3. Click **Get bootstrap command** — paste the rendered
   `insula bootstrap --join-as <role> --server <ip> --token <placeholder>`
   JOIN command on your workstation. It carries node-scoped flags only
   (never `--domain`/`--env`/`--acme-*` — a join refuses them). Replace the
   token placeholder by running `cat /var/lib/rancher/k3s/server/node-token`
   on the existing peer at the displayed IP. For a **server** join that
   would leave an even etcd member count (above all 1 → 2) the dialog shows
   a warning: a 2-member etcd is less available than one server, so grow
   1 → 3 or join a worker instead.
4. Run the join command. The new node's k3s join handshake reaches
   `:6443` because step 2 opened the firewall. (The join checks
   `https://<server>:6443/cacerts` before it touches the host, so a
   missing pre-enrolment fails fast and harmlessly.)
5. Once the new node registers, the reconciler sets
   `status.claimedAt` on the CPP. After a 5 min grace window, the CR
   auto-deletes — the node's IP is now in `cluster_peers` via the Node
   path.

## Deleting a Node evicts it from the firewall — and it cannot rejoin

`cluster_peers_v{4,6}` is reconciled **from the kube-API node list**. Delete a
Node object and the reconciler removes that machine's IP from every surviving
node's allowlist within seconds. Since the chain policy is `drop`, the machine
can then no longer reach `6443`, so its agent cannot re-register:

```
node1 cluster_peers_v4 = { 192.0.2.11, 192.0.2.12, 192.0.2.13 }
                          (the deleted node's IP is gone)

worker → node1:6443 = BLOCKED
k3s-agent: Failed to validate connection to cluster ...
           failed to get CA certs: context deadline exceeded
```

Measured on staging 2026-09-12. The machine was healthy throughout; it was
locked out of its own cluster by an intended-as-harmless `kubectl delete node`.

**This is correct behaviour** — a removed node should lose its trust — but it
makes `kubectl delete node` a *decommissioning* action, not a troubleshooting
one.

### Recovering a node deleted by mistake

Re-enrol it, exactly like a new peer:

```yaml
apiVersion: networking.insula.host/v1alpha1
kind: ClusterPendingPeer
metadata:
  name: readd-<node>
spec:
  ip: "<node IP>"
  role: worker        # or server
  hostname: <node>
  addedBy: "re-adding after accidental delete"
```

The reconciler restores the IP within ~20 s and the agent rejoins on its next
retry. Do **not** hand-edit nft: the reconciler reverts a manual
`peer-firewall-add` in about 5 seconds.

### When a leader-elected service is stuck on an unmanageable node

If a node loses only its kubelet — a crashed agent, a full disk — its containers
keep running. A leader-elected singleton there keeps renewing its lease from a
healthy process while Kubernetes marks its endpoint not-ready, so the standby
cannot take over and the service is unreachable until a human acts. Measured:
`barman-cloud` at **0 of 2 ready endpoints for 5m37s**.

In order:

1. **Restart the agent on the node** (`systemctl restart k3s-agent`, or `k3s`
   on a server). Fastest, and the service returns immediately because the copy
   there was healthy all along.
2. **If the machine is unrecoverable, power it off.** The lock releases and the
   standby takes over within seconds.
3. **`kubectl delete node` only if decommissioning.** It does release the lock,
   measured at **~79 s** — but see above: the machine is then outside the
   firewall and needs re-enrolment to come back.

Tenants are unaffected throughout: their workloads keep serving without the
control plane.

## Public-internet ports (every node)

Only these ports face `0.0.0.0/0` (and `::/0`):

| Port | Reason |
|---|---|
| `22/tcp` | SSH |
| `80/tcp`, `443/tcp` | Tenant HTTP(S) |
| `25, 110, 143, 465, 587, 993, 995, 4190 / tcp` | Stalwart mail |
| `51820/udp` | NetBird WireGuard (public-key auth) |
| `51821/udp` | Calico WireGuard (public-key auth) |
| `51822/udp` | Calico WireGuard for IPv6 pod traffic — dual-stack clusters only (public-key auth) |
| `29899/udp` | NetBird direct connection |
| `icmp`, `icmpv6` | diagnostics |

Cluster-internal control-plane ports — `6443` (kube-API), `8443`
(ingress-nginx admission), `10250` (kubelet), `5473` (Calico Typha),
`2379-2380` (etcd peers), and CIDR-trusted `4789` (Calico VXLAN) — are
**scoped** to `cluster_peers_v{4,6}` via the input chain.

## Forwarded traffic (the forward chain)

A hostPort (Traefik 80/443, the mail ports, the SFTP gateway, tenant ports), a
NodePort, an externalIP or a LoadBalancer IP is DNAT'd before routing, so that
traffic passes the **forward** chain, never the input chain; so does a packet
routed straight at a pod address. The forward chain decides it by source:

| From | Passes |
| --- | --- |
| pods (`--pod-cidr`, and `--pod-cidr-v6` on dual-stack), `cluster_peers`, `trusted_ranges` | everything — NetworkPolicy decides |
| a source in the operator blacklist or the CrowdSec L4 blocklist | nothing |
| anywhere else | only a DNAT to a public port: `80`, `443`, the mail ports, `23022`, and `tenant_ports_tcp`/`_udp` — matched on the port the client dialled |

So from the internet a NodePort, a Service port behind an externalIP and a
direct pod address are dropped (`counter drop`), and the bans reach hostPort
traffic too. Two kinds of source need their range added as a trusted range
(Settings → Cluster Networking) to keep what they had:

- **a cloud load balancer** that health-checks or forwards to NodePorts;
- **VPN or mesh clients** (an operator's laptop on the mesh, a routing peer
  that does not masquerade) that reach NodePorts or pod addresses directly.
  A cluster network range given with `--cluster-network-cidr`, or detected
  from a mesh interface at install, is already a trusted range, so its
  addresses pass; a client outside it does not.

`nft list chain inet filter forward` shows the drop counter. A count that
climbs from a source you expected to pass is the sign. Existing clusters get
the chain from host-migration `2026.12.7/0001-forward-chain-public-dnat-only`.

## IPv6 fragment guard (CVE-2026-139281)

The firewall table carries one chain besides `input`, `forward` and `output`:

```
chain frag_guard {
  type filter hook prerouting priority -450; policy accept;
  ip6 nexthdr != 44 exthdr frag exists counter drop
}
```

It drops IPv6 fragments that carry any extension header (Hop-by-Hop,
Destination Options, Routing, AH) in front of the Fragment header. It runs
before conntrack reassembles fragments (priority -400). It sees every packet
that conntrack sees: traffic to the node, traffic forwarded to and from pods,
and packets that Calico's VXLAN or WireGuard tunnels unwrap.

**Why.** On unfixed kernels, conntrack's reassembly kept the offset of the
header in front of the Fragment header in one byte. An extension-header chain
that pushes that offset past byte 255 wraps it. Conntrack then tracks a
different port from the one the packet is delivered to, so the input chain's
`ct state established,related accept` can let it through to a port the
firewall keeps closed. When the Fragment header comes first, the offset is the
IPv6 header's own (byte 6) and cannot wrap.

**What it costs.** Real fragments put the Fragment header first. RFC 8200
does allow Hop-by-Hop, Destination Options and Routing headers in front of
it, as Mobile IPv6 or Segment Routing (SRv6) traffic may use, and those
fragments are now dropped. They are rare on the internet, and most networks
drop them anyway. The drop is silent: no log line and no ICMP error, only the
chain's counter. IPv4 traffic and unfragmented IPv6 traffic never match.

**Kernels.** The upstream fix is in 6.12.119, 6.6.163, 6.1.193, 5.15.226 and
5.10.275. Once a node runs a fixed kernel the chain is redundant, but it stays
harmless and is kept.

Fresh installs render the chain from `bootstrap.sh`. Existing nodes get it
from host-migration `2026.12.3/0001-ipv6-fragment-guard`. The migration adds
it live first, as one chain and one rule, never by reloading the file. It then
saves it in `/etc/nftables.conf`. If the file cannot take it, because it fails
`nft -c` or already has a different `frag_guard` chain, the migration fails
and names the reason. The live guard stays in place until the next boot.
A node installed with `--skip-hardening` has no platform firewall and gets no
guard.

Check a node: `nft list chain inet filter frag_guard`. The counter shows how
many fragments it has dropped.

> The sections below describe the **legacy** three-mode design that
> shipped before the always-on refactor. Retained for historical
> context; the always-on architecture above is the current one.

## Supported operating systems

`bootstrap.sh::check_os` enforces a strict allowlist and aborts on EOL
or unsupported distros. The OS family (`debian` | `rhel`) drives which
package manager (`apt` | `dnf`) the install path uses.

| Tier | Distros | CI |
|---|---|---|
| 1 | Debian 12, Debian 13, Ubuntu 22.04, Ubuntu 24.04 | dry-run matrix + Hetzner staging |
| 2 | RHEL 9, Rocky 9, AlmaLinux 9, CentOS Stream 9/10 | dry-run matrix only |
| Reject | CentOS Linux 7/8 (EOL), Ubuntu < 22.04, Debian < 12, Alpine, Talos, Flatcar, NixOS | bootstrap aborts |

Run the OS-matrix harness locally with `./scripts/test-bootstrap-os-matrix.sh` (Docker required). It runs `bootstrap.sh --dry-run` inside disposable containers from each tier, validating package availability without touching real hosts.

## Sysadmin responsibility (before bootstrap)

`bootstrap.sh` does NOT install or enrol VPN/mesh **clients** (NetBird,
Tailscale, etc.) — that's a sysadmin step performed beforehand. It DOES
install kernel `wireguard-tools` since Calico's pod-traffic encryption
relies on the WireGuard userland.

The bootstrap **auto-detects** a mesh underlay at firewall-config time:

- If `wt0` (NetBird) or `tailscale0` has an IPv4 in `100.64.0.0/10`, the
  firewall enters **cidr mode** with `--cluster-network-cidr=100.64.0.0/10`
  by default — **no flag required**.
- The IPv6 sibling is derived from the interface's announced route prefix
  (Tailscale's `/48`, NetBird's ULA range), again no flag required.
- For non-mesh underlays (Hetzner Cloud VLAN, AWS VPC, raw WireGuard,
  ZeroTier, etc.), pass `--cluster-network-cidr <CIDR>` explicitly —
  bootstrap can't auto-detect arbitrary interface names.

If the mesh isn't up when bootstrap runs and no CIDR is passed, the
firewall enters **set mode** instead and a firewall-reconciler
DaemonSet maintains the allowlist from kube-API. Adding a new node in
that mode requires one `peer-firewall-add <new-IP>` call on an existing
peer (see below).

## Mode selection

> **Picking your underlay first?** Read
> [CHOOSING_YOUR_UNDERLAY.md](CHOOSING_YOUR_UNDERLAY.md) for the
> decision criteria (public-only vs private VLAN vs mesh overlay) and
> the rules for what you can and cannot mix in a single cluster.
> The mode-selection diagram below is the mechanical implementation
> of those choices.

```
operator passes --cluster-network-cidr ──────┐
                                             │
sysadmin brought up wt0 / tailscale0 ────► auto-detect mesh ─┐
(BEFORE running bootstrap)                   │               │
                                             │               │
multi-node (joins: --join-as …) ─────────────┴──┬────────────┴──► CIDR mode
                                                 │
                                                 ▼
                                            Set mode (Persona C)

single-server install with no peers ──► single mode (no cluster ports open)
```

Set mode + dual-stack + Calico WG behaviour are described below.

## CIDR mode (Personas A & B)

Triggered when `CLUSTER_NETWORK_CIDR` is set explicitly OR a NetBird
(`wt0`) / Tailscale (`tailscale0`) interface is detected at bootstrap
time (default CIDR auto-fills to `100.64.0.0/10`).

Rendered nft rule:

```
ip saddr ${CLUSTER_NETWORK_CIDR} ip protocol tcp accept
ip saddr ${CLUSTER_NETWORK_CIDR} ip protocol udp accept
```

`--node-ip`, `--advertise-address`, and node InternalIP are pinned
to the CIDR-private IP automatically. Cross-node webhook traffic uses
the private IP as source; the firewall accepts it.

### IPv6 — `--cluster-network-cidr-v6`

Auto-detected from the mesh interface's announced route prefix. Set
explicitly with `--cluster-network-cidr-v6 fd7a:115c:a1e0::/48` if your
mesh announces a wider range than the per-host /64. When unset, IPv6
control-plane traffic falls through to default-drop (safe).

### Persona-A example: NetBird mesh

Bootstrap does NOT install or enrol NetBird / Tailscale / any VPN
tooling — that's a sysadmin responsibility, performed BEFORE running
this script. Once the mesh is up, bootstrap auto-detects it.

```bash
# Sysadmin (BEFORE bootstrap):
apt-get install -y netbird   # or curl -fsSL https://pkgs.netbird.io/install.sh | sh
netbird up --management-url https://vpn.example.com --setup-key <UUID>

# Then create the cluster on the first server — auto-detect picks wt0 → 100.64.0.0/10:
sudo insula bootstrap \
  --domain example.com --acme-email ops@example.com

# Every further node JOINS (node-scoped flags only — no --domain/--acme-email):
sudo insula bootstrap --join-as worker \
  --server <first-server-wt0-ip> --token <node-token>
```

### Persona-B example: Hetzner Cloud VLAN / AWS VPC / generic private network

```bash
# First server — creates the cluster:
sudo insula bootstrap \
  --domain example.com --acme-email ops@example.com \
  --cluster-network-cidr 10.0.0.0/16 \
  --cluster-network-cidr-v6 fd00:10::/48

# Joins repeat the (node-scoped) CIDR flags, never --domain/--acme-email:
sudo insula bootstrap --join-as server|worker \
  --server <first-server-private-ip> --token <node-token> \
  --cluster-network-cidr 10.0.0.0/16 \
  --cluster-network-cidr-v6 fd00:10::/48
```

If you want Calico WireGuard scoped to your VLAN as well (default is
public, since that's the only safe choice on mesh underlays) — a
cluster-wide setting, so it goes on the first server's create run only
(a join refuses `--calico-*`):

```bash
sudo insula bootstrap --domain example.com ... \
  --cluster-network-cidr 10.0.0.0/16 \
  --calico-wg-public false
```

## Set mode (Persona C — no private network)

Triggered when an HA install runs without `--cluster-network-cidr` and
no mesh interface is present. Rendered rule:

```
ip  saddr @cluster_peers_v4 tcp dport { 6443, 8443, 10250, 5473, 2379-2380 } accept
ip6 saddr @cluster_peers_v6 tcp dport { 6443, 8443, 10250, 5473, 2379-2380 } accept
```

`cluster_peers_v{4,6}` are nft sets. Their members are reconciled by
the **firewall-reconciler DaemonSet** (`platform-system` namespace)
which watches kube-API `Node` objects and reflects every node's
`InternalIP` into the local set on every host.

### Pre-authorising a new peer

A brand-new node hasn't registered with kube-API yet — so the
reconciler doesn't know about it, and the existing peers' nft sets
don't list its IP. The new node would not be able to reach `:6443` to
join.

To bridge the gap, **on any existing peer**, run:

```bash
/usr/local/bin/peer-firewall-add <new-node-IP>
```

That's it. The reconciler propagates the change to all other peers
within ~30 seconds once the new node has joined kube-API. Symmetrically:

```bash
/usr/local/bin/peer-firewall-remove <ip>   # one-off purge for a node that won't reappear
```

The helpers are written by `bootstrap.sh` to every node in set mode.

### When set mode is the right choice

- Multi-cloud HA without a private network or VPN.
- Air-gapped / lab clusters where running a mesh is overkill.
- You want zero operator-side networking config beyond the bootstrap
  flag.

If you'd rather have one CIDR to manage instead of a dynamic peer set,
bring up NetBird or Tailscale before running bootstrap — auto-detect
will switch to CIDR mode.

## Single mode

*Historical (legacy modes).* Was triggered when a single-server install
ran with no peers and no mesh. No cluster-internal ports were opened. Today
every install — the first server's create run (which passes no
`--join-as`) as well as every join — uses always-on set mode, so a
single-server cluster can still take joins later.

To grow a cluster: pre-enroll each new node, then join it with
`--join-as server|worker --server <ip> --token <t>` (plus
`--cluster-network-cidr <CIDR>` on a pinned underlay, or with a mesh up
first, for auto-detect).

## Operator kubectl from outside the cluster

`:6443` is now scoped in CIDR and Set modes. To reach kube-API from
your laptop:

- **Persona A**: enrol your laptop in NetBird / Tailscale; kubectl
  works against the wt0 IP.
- **Persona B**: connect to your VLAN / VPC; kubectl works against
  the private IP.
- **Persona C**: SSH-tunnel to a node and use the local kubeconfig:
  ```bash
  ssh -L 6443:127.0.0.1:6443 root@<node>
  KUBECONFIG=~/.kube/staging kubectl ...
  ```
  (or run `peer-firewall-add` for your laptop's public IP — but this
  punches a hole in the design and is not recommended for sustained
  use.)

## Calico WireGuard (UDP/51821, IPv6 UDP/51822) policy

Pod traffic between nodes rides Calico WireGuard: IPv4 on 51821 and, on a
dual-stack cluster, IPv6 on 51822 (`wireguardEnabledV6`). Both ports get the
same exposure. Before 51822 existed, a dual-stack cluster had no IPv6
WireGuard: Calico fell back to plain VXLAN over the nodes' IPv6 addresses
(UDP/4789), which the input chain drops, so pods could not reach pods on
another node over IPv6 at all. Host-migration
`2026.10.10/0001-calico-wireguard-ipv6.sh` fixes existing clusters. Do not
"fix" it by accepting 4789 — that carries pod traffic unencrypted between
nodes.

Default: public. Reasoning:

1. Public-key authentication makes the surface effectively zero — WG
   silently drops packets that don't authenticate.
2. Calico advertises its WG endpoint as the underlay (eth0) IP, not
   the mesh-interface IP. Scoping the firewall to the mesh CIDR would
   block legitimate handshakes between peers.

Override with `--calico-wg-public=false` only on Persona B (real
private VLAN / VPC where Calico's underlay can ride the same network).
Never override on a NetBird/Tailscale mesh — the same MTU/path issues
that pushed us off Calico-on-NetBird re-emerge for handshakes.

## CI guardrail

`scripts/ci-firewall-check.sh` (wired into Infrastructure CI) fails
the build if:

- A new `tcp dport <port> accept` line lands in `bootstrap.sh` outside
  the documented public-surface allowlist.
- An `ip saddr` rule is added without a parallel `ip6 saddr` sibling
  (or an explicit `# v4-only:` marker).
- The IPv6 fragment guard (`frag_guard`) or its drop rule goes missing, or
  its prerouting priority is no longer below -400, where it would see only
  reassembled packets (F10).

This forces every future webhook port to flow through one of the three
scoped modes, not back into the always-open block.

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| New node can't join cluster (`:6443` connection refused) | Set mode + new IP not in any peer's `cluster_peers_v4` | Run `peer-firewall-add <new-IP>` on an existing peer |
| Tenant cert issuance hangs at "PresentError" / 5+ min latency | Cross-node admission webhook traffic blocked | Confirm node `InternalIP` matches the trusted CIDR (`kubectl get node -o wide`); for legacy clusters bootstrapped without `--cluster-network-cidr`, see "Carryover" note below |
| `kubectl get nodes` from operator laptop times out | `:6443` scoped to mesh; laptop not on mesh | Enrol laptop in mesh, or SSH-tunnel + use local kubeconfig |
| Reconciler DaemonSet pods crashloop | `cluster_peers` set absent (cluster is in CIDR mode) | DaemonSet should detect and idle; if it doesn't, file a bug |

### Carryover for clusters bootstrapped pre-2026-04-29

Clusters bootstrapped before this change with **no** `--cluster-network-cidr`
have node InternalIPs = public. After applying CIDR mode (e.g. by
auto-detecting wt0), cross-node webhook traffic still uses public
source IPs and gets blocked. Workaround: insert a static peer-IP
allowlist alongside the CIDR rule until the cluster is re-imaged with
the new bootstrap (which pins `--node-ip` to the private IP):

```bash
nft insert rule inet filter input position 0 \
  ip saddr { <peer1>, <peer2>, ... } \
  tcp dport { 6443, 8443, 10250, 5473, 2379-2380 } accept \
  comment "carryover-peers"
```

New clusters bootstrapped with the new code don't need this workaround.
