# Cluster Maintenance & Upgrades

**Status:** Active
**Audience:** operators of a running Insula cluster

How to upgrade Kubernetes (k3s), patch the operating system, reboot and replace
nodes, and restore etcd. Every step uses the admin panel or the signed `insula`
binary on a server. What those do to k3s is explained in the
[appendix](#appendix-what-happens-underneath-the-raw-k3s-steps); nothing there is
a step to run on a healthy cluster.

| I want to | Go to |
|---|---|
| Upgrade the platform itself | [Updates & Releases](https://github.com/insulahq/insula/blob/main/documentation/docs/operator/updates-and-releases.md) |
| Upgrade Kubernetes | [Kubernetes upgrade](#kubernetes-upgrade) |
| Install OS patches, or a new kernel | [Operating system patches](#operating-system-patches) |
| Reboot a node | [Reboot a node](#reboot-a-node) |
| Replace a node, or its OS release | [Replace a node](#replace-a-node) |
| Get etcd back | [Restore etcd](#restore-etcd) |
| Add nodes, disks, or high availability | [HA_MIGRATION_RUNBOOK.md](HA_MIGRATION_RUNBOOK.md) |

## What to expect

| Work | One server | Three servers with HA applied |
|---|---|---|
| Kubernetes upgrade | The API pauses while k3s restarts. Sites and mail keep running | No pause |
| Draining a worker | Its tenant sites restart on another node | The same |
| Reboot of a server | Everything on it is down until it is back | The services move; the database may pause while its primary moves |

Rules that hold for all of it:

- **One node at a time.** Go on only when all nodes are `Ready` again and etcd has
  all its members.
- **Servers before workers** for Kubernetes. A worker must never be newer than the
  servers.
- **A snapshot first**, taken now: k3s takes its own only every 12 hours.
- **Tenants know in advance** when their sites restart.

## Before and after every change

**Before**, on a server, as root:

```bash
insula cluster status                       # versions, nodes, Flux
insula cluster doctor                       # no failed check
kubectl -n system-upgrade get plans,jobs    # no upgrade job is running
kubectl get nodes                           # all Ready, none cordoned by accident
k3s etcd-snapshot save --name before-maintenance
k3s etcd-snapshot list                      # the new one is there
insula dr preflight                         # every way to restore etcd would work
```

Check in the admin panel under **Backups & DR** that the last backups succeeded.

**After:**

```bash
kubectl get nodes -o wide                   # all Ready, the version you expect
insula etcd members                         # all servers, no learner
insula cluster doctor
kubectl get deploy,daemonset,statefulset -A # READY is complete everywhere
```

After a reboot, pods in state `Error` or `Completed` stay in the list of pods
beside their running replacements. They are harmless, even when
there are hundreds of `tigera-operator`; to clear them:
`kubectl delete pods -A --field-selector=status.phase=Failed`. Then open the panel, one tenant site and
webmail.

## Kubernetes upgrade

Every Insula release pins and tests one k3s version. Upgrade to that one; a newer
one may not fit the platform's other components.

### With a platform upgrade (the normal way)

In **Platform Settings → Updates**, tick **Also upgrade Kubernetes x → y** in the
upgrade review. The run then upgrades the servers one at a time, and after them
each worker, drained first. It shows every node, stops on a failure and says on
which node. The option appears only for a newer patch or the next minor version.
Details:
[Upgrading Kubernetes in the same run](https://github.com/insulahq/insula/blob/main/documentation/docs/operator/updates-and-releases.md#upgrading-kubernetes-in-the-same-run).

### On its own, or across several minor versions

Use the CLI when the cluster is more than one minor version behind, when a node
was left out of a run, or when the panel is not reachable.

1. Do the [checks before](#before-and-after-every-change).
2. See what would happen. This changes nothing:

   ```bash
   insula cluster upgrade --version <k3s-version>      # for example vX.Y.Z+k3s1
   ```

3. Start it:

   ```bash
   insula cluster upgrade --version <k3s-version> --apply
   ```

4. Watch it:

   ```bash
   kubectl -n system-upgrade get plans,jobs
   kubectl get nodes -w
   ```

   For a single step the command returns as soon as the upgrade is *started*: it
   is done when every node shows the new version and none is cordoned.
5. Do the [checks after](#before-and-after-every-change).

What the command takes care of:

- It takes **no snapshot**. That is step 1.
- It refuses a downgrade, and does nothing when the version is already there.
- It goes one minor version at a time. For a target further away it looks up the
  last patch of each version in between, which needs internet access, and waits
  up to 30 minutes for each. If one does not finish, repair the cluster and start
  the same command again: it goes on from where the nodes are.

### When an upgrade stops

| What you see | What to do |
|---|---|
| A node stays cordoned after its job ended | `insula node uncordon <node>`, then start the upgrade again |
| The job on a node fails or waits | `kubectl -n system-upgrade get events --sort-by=.lastTimestamp` and the job's log say why |
| k3s does not start on a server | `journalctl -u k3s -n 100` on it. With three servers the other two carry on. Repair this one before you touch the next |
| k3s does not start on a worker | `journalctl -u k3s-agent -n 100`. Its tenants already moved |
| The API does not come back on a single server | [Going back](#going-back-to-the-old-version) |

### Going back to the old version

Kubernetes has no downgrade. **Repair forwards whenever the API still answers.**
If it does not, the only way back is the old k3s version together with the
snapshot from before the upgrade: everything written to the cluster since then is
lost. The steps are in the
[appendix](#going-back-by-hand).

## Operating system patches

Security updates install themselves every day, on every node
(`unattended-upgrades` on Debian and Ubuntu, `dnf-automatic` on the RHEL family).
**No node ever reboots by itself.** A new kernel or C library is therefore
installed, but not in use, until you reboot.

See whether a node waits for a reboot:

```bash
test -e /var/run/reboot-required && cat /var/run/reboot-required.pkgs   # Debian, Ubuntu
dnf needs-restarting -r                                                 # RHEL family
```

Then [reboot](#reboot-a-node), one node after the other. For all other packages
run the normal `apt-get upgrade` or `dnf upgrade` while the node is cordoned, just
before the reboot.

Do not install or upgrade k3s, Calico, Longhorn or other parts of the platform
with the package manager. For a new **release** of the OS, prefer
[replacing the node](#replace-a-node) to an upgrade in place.

## Reboot a node

Graceful shutdown is set up on every node: pods stop in the right order before
the host goes down ([Runbook 5](#runbook-5-node-reboot--graceful-node-shutdown)).

**A single server:** do not drain it, there is nowhere to go. Do the checks
before, tell your tenants, `systemctl reboot`, do the checks after.

**With more nodes:**

1. Do the [checks before](#before-and-after-every-change).
2. For a **short** reboot stop new pods from landing on the node:

   ```bash
   insula node cordon <node>
   ```

   For **longer** work use **Drain Tenants** on the node's card in the admin
   panel instead. It moves the tenants together with their volumes, which
   `kubectl drain` does not.
3. `systemctl reboot` on the node.
4. When it is `Ready` again: `insula node uncordon <node>`. After a drain, set the
   node back to taking tenants on its page.
5. Wait until Longhorn has caught up. This must print nothing before you go to the
   next node. A minute or two is normal:

   ```bash
   kubectl -n longhorn-system get volumes.longhorn.io \
     -o custom-columns=NAME:.metadata.name,STATE:.status.state,HEALTH:.status.robustness \
     --no-headers | grep degraded
   ```

6. Do the checks after.

## Replace a node

For broken hardware, a new OS release or a bigger machine.

> **Mail lives on the disk of one server.** Uninstalling k3s there deletes it. If
> the node you take away is the active mail server, move mail to another one first:
> [MAIL_HA_FAILOVER.md](MAIL_HA_FAILOVER.md). For the same reason use **Drain
> Tenants** and then **Delete** in the panel, which move tenants and database
> instances off, and not `kubectl delete node`, as long as the node still runs.

- **A worker:** [join](HA_MIGRATION_RUNBOOK.md#join-a-node) the new one, drain the
  old one's tenants, then
  [remove it](MULTI_NODE_RUNBOOK.md#remove-a-node-permanently).
- **One of three servers:** remove the old one first and then join the new one, so
  that etcd never has four members. Until the new one has joined, no other server
  may fail: have the new host ready before you start.
- **The only server:** grow to three first, or restore onto a new one:
  [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md).

A server that is already dead:
[handle an unhealthy server](MULTI_NODE_RUNBOOK.md#handle-an-unhealthy-server).

## Restore etcd

> **This takes the whole cluster back to the moment of the snapshot.** Use it only
> when the API is down and does not come back. Data in volumes and databases is not
> touched, but everything created since then is unknown to the cluster. If one of
> three servers is broken, replace that server instead.

With three servers, read [the section below](#with-three-servers) **before** you start.

Try the nearest copy first, on **one** server, as root:

1. **From this server's disk.** Needs no network:

   ```bash
   insula dr restore-component etcd --local --list
   insula dr restore-component etcd --local --dry-run --latest
   insula dr restore-component etcd --local --latest
   ```

   `--name <snapshot>` takes a certain one, for example `before-maintenance…`.

2. **From your backup target**, when the disk is lost. Needs the secrets bundle and
   your operator key:

   ```bash
   insula dr restore-component etcd --offline --bundle <secrets-bundle> --age-key <key-file> --latest
   ```

3. **The whole cluster is gone:** [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md).

### With three servers

Choose one server to restore on, best the one with the newest snapshot
(`insula dr restore-component etcd --local --list` on each). Below it is
`<restored-server-ip>`.

> **Never empty the database folder of another server and just start it again.**
> The server that was installed first is set to *create* a cluster when it finds no
> database: it would start a second, empty cluster beside the restored one. The
> others look for that first server, even when it is gone. Step 3 corrects both.

1. Stop k3s on the other servers: `systemctl stop k3s`.
2. Restore on the chosen server as above. It is now a cluster of one.
3. Bring the others back, **one at a time**. On each:

   ```bash
   sed -i -E "s#'--(cluster-init|server=[^']*)'#'--server=https://<restored-server-ip>:6443'#" \
     /etc/systemd/system/k3s.service
   grep -- --server= /etc/systemd/system/k3s.service     # must show the restored server
   systemctl daemon-reload
   mv /var/lib/rancher/k3s/server/db /var/lib/rancher/k3s/server/db.before-restore
   systemctl start k3s
   ```

   Wait until `insula etcd members` lists it as a voter before you do the next.
   The volumes on the server are kept.
4. Workers go on by themselves. If the server they joined through is gone for good,
   put another one into `K3S_URL` in `/etc/systemd/system/k3s-agent.service.env` on
   each worker, then `systemctl restart k3s-agent`.
5. A server that is lost for good:
   [remove](MULTI_NODE_RUNBOOK.md#remove-a-node-permanently) it and
   [join](HA_MIGRATION_RUNBOOK.md#join-a-node) a new one. Volumes that had their
   only copy on it, and mail if it ran there, come back from backup:
   [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md).
6. Delete the moved folders when the cluster is healthy.

## Runbook 5: Node Reboot & Graceful Node Shutdown

Every node is configured (bootstrap `configure_graceful_shutdown`, converged on
existing clusters by host-migration `2026.8.19/0001-graceful-node-shutdown`) so
that the kubelet drains pods before the host powers down.

**Why it matters.** Without it, `KillMode=process` in `k3s.service` plus
ordering only `After=network-online.target` means systemd stops the k3s process
while containers keep running, then tears down `iscsid` and the network under
them. Measured on production 2026-08-27:

```
12:18:27 iscsid: session 3 in invalid state for logout. Try again later
12:18:38 sd 4:0:0:1: [sdc] Medium Error / Unrecovered read error
12:18:38 EXT4-fs error (device sdc): comm postgres: Detected aborted journal
```

`sdc` was the CNPG `system-db` Longhorn volume. That reboot also stalled for
**3m28s** waiting out I/O timeouts, roughly half a ~6m50s outage.

**The four settings, all required** (each was verified individually
insufficient):

| File | Setting | Why |
|---|---|---|
| `/var/lib/rancher/k3s/agent/etc/kubelet.conf.d/10-graceful-shutdown.conf` | `shutdownGracePeriodByPodPriority` (see below) | No kubelet *flag* exists — KubeletConfiguration only, so `--kubelet-arg` cannot express it |
| `/etc/systemd/logind.conf.d/zz-insula-graceful-shutdown.conf` | `InhibitDelayMaxSec=150` | kubelet refuses to arm the manager unless logind's delay ≥ the total drain budget |
| `/etc/systemd/system/k3s.service.d/10-insula-iscsid-order.conf` | `After=iscsid.service` | Units stop in reverse start order → k3s stops *before* iscsid |
| Tigera `Installation/default` | typha tolerates `node.kubernetes.io/network-unavailable` | Otherwise a rebooted **single-node** cluster deadlocks and never returns (see below) |

### Drain order is the point, not drain duration

```yaml
shutdownGracePeriodByPodPriority:
  - priority: 0            # tenant-default (and, by the <= rule, 100 / 1000)
    shutdownGracePeriodSeconds: 30
  - priority: 10000        # platform-critical — platform-api, panels, mail, Postgres
    shutdownGracePeriodSeconds: 40
  - priority: 1000000000   # longhorn-critical — instance-manager + CSI plugin
    shutdownGracePeriodSeconds: 30
  - priority: 2000000000   # system-cluster-critical / system-node-critical
    shutdownGracePeriodSeconds: 20
```

Groups drain in **ascending priority order**, so the Longhorn data plane
outlives every pod whose volume it has to unmount. Worst case 120s, but
kubelet advances as soon as a group's pods are gone.

!!! danger "Do not collapse this to `shutdownGracePeriod` + `shutdownGracePeriodCriticalPods`"
    That simpler pair splits pods into two groups at `2000000000`, which puts
    `longhorn-critical` (1e9) in the **same** group as `platform-critical`
    (10000) — Longhorn's `instance-manager` is then torn down alongside the
    Postgres pod whose volume it serves. A real DEV reboot on that config
    failed with:

    ```
    nodeshutdown_manager.go:204 "Failed while waiting for all the volumes
    belonging to Pods in this group to unmount"
    err="mounted volumes=[...longhorn.io^pvc-7d827cd8...]: context deadline exceeded"
    ```

    `pvc-7d827cd8` was `platform/system-db-1`. The corruption path was still
    wide open even though the drain "worked".

### The single-node reboot deadlock

Graceful shutdown **terminates** pods rather than leaving them to restart in
place, so at boot their controllers must **schedule** replacements. `calico-typha`
is a Deployment; the node boots carrying
`node.kubernetes.io/network-unavailable:NoSchedule`, which only a healthy
`calico-node` clears — and `calico-node` refuses to start without a ready Typha:

```
[FATAL] node-services/startsyncerclient.go 49: Typha discovery enabled but
discovery failed. error=missing Kubernetes service IP or port
```

On a single-node cluster that is a closed loop; DEV sat with every workload
`Pending` until the taint was removed by hand. Typha runs `hostNetwork: true`
and needs no CNI, so it now tolerates that taint. Multi-node clusters never
saw it because Typha schedules elsewhere.

Manual break-glass if you ever hit it:

```bash
kubectl taint node <node> node.kubernetes.io/network-unavailable:NoSchedule-
```

!!! danger "The `zz-` prefix is load-bearing"
    systemd merges `.conf.d` drop-ins by **filename across all of `/etc`,
    `/run` and `/usr/lib`** — directory priority only breaks ties between
    *identical* names. `unattended-upgrades` ships
    `/usr/lib/systemd/logind.conf.d/unattended-upgrades-logind-maxdelay.conf`
    with `InhibitDelayMaxSec=30`, and `unattended-…` sorts after any
    digit-prefixed name. A `10-` or `99-` drop-in silently loses and the
    effective delay stays 30s. kubelet's own self-healing
    `99-kubelet.conf` fails for exactly this reason. **Do not renumber.**

**Verify it is armed** (the only assertion that proves the whole chain — a
present config file does not mean the manager started):

```bash
systemd-inhibit --list | grep kubelet
# kubelet  0  root  <pid>  k3s-server  shutdown  Kubelet needs time to handle node shutdown  delay

# And confirm the kubelet actually read the config:
NODE=$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')
kubectl get --raw "/api/v1/nodes/$NODE/proxy/configz" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["kubeletconfig"].get("shutdownGracePeriodByPodPriority"))'
# [{'priority': 0, 'shutdownGracePeriodSeconds': 30}, {'priority': 10000, ...}, ...]
```

**Failure signature** if logind is not compliant — the node looks configured
but is not protected:

```
kubelet.go:1845 "Failed to start node shutdown manager" err="node shutdown
manager was timed out after 5 attempts waiting for logind InhibitDelayMaxSec
to update to 1m0s (ShutdownGracePeriod), current value is 30s"
```

Fix by re-running the host-migration (`insula host-config --mode enforce`),
which restarts `systemd-logind` *before* restarting k3s — that ordering is what
kubelet's own self-heal attempt gets wrong.

Draining is still correct before *planned* maintenance: graceful shutdown stops
workloads politely, a drain moves them elsewhere first.


---

## Related documents

- [HA_MIGRATION_RUNBOOK.md](HA_MIGRATION_RUNBOOK.md): more nodes, disks, high availability
- [MULTI_NODE_RUNBOOK.md](MULTI_NODE_RUNBOOK.md): one node, all cases
- [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md): the cluster is lost
- [BACKUP_RCLONE_SHIM.md](BACKUP_RCLONE_SHIM.md#recover-etcd--tiered-break-glass): where the off-site etcd copies are
- [HOST_MIGRATION_TROUBLESHOOTING.md](HOST_MIGRATION_TROUBLESHOOTING.md): a node that does not converge
- [ADR-064](../architecture/adr/ADR-064-one-upgrade-procedure-nodes-first.md): why there is one upgrade procedure

---

## Appendix: What happens underneath (the raw k3s steps)

> **For understanding and for repair, not for daily work.** Installing k3s by hand
> on a node skips the order of the nodes, the drain and the checks. Never pipe
> `get.k3s.io` into a shell: it serves whatever k3s' main branch holds.

### A Kubernetes upgrade

`insula cluster upgrade` and the panel create two `Plan` objects in the namespace
`system-upgrade`. The system-upgrade-controller turns them into one privileged job
per node:

| Plan | Nodes | What the job does |
|---|---|---|
| `k3s-server-upgrade` | Servers, one at a time | Cordons, puts the new k3s binary in place, ends the k3s process so that systemd starts the new one, uncordons |
| `k3s-agent-upgrade` | Workers, one at a time, after all servers | The same, with a drain first |

Containers keep running while the k3s process is replaced, which is why sites stay
up on a single server. By hand, the same on one node is:

```bash
curl -fL -o /tmp/k3s   'https://github.com/k3s-io/k3s/releases/download/<k3s-version>/k3s'
curl -fL -o /tmp/k3s.sums 'https://github.com/k3s-io/k3s/releases/download/<k3s-version>/sha256sum-amd64.txt'
grep ' k3s$' /tmp/k3s.sums | sed 's# k3s$# /tmp/k3s#' | sha256sum -c -
install -m 0755 /tmp/k3s /usr/local/bin/k3s
systemctl restart k3s          # k3s-agent on a worker
rm -f /tmp/k3s /tmp/k3s.sums
```

On arm64 the files are `k3s-arm64` and `sha256sum-arm64.txt`. In the release name
write `+` as `%2B`.

### An etcd snapshot and its restore

```bash
k3s etcd-snapshot save --name <name>     # into /var/lib/rancher/k3s/server/db/snapshots/
k3s etcd-snapshot list
```

k3s also saves one by itself every 12 hours and keeps five. The platform looks
every hour for a new one and copies it to your backup target. A restore is this, on one
server:

```bash
systemctl stop k3s
k3s server --cluster-reset --cluster-reset-restore-path=/var/lib/rancher/k3s/server/db/snapshots/<file>
systemctl start k3s
```

There is no `k3s etcd-snapshot restore`.

### Going back by hand

Only when an upgrade left the API dead and it cannot be repaired. Everything
written since the snapshot is lost.

1. Stop k3s on **every** server: `systemctl stop k3s`.
2. Put the old k3s binary in place on every server, as
   [above](#a-kubernetes-upgrade), without the restart.
3. On **one** server restore the snapshot taken *before* the upgrade, and start it:
   `insula dr restore-component etcd --local --name <snapshot>`.
4. Bring the other servers back one at a time, as in
   [Restore etcd](#with-three-servers).
5. Put the old binary on the workers and restart `k3s-agent`.
6. The snapshot is older than the upgrade's plans, so they should be gone. Check
   with `kubectl -n system-upgrade get plans`: a `k3s-server-upgrade` or
   `k3s-agent-upgrade` that names the new version would upgrade the nodes again.
   Delete it.
