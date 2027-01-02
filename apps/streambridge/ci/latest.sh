#!/usr/bin/env bash
# Upstream publishes no tags or releases, so we pin the commit our patches
# are built and tested against. Renovate opens a PR when upstream main moves
# (see .github/renovate.json5); it never auto-merges, because our patches
# may need porting first.
# renovate: datasource=git-refs depName=https://github.com/h4harsimran/streambridge branch=main
version="4e3c2b2428d742f0a0da44e32ac95139469afeb1"
printf "%s" "${version}"
