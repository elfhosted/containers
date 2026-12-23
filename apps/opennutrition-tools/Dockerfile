# openNutrition's tools image: the TypeScript source, its full dependencies and
# the bundled public-domain seed data, for the one job the runtime image cannot
# do. scripts/seed.ts imports from src/modules, so seeding needs tsx and the
# source, which apps/opennutrition deliberately does not ship.
#
# Run as an initContainer beside apps/opennutrition, not as a long-lived
# container. Upstream's own docs/limitations.md lists the seed as a step the
# operator must do: "Run npm run db:seed (tools container) once for the bundled
# USDA foods and supplement labels." This is that container.
#
# Its tag tracks apps/opennutrition exactly (both from this repo's own
# ci/latest.sh): the seeder writes through the same src/modules the app reads
# with, so a version skew here is a skew between the writer and the reader.
#
# Public for the same AGPL reason as apps/opennutrition.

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

FROM node:22-bookworm-slim AS tools

RUN apt-get update && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*

ARG user=elfie
RUN groupadd -g 568 $user && useradd -d /home/elfie --create-home --uid 568 --gid 568 --shell /bin/bash $user

WORKDIR /app

COPY --from=cloner --chown=568:568 /source/package.json /source/package-lock.json ./
# Cache cleaned in the same layer, as apps/opengym's api stage does: left behind
# it roughly doubles an image whose only job is to run once per tenant.
RUN npm ci --no-audit --no-fund && npm cache clean --force

COPY --from=cloner --chown=568:568 /source/ ./

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1

USER 568

# Seeding is idempotent: upstream's scripts/seed.ts says so in its own header,
# so the initContainer may run it on every start without guarding it.
ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["npm", "run", "db:seed"]
