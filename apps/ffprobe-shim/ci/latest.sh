#!/usr/bin/env bash
version=$(curl -L -sX GET "https://api.github.com/repos/elfhosted/ffprobe-shim/commits/main" --header "Authorization: Bearer ${ZURG_GH_CREDS}" | jq --raw-output '.sha')
printf "%s" "${version}"    



