#!/usr/bin/env bash
set -euo pipefail

# The image builds FROM ghcr.io/coder/code-server:<version>, so follow the
# newest upstream release whose image has actually been published. Upstream
# sometimes publishes a GitHub release whose Docker job never runs (v4.149.0:
# the publish workflow's verify job failed and the docker job was skipped),
# and building that version fails with "not found" on the base image.
repo="coder/code-server"
token=$(curl -fsSL "https://ghcr.io/token?scope=repository:${repo}:pull" | jq --raw-output '.token')
tags=$(curl -fsSL "https://api.github.com/repos/${repo}/releases?per_page=10" --header "Authorization: Bearer ${TOKEN}" \
  | jq --raw-output '.[] | select(.draft == false and .prerelease == false) | .tag_name')

for tag in ${tags}; do
  version="${tag#v}"
  status=$(curl -sSL -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer ${token}" \
    -H "Accept: application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json" \
    "https://ghcr.io/v2/${repo}/manifests/${version}")
  case "${status}" in
    200) printf "%s" "${version}"; exit 0 ;;
    # Only a confirmed missing image moves on to an older release; any other
    # answer (rate limit, 5xx) fails, so a registry hiccup never rolls back.
    404) continue ;;
    *) echo "ERROR: ghcr.io answered ${status} for ${repo}:${version}" >&2; exit 1 ;;
  esac
done

echo "ERROR: no recent ${repo} release has a published image on ghcr.io" >&2
exit 1
