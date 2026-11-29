#!/usr/bin/env bash
set -euo pipefail

# main tracks upstream's latest release (drafts and prereleases excluded).
repo="cedya77/aiometadata"
url="https://api.github.com/repos/${repo}/releases/latest"

headers=(-H "Accept: application/vnd.github+json")
token="${TOKEN:-${GITHUB_TOKEN:-}}"
if [[ -n "${token}" ]]; then
  headers+=(-H "Authorization: Bearer ${token}")
fi

version="$(curl -fsSL "${headers[@]}" "${url}" | jq -r '.tag_name')"

if [[ -z "${version}" || "${version}" == "null" ]]; then
  echo "ERROR: aiometadata resolved empty/null from ${url}" >&2
  exit 1
fi

printf '%s' "${version}"
