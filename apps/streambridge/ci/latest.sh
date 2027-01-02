#!/usr/bin/env bash
# Upstream publishes no tags or releases, so we pin the commit our patches
# are built and tested against. Renovate opens a PR when upstream main moves
# (see .github/renovate.json5); it never auto-merges, because our patches
# may need porting first.
# renovate: datasource=git-refs depName=https://github.com/h4harsimran/streambridge branch=main
version="98fc662a17df900a141ba52318f47e602bd1533d"
printf "%s" "${version}"
