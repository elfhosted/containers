#!/usr/bin/env bash
set -euo pipefail

# Stay on tududi 1.x. 2.0 runs on PostgreSQL only and has no in-place upgrade
# from 1.x's SQLite file (upstream docs/30-moving-to-postgres.md), so main
# tracks the newest stable v1.* release until a move to 2.x is planned.
repo="chrisvel/tududi"
url="https://api.github.com/repos/${repo}/releases?per_page=100"

headers=(-H "Accept: application/vnd.github+json")
token="${TOKEN:-${GITHUB_TOKEN:-}}"
if [[ -n "${token}" ]]; then
  headers+=(-H "Authorization: Bearer ${token}")
fi

tag="$(curl -fsSL "${headers[@]}" "${url}" \
  | jq -r '[.[] | select(.draft == false and .prerelease == false and (.tag_name | test("^v?1\\.[0-9]+\\.[0-9]+$")))]
           | sort_by(.tag_name | ltrimstr("v") | split(".") | map(tonumber)) | last | .tag_name // empty')"

if [[ -z "${tag}" ]]; then
  echo "ERROR: tududi resolved no v1.x release from ${url}" >&2
  exit 1
fi

printf '%s' "${tag#v}"
