#!/usr/bin/env bash
# Upstream publishes no tags or releases: track the head of main.
version=$(curl -L -sX GET "https://api.github.com/repos/h4harsimran/streambridge/commits/main" --header "Authorization: Bearer ${TOKEN}" | jq --raw-output '.sha')
printf "%s" "${version}"
