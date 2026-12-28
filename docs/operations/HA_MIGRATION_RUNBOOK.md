# Growing to High Availability

**Status:** Active
**Audience:** operators of a running Insula cluster

This runbook takes a cluster from one server to a highly available one, adds
storage to a node, and adds a node at another provider. Every step uses the
signed `insula` binary or the admin panel. What those do to k3s is explained in the
[appendix](#appendix-what-happens-underneath-the-raw-k3s-steps); nothing there
is a step to run on a healthy cluster.

[MULTI_NODE_RUNBOOK.md](MULTI_NODE_RUNBOOK.md) is the reference for everything
about a single node: join flags, a join that did not finish, removing or
replacing a node. This runbook gives the order and the checks between the steps.

## Overview

| Stage | Nodes | What fails when one node dies |
|---|---|---|
| **1. Single server** | 1 server | Everything, until it is back |
| **2. Server + workers** | 1 server, 1+ workers | Worker: its tenants, until they are moved. Server: the control plane and the platform services |
| **3. High availability** | 3 servers, any number of workers | A server: nothing for longer than a failover. A tenant volume with one replica still depends on its node |

Stage 2 is optional: you can go from 1 server straight to 3. **Never stop at 2
servers.** etcd needs a majority, so with two members the loss of *either* stops
the control plane, which is worse than one server.

Three things are settled on the first install and cannot be changed by growing:

- **The datastore.** `insula bootstrap` always creates the first server with
  embedded etcd, so more servers can join later without a conversion.
- **The underlay** (public addresses, a private network or a mesh). All nodes
  share one: [CHOOSING_YOUR_UNDERLAY.md](CHOOSING_YOUR_UNDERLAY.md).
- **Dual-stack.** Every node joins with the same choice as the first one.

## Before every step

- [ ] `insula cluster status` and `insula cluster doctor` on a server are clean.
- [ ] Every node is `Ready`: `kubectl get nodes`.
- [ ] No upgrade is running: admin panel → **Platform Settings → Updates**.
- [ ] There is a fresh etcd snapshot. k3s takes one only every 12 hours, so take
      one now, on a server, as root:

      ```bash
      k3s etcd-snapshot save --name before-growing
      ```

- [ ] The new host has a supported OS and nothing else on it
      ([supported systems](CLUSTER_NETWORK.md#supported-operating-systems)), and
      reaches the servers over the cluster's underlay.
- [ ] You use the `insula` binary of **the release the cluster runs**
      (`insula version` on a server), never `latest`. A newer binary installs
      another k3s version than the cluster has.

## Join a node

The same three steps for every node, server or worker:

1. **Pre-enroll its address.** Admin panel → **Security → Network Trust →
   Pending Peers → Pre-Enroll Node**. Without this the firewall of the existing
   nodes refuses the join. (Only a cluster on its own private network or mesh lets
   every address of that network in already.) Never open the firewall by hand: the reconciler
   removes such a rule within about 30 seconds.
2. **Run the join.** Either click **Get bootstrap command** and run the line it
   shows on the new node as root, or run it from your workstation:

   ```bash
   insula bootstrap \
     --remote <new-node-ip> --ssh-key <key-file> \
     --join-as server \
     --server <existing-server-ip> \
     --token '<node-token>'
   ```

   - `--join-as worker` for a worker.
   - The token is in `/var/lib/rancher/k3s/server/node-token` on any server. The
     panel's command for a worker carries a token that lasts 2 hours instead.
   - Add `--dual-stack` only if the cluster was created with it.
   - Add `--cluster-network-cidr <cidr>` if the cluster uses a private network
     or a mesh.
   - Compare the k3s version of the cluster (`kubectl get nodes`) with the one the
     join prints at its start; `--dry-run` shows it without changing anything. The
     join installs the version its *release* pins, which is newer when Kubernetes
     was not upgraded together with the platform. Then
     [upgrade Kubernetes](CLUSTER_MAINTENANCE_AND_UPGRADES.md#kubernetes-upgrade)
     first.

3. **Check it.** On an existing server:

   ```bash
   kubectl get nodes -L insula.host/node-role
   insula etcd members          # servers only: the new one is a voter, no learner
   ```

   The node appears under **Nodes** in the panel within a minute.

Firewall, labels, kubelet settings, the Longhorn node tag, the `insula` CLI and
its timers come with the join. There is nothing to label or install by hand.

If the join stops, run the same command again: it cleans up the unfinished join
first. More cases:
[a server join that did not finish](MULTI_NODE_RUNBOOK.md#a-server-join-that-did-not-finish).

## Stage 1 to 2: add a worker

A worker adds room for tenants. It does not join etcd and runs no platform
services, so it does not make the platform highly available.

1. [Join the node](#join-a-node) with `--join-as worker`.
2. New tenants set to **Auto** placement can now land on it. Existing tenants
   stay where they are.
3. To free the server from tenants, use **Drain Tenants** on its card
   ([what a drain moves](https://github.com/insulahq/insula/blob/main/documentation/docs/operator/nodes-and-cluster.md#cordon-drain-and-maintenance)).

**Way back:** drain the worker's tenants, then
[remove the node](MULTI_NODE_RUNBOOK.md#remove-a-node-permanently).

## Stage 2 to 3: high availability

### 1. Join two servers, back to back

[Join](#join-a-node) the second server, check it, then join the third **right
away**. Between the two the cluster is *less* available than before, so prepare
both hosts and pre-enroll both addresses first, and do not reboot or upgrade
anything in between.

After the third:

```bash
kubectl get nodes -L insula.host/node-role   # 3 servers, all Ready
insula etcd members                          # 3 members, no learner
```

### 2. Apply HA

Three servers make etcd survive the loss of one. The platform's own services
still run as single copies until you click **Apply HA** in the
admin panel under **Cluster → Cluster Policies**. It
runs three database instances, spreads the API and the panels over the servers
and keeps three copies of the system volumes that need them. What it changes in
detail: [HA_MODE.md](../architecture/HA_MODE.md).

Do not scale deployments, change Longhorn's replica count or install a database
operator by hand. Flux and the platform own those settings and set them back.

### 3. Point the names at all servers

Add the new servers' public addresses to the DNS records of your platform
hostnames. The apex records of tenant domains on the platform's DNS follow by themselves. Mail
has its own failover: [MAIL_HA_FAILOVER.md](MAIL_HA_FAILOVER.md).

### 4. Prove it

Reboot one server that does not hold the database primary, then one that does,
waiting for all nodes to be `Ready` in between:

```bash
kubectl -n platform get pods -l cnpg.io/cluster=system-db -L cnpg.io/instanceRole -o wide
```

The panel must stay reachable, apart from a short pause while the primary moves.

**Way back:** **Revert to Local** first, wait until it is done, move mail to the
server that stays ([MAIL_HA_FAILOVER.md](MAIL_HA_FAILOVER.md)), then remove two
servers directly one after the other
([remove a node](MULTI_NODE_RUNBOOK.md#remove-a-node-permanently)). Do not stay
at two.

## Storage Expansion: a provider volume as a Longhorn disk

**When:** Longhorn is above 70% on a node that has CPU and memory to spare. A
volume is cheaper than another node.

**Why not the provider's own CSI driver?** It would replace Longhorn, and with it
the replication, snapshots and the ability to move between providers. A volume
that is only one more Longhorn disk keeps all three.

The example uses Hetzner Cloud. On other providers only creating the volume and
the device path differ. No downtime.

### Add the volume

1. Create and attach it. Leave the mounting to the next step:

   ```bash
   hcloud volume create --name longhorn-<node>-01 --size 200 --server <node> --format ext4
   hcloud volume list          # note the volume ID
   ```

2. Mount it on the node, by ID, because names like `/dev/sdb` change:

   ```bash
   ls -l /dev/disk/by-id/ | grep HC_Volume
   mkdir -p /mnt/longhorn-01
   echo '/dev/disk/by-id/scsi-0HC_Volume_<id> /mnt/longhorn-01 ext4 discard,nofail,defaults 0 0' >> /etc/fstab
   systemctl daemon-reload
   mount /mnt/longhorn-01
   findmnt /mnt/longhorn-01    # must show the volume, not the root disk
   ```

   `nofail` lets the node boot when the volume is missing.

3. Register it with Longhorn, from a server. 20 GiB stay reserved:

   ```bash
   kubectl -n longhorn-system patch nodes.longhorn.io <node> --type=merge -p \
     '{"spec":{"disks":{"longhorn-01":{"path":"/mnt/longhorn-01","diskType":"filesystem","allowScheduling":true,"evictionRequested":false,"storageReserved":21474836480,"tags":[]}}}}'
   ```

   If it answers *"are being syncing"*, as it does for the first minute after a
   join, run it again.

   The Longhorn dashboard (admin panel → **Storage**) does the same under
   **Node → Edit node and disks → Add Disk**.

4. Check that the disk is `Ready` and `Schedulable`:

   ```bash
   kubectl -n longhorn-system get nodes.longhorn.io <node> -o json \
     | jq '.status.diskStatus["longhorn-01"] | {storageMaximum, conditions: [.conditions[] | {type, status, message}]}'
   ```

New replicas use the disk from now on. Existing ones stay where they are. To make
room on a full disk, delete one replica of a volume that has **more than one
healthy replica** in the dashboard: Longhorn builds it again on the disk with the
most space. A volume with a single replica must not be treated this way.

### Make it larger

```bash
hcloud volume resize <volume-id> --size 400
# on the node, while it is mounted:
resize2fs /dev/disk/by-id/scsi-0HC_Volume_<id>
```

Longhorn sees the new size within about a minute.

### Take it away

1. Let Longhorn move everything off the disk:

   ```bash
   kubectl -n longhorn-system patch nodes.longhorn.io <node> --type=merge -p \
     '{"spec":{"disks":{"longhorn-01":{"allowScheduling":false,"evictionRequested":true}}}}'
   ```

2. Wait until no replica is left on it. This must print `{}`:

   ```bash
   kubectl -n longhorn-system get nodes.longhorn.io <node> -o json \
     | jq '.status.diskStatus["longhorn-01"].scheduledReplica // {}'
   ```

3. Remove it from Longhorn, then from the node:

   ```bash
   kubectl -n longhorn-system patch nodes.longhorn.io <node> --type=json \
     -p '[{"op":"remove","path":"/spec/disks/longhorn-01"}]'
   # on the node:
   umount /mnt/longhorn-01
   sed -i '\#/mnt/longhorn-01#d' /etc/fstab
   ```

4. Detach it. Keep the volume for a few days before you delete it:
   `hcloud volume detach <volume-id>`.

### When it does not work

| What you see | Why | What to do |
|---|---|---|
| Disk not `Schedulable` | The reserve is larger than the free space | Lower `storageReserved` |
| The disk shows the size of the root disk | The volume was not mounted when it was registered | Take the disk away as above, mount it, add it again |
| Eviction does not finish | No other node or disk has room, or the storage class allows only certain nodes | Add room first; system volumes stay on servers |
| Device missing on the node | Attached to another server | `hcloud volume list`, then `udevadm trigger` on the node |

## Adding a node at another provider

A node may stand at any provider, as long as it **shares the cluster's
underlay**. Latency between *servers* should stay below about 10 ms, because etcd
waits for a majority on every write. Workers tolerate more.

| The cluster was created with | A node elsewhere |
|---|---|
| Public addresses | Joins like any other; traffic between nodes uses their public addresses, restricted to known peers by the firewall |
| A mesh (NetBird, Tailscale, …) | Connect it to the mesh first ([how](PRIVATE_NETWORK_BOOTSTRAP.md#examples)), then join with `--cluster-network-cidr <mesh-cidr>` and the **mesh** address of a server |
| One provider's private network | Cannot join: that network ends at the provider ([ways out](CHOOSING_YOUR_UNDERLAY.md#migration-paths)) |

Then [join it](#join-a-node). The join writes the node's firewall; what is open
to the internet is listed in
[CLUSTER_NETWORK.md](CLUSTER_NETWORK.md#public-internet-ports-every-node). If the
provider has its own firewall in front, open the same ports there. A node that
has no public address is a [private worker](PRIVATE_WORKER.md).

Afterwards check the network across providers with `make smoke` from a checkout
([CLUSTER_NETWORK_SMOKE.md](CLUSTER_NETWORK_SMOKE.md)). A large download that
stalls while small requests work points to the packet size (MTU) of the path.

## When to grow

| What you see | Warning | Act | What helps |
|---|---|---|---|
| CPU of the workers, sustained | 60% | 80% | Another worker |
| Memory of the workers, sustained | 70% | 85% | Another worker |
| Longhorn space | 70% | 85% | [A volume](#storage-expansion-a-provider-volume-as-a-longhorn-disk) or another node |

Sizes: [INFRASTRUCTURE_SIZING.md](INFRASTRUCTURE_SIZING.md). Upgrades, patches and
reboots:
[CLUSTER_MAINTENANCE_AND_UPGRADES.md](CLUSTER_MAINTENANCE_AND_UPGRADES.md).

---

## Appendix: What happens underneath (the raw k3s steps)

> **For understanding and for repair, not for installing.** A node set up with
> these commands alone lacks the firewall, the kubelet settings, the labels, the
> `insula` CLI and its timers. It joins, and is quietly unlike every other node.

### The installer

`insula bootstrap` does not use `get.k3s.io`, which serves whatever k3s' main
branch holds. It fetches the installer of the pinned release and refuses to run
it when the digest differs:

```bash
curl -fsSL https://raw.githubusercontent.com/k3s-io/k3s/<k3s-version>/install.sh -o install.sh
echo '<sha256 from scripts/bootstrap.sh>  install.sh' | sha256sum -c -
```

### The first server

```bash
INSTALL_K3S_VERSION='<k3s-version>' INSTALL_K3S_EXEC=server sh install.sh \
  --cluster-init \
  --node-ip=<ip> --advertise-address=<ip> --tls-san=<ip> \
  --flannel-backend=none --disable-network-policy \
  --disable=traefik --disable=servicelb \
  --write-kubeconfig-mode=600 \
  --cluster-cidr=<pod-cidr> --service-cidr=<service-cidr> \
  --kubelet-arg=image-gc-high-threshold=70 \
  --kubelet-arg=image-gc-low-threshold=60 \
  --kubelet-arg=minimum-image-ttl-duration=60m
```

- `--cluster-init` selects embedded etcd.
- Flannel, k3s' own network policies, its Traefik and its load balancer are off:
  the platform brings Calico and its own Traefik.

### Another server

The same command with `--server=https://<existing-server-ip>:6443` in place of
`--cluster-init`, and the token in the environment (`K3S_TOKEN=…`), never as an
argument: arguments end up in the unit file and in `ps`.

k3s adds the server to etcd as a *learner* and makes it a voter once it has caught
up. A join that dies in between leaves the learner behind, which blocks the next
one. `insula etcd members` shows it and `insula etcd remove-learner` removes it.

### A worker

```bash
INSTALL_K3S_VERSION='<k3s-version>' K3S_URL='https://<server-ip>:6443' K3S_TOKEN='<token>' \
INSTALL_K3S_EXEC='agent --node-ip=<ip> --node-label=insula.host/node-role=worker --node-label=insula.host/host-tenant-workloads=true' \
  sh install.sh
```

### Taking k3s off a node

`k3s-uninstall.sh` on a server, `k3s-agent-uninstall.sh` on a worker, after the
node was removed from the cluster. The firewall and the timers stay behind; the
[removal steps](MULTI_NODE_RUNBOOK.md#remove-a-node-permanently) clean them up.
