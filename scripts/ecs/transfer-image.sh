#!/usr/bin/env bash
set -euo pipefail
IMAGE="${1:?image required}"
SHA="${2:?commit required}"
ARTIFACT_DIR="${3:-/tmp/interview-image}"
SSH_OPTS=(-o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)
ssh_ecs() { ssh "${SSH_OPTS[@]}" ecs "$@"; }
[[ "$SHA" =~ ^[a-f0-9]{40}$ ]] || exit 1
# Reuse a host runtime only when its complete Dockerfile matches this release.
BASE_SHA=$(ssh_ecs 'cd /opt/interview; image=$(sed -n "s/^APP_IMAGE=//p" deploy.env); docker inspect --format "{{index .Config.Labels \"org.opencontainers.image.revision\"}}" "$image"')
if [[ "$BASE_SHA" =~ ^[a-f0-9]{40}$ ]] &&
   git fetch --quiet --depth=1 origin "$BASE_SHA" &&
   cmp -s <(git show "$BASE_SHA:backend/Dockerfile") backend/Dockerfile; then
  echo "[load] unchanged runtime; transferring exact published application binary"
  RELEASE="/opt/interview/releases/$SHA"
  HASH=$(sha256sum "$ARTIFACT_DIR/interview-server.gz" | cut -d' ' -f1)
   ssh_ecs "mkdir -p '$RELEASE'"
   timeout 300s dd if="$ARTIFACT_DIR/interview-server.gz" bs=256K status=progress | ssh "${SSH_OPTS[@]}" ecs "cat > '$RELEASE/interview-server.gz.part'"
   ssh_ecs "bash -s -- '$IMAGE' '$SHA' '$HASH'" <<'REMOTE'
set -euo pipefail
image="$1"; sha="$2"; expected="$3"
cd "/opt/interview/releases/$sha"
echo "$expected  interview-server.gz.part" | sha256sum -c -
gzip -t interview-server.gz.part
gzip -dc interview-server.gz.part > interview-server
chmod 755 interview-server
base=$(sed -n 's/^APP_IMAGE=//p' /opt/interview/deploy.env)
printf 'ARG BASE_IMAGE\nFROM $BASE_IMAGE\nCOPY interview-server /usr/local/bin/interview-server\n' > Dockerfile
docker build --network=none --pull=false --build-arg "BASE_IMAGE=$base" --label "org.opencontainers.image.revision=$sha" --tag "$image" .
REMOTE
else
  echo "[load] runtime changed; transferring the complete published image"
  timeout 600s dd if="$ARTIFACT_DIR/interview-image.tar.gz" bs=256K status=progress | ssh "${SSH_OPTS[@]}" ecs 'gunzip -c | docker load'
fi
