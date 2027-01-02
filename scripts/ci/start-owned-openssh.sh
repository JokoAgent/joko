# Source in a single CI step. The listener and its keys belong to that step.
set -euo pipefail
if [ "$RUNNER_OS" = Linux ] && [ ! -x /usr/sbin/sshd ]; then
  apt_sources=(-o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=-)
  sudo apt-get "${apt_sources[@]}" update --error-on=any
  sudo apt-get "${apt_sources[@]}" install --no-install-recommends --yes openssh-server
fi
test -x /usr/sbin/sshd
root="$(mktemp -d "$HOME/.joko-openssh-workspace.XXXXXX")"
export JOKO_E2E_SSH_DIRECTORY="$root"
JOKO_E2E_SSH_PORT="$(node -e 'const server = require("node:net").createServer().listen(0, "127.0.0.1", () => { process.stdout.write(String(server.address().port)); server.close(); });')"
export JOKO_E2E_SSH_PORT
cleanup_owned_openssh() {
  if [ -s "$root/sshd.pid" ]; then sudo kill -- "$(cat "$root/sshd.pid")"; fi
  rm -f -- "$root/client" "$root/host" "$root/managed"
}
trap cleanup_owned_openssh EXIT
mkdir -m 700 "$root/workspace"
ssh-keygen -q -t ed25519 -N '' -f "$root/host"
ssh-keygen -q -t ed25519 -N '' -f "$root/client"
if [ "$RUNNER_OS" = Linux ]; then sudo install -d -m 0755 /run/sshd; fi
cat > "$root/sshd_config" <<EOF
ListenAddress 127.0.0.1
Port $JOKO_E2E_SSH_PORT
PidFile "$root/sshd.pid"
HostKey "$root/host"
AllowUsers $(id -un)
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
UsePAM yes
DisableForwarding yes
Subsystem sftp internal-sftp
EOF
case "$1" in
  workspace)
    cat >> "$root/sshd_config" <<EOF
AuthorizedKeysFile "$root/client.pub"
StrictModes no
ForceCommand internal-sftp
EOF
    ;;
  revocation)
    ssh-keygen -q -t ed25519 -N '' -f "$root/managed"
    cat >> "$root/sshd_config" <<EOF
AuthorizedKeysFile "$root/owner/.ssh/authorized_keys" "$root/client.pub"
StrictModes yes
EOF
    case "$RUNNER_OS" in
      Linux)
        # The SFTP child receives the same SSH_USER_AUTH record as an interactive login.
        test -x /usr/lib/openssh/sftp-server
        cat >> "$root/sshd_config" <<EOF
ExposeAuthInfo yes
ForceCommand /usr/lib/openssh/sftp-server
EOF
        ;;
      macOS) echo 'ForceCommand internal-sftp' >> "$root/sshd_config" ;;
      *) exit 2 ;;
    esac
    ;;
  *) exit 2 ;;
esac
sudo /usr/sbin/sshd -t -f "$root/sshd_config"
sudo /usr/sbin/sshd -f "$root/sshd_config"
