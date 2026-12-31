# Google Cloud Operations Guide

A single VM hosts ICEstente, its paired WhatsApp session, financial ledger, and contextual memory continuously. Provisioning, installing, and importing all leave the service stopped; only activation connects WhatsApp and enables Gemini API usage. Never run two instances using the same WhatsApp session simultaneously.

## Infrastructure & Cost Overview

Infrastructure is sized to fit **US$ 0/month within standard Google Cloud free-tier allowances**, independent of promotional credits. Review billing across all projects before provisioning, use a dedicated project to separate VM resources from Gemini usage, and configure a [billing budget with cost alerts](https://cloud.google.com/billing/docs/how-to/budgets) (noting that [persistent resources](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps) keep running after an alert).

| Resource | Configuration & Free-Tier Allowance |
| --- | --- |
| [Compute Engine & Disk](https://cloud.google.com/free/docs/free-cloud-features) | One `e2-micro` VM in `us-east1-b` with a 30 GB `pd-standard` boot disk (pooled across `us-east1`, `us-central1`, and `us-west1`). The boot disk remains allocated if the VM is deleted without removing the disk. |
| [Networking](https://cloud.google.com/vpc/network-pricing) | External IPv6 (no address fee) plus private IPv4 for IAP and Google APIs; no Cloud NAT or external IPv4 address. Stay within 1 GB/month of eligible North America egress. |
| [Cloud Storage](https://cloud.google.com/storage/pricing) | Private Regional Standard bucket in `us-east1` with 7-day automatic retention (~7 compressed daily archives, well within 5 GB-month and free-tier operation limits). The VM service account holds write-only object creation permissions. |
| [Cloud Monitoring](https://cloud.google.com/products/observability/pricing) | One content-free health heartbeat every 5 minutes (~8,640 points/month), well within the free ingestion tier. |

Application-level Gemini API spend is controlled separately by `MONTHLY_BUDGET_USD` (default US$ 100; `0` tracks without blocking).

## 1. Prepare the Project

Use a workstation with Git, Bash, authenticated [gcloud](https://cloud.google.com/sdk/docs/install), SSH, and SCP (on Windows, run in Git Bash with the SDK on `PATH`). Keep runtime state outside the repository and protect your local `.env`.

Administrators need permission to enable APIs and create project resources, plus [IAP TCP forwarding](https://cloud.google.com/iap/docs/using-tcp-forwarding) (port 22) and [OS Login](https://cloud.google.com/compute/docs/oslogin/set-up-oslogin) access. The VM uses a dedicated least-privilege service account (`icestente`) with no exported keys.

Preview the provisioning plan first:

```bash
PROJECT=your-project
ZONE=us-east1-b
bash deploy/provision.sh "$PROJECT"
```

After verifying quotas, pricing, permissions, and approval, apply once in a clean project:

```bash
bash deploy/provision.sh "$PROJECT" --apply
```

Confirm from the output that the VM is an `e2-micro` instance with dual-stack networking (private IPv4 + external IPv6) and no external IPv4 address attached, along with the expected disk, routes, and IAP firewall rule. If a step fails, inspect existing resources and resume manually; the script never deletes resources.

## 2. Deliver a Release

From the repository root on a published commit and clean working tree, archive and transfer the release over IAP (the VM never needs GitHub access):

```bash
REV=$(git rev-parse HEAD)
WORK="$HOME/icestente-transfer"
mkdir -m 700 -p "$WORK"
git archive --format=tar.gz -o "$WORK/$REV.tar.gz" "$REV"
IAP=(--project="$PROJECT" --zone="$ZONE" --tunnel-through-iap)
gcloud compute ssh icestente "${IAP[@]}" --command="install -d -m 700 stage/$REV"
gcloud compute scp "$WORK/$REV.tar.gz" "icestente:stage/$REV/app.tar.gz" "${IAP[@]}"
gcloud compute ssh icestente "${IAP[@]}"
```

On the Debian 13 x86-64 VM (using an admin user with `sudo`), substitute the full commit SHA and install:

```bash
REV=full_commit_sha
sudo apt-get update
sudo apt-get install -y ca-certificates curl xz-utils
cd "$HOME/stage/$REV"
tar -xzf app.tar.gz
bash deploy/install.sh "$REV"
```

The installer configures [1 GiB of persistent swap](https://manpages.debian.org/trixie/util-linux/mkswap.8.en.html) (`/icestente.swap`) if none is present, verifies Node's SHA-256 checksum, tests IPv6-preferred TLS connectivity, installs lockfile dependencies with scripts disabled, and runs the offline test suite serially. Releases are installed root-owned under `/opt/icestente/releases/<SHA>`.

### Network Diagnostics

Test outbound TLS connectivity from the VM without logging in or calling AI APIs:

```bash
node/bin/node src/ops/network.ts --ipv6-only
```

Additional media hostnames (hostnames only, never URLs) may be appended as arguments. If an essential external host reproducibly fails over IPv6, you can temporarily [attach an ephemeral IPv4 address](https://docs.cloud.google.com/sdk/gcloud/reference/compute/instances/add-access-config) while keeping the firewall and IPv6 intact:

```bash
gcloud compute instances add-access-config icestente --project="$PROJECT" --zone="$ZONE" --network-tier=PREMIUM
```

Retest with `node/bin/node src/ops/network.ts`, and remove the address if unneeded via `gcloud compute instances delete-access-config icestente --project="$PROJECT" --zone="$ZONE" --access-config-name=external-nat`.

## 3. Transfer Initial State

Stop the source bot cleanly (`Ctrl+C`) and wait for exit. Export from your existing `DATA_DIR` into a fresh directory (`WORK` and `IAP` from Step 2):

```bash
node src/ops/state.ts export "$WORK/state"
node src/ops/state.ts check "$WORK/state/runtime"
gcloud compute ssh icestente "${IAP[@]}" --command='install -d -m 700 stage/private'
gcloud compute scp --recurse "$WORK/state/runtime" .env icestente:stage/private/ "${IAP[@]}"
```

Confirm monthly billing totals and keep a separate secure backup of `.env`. For an authorized clean cutover (`t = 0`), stop the service and maintenance timer before running `export NEW_DIR --fresh` against the latest state: it verifies and preserves the paired session and financial ledger, creates a fresh conversation database starting from the cutover timestamp, and validates all three databases at the destination without mutating the originals.

On the VM, import into a clean machine (refuses to overwrite existing installations) and remove temporary staging copies once verified:

```bash
cd "$HOME/stage/$REV"
bash deploy/import.sh "$REV" "$HOME/stage/private/runtime" "$HOME/stage/private/.env"
```

## 4. Verify & Activate

The managed service reads `/etc/icestente/.env` and stores all three databases under `/var/lib/icestente`. Startup requires a paired WhatsApp session, Gemini API key, and authorized `ICE_ID`. Keep `WA_PAIRING_NUMBER` empty — QR and pairing codes are never printed under systemd.

Review settings with `sudoedit /etc/icestente/.env` before connecting. For an initial shadow test (suppressing only outbound WhatsApp replies while presence checks, storage, and AI calls run normally):

```dotenv
WA_SHADOW_MODE=true
UNAUTHORIZED_GROUP_ACTION=ignore
REJECT_CALLS=false
WA_MARK_ONLINE=false
LOG_MESSAGE_CONTENT=false
```

Preview effective settings without opening databases or connecting WhatsApp:

```bash
bash deploy/activate.sh "$REV"
```

Once verified and authorized, activate and start the release:

```bash
bash deploy/activate.sh "$REV" --start
sudo systemctl status icestente.service icestente-maintenance.timer
sudo journalctl --namespace=icestente -u icestente -u icestente-maintenance -f
```

Confirm in the journal that startup completes cleanly, WhatsApp connects, and the expected mode is active. For live operation, set `WA_SHADOW_MODE=false` and desired group/call policies in `/etc/icestente/.env`, rerun the preview, and restart with `sudo systemctl restart icestente.service`. To disable across reboots, run `sudo systemctl disable --now icestente-maintenance.timer icestente.service`.

The [dedicated journal namespace](https://manpages.debian.org/trixie/systemd/journald.conf.5.en.html) rotates daily with 7-day retention and a 64 MiB disk cap (`sudo journalctl --namespace=icestente --disk-usage`).

## 5. Monitor & Restore

After verifying the first backup upload and healthy heartbeat in the journal, create a verified email notification channel in Cloud Monitoring and attach it to `deploy/alert.json`. Wait for one additional heartbeat point so the [absence alert policy](https://cloud.google.com/monitoring/alerts/metric-absence) initializes:

```bash
gcloud monitoring policies create --project="$PROJECT" --policy-from-file=deploy/alert.json \
  --notification-channels="projects/$PROJECT/notificationChannels/ID"
gcloud storage ls -l "gs://$PROJECT-icestente/daily/"
```

The bot records connection status every minute and captures an online snapshot of all three databases every 24 hours. Maintenance runs every 5 minutes to verify integrity, compress and upload pending snapshots, and publish a health heartbeat. Upload errors retry automatically; integrity errors discard the pending snapshot so the next cycle captures a fresh copy.

A healthy heartbeat requires a responsive process, an active WhatsApp connection, more than 2 GiB of free disk space, and a verified backup newer than 25 hours. After 20 minutes without a heartbeat, inspect the VM, both systemd units, WhatsApp connectivity, the latest backup object, IAM permissions, and billing. Trigger an immediate check after any fix with `sudo systemctl start icestente-maintenance.service`.

### Checking `e2-micro` Capacity

Inspect memory, swap, disk, and kernel out-of-memory events during audio, consolidation, and backup windows (and after reboots to confirm persistent swap):

```bash
free -h
/usr/sbin/swapon --show
df -h /var/lib/icestente
vmstat 2 10
sudo systemctl show icestente.service -p MemoryCurrent -p MemoryPeak -p NRestarts
sudo journalctl -k -g 'oom|Out of memory|Killed process'
```

Occasional swap usage is expected to absorb spikes; investigate sustained swap thrashing, I/O wait, or CPU saturation before considering a larger machine.

### Restoring from Backup

Because the VM service account is write-only, an operator with bucket read permissions downloads and verifies an archive privately before extracting (backups contain sensitive session keys and messages). The bucket enforces [Google-managed encryption](https://cloud.google.com/storage/docs/encryption/default-keys), uniform access, public-access prevention, and [7-day lifecycle expiration](https://cloud.google.com/storage/docs/lifecycle) with soft delete disabled:

```bash
mkdir -m 700 "$WORK/restore"
gcloud storage cp "gs://$PROJECT-icestente/daily/NAME.tar.gz" "$WORK/restore.tar.gz"
tar -tzf "$WORK/restore.tar.gz"
tar -xzf "$WORK/restore.tar.gz" -C "$WORK/restore" icestente.db wa-session.db budget.db
node src/ops/state.ts check "$WORK/restore"
```

During incident recovery, isolate the previous instance first, prefer the preserved disk over an older archive, and reconcile any API spend incurred after the backup before resuming. Import verified archives onto a clean machine via Step 3 with a protected `.env`. Restored WhatsApp sessions may require re-pairing.

## 6. Upgrade or Roll Back

Verify recent backups and free disk space, deliver the new commit (Step 2), and activate it (Step 4) without repeating `import.sh`. To roll back to a schema-compatible previous release:

```bash
bash /opt/icestente/releases/PREVIOUS_SHA/deploy/activate.sh PREVIOUS_SHA --start
```

Confirm WhatsApp reconnection and health heartbeats before removing older release directories. Review Debian updates, [official Node checksums](https://nodejs.org/dist/v26.14.0/SHASUMS256.txt), disk space, and billing monthly. The application never self-updates.
