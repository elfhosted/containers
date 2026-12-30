# World Monitor, built from upstream's source at the release tag.
# One image carries every part of upstream's Compose stack, so the chart runs
# each part as its own container from the same image:
#   - the dashboard: nginx + the Node API sidecar under supervisord (default CMD)
#   - the relay:      node /opt/worldmonitor/scripts/ais-relay.cjs
#   - the seeders:    /usr/local/bin/elf-seed-loop.sh
#   - the Redis REST proxy: node /opt/redis-rest/redis-rest-proxy.mjs
# Redis itself is the stock redis image.
#
# The builder steps mirror upstream's Dockerfile at the tag; bump them only
# when upstream does. Upstream ships the relay with a hand-kept COPY list of
# the scripts it needs; we ship the whole built tree instead, so that list
# can never drift out of step with ours.
#
# What we change, as build settings upstream documents (SELF_HOSTING.md,
# "Privacy switches"), not code:
#   - VITE_ANALYTICS_ENABLED=false: no Umami script from abacus.worldmonitor.app
#     in tenants' browsers.
#   - VITE_COUNTRY_OVERRIDES_URL: the country boundaries bundled in the image,
#     served from the tenant's own address.
# What we add or change (AGPL-3.0: upstream's repo at the tag plus this
# directory is the Corresponding Source):
#   - elf-entrypoint.sh: a throwaway session secret when none is passed (the
#     chart always passes a stored one; this lets a bare container boot).
#   - elf-seed-loop.sh: runs upstream's seeders in a slow and a fast lane.
#   - elf-redis-ready.sh: a PING through the Redis REST proxy, for readiness.
#   - elf-patch-frontend.mjs: the dashboard switcher (World, Tech, Finance...)
#     changes dashboard in place instead of linking to upstream's subdomains.
#   - elf-patch-sources.mjs: edits to upstream's API sidecar and relay
#     (logging without query strings, the relay calling the local API). See
#     the script.
#   - elf-patch-redis-rest.mjs + elf-redis-overlay.mjs: the Redis REST proxy
#     runs the seeders' scripts, takes a read-only token (the shared data
#     plane) and, in a thin tenant pod, answers reads the pod's Redis misses
#     from the shared plane, for the keys elf-published-keys.mjs lists from
#     upstream's own registries at build time. See the files.
#   - nginx: no query strings in the access log, SSO-sized header buffers,
#     relative redirects, /pro sent to worldmonitor.app.
#   - The runtime user is elfie (568), not appuser, and tini is PID 1.

FROM public.ecr.aws/docker/library/alpine:3.25 AS cloner
ARG VERSION

RUN apk add --no-cache git
RUN git clone --depth 1 --branch "v${VERSION}" https://github.com/koala73/worldmonitor.git /source

# ── Builder: as upstream's Dockerfile ────────────────────────────────────────
FROM public.ecr.aws/docker/library/node:24-alpine AS builder

WORKDIR /app
ENV npm_config_install_links=true

COPY --from=cloner /source/package.json /source/package-lock.json ./
COPY --from=cloner /source/vendor/ ./vendor/
COPY --from=cloner /source/scripts/vendor/deepmerge/ ./scripts/vendor/deepmerge/
RUN npm ci --ignore-scripts

COPY --from=cloner /source/scripts/install-nested-deps.mjs ./scripts/install-nested-deps.mjs
COPY --from=cloner /source/pro-test/package.json /source/pro-test/package-lock.json /source/pro-test/.npmrc ./pro-test/
RUN npm exec -c 'node scripts/install-nested-deps.mjs pro-test'

COPY --from=cloner /source/. .

RUN npm run build:crawlable-corpus && npm run build:sitemap
RUN node scripts/generate-inventory-facts.mjs
RUN node docker/build-handlers.mjs

# Dashboard switching stays on the tenant's address (see the script).
COPY apps/worldmonitor/elf-patch-frontend.mjs /tmp/elf-patch-frontend.mjs
RUN node /tmp/elf-patch-frontend.mjs

ARG VITE_ANALYTICS_ENABLED=false
ARG VITE_LIVE_MEDIA_PANELS_ENABLED=true
ARG VITE_COUNTRY_OVERRIDES_URL=/data/country-boundary-overrides.geojson
ARG VITE_PMTILES_URL
# The 7 GB CI runner gives node a ~1.7 GB heap by default, too small for
# the vite build. Build steps only; the runtime image is unaffected.
RUN NODE_OPTIONS=--max-old-space-size=4096 npm run build:pro
RUN NODE_OPTIONS=--max-old-space-size=4096 sh -c 'npx tsc && npx vite build'
RUN test -s dist/pro/index.html && test -s dist/pro/welcome.html && test -s dist/500.html

# The relay's and seeders' own dependencies, as upstream's Dockerfile.relay
# installs them.
# Optional dependencies stay: pdfjs-dist needs @napi-rs/canvas (and its
# prebuilt musl binding) for the seeders that parse PDF feeds. That binding
# needs an AVX2 CPU; without one only the PDF seeders fail.
RUN npm ci --prefix scripts --omit=dev --ignore-scripts

# ── The tree the relay and seeders run from ─────────────────────────────────
# The seeders import from src/, server/, api/, shared/ and data/ as well as
# scripts/, so the tree stays whole, minus what only building and testing
# need: dev dependencies, the /pro site's own build tree, tests, docs, the blog,
# git metadata, and the built frontend (nginx serves its own copy). That takes it from about 2.9 GB to a fraction of it.
FROM builder AS tree
RUN npm prune --omit=dev --ignore-scripts && \
    rm -rf .git pro-test tests e2e docs blog-site demos src-tauri/target dist

# ── Runtime dependencies of the unbundled API handlers ───────────────────────
FROM public.ecr.aws/docker/library/node:24-alpine AS runtime-deps
WORKDIR /app
COPY --from=cloner /source/docker/runtime-package.json ./package.json
COPY --from=cloner /source/docker/runtime-package-lock.json ./package-lock.json
RUN npm ci --omit=dev --omit=optional --ignore-scripts

# ── The Redis REST proxy, as upstream's docker/Dockerfile.redis-rest ─────────
FROM public.ecr.aws/docker/library/node:24-alpine AS redis-rest
WORKDIR /opt/redis-rest
RUN npm init -y >/dev/null && npm install --no-audit --no-fund redis@4
COPY --from=cloner /source/docker/redis-rest-proxy.mjs ./

# ── Runtime ──────────────────────────────────────────────────────────────────
FROM public.ecr.aws/docker/library/node:24-alpine

# curl: the relay's OREF polling shells out to it. coreutils: run-seeders.sh
# caps each seeder with timeout -k.
RUN apk add --no-cache nginx supervisor gettext curl coreutils tini && \
    addgroup -S elfie --gid 568 && adduser -S elfie -G elfie --uid 568 -h /tmp && \
    mkdir -p /app /var/log/supervisor && \
    chown -R elfie:elfie /app /var/log/supervisor /var/lib/nginx /var/log/nginx

WORKDIR /app
ENV LOCAL_API_RESOURCE_DIR=/app \
    HOME=/tmp

COPY --from=runtime-deps --chown=elfie:elfie /app/node_modules ./node_modules

COPY --from=cloner /source/docker/nginx.conf /etc/nginx/nginx.conf.template
COPY apps/worldmonitor/elf-auth-map.conf /etc/nginx/elf-auth-map.conf
# Two changes to upstream's nginx config, each checked so an upstream change
# fails the build instead of silently undoing it:
#   - the access log records method and path, never query strings (searches
#     and feed URLs are the tenant's);
#   - bigger header buffers, so a browser's SSO cookies fit (nginx's 8 KiB
#     default answers 400 to a large Cookie header).
RUN grep -q "\"\$request\"" /etc/nginx/nginx.conf.template && \
    sed -i 's/"\$request"/"$request_method $elf_log_uri $server_protocol"/' /etc/nginx/nginx.conf.template && \
    grep -q ' \$body_bytes_sent' /etc/nginx/nginx.conf.template && \
    sed -i "s/ \$body_bytes_sent'/ \$body_bytes_sent \$request_time \$elf_auth'/" /etc/nginx/nginx.conf.template && \
    grep -q '\$request_time \$elf_auth' /etc/nginx/nginx.conf.template && \
    ! grep -q '\$request"' /etc/nginx/nginx.conf.template && \
    grep -q '^http {' /etc/nginx/nginx.conf.template && \
    sed -i 's|^http {|http {\n  large_client_header_buffers 4 32k;\n  include /etc/nginx/elf-auth-map.conf;|' /etc/nginx/nginx.conf.template && \
    grep -q 'large_client_header_buffers 4 32k;' /etc/nginx/nginx.conf.template && \
    grep -q '^error_log /dev/stderr warn;' /etc/nginx/nginx.conf.template && \
    sed -i 's|^error_log /dev/stderr warn;|error_log /dev/stderr crit;|' /etc/nginx/nginx.conf.template && \
    grep -q '^error_log /dev/stderr crit;' /etc/nginx/nginx.conf.template
# Two more, for running behind Traefik:
#   - relative redirects, so nginx's own (/pro -> /pro/) never names its
#     internal port and scheme (http://host:8080/...);
#   - /pro is upstream's plan page, whose checkout needs worldmonitor.app's
#     accounts. Upgrade links go to the real one, where a subscriber gets the
#     desktop key that unlocks Pro here (SELF_HOSTING.md). rewrite keeps the
#     query string without naming it (goss refuses $args and friends).
RUN test "$(grep -c '^    listen 8080;$' /etc/nginx/nginx.conf.template)" = 1 && \
    ! grep -q 'absolute_redirect' /etc/nginx/nginx.conf.template && \
    sed -i 's|^    listen 8080;$|    listen 8080;\n    absolute_redirect off;\n    location = /pro { rewrite ^ https://worldmonitor.app$uri redirect; }\n    location ^~ /pro/ { rewrite ^ https://worldmonitor.app$uri redirect; }|' /etc/nginx/nginx.conf.template && \
    grep -q '^    absolute_redirect off;$' /etc/nginx/nginx.conf.template && \
    test "$(grep -c 'rewrite ^ https://worldmonitor.app$uri redirect;' /etc/nginx/nginx.conf.template)" = 2
COPY --from=cloner /source/docker/supervisord.conf /etc/supervisor/conf.d/worldmonitor.conf
COPY --from=cloner --chown=elfie:elfie --chmod=755 /source/docker/entrypoint.sh /app/entrypoint.sh
COPY --from=cloner --chown=elfie:elfie /source/docker/render-nginx-realip.mjs /app/render-nginx-realip.mjs
COPY --from=cloner --chown=elfie:elfie /source/docker/validate-session-secret.mjs /app/validate-session-secret.mjs

COPY --from=builder --chown=elfie:elfie /app/src-tauri/sidecar/local-api-server.mjs ./local-api-server.mjs
COPY --from=builder --chown=elfie:elfie /app/src-tauri/sidecar/package.json ./package.json
COPY --from=builder --chown=elfie:elfie /app/shared/llm-health-providers.js ./shared/llm-health-providers.js
COPY --from=builder --chown=elfie:elfie /app/shared/desktop-key-access.js ./shared/desktop-key-access.js
COPY --from=builder --chown=elfie:elfie /app/shared/selfhost-relay-paths.js ./shared/selfhost-relay-paths.js
COPY --from=builder --chown=elfie:elfie /app/shared/ema-issuer.js ./shared/ema-issuer.js
COPY --from=builder --chown=elfie:elfie /app/data ./data
COPY --from=builder --chown=elfie:elfie /app/api ./api
COPY --from=builder /app/dist /usr/share/nginx/html

# The built tree, for the relay and the seeders.
COPY --from=tree /app /opt/worldmonitor
COPY --from=redis-rest /opt/redis-rest /opt/redis-rest

COPY --chmod=755 apps/worldmonitor/elf-entrypoint.sh /usr/local/bin/elf-entrypoint.sh
COPY --chmod=755 apps/worldmonitor/elf-seed-loop.sh /usr/local/bin/elf-seed-loop.sh
COPY --chmod=755 apps/worldmonitor/elf-redis-ready.sh /usr/local/bin/elf-redis-ready.sh

# Edits to upstream's API sidecar, relay and REST proxy (see the script).
COPY apps/worldmonitor/elf-patch-sources.mjs /tmp/elf-patch-sources.mjs
RUN node /tmp/elf-patch-sources.mjs && rm /tmp/elf-patch-sources.mjs
# The REST proxy's read-only token and tenant overlay (see both files).
COPY apps/worldmonitor/elf-redis-overlay.mjs /opt/redis-rest/elf-redis-overlay.mjs
COPY apps/worldmonitor/elf-patch-redis-rest.mjs /tmp/elf-patch-redis-rest.mjs
RUN node /tmp/elf-patch-redis-rest.mjs && rm /tmp/elf-patch-redis-rest.mjs
# The keys upstream's registries publish: all a tenant pod reads from the plane.
COPY apps/worldmonitor/elf-published-keys.mjs /tmp/elf-published-keys.mjs
RUN env -i PATH="$PATH" IRAN_EVENTS_ENABLED=true ORBITAL_WATCH_ENABLED=true node /tmp/elf-published-keys.mjs /app /opt/redis-rest/elf-published-keys.json && \
    rm /tmp/elf-published-keys.mjs

USER 568

EXPOSE 8080

# -g: a stop signal reaches the whole process group, so a seeder in progress
# gets its SIGTERM and releases its Redis lock before the pod goes. The chart
# passes each container's program as args, keeping this entrypoint.
ENTRYPOINT ["/sbin/tini", "-g", "--"]
CMD ["/usr/local/bin/elf-entrypoint.sh"]
