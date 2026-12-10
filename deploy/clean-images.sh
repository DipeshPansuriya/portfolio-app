#!/bin/sh
# Removes older local tags of this app, and nothing else. A small reviewed script on purpose:
# pipeline stage 11 runs it on the deploy agent (the production Docker socket), so that agent
# never runs scripts/ci.sh. scripts/ci.sh gate 8 runs this same file on the build agent.
# Only names under IMAGE_REPO with a tag the pipeline writes (<version>-<sha>), only ones tagged
# before the current image, never one a container uses or KEEP_IMAGES names, and the newest
# IMAGE_KEEP_OLDER of the rest stay for a rollback. No prune, no --force. Nothing happens for
# another image name.
#   APP_IMAGE=<name:tag>   the current image (required)
#   IMAGE_REPO=<name>      default: IMAGE_REPO= line of scripts/ci.sh, read as text, never run
#   KEEP_IMAGES="a b"      images to keep (the deployed and previous ones)
#   IMAGE_KEEP_OLDER=n     older tags kept for a rollback besides those, default 1
#   CI_KEEP_REQUIRED=1     remove nothing while KEEP_IMAGES is empty (the Jenkinsfile sets it)
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
fail() { echo "[ci] $*" >&2; exit 1; }

: "${APP_IMAGE:?APP_IMAGE is required}"
if [ -z "${IMAGE_REPO:-}" ]; then
  IMAGE_REPO="$(sed -n 's/^IMAGE_REPO=//p' "$here/../scripts/ci.sh")"
fi
case "$IMAGE_REPO" in '' | *[!a-z0-9./_-]*) fail 'IMAGE_REPO is missing or has an unexpected character' ;; esac

kept_digest() { # <image>: one of its registry digests is in $digests
  [ -n "$digests" ] || return 1
  own="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$1" 2>/dev/null)" || return 1
  for digest in $digests; do
    case "$own" in *"@$digest"*) return 0 ;; esac
  done
  return 1
}

# Removes older local tags of this app, and nothing else: only names under IMAGE_REPO with
# a tag this script writes (<version>-<sha>), only ones tagged before the current image, never
# one a container uses or KEEP_IMAGES names, and the newest IMAGE_KEEP_OLDER of the rest
# stay for a rollback. No prune, no --force. Nothing happens for another image name.
clean_images() {
  case "$APP_IMAGE" in "$IMAGE_REPO":*) ;; *) return 0 ;; esac
  spare="${IMAGE_KEEP_OLDER:-1}"
  case "$spare" in '' | *[!0-9]*) fail "IMAGE_KEEP_OLDER is a number: $spare" ;; esac
  # CI_KEEP_REQUIRED=1 (the pipeline): without a list nobody knows what a server needs.
  if [ "${CI_KEEP_REQUIRED:-0}" = 1 ] && [ -z "${KEEP_IMAGES:-}" ]; then
    echo '[ci] KEEP_IMAGES is empty and required: no image is removed'
    return 0
  fi
  # An entry may carry a digest: name:tag@sha256:... keeps the tag, name@sha256:... the
  # image with that digest.
  keep=' '
  digests=
  for entry in ${KEEP_IMAGES:-}; do
    keep="$keep$entry ${entry%@*} "
    case "$entry" in *@*) digests="$digests ${entry#*@}" ;; esac
  done
  used="$(docker ps -a --format '{{.Image}}')"
  names="$(docker image ls --format '{{.Repository}}:{{.Tag}}' "$IMAGE_REPO")"
  # Ordered by when the name was given: a cached rebuild keeps the old creation time.
  dated="$(for ref in $names; do
    at="$(docker image inspect -f '{{.Metadata.LastTagTime}}' "$ref" 2>/dev/null)" || continue
    echo "$at|$ref"
  done)"
  older=0
  # Newest first.
  for ref in $(printf '%s\n' "$dated" | sort -r | cut -d '|' -f 2); do
    if [ "$ref" = "$APP_IMAGE" ]; then
      older=1
      continue
    fi
    [ "$older" = 1 ] || continue
    tag="${ref#"$IMAGE_REPO":}"
    [ "$tag" != "$ref" ] || continue
    printf '%s\n' "$tag" | grep -qxE '[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{8,40}(-dirty)?' || continue
    case "$keep" in
      *" $ref "*)
        echo "[ci] kept (KEEP_IMAGES): $ref"
        continue
        ;;
    esac
    if kept_digest "$ref"; then
      echo "[ci] kept (KEEP_IMAGES, digest): $ref"
      continue
    fi
    if printf '%s\n' "$used" | grep -qxF -- "$ref"; then
      echo "[ci] kept (a container uses it): $ref"
    elif [ "$spare" -gt 0 ]; then
      spare=$((spare - 1))
      echo "[ci] kept for a rollback: $ref"
    elif docker image rm "$ref" >/dev/null; then
      echo "[ci] removed older local tag $ref"
    else
      echo "[ci] could not remove $ref" >&2
    fi
  done
}

clean_images
