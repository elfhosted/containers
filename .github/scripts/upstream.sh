#!/usr/bin/env bash

APP="${1}"
CHANNEL="${2}"
export TOKEN="${TOKEN}"
export ZURG_GH_CREDS="${ZURG_GH_CREDS}"
export PLEX_TOKEN="${PLEX_TOKEN}"

if ! test -f "./apps/${APP}/ci/latest.sh"; then
    exit 0
fi

# A failed lookup must not become a release, even if it printed something.
if ! version="$(bash ./apps/"${APP}"/ci/latest.sh "${CHANNEL}")"; then
    echo "upstream.sh: ${APP}/${CHANNEL}: latest.sh failed" >&2
    exit 1
fi

# The version is chosen upstream (a release tag, a branch, an API answer), and
# the build pastes it into shell, workflow commands, build args and image tags
# while ZURG_GH_CREDS and a package-write token are in scope. Accept only what
# a Docker tag allows (plus "+", which the callers rewrite to "-"), so no
# upstream author can inject anything. An empty answer here reads to both
# callers as a failed lookup: fetch.sh skips the app, the build fails loudly.
# The rejected value is not echoed: it may itself be the payload.
if [[ -z "${version}" || "${version}" == "null" ]]; then
    exit 0
fi
# LC_ALL=C: bash ranges follow locale collation, which would let non-ASCII
# letters through.
LC_ALL=C
if ! [[ "${version}" =~ ^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$ ]]; then
    echo "upstream.sh: ${APP}/${CHANNEL}: upstream version is not a valid image tag (${#version} chars); refusing it" >&2
    exit 0
fi
printf "%s" "${version}"
