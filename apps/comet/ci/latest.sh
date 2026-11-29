#!/usr/bin/env bash
set -euo pipefail

channel="${1:-stable}"
repo="g0ldyy/comet"

headers=(-H "Accept: application/vnd.github+json")
token="${TOKEN:-${GITHUB_TOKEN:-}}"
if [[ -n "${token}" ]]; then
  headers+=(-H "Authorization: Bearer ${token}")
fi

case "$channel" in
  dev)
    url="https://api.github.com/repos/${repo}/commits?sha=main"
    version="$(curl -fsSL "${headers[@]}" "${url}" | jq -r '.[0].sha')"
    ;;
  *)
    url="https://api.github.com/repos/${repo}/releases/latest"
    version="$(curl -fsSL "${headers[@]}" "${url}" | jq -r '.tag_name')"
    ;;
esac

if [[ -z "${version}" || "${version}" == "null" ]]; then
  echo "ERROR: comet ${channel} resolved empty/null from ${url}" >&2
  exit 1
fi

printf '%s\n' "$version"
