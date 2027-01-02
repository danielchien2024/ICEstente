# Google Cloud Operations Guide

A single VM hosts ICEstente, its paired WhatsApp session, financial ledger, and contextual memory continuously. Provisioning, installing, and importing leave the service stopped; only activation connects WhatsApp. Never run two instances with the same WhatsApp session simultaneously.

## Infrastructure & Cost Overview

Sized for **US$ 0/month within standard Google Cloud free-tier allowances**, independent of promotional credits. Use a dedicated project and configure a [billing budget with cost alerts](https://cloud.google.com/billing/docs/how-to/budgets) (noting [persistent resources](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps) keep running after an alert).

| Resource | Free-Tier Configuration |
| --- | --- |
| [Compute Engine & Disk](https://cloud.google.com/free/docs/free-cloud-features) | One `e2-micro` VM (`us-east1-b`) with a 30 GB `pd-standard` boot disk (remains allocated if the VM is deleted alone). |
| [Networking](https://cloud.google.com/vpc/network-pricing) | External IPv6 plus private IPv4 for IAP and Google APIs; no external IPv4 or Cloud NAT (stay within 1 GB/month eligible egress). |
| [Cloud Storage](https://cloud.google.com/storage/pricing) | Private `us-east1` Standard bucket with 7-day retention and write-only VM permissions (~7 daily archives). |
| [Cloud Monitoring](https://cloud.google.com/products/observability/pricing) | One content-free health heartbeat every 5 minutes (~8,640 points/month). |

## 1. Prepare the Project

Requires Git, Bash, authenticated [gcloud](https://cloud.google.com/sdk/docs/install), SSH, and SCP (Git Bash on Windows), plus admin permissions for API enablement, resource creation, [IAP TCP forwarding](https://cloud.google.com/iap/docs/using-tcp-forwarding) (port 22), and [OS Login](https://cloud.google.com/compute/docs/oslogin/set-up-oslogin). The VM uses a least-privilege service account (`icestente`) with no exported keys.

Preview first, then apply once in a clean project:

```bash
PROJECT=your-project
ZONE=us-east1-b
bash deploy/provision.sh "$PROJECT"
```

```bash
bash deploy/provision.sh "$PROJECT" --apply
```

Verify dual-stack networking (private IPv4 + external IPv6, no external IPv4) and the IAP firewall rule in the output. The script never deletes resources on failure.

## 2. Deliver a Release

From the repository root on a clean published commit, archive and copy the release over IAP:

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

On the Debian 13 x86-64 VM (admin user with `sudo`), substitute the full commit SHA and install:

```bash
REV=full_commit_sha
sudo apt-get update
sudo apt-get install -y ca-certificates curl xz-utils
cd "$HOME/stage/$REV"
tar -xzf app.tar.gz
bash deploy/install.sh "$REV"
```

The installer sets up [1 GiB of persistent swap](https://manpages.debian.org/trixie/util-linux/mkswap.8.en.html) (`/icestente.swap`) if missing, verifies Node's SHA-256 checksum, tests IPv6 TLS connectivity, installs lockfile dependencies with scripts disabled, runs the offline test suite serially, and installs root-owned under `/opt/icestente/releases/<SHA>`.

### Network Diagnostics

Test outbound TLS without logging in or calling AI APIs (optional extra media hostnames may follow):

```bash
node/bin/node src/ops/network.ts --ipv6-only
```

If an essential host fails reproducibly over IPv6, temporarily [attach an ephemeral IPv4](https://docs.cloud.google.com/sdk/gcloud/reference/compute/instances/add-access-config) and retest:

```bash
gcloud compute instances add-access-config icestente --project="$PROJECT" --zone="$ZONE" --network-tier=PREMIUM
```

Remove it if unneeded via `gcloud compute instances delete-access-config icestente --project="$PROJECT" --zone="$ZONE" --access-config-name=external-nat`.

## 3. Transfer Initial State

Stop the source bot (`Ctrl+C`), export from `DATA_DIR` into a fresh directory, and transfer over IAP:

```bash
node src/ops/state.ts export "$WORK/state"
node src/ops/state.ts check "$WORK/state/runtime"
gcloud compute ssh icestente "${IAP[@]}" --command='install -d -m 700 stage/private'
gcloud compute scp --recurse "$WORK/state/runtime" .env icestente:stage/private/ "${IAP[@]}"
```

For an authorized clean cutover (`t = 0`), stop the service and maintenance timer before running `export NEW_DIR --fresh` to preserve the paired session and financial ledger alongside a fresh conversation database stamped with the cutover time.

On the VM, import into a clean machine (refuses to overwrite live state) and delete staging copies once verified:

```bash
cd "$HOME/stage/$REV"
bash deploy/import.sh "$REV" "$HOME/stage/private/runtime" "$HOME/stage/private/.env"
```

## 4. Verify & Activate

Systemd reads `/etc/icestente/.env` and pins runtime databases in `/var/lib/icestente`. Startup requires a paired session, Gemini API key, and authorized `ICE_ID` (leave `WA_PAIRING_NUMBER` empty).

Edit `/etc/icestente/.env` with `sudoedit`. Suggested settings for an initial shadow test (suppresses outbound WhatsApp replies only):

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

Activate and start the release once verified:

```bash
bash deploy/activate.sh "$REV" --start
sudo systemctl status icestente.service icestente-maintenance.timer
sudo journalctl --namespace=icestente -u icestente -u icestente-maintenance -f
```

For live mode, set `WA_SHADOW_MODE=false` and desired group/call policies, re-preview, and run `sudo systemctl restart icestente.service`. To stop across reboots, run `sudo systemctl disable --now icestente-maintenance.timer icestente.service`. The [dedicated journal namespace](https://manpages.debian.org/trixie/systemd/journald.conf.5.en.html) caps logs at 64 MiB / 7 days (`sudo journalctl --namespace=icestente --disk-usage`).

## 5. Monitor & Restore

After confirming the first backup upload and heartbeat in the journal, attach a verified email channel to `deploy/alert.json` so the [absence alert policy](https://cloud.google.com/monitoring/alerts/metric-absence) initializes on the next heartbeat:

```bash
gcloud monitoring policies create --project="$PROJECT" --policy-from-file=deploy/alert.json \
  --notification-channels="projects/$PROJECT/notificationChannels/ID"
gcloud storage ls -l "gs://$PROJECT-icestente/daily/"
```

Online snapshots capture daily and maintenance runs every 5 minutes to validate, upload, and publish health heartbeats (requiring a responsive process, active WhatsApp connection, > 2 GiB free disk, and a backup newer than 25 hours). Trigger an immediate check after fixes with `sudo systemctl start icestente-maintenance.service`.

### Checking `e2-micro` Capacity

Inspect memory, persistent swap, disk, and kernel OOM events under load or after reboot:

```bash
free -h
/usr/sbin/swapon --show
df -h /var/lib/icestente
vmstat 2 10
sudo systemctl show icestente.service -p MemoryCurrent -p MemoryPeak -p NRestarts
sudo journalctl -k -g 'oom|Out of memory|Killed process'
```

Occasional swap absorbs spikes normally; investigate sustained swap thrashing, I/O wait, or CPU saturation before resizing.

### Restoring from Backup

Download and validate an archive privately using an operator account with bucket read access ([Google-managed encryption](https://cloud.google.com/storage/docs/encryption/default-keys), uniform access, [7-day lifecycle](https://cloud.google.com/storage/docs/lifecycle), soft delete disabled):

```bash
mkdir -m 700 "$WORK/restore"
gcloud storage cp "gs://$PROJECT-icestente/daily/NAME.tar.gz" "$WORK/restore.tar.gz"
tar -tzf "$WORK/restore.tar.gz"
tar -xzf "$WORK/restore.tar.gz" -C "$WORK/restore" icestente.db wa-session.db budget.db
node src/ops/state.ts check "$WORK/restore"
```

Isolate the prior instance first, prefer a preserved disk over an older archive, reconcile any post-backup spend, and import onto a clean VM via Step 3. Restored sessions may require re-pairing.

## 6. Upgrade or Roll Back

Deliver the new commit (Step 2) and activate it (Step 4) without re-running `import.sh`. To roll back to a schema-compatible release:

```bash
bash /opt/icestente/releases/PREVIOUS_SHA/deploy/activate.sh PREVIOUS_SHA --start
```

Verify reconnection and heartbeats before removing old releases. Review Debian updates and [official Node checksums](https://nodejs.org/dist/v26.14.0/SHASUMS256.txt) monthly; the application never self-updates.
