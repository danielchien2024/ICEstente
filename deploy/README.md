# Google Cloud Operations Guide

A single VM hosts the bot, paired WhatsApp session, financial ledger, and contextual memory even when your local workstation is offline. Provisioning, installing, and importing all leave the bot stopped; activation connects WhatsApp and can incur Gemini API usage. Never run two instances of the same WhatsApp session simultaneously.

## Cost Estimate & Provisioning Checklist

Estimated infrastructure cost is **US$ 0/month within available billing-account free-tier allowances**, independent of promotional credits. Review billing reports across all projects before creating resources. A dedicated project cleanly separates VM infrastructure from Gemini API usage. Use an active billing account and configure a [budget with actual and forecasted cost alerts](https://cloud.google.com/billing/docs/how-to/budgets). Note that [persistent resources](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps) continue accruing charges after an alert fires.

| Resource | Choice & Allowance to Verify |
| --- | --- |
| [Compute Engine & Disk](https://cloud.google.com/free/docs/free-cloud-features) | One regular `e2-micro` in `us-east1-b`. Free hours are pooled monthly across `us-east1`, `us-central1`, and `us-west1`. One 30 GB `pd-standard` boot disk uses the 30 GB-month allowance. The disk remains billed/allocated if the VM is deleted without deleting the disk. |
| [Networking](https://cloud.google.com/vpc/network-pricing) | External IPv6 carries no address fee. Plan within 1 GB/month of eligible North America egress (excluding China and Australia destinations). Measure actual traffic, including WhatsApp media hosts. An in-use external IPv4 at US$ 0.005/h would cost ~US$ 3.65 per 730 h. |
| [Cloud Storage](https://cloud.google.com/storage/pricing) | Regional Standard bucket in `us-east1` (same region as the VM). Verify 5 GB-month, 5,000 Class A, and 50,000 Class B operations under the [free tier](https://cloud.google.com/free/docs/free-cloud-features). Size storage for ~7 daily compressed archives. Lifecycle deletion is asynchronous and overages may be billed. |
| [Cloud Monitoring](https://cloud.google.com/products/observability/pricing) | One data point every 5 minutes (~8,640/30 days). Verify the account's first 150 MiB free ingestion. Google plans to bill alert policies starting 2027-09-01 (minimum US$ 0.35/month per metric reference plus queries); re-evaluate before that date and disable the policy if unapproved. |

No Cloud NAT, load balancer, disk snapshots, or Cloud Logging agent are used. The application's monthly cap (`MONTHLY_BUDGET_USD`, default US$ 100; `0` tracks without blocking) governs new Gemini API work separately from cloud infrastructure. Already-admitted work is allowed to finish.

### Why Cloud Storage

[WhatsApp's built-in backup](https://faq.whatsapp.com/481135090640375/?cms_platform=android) protects mobile app history and [counts against Google account storage](https://support.google.com/googleone/answer/9004014). It does not include ICEstente's local SQLite databases (paired session, memory notes, sources, and financial ledger). Uploading to Google Drive would require [user OAuth or a Shared Drive](https://developers.google.com/workspace/drive/api/guides/handle-errors).

Cloud Storage uses the VM's short-lived metadata identity with no personal token or exported key. The private bucket grants the VM object creation only, lifecycle rules handle retention, and cost scales strictly with stored volume.

## 1. Prepare the Project

Use a workstation with Git, Bash, authenticated [gcloud](https://cloud.google.com/sdk/docs/install), SSH, and SCP. Examples below use Bash (on Windows, run in Git Bash with the SDK on `PATH`). Keep runtime state outside the Git repository and protect your Git-ignored local `.env`.

The operator needs permission to enable APIs and create project resources. For administrative access, configure [IAP](https://cloud.google.com/iap/docs/using-tcp-forwarding) restricted to port 22, [OS Login](https://cloud.google.com/compute/docs/oslogin/set-up-oslogin) with `roles/compute.osAdminLogin`, instance read access, and `roles/iam.serviceAccountUser` on the attached service account. Restrict these grants strictly to operators. The VM uses its own dedicated service account (`icestente`) limited to object creation on the bucket and metric writes in the project. Never generate a static service-account key.

```bash
PROJECT=your-project
ZONE=us-east1-b
bash deploy/provision.sh "$PROJECT"
```

Review the dry-run plan carefully. Only after confirming quotas, pricing, permissions, and authorization, apply once in a project without conflicting resource names:

```bash
bash deploy/provision.sh "$PROJECT" --apply
```

Verify the resulting VM machine type, `stackType: IPV4_IPV6`, private `networkIP`, external `ipv6AccessConfigs`, and absence of `accessConfigs[].natIP`. Verify disk, routes, and firewall rules. If a step fails, inspect existing resources and resume from the pending command; the script never deletes resources automatically. A stopped VM's persistent disk still consumes quota.

## 2. Deliver a Release

From the repository root on a published commit and clean working tree, transfer an archive over IAP (the VM never needs GitHub access). The example uses a private local staging directory `WORK`.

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

On the Debian 13 x86-64 VM, use a regular admin user with `sudo`, substituting the full commit SHA:

```bash
REV=full_commit_sha
sudo apt-get update
sudo apt-get install -y ca-certificates curl xz-utils
cd "$HOME/stage/$REV"
tar -xzf app.tar.gz
bash deploy/install.sh "$REV"
```

The installer configures [1 GiB of swap](https://manpages.debian.org/trixie/util-linux/mkswap.8.en.html) (`/icestente.swap`) if no swap is active or reserved, verifies Node's SHA-256 checksum, tests IPv6-preferred TLS connectivity, installs lockfile dependencies with `--ignore-scripts`, and runs the offline test suite serially. Code and Node runtime are installed root-owned under `/opt/icestente/releases/<SHA>`.

### Networking

Validate connectivity from the VM using `node/bin/node src/ops/network.ts --ipv6-only`. The tool accepts additional media hostnames (hostnames only, no URLs or query parameters) and tests TLS without logging in or calling AI APIs. Private IPv4 handles IAP SSH and [Private Google Access](https://cloud.google.com/vpc/docs/private-google-access).

If a critical external host fails reproducibly over IPv6, inspect DNS, routes, certificates, and the actual media hostname. If external IPv4 is temporarily required, [attach an ephemeral IPv4](https://docs.cloud.google.com/sdk/gcloud/reference/compute/instances/add-access-config) while keeping the firewall and IPv6 intact, recording cost and rationale:

```bash
gcloud compute instances add-access-config icestente --project="$PROJECT" --zone="$ZONE" --network-tier=PREMIUM
```

Retest with `node/bin/node src/ops/network.ts` and the affected flow. If unneeded, remove it with `gcloud compute instances delete-access-config icestente --project="$PROJECT" --zone="$ZONE" --access-config-name=external-nat`. To retry an incomplete install, extract the archive into a fresh staging directory.

## 3. Transfer Initial State

Stop the source bot cleanly with `Ctrl+C` and wait for exit. On the workstation, export from the existing `DATA_DIR` into a new directory (`WORK` and `IAP` as defined in Step 2):

```bash
node src/ops/state.ts export "$WORK/state"
node src/ops/state.ts check "$WORK/state/runtime"
gcloud compute ssh icestente "${IAP[@]}" --command='install -d -m 700 stage/private'
gcloud compute scp --recurse "$WORK/state/runtime" .env icestente:stage/private/ "${IAP[@]}"
```

Verify monthly micro-dollar totals and entry counts, and keep a separate secure backup of `.env`. For an authorized clean cutover (`t = 0`), stop the service and timer before running `export NEW_DIR --fresh` against the latest state: source validation checks only session and ledger, preserves both, creates an empty v1 `icestente.db` stamped with `history_start_ms`, and verifies all three databases at the destination. Exporting never mutates originals; only restore post-cutover archives sharing the same `history_start_ms`.

On the VM, `import.sh` refuses to overwrite an existing installation. Re-check billing totals, then securely remove temporary transfer directories once verified:

```bash
cd "$HOME/stage/$REV"
bash deploy/import.sh "$REV" "$HOME/stage/private/runtime" "$HOME/stage/private/.env"
```

## 4. Verify & Activate

The service reads `/etc/icestente/.env` and systemd pins all three databases under `/var/lib/icestente` regardless of any source `DATA_DIR`. Managed startup requires a pre-paired WhatsApp session, Gemini API key, and authorized `ICE_ID`. Leave `WA_PAIRING_NUMBER` empty — QR codes and pairing codes are never printed under systemd. If a session is revoked, stop the service before re-pairing in a controlled session.

Review `/etc/icestente/.env` via `sudoedit /etc/icestente/.env` before connecting. For an initial shadow test (which suppresses only outbound WhatsApp sends while presence checks, persistence, and Gemini calls remain real):

```dotenv
WA_SHADOW_MODE=true
UNAUTHORIZED_GROUP_ACTION=ignore
REJECT_CALLS=false
WA_MARK_ONLINE=false
LOG_MESSAGE_CONTENT=false
```

Preview effective settings on the VM without opening databases or connecting WhatsApp:

```bash
bash deploy/activate.sh "$REV"
```

Once verified and authorized, activate and start the release:

```bash
bash deploy/activate.sh "$REV" --start
sudo systemctl status icestente.service icestente-maintenance.timer
sudo journalctl --namespace=icestente -u icestente -u icestente-maintenance -f
```

Confirm `startup.ready`, `wa.connected`, and the expected operating mode. For live operation, set `WA_SHADOW_MODE=false` and desired group/call policies in `/etc/icestente/.env`, rerun the preview, and restart with `sudo systemctl restart icestente.service`. To disable across reboots, run `sudo systemctl disable --now icestente-maintenance.timer icestente.service` and confirm maintenance is idle.

The [isolated journal namespace](https://manpages.debian.org/trixie/systemd/journald.conf.5.en.html) rotates daily with 7-day retention and a 64 MiB disk cap (`sudo journalctl --namespace=icestente --disk-usage`). Identifiers in logs remain private.

## 5. Monitor & Restore

After observing the first `backup.uploaded` and `health.ok`, create a verified email notification channel in Cloud Monitoring and attach it to `deploy/alert.json`. Wait for one additional heartbeat point after creating an [absence alert policy](https://cloud.google.com/monitoring/alerts/metric-absence):

```bash
gcloud monitoring policies create --project="$PROJECT" --policy-from-file=deploy/alert.json \
  --notification-channels="projects/$PROJECT/notificationChannels/ID"
gcloud storage ls -l "gs://$PROJECT-icestente/daily/"
```

Every minute the running process records connection heartbeat; on first run and every 24 hours it prepares an online SQLite snapshot of all three databases sequentially. Maintenance runs every 5 minutes, verifies integrity, compresses, and uploads the snapshot before marking success. Upload failures retry automatically on the next tick; local integrity failures log `backup.invalid` and clear only `snapshot.ready` so the bot captures a fresh copy. Keep free disk space for live databases, snapshots, compressed archives, and installed releases.

The health metric (`custom.googleapis.com/icestente/healthy`) requires a responsive process, connected WhatsApp session, > 2 GiB free disk space, and a confirmed backup newer than 25 hours. Low disk warns without blocking backup upload. If silent for 20 minutes, inspect the VM, both systemd units, WhatsApp connectivity, latest bucket object, IAM permissions, and billing. Health heartbeats do not evaluate answer quality. After fixing any issue, verify immediately with `sudo systemctl start icestente-maintenance.service`.

### Monitoring `e2-micro` Capacity

Check memory, swap, disk, and kernel OOM events during audio, consolidation, and backup windows (and after reboots to confirm persistent swap):

```bash
free -h
/usr/sbin/swapon --show
df -h /var/lib/icestente
vmstat 2 10
sudo systemctl show icestente.service -p MemoryCurrent -p MemoryPeak -p NRestarts
sudo journalctl -k -g 'oom|Out of memory|Killed process'
```

Swap is expected to absorb occasional spikes. Investigate continuous swap thrashing (`si`/`so`), I/O wait (`wa`), CPU, and p95 latency before resizing the VM; occasional swap use alone does not justify a larger machine.

### Restoring from Backup

The VM service account is create-only. To restore, an operator with read access downloads an archive to a private directory and verifies origin and contents before extracting (archives contain sensitive session keys and messages). The bucket enforces [Google-managed encryption](https://cloud.google.com/storage/docs/encryption/default-keys), uniform access, public-access prevention, and [7-day lifecycle expiration](https://cloud.google.com/storage/docs/lifecycle) with soft delete disabled. Keep an offline copy before any extended pause:

```bash
mkdir -m 700 "$WORK/restore"
gcloud storage cp "gs://$PROJECT-icestente/daily/NAME.tar.gz" "$WORK/restore.tar.gz"
tar -tzf "$WORK/restore.tar.gz"
tar -xzf "$WORK/restore.tar.gz" -C "$WORK/restore" icestente.db wa-session.db budget.db
node src/ops/state.ts check "$WORK/restore"
```

For real incident recovery, isolate the prior instance first, prefer the preserved disk over an older archive, and reconcile any API spend incurred after the backup before resuming. When restoring onto a clean VM, import the verified set via Step 3 with a protected `.env`. Restored WhatsApp sessions may require re-pairing. Maximum RPO is typically up to 24 hours plus the check interval; backups are consistent per database, taken sequentially.

## 6. Upgrade or Roll Back

Verify recent backups and free disk space, repeat Step 2 for the approved commit, and run Step 4 to switch the `current` symlink (do not re-run `import.sh`). To roll back to a schema-compatible release:

```bash
bash /opt/icestente/releases/PREVIOUS_SHA/deploy/activate.sh PREVIOUS_SHA --start
```

Confirm WhatsApp reconnection and health heartbeats, and keep the previous release directory until the new release is verified. Review Debian security packages, [official Node checksums](https://nodejs.org/dist/v26.14.0/SHASUMS256.txt), installed release disk usage, and non-promotional billing monthly. The application never self-updates.
