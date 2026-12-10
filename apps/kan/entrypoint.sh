#!/bin/sh
set -e

# Since 0.9.0 Kan is two processes: the Next.js web app and the API, which the
# web app proxies /api/* to. This image carries both.
#
#   /entrypoint.sh        web app. Also starts the API inside this container
#                         unless KAN_API_URL points at one running elsewhere.
#   /entrypoint.sh api    API only, on API_PORT (default 4000), for running it
#                         as its own container next to the web app.
mode="${1:-web}"

# Without it the API starts but every auth and API request returns 500.
require_auth_secret() {
  if [ -z "${BETTER_AUTH_SECRET}" ]; then
    echo "BETTER_AUTH_SECRET is not set; refusing to start" >&2
    exit 1
  fi
}

# Apply database migrations (same drizzle journal/table as upstream's kan-migrate
# image), unless disabled because they are run elsewhere. They run in whichever
# container runs the API, so exactly one container applies them.
migrate() {
  if [ "${KAN_SKIP_MIGRATIONS:-false}" = "true" ]; then
    return
  fi
  if [ -z "${POSTGRES_URL}" ]; then
    echo "POSTGRES_URL is not set; refusing to start (the PGlite fallback is not supported in this image)" >&2
    exit 1
  fi
  node /db/migrate.mjs
}

case "${mode}" in
  api)
    require_auth_secret
    migrate
    export RUN_MIGRATIONS=false
    exec node /app/api/main.mjs
    ;;
  web)
    mkdir -p /tmp/next-cache
    if [ -z "${KAN_API_URL}" ]; then
      require_auth_secret
      migrate
    fi
    exec node /app/bootstrap.mjs
    ;;
  *)
    echo "Unknown mode '${mode}' (expected 'web' or 'api')" >&2
    exit 64
    ;;
esac
