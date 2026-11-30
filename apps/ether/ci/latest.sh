#!/usr/bin/env bash
channel="${1:-main}"
if [ "${channel}" = "preview" ]; then
    # The developer's hosted-mode preview build (braedonsaunders/ether#1013),
    # unpatched, for ElfHosted's dev tenant only. Version is the branch's
    # release number plus the head commit, so each new push builds once.
    pr=$(curl -sX GET "https://api.github.com/repos/braedonsaunders/ether/pulls/1013" --header "Authorization: Bearer ${TOKEN}")
    ref=$(jq --raw-output '.head.ref // empty' <<<"${pr}")
    sha=$(jq --raw-output '.head.sha // empty' <<<"${pr}")
    [ -n "${ref}" ] && [ -n "${sha}" ] || exit 0
    printf "%s-preview.%s" "${ref##*/v}" "${sha:0:7}"
    exit 0
fi
version=$(curl -sX GET "https://api.github.com/repos/braedonsaunders/ether/releases/latest" --header "Authorization: Bearer ${TOKEN}" | jq --raw-output '.tag_name')
version="${version#*v}"
printf "%s" "${version}"
