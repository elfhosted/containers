#!/bin/sh
# Upstream's entrypoint exits unless WM_SESSION_SECRET holds 32+ characters.
# The chart passes a stored secret; without one (a bare container, CI's goss
# test) use a random one for this boot only. It signs anonymous browser
# sessions, so a new one just means browsers mint a fresh session.
if [ -z "${WM_SESSION_SECRET:-}" ]; then
  WM_SESSION_SECRET="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  export WM_SESSION_SECRET
fi
# nginx accepts each header line up to 32 KiB (SSO cookies are large) and
# passes them on to the API server, whose Node limit covers all headers
# together: 64 KiB leaves room for a full cookie plus the rest. Supervisord
# passes this environment to the API process.
NODE_OPTIONS="--max-http-header-size=65536${NODE_OPTIONS:+ $NODE_OPTIONS}"
export NODE_OPTIONS
exec /app/entrypoint.sh "$@"
