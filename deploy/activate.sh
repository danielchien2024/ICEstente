#!/usr/bin/env bash
# Preview settings by default. Only --start switches versions and connects WhatsApp.
set -euo pipefail
release=${1:?Supply an installed commit SHA}
[[ $release =~ ^[0-9a-f]{40}$ && $# -le 2 && ( $# == 1 || $2 == --start ) && $EUID != 0 ]] || exit 2
base=/opt/icestente
app="$base/releases/$release"
sudo -u icestente env STATE_DIRECTORY=/var/lib/icestente RUNTIME_DIRECTORY=/run/icestente \
  "$app/node/bin/node" "$app/src/ops/managed.ts"
if [[ $# == 1 ]]; then
  echo 'Preview only. Use --start to activate these settings.'
  exit 0
fi
for unit in icestente-maintenance.timer icestente-maintenance.service icestente.service; do
  if [[ -f /etc/systemd/system/$unit ]]; then
    sudo systemctl stop "$unit"
  fi
done
sudo -u icestente "$app/node/bin/node" "$app/src/ops/state.ts" check /var/lib/icestente
sudo ln -sfn "$app" "$base/next"
sudo mv -Tf "$base/next" "$base/current"
sudo install -m 0644 "$app"/deploy/icestente*.service "$app"/deploy/icestente*.timer /etc/systemd/system/
sudo install -D -m 0644 "$app/deploy/journal.conf" /etc/systemd/journald@icestente.conf.d/limits.conf
sudo systemctl try-restart systemd-journald@icestente.service
sudo systemd-analyze verify icestente.service icestente-maintenance.service icestente-maintenance.timer
sudo systemctl daemon-reload
sudo systemctl enable --now icestente.service icestente-maintenance.timer
