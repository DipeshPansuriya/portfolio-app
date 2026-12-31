#!/bin/sh
# Pushes the database image the build job checked (deploy/postgres) under a pg- tag of the app's
# package, and prints the digest (.github/workflows/publish-image.yml, job "push"). Runs no build
# code and changes no server: deploy/compose.yaml gets the digest in a later pull request.
#   sh scripts/publish-postgres.sh <archive written by `docker save`>
#   PG_IMAGE_ID  the ID of the image the build job checked
#   GHCR_USER, GHCR_TOKEN, GITHUB_SHA
set -eu
umask 077
die() { echo "[publish-pg] $*" >&2; exit 1; }

[ $# -eq 1 ] && [ -f "$1" ] || die 'usage: publish-postgres.sh <archive>'
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(sed -n 's/^IMAGE_REPO=//p' "$here/ci.sh")"
case "$repo" in ghcr.io/*) ;; *) die 'scripts/ci.sh must name a ghcr.io IMAGE_REPO' ;; esac
local_image="$(sed -n 's/^PG_LOCAL=//p' "$here/ci.sh")"
[ -n "${PG_IMAGE_ID:-}" ] && [ -n "${GHCR_USER:-}" ] && [ -n "${GHCR_TOKEN:-}" ] && [ -n "${GITHUB_SHA:-}" ] ||
  die 'PG_IMAGE_ID, GHCR_USER, GHCR_TOKEN and GITHUB_SHA are needed'

docker load -i "$1" >/dev/null || die 'docker load failed'
have="$(docker image inspect -f '{{.Id}}' "$local_image")" || die "the archive holds no image $local_image"
[ "$have" = "$PG_IMAGE_ID" ] || die "$local_image is $have, the build job checked $PG_IMAGE_ID"
platform="$(docker image inspect -f '{{.Os}}/{{.Architecture}}' "$local_image")"
[ "$platform" = linux/amd64 ] || die "the image is built for $platform, the server is linux/amd64"

image="$repo:pg-17.12-$(printf '%.8s' "$GITHUB_SHA")"
trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT
printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin >/dev/null || die 'sign-in failed'
docker tag "$local_image" "$image"
docker push "$image" || die "the push of $image failed"
digest="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$image" | grep -F "$repo@" | head -n 1)"
[ -n "$digest" ] || die 'pushed, but no digest recorded'
echo "Database image: $image@${digest#*@}" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
