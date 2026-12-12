#!/usr/bin/env bash
# main: newest 2.x release. v3: newest 3.x release, else newest 3.x beta/rc;
# empty until apps/storyteller/v3/Dockerfile exists.
channel="${1:-main}"
case "${channel}" in
    main) major=2 ;;
    v3)
        major=3
        [[ -f apps/storyteller/v3/Dockerfile ]] || exit 0
        ;;
    *) exit 0 ;;
esac

tags="$(
  curl -fsSL "https://gitlab.com/api/v4/projects/storyteller-platform%2Fstoryteller/repository/tags?search=%5Eweb-v${major}.&per_page=100" \
  | jq -r '.[].name' \
  | sed -E 's/^web-v//'
)"

version="$(grep -E "^${major}\.[0-9]+\.[0-9]+$" <<< "${tags}" | sort -V | tail -n 1)"
if [[ -z "${version}" && "${major}" == 3 ]]; then
    version="$(grep -E "^${major}\.[0-9]+\.[0-9]+-(beta|rc)\.[0-9]+$" <<< "${tags}" | sort -V | tail -n 1)"
fi
printf "%s" "${version}"
