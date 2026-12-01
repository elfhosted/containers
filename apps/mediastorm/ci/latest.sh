#!/usr/bin/env bash
set -euo pipefail

channel="${1:-main}"
repo="godver3/mediastorm"
headers=(-H "Accept: application/vnd.github+json")
if [[ -n "${TOKEN:-${GITHUB_TOKEN:-}}" ]]; then
  headers+=(-H "Authorization: Bearer ${TOKEN:-${GITHUB_TOKEN:-}}")
fi

if [[ "${channel}" == "dev" ]]; then
  url="https://api.github.com/repos/${repo}/commits?per_page=1"
  version=$(curl -fsSL "${headers[@]}" "$url" | jq --raw-output '.[0].sha')
else
  url="https://api.github.com/repos/${repo}/releases/latest"
  release=$(curl -fsSL "${headers[@]}" "$url")
  version=$(jq --raw-output '.tag_name' <<<"${release}")
  # Upstream's tags used to end in a date (v1.5.0-20261115) and now end in a
  # commit hash (v1.5.0-9ffffccf), which no version scheme can order. Put the
  # release date in front of the hash so image tags keep sorting by date:
  # v1.5.0-20261128+9ffffccf, published as v1.5.0-20261128-9ffffccf. The
  # Dockerfile turns this back into upstream's tag before cloning.
  if [[ "${version}" =~ ^(v?[0-9]+\.[0-9]+\.[0-9]+)-([0-9a-f]*[a-f][0-9a-f]*)$ ]]; then
    published=$(jq --raw-output '.published_at // .created_at // empty' <<<"${release}")
    day=$(date -u -d "${published}" +%Y%m%d)
    version="${BASH_REMATCH[1]}-${day}+${BASH_REMATCH[2]}"
  fi
fi

if [[ -z "${version}" || "${version}" == "null" ]]; then
  echo "ERROR: mediastorm ${channel} resolved empty/null from ${url}" >&2
  exit 1
fi

printf "%s" "${version}"
