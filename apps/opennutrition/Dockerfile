# openNutrition (https://github.com/DuarteSantos8/openNutrition) built from the
# release tag with the patches in patches/, the Next.js standalone server.
#
# Public rather than in containers-private, as apps/opengym is and for the same
# reason: openNutrition is AGPL-3.0-or-later, so its network users are owed the
# source of what actually runs. The build inputs living here are that offer.
#
# Seeding the bundled USDA and NIH data is NOT done here: it needs the
# TypeScript source and tsx, which this runtime image does not carry. That is
# apps/opennutrition-tools, run as an initContainer beside this one.

FROM alpine:latest AS cloner
ARG VERSION

RUN apk update && apk upgrade && \
    apk add --no-cache git

RUN git clone -b "v${VERSION}" --depth 1 https://github.com/DuarteSantos8/openNutrition.git /source \
 && rm -rf /source/.git

COPY apps/opennutrition/patches/ /patches/
RUN set -e; \
    cd /source; \
    for p in /patches/*.patch; do \
      [ -e "${p}" ] || continue; \
      if git apply --check "${p}" 2>/dev/null; then \
        echo "Applying ${p}"; \
        git apply "${p}"; \
      elif git apply -R --check "${p}" 2>/dev/null; then \
        echo "Already in upstream, skipping ${p}"; \
      else \
        echo "Patch does not apply: ${p}"; \
        git apply "${p}"; \
        exit 1; \
      fi; \
    done

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY --from=cloner /source/package.json /source/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY --from=cloner /source/ ./
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM node:22-bookworm-slim AS app

RUN apt-get update && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*

# Our own uid/gid, not upstream's "app" user, so the config volume is writable
# by the same 568 every other ElfHosted app runs as.
ARG user=elfie
RUN groupadd -g 568 $user && useradd -d /home/elfie --create-home --uid 568 --gid 568 --shell /bin/bash $user

WORKDIR /app

# NEXT_MANUAL_SIG_HANDLE: upstream's own SIGTERM handler (src/instrumentation.ts)
# closes the database and exits 0, so node must not take the signal first.
#
# UPLOAD_DIR is under /config, not upstream's /data, because /config is the
# volume the chart mounts; retained meal photos belong beside the rest of the
# tenant's state. Users choose retention and the default deletes right away.
#
# AUTO_MIGRATE stays upstream's true: with false and a pending migration, parts
# of the app fail, and nothing here would run the migration instead.
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    NEXT_MANUAL_SIG_HANDLE=true \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    AUTO_MIGRATE=true \
    UPLOAD_DIR=/config/uploads

# Upstream makes /data/uploads and chowns it; UPLOAD_DIR moved to /config, so the
# directory has to move with it or the first retained photo has nowhere to land.
# In the cluster the config volume is mounted over this, and the chart's
# initContainer makes the directory there; this is for the image standing alone.
RUN mkdir -p /config/uploads && chown -R 568:568 /config

COPY --from=build --chown=568:568 /app/.next/standalone ./
COPY --from=build --chown=568:568 /app/.next/static ./.next/static
COPY --from=build --chown=568:568 /app/public ./public
COPY --from=build --chown=568:568 /app/drizzle ./drizzle

USER 568

EXPOSE 3000

ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["node", "server.js"]
