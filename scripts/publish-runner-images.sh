#!/usr/bin/env bash
# Build and publish the three dmn runner base images to GHCR.
#
# Usage:
#   scripts/publish-runner-images.sh <version>
#
# Example:
#   scripts/publish-runner-images.sh v0.1
#
# Requires:
#   - docker (with `buildx` enabled) on PATH
#   - logged in to ghcr.io as athul777 (see notes below)
#
# Auth: GHCR accepts a Personal Access Token with `write:packages` scope
# as the docker login password. Generate at
# https://github.com/settings/tokens, then:
#
#   echo "$GHCR_TOKEN" | docker login ghcr.io -u athul777 --password-stdin
#
# Images published (each with the given version tag AND :latest):
#   ghcr.io/athul777/dmn-runner-common:<version>
#   ghcr.io/athul777/dmn-runner-base-claude:<version>
#   ghcr.io/athul777/dmn-runner-base-codex:<version>
#
# Targets linux/amd64 and linux/arm64 via buildx. Run from the dmn repo
# root so the per-image build contexts resolve.

set -euo pipefail

VERSION="${1:-}"
if [ -z "$VERSION" ]; then
    echo "usage: $0 <version>" >&2
    echo "  e.g. $0 v0.1" >&2
    exit 2
fi

REGISTRY="ghcr.io/athul777"
PLATFORMS="linux/amd64,linux/arm64"

# Ensure we're at the repo root (the three build contexts must exist).
for dir in dmn-runner-common dmn-runner-base-claude dmn-runner-base-codex; do
    if [ ! -f "$dir/Dockerfile" ]; then
        echo "error: $dir/Dockerfile not found — run from the dmn repo root" >&2
        exit 1
    fi
done

# Reuse or create a dedicated buildx builder so the publish flow is
# idempotent across runs (and survives a fresh-clone host).
BUILDER="dmn-publish"
if ! docker buildx inspect "$BUILDER" >/dev/null 2>&1; then
    docker buildx create --name "$BUILDER" --use >/dev/null
else
    docker buildx use "$BUILDER" >/dev/null
fi
docker buildx inspect --bootstrap >/dev/null

label_args=(
    --label "org.opencontainers.image.source=https://github.com/athul777/dmn"
    --label "org.opencontainers.image.version=$VERSION"
    --label "org.opencontainers.image.licenses=MIT"
)

echo "==> Publishing $REGISTRY/dmn-runner-common:$VERSION (+ :latest)"
docker buildx build \
    --platform "$PLATFORMS" \
    --tag "$REGISTRY/dmn-runner-common:$VERSION" \
    --tag "$REGISTRY/dmn-runner-common:latest" \
    "${label_args[@]}" \
    --push \
    dmn-runner-common/

# Per-executor base images have `FROM dmn-runner-common`. Pin that FROM
# at build time to the freshly-published GHCR image via buildx's
# --build-context override so each platform pulls the matching arch.
COMMON_REF="$REGISTRY/dmn-runner-common:$VERSION"

for executor in claude codex; do
    image="$REGISTRY/dmn-runner-base-$executor"
    echo "==> Publishing $image:$VERSION (+ :latest)"
    docker buildx build \
        --platform "$PLATFORMS" \
        --build-context "dmn-runner-common=docker-image://$COMMON_REF" \
        --tag "$image:$VERSION" \
        --tag "$image:latest" \
        "${label_args[@]}" \
        --push \
        "dmn-runner-base-$executor/"
done

echo
echo "Published:"
echo "  $REGISTRY/dmn-runner-common:$VERSION"
echo "  $REGISTRY/dmn-runner-base-claude:$VERSION"
echo "  $REGISTRY/dmn-runner-base-codex:$VERSION"
echo "(and :latest for each)"
