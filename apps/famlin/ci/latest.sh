#!/usr/bin/env bash
set -euo pipefail

# Follow the published image, not GitHub releases: a mobile-only release
# (v0.14.1) gets no server image.
repo="timvanonckelen/famlin"
token=$(curl -fsSL "https://ghcr.io/token?scope=repository:${repo}:pull" | jq --raw-output '.token')
version=$(curl -fsSL -H "Authorization: Bearer ${token}" "https://ghcr.io/v2/${repo}/tags/list?n=1000" \
  | jq --raw-output '.tags[]' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n1)
if [[ -z "${version}" ]]; then
  echo "ERROR: famlin latest version resolved empty from ghcr.io/${repo}" >&2
  exit 1
fi
printf "%s" "${version}"
