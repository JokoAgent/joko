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

# Own the only notification service in this private session. Keep the popup
# visible until the original application's default action can be exercised.
printf '[urgency_normal]\ntimeout = 90\n' >"$XDG_RUNTIME_DIR/dunstrc"
dunst -conf "$XDG_RUNTIME_DIR/dunstrc" &
notifications=$!
trap 'kill "$notifications" 2>/dev/null || true; wait "$notifications" 2>/dev/null || true' EXIT
for ((attempt = 0; attempt < 100; attempt += 1)); do
  kill -0 "$notifications"
  if dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus \
      org.freedesktop.DBus.NameHasOwner string:org.freedesktop.Notifications | grep -q 'boolean true'; then
    break
  fi
  sleep 0.1
done
[[ "$(dunstctl count displayed)" == 0 ]]
kill -0 "$notifications"
export JOKO_TEST_NOTIFICATION_DAEMON="$notifications"
echo 'JOKO_LINUX_GUI_NOTIFICATIONS_READY'
"$@"
