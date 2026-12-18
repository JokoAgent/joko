#!/usr/bin/env bash
set -euo pipefail

# The external Desktop requires an encrypted OS credential store. This D-Bus
# session and its unlocked login collection belong only to this Actions job.
if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_OS:-}" != Linux || -z "${RUNNER_TEMP:-}" ||
  -z "${DBUS_SESSION_BUS_ADDRESS:-}" || -z "${JOKO_PACKAGED_DESKTOP_EXECUTABLE:-}" || $# -eq 0 ]]; then
  exit 2
fi
umask 077
export XDG_CURRENT_DESKTOP=GNOME
export XDG_RUNTIME_DIR XDG_DATA_HOME
XDG_RUNTIME_DIR="$(mktemp -d "$RUNNER_TEMP/keyring-runtime-XXXXXX")"
XDG_DATA_HOME="$(mktemp -d "$RUNNER_TEMP/keyring-data-XXXXXX")"
unset GNOME_KEYRING_CONTROL
openssl rand -hex 32 | tr -d '\n' | gnome-keyring-daemon --unlock --components=secrets >/dev/null
gnome-keyring-daemon --start --components=secrets >/dev/null
printf 'available' | timeout 15 secret-tool store --label='Desktop test readiness' application joko-ci
[[ "$(timeout 15 secret-tool lookup application joko-ci)" == available ]]
timeout 15 secret-tool clear application joko-ci
echo 'JOKO_LINUX_GUI_KEYRING_READY'
exec "$@"
