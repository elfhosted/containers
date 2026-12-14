#!/bin/sh
# Runs upstream's seeders in two lanes, so every tenant's stack fetches from the
# shared public sources no more often than upstream's own 30-minute suggestion,
# without letting short-lived data expire:
#   - full lane: upstream's bundles (each section fetches only when its own
#     interval and freshness check say so), plus every seeder no bundle and
#     not the fast lane owns, each capped at SEED_TIMEOUT; then SEED_INTERVAL
#     seconds of sleep. Every seeder has one owner, so none runs twice.
#   - fast lane: SEED_FAST_SEEDERS, one batch every SEED_FAST_INTERVAL seconds
#     measured start to start (from when Redis is ready). Producers start only
#     within SEED_FAST_BUDGET seconds and must end by it; the seeders that
#     combine them must end by SEED_FAST_DEADLINE, each with a fair share of
#     what is left. A prerequisite runs with its dependents as one unit, and
#     units go oldest full attempt first, so one skipped, or cut short after
#     starting late, leads the next batch and a slow source cannot starve
#     the others.
#     The default list, at upstream v2.11.11: seeders whose data expires within
#     two hours, plus the inputs the combining seeders reject within two hours
#     (earthquakes, news insights, unrest, forecasts) and the grid disruption
#     clock and tension evidence, whose panels reject readings within the hour,
#     in dependency order: producers first, then military-cii,
#     correlation, intelligence-findings, cross-source-signals and tension-evidence. The 1800 s
#     TTLs set the 1200 s default and the deadline (1800 - interval - 60 s
#     margin), so consecutive writes stay under 1800 s apart. Data the relay already refreshes itself
#     (crypto, weather alerts, climate news, spending) is not here; market and
#     commodity quotes are, for their 30-minute country-index and gold keys.
#     A seeder upstream adds later falls back to the full lane: staler, never
#     broken. The live trackers (military flights 600 s, Hyperliquid's 900 s
#     history window, the market-alert ledger's 15-minute baseline) refresh
#     less often than upstream's hosted cadence: their panels show the last
#     snapshot or stay in warm-up, accepted to keep request rates to the
#     public sources down.
# Needs REDIS_TOKEN and UPSTASH_REDIS_REST_URL; WS_RELAY_URL and
# RELAY_SHARED_SECRET for the seeders that read the relay's snapshots (military
# CII). API keys are optional: seeders without theirs skip. A stopped fast lane or an aborted full run exits the
# container, so Kubernetes restarts it rather than it sleeping for hours.
: "${SEED_INTERVAL:=7200}"
: "${SEED_FAST_INTERVAL:=1200}"
: "${SEED_START_DELAY:=0}"
: "${SEED_TIMEOUT:=1800}"
: "${SEED_FAST_TIMEOUT:=300}"
# Wildfires make 27 paced requests when a FIRMS key is set (over 160 s of
# pacing alone), so they get longer, and run first, while the whole fast-lane
# budget is still left (the budget caps them too: 300 s by default).
: "${SEED_FIRE_TIMEOUT:=420}"
# Not run by the full lane: an on-demand bundle (interval 0, it would refetch
# every time), a validation-only one that needs upstream's TypeScript loader, a
# manual fallback that refuses to run without --force; weather alerts and
# crypto sectors, which the relay refreshes itself every few minutes; and
# GDELT's retired DOC writer (upstream keeps it only
# for rollback; the bulk materializer writes the same key).
: "${SEED_SKIP:=seed-tps-open-data seed-bundle-resilience-validation seed-consumer-prices seed-weather-alerts seed-crypto-sectors seed-gdelt-intel seed-regional-energy-searg seed-bundle-regional seed-regional-briefs}"
# Never run, whatever SEED_SKIP says: three cache warmers hardwired to
# upstream's hosted API (they would send this instance's relay key there).
SEED_NEVER="seed-infra seed-military-maritime-news seed-service-statuses seed-digest-notifications"
# Also skipped: the parked feed upstream no longer calls (regional-energy-searg),
# and the legacy regional bundle with its AI briefs (the seeder gets no AI
# settings; derived-signals owns the snapshots).
# The fast lane's two time limits, in seconds from the start of a batch.
: "${SEED_FAST_DEADLINE:=$((1740 - SEED_FAST_INTERVAL))}"
: "${SEED_FAST_BUDGET:=$((SEED_FAST_DEADLINE - 210))}"
SEED_FAST_CONSUMERS="seed-military-cii seed-correlation seed-intelligence-findings seed-cross-source-signals seed-tension-evidence"
# prerequisite:dependent pairs among the producers. Whatever the batch order,
# a prerequisite runs before its dependent (aviation rejects NOTAM closures
# over 30 minutes old; conflict intel and unrest read the GDELT bulk
# snapshots). Market and commodity quotes stay here although the relay
# refreshes the main quote keys: their country-index and gold keys live 30 min.
SEED_FAST_DEPS="seed-notam-nms:seed-aviation seed-gdelt-bulk-materializer:seed-conflict-intel seed-gdelt-bulk-materializer:seed-unrest-events"
: "${SEED_FAST_SEEDERS:=seed-fire-detections seed-insights seed-alberta-emergency-alert seed-notam-nms seed-aviation seed-bc-emergency-info seed-gdelt-bulk-materializer seed-conflict-intel seed-earthquakes seed-commodity-quotes seed-economy seed-grid-disruption-clock seed-hyperliquid-flow seed-imd-cyclone-marine seed-internet-outages seed-market-quotes seed-portwatch-disruptions seed-provincial-511 seed-radiation-watch seed-saskalert seed-toronto-tfs seed-ttc-alerts seed-military-flights seed-unrest-events seed-forecasts seed-military-cii seed-correlation seed-intelligence-findings seed-cross-source-signals seed-tension-evidence}"
SCRIPTS=/opt/worldmonitor/scripts
POLL=30
# One space-separated list, whatever whitespace an override used, each
# seeder once (first place kept).
# shellcheck disable=SC2086
SEED_FAST_SEEDERS=$(printf '%s\n' ${SEED_FAST_SEEDERS} | awk '!seen[$0]++' | tr '\n' ' ' | sed 's/ $//')

UPSTASH_REDIS_REST_TOKEN="${REDIS_TOKEN:-${UPSTASH_REDIS_REST_TOKEN:-}}"
# Seeders that call the app's own API default to upstream's hosted one.
: "${API_BASE_URL:=http://127.0.0.1:8080}"
export API_BASE_URL
# Seeders append /get/, /pipeline etc. to the base URL: no trailing slash.
UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-http://127.0.0.1:8079}"
while [ "${UPSTASH_REDIS_REST_URL%/}" != "${UPSTASH_REDIS_REST_URL}" ]; do
  UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL%/}"
done
export UPSTASH_REDIS_REST_TOKEN UPSTASH_REDIS_REST_URL SEED_TIMEOUT

# Upstream's bundles (any seed-*.mjs calling runBundle) also launch some
# fast-lane seeders as sections. Switch those sections off through upstream's
# per-bundle WM_BUNDLE_<LABEL>_DISABLED_MEMBERS, added to any labels already
# set there, so the full lane never repeats them. Read from the seeder files
# themselves, so the list follows upstream.
bundle_exclusions() {
  SEED_FAST_SEEDERS="${SEED_FAST_SEEDERS}" SEED_SKIP="${SEED_SKIP} ${SEED_NEVER}" node -e '
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[1];
const fast = new Set(process.env.SEED_FAST_SEEDERS.split(" ").filter(Boolean));
const skip = new Set((process.env.SEED_SKIP || "").split(/\s+/).filter(Boolean));
// Every bundle member stays out of the standalone list, even one the operator
// switched off (that switch must hold). A seeder two bundles both launch
// belongs to the first (by file name) whose section the operator has not
// switched off; the others switch theirs off, so one full run never fetches
// it twice.
const member = new Set(), owned = new Set();
for (const f of fs.readdirSync(dir).filter((n) => /^seed-.*\.mjs$/.test(n)).sort()) {
  const src = fs.readFileSync(path.join(dir, f), "utf8");
  const bundle = src.match(/runBundle\(\s*["\x27]([^"\x27]+)["\x27]/);
  if (!bundle || skip.has(f.replace(/\.mjs$/, ""))) continue;
  const v = "WM_BUNDLE_" + bundle[1].toUpperCase().replace(/[^A-Z0-9]+/g, "_") + "_DISABLED_MEMBERS";
  const set = (process.env[v] || "").split(",").map((x) => x.trim()).filter(Boolean);
  const off = [];
  for (const m of src.matchAll(/label:\s*["\x27]([A-Za-z0-9_-]+)["\x27]\s*,\s*script:\s*["\x27](seed-[a-z0-9-]+)\.mjs["\x27]/g)) {
    member.add(m[2]);
    if (set.includes(m[1])) continue;
    if (fast.has(m[2]) || owned.has(m[2]) || skip.has(m[2])) off.push(m[1]);
    owned.add(m[2]);
  }
  if (off.length) console.log(v + "=" + [...new Set([...set, ...off])].join(","));
}
console.log("ELF_BUNDLED=" + [...member].sort().join(" "));' "${SCRIPTS}"
}

# Seeders that cannot reach Redis skip quietly and leave their data empty
# until the next run, so wait for the proxy and Redis first. At startup the
# wait is bounded (exit, Kubernetes restarts us); later it retries for as long
# as it takes, logging every 5 minutes, so an outage never kills a lane.
wait_for_redis() {
  tries=0
  until /usr/local/bin/elf-redis-ready.sh; do
    tries=$((tries + 1))
    if [ "$1" = bounded ] && [ "$tries" -ge 60 ]; then
      echo "[elf-seed] Redis REST proxy not ready after 5 minutes, exiting" >&2
      exit 1
    fi
    [ $((tries % 60)) -eq 0 ] && echo "[elf-seed] still waiting for the Redis REST proxy" >&2
    sleep 5
  done
}

# Configured fast-lane seeders this image does not have (upstream removed or
# renamed them). The lane skips them; --print-plan fails on them.
missing_fast() {
  for name in ${SEED_FAST_SEEDERS}; do
    [ -f "${SCRIPTS}/${name}.mjs" ] || echo "$name"
  done
}

is_consumer() {
  case " ${SEED_FAST_CONSUMERS} " in *" $1 "*) return 0 ;; esac
  return 1
}

# The fast lane schedules units: a prerequisite with its dependents
# (SEED_FAST_DEPS), run together, prerequisite first, so a dependent reads
# what its prerequisite fetched in the same batch; every other producer is a
# unit of one. Only runnable seeders form units. Per-seeder state, in this
# container's /tmp: when a unit last had a full attempt (K.<unit>), when a
# seeder last started (A.<name>) and last started in a solo turn
# (SA.<name>), whether a dependent was last left
# unfinished (F.<name>), and whether a unit's next turn is a solo one
# (U.<unit>): 0 no; 1 yes, after a failed prerequisite (no fresh snapshot,
# the dependents use what is there, which upstream's own age checks reject
# when stale); otherwise yes, the start of the refresh it reuses.
FAST_STATE=/tmp/elf-seed-fast
# A solo turn reuses the prerequisite's snapshot only this long after it was
# fetched (aviation rejects NOTAM closures after 30 minutes).
SEED_FAST_FRESH=1500

runnable() {
  [ -f "${SCRIPTS}/$1.mjs" ] || return 1
  case " ${SEED_NEVER} " in *" $1 "*) return 1 ;; esac
  if [ "$1" = seed-fire-detections ]; then
    # Without a key upstream's wildfire seeder takes its Redis lock and then
    # exits, which would block a run with a newly added key.
    [ -n "${NASA_FIRMS_API_KEY:-}${FIRMS_API_KEY:-}" ] || return 1
  fi
  return 0
}

# The batch order, one "unit name solo solo_at" line per job (solo: whether
# this is the unit's solo turn, decided here once, for the order and the
# run; solo_at: the U value that decided it). Units go oldest full attempt
# first (never-run ones in configured order), so a unit skipped for time, or
# cut short after starting late, leads the next batch and one that just had
# its turn goes last; a unit owed a solo turn goes first while its snapshot
# is fresh. Within a unit the prerequisite goes first, then the dependents,
# the least recently started first (in a solo turn, the least recently
# started in one, so a cut-short normal turn cannot cost a solo chance). Consumers follow, in configured order.
fast_order() {
  i=0
  for name in ${SEED_FAST_SEEDERS}; do
    i=$((i + 1))
    is_consumer "$name" && continue
    runnable "$name" || continue
    echo "${i} ${name} $(cat "${FAST_STATE}/K.${name}" 2>/dev/null || echo 0) $(cat "${FAST_STATE}/A.${name}" 2>/dev/null || echo 0) $(cat "${FAST_STATE}/U.${name}" 2>/dev/null || echo 0) $(cat "${FAST_STATE}/SA.${name}" 2>/dev/null || echo 0)"
  done | SEED_FAST_DEPS="${SEED_FAST_DEPS}" NOW="$(date +%s)" FRESH="${SEED_FAST_FRESH}" awk '
    BEGIN { n = split(ENVIRON["SEED_FAST_DEPS"], d, " ")
            for (i = 1; i <= n; i++) { split(d[i], p, ":"); pre[p[2]] = p[1] }
            now = ENVIRON["NOW"] + 0; fresh = ENVIRON["FRESH"] + 0 }
    { idx[$2] = $1 + 0; k[$2] = $3 + 0; tried[$2] = $4 + 0; names[++c] = $2
      soloat[$2] = $6 + 0; uat[$2] = $5 + 0
      if ($5 + 0 > 1 && now - $5 <= fresh) k[$2] = 0
      solo[$2] = ($5 + 0 == 1 || ($5 + 0 > 1 && now - $5 <= fresh)) }
    END {
      for (i = 1; i <= c; i++) {
        x = names[i]; u = ((x in pre) && (pre[x] in idx)) ? pre[x] : x
        unit[x] = u
        if (!(u in first) || idx[x] < first[u]) first[u] = idx[x]
      }
      for (i = 1; i <= c; i++) {
        x = names[i]; u = unit[x]; dep = (x == u) ? 0 : 1
        printf "%d %d %d %d %d %s %s %d %d\n", k[u], first[u], dep, dep ? (solo[u] ? soloat[x] : tried[x]) : 0, idx[x], u, x, solo[u], solo[u] ? uat[u] : 0
      }
    }' | sort -n -k1,1 -k2,2 -k3,3 -k4,4 -k5,5 | awk '{ print $6, $7, $8, $9 }'
  for name in ${SEED_FAST_SEEDERS}; do
    is_consumer "$name" && runnable "$name" && echo "$name $name 0 0"
  done
}

# Ends the unit just processed. A full attempt (it started at the front of
# the batch, or every member ran and ended by itself) takes the unit's turn.
# If one with its prerequisite still left a dependent unfinished, the next
# turn runs the dependents alone on that snapshot, while it is fresh.
finish_unit() {
  [ -n "$cur" ] || return 0
  if [ "$u_expired" -eq 1 ]; then
    echo 0 > "${FAST_STATE}/U.${cur}"
    return 0
  fi
  [ "$u_started" -eq 1 ] || return 0
  if [ "$u_front" -eq 1 ] || [ "$u_short" -eq 0 ]; then
    echo "$u_at" > "${FAST_STATE}/K.${cur}"
    if [ "$u_solo" -eq 0 ] && [ "$u_pre_ran" -eq 1 ] && [ "$u_dep_short" -eq 1 ]; then
      echo "$u_pre_at" > "${FAST_STATE}/U.${cur}"
    else
      echo 0 > "${FAST_STATE}/U.${cur}"
    fi
  fi
}

fast_lane() {
  mkdir -p "${FAST_STATE}"
  while true; do
    wait_for_redis
    started=$(date +%s)
    order=$(fast_order)
    consumers_left=$(printf '%s\n' "$order" | awk '{ print $2 }' | while read -r name; do is_consumer "$name" && echo; done | wc -l)
    # The order stays in memory: the batch runs even if /tmp is unwritable.
    printf '%s\n' "$order" | {
    cur=""; batch_any=0
    while read -r unit name usolo usolo_at; do
      [ -n "$name" ] || continue
      if [ "$unit" != "$cur" ]; then
        finish_unit
        cur="$unit"; u_started=0; u_front=0; u_short=0; u_at=0
        u_pre_ran=0; u_pre_at=0; u_dep_short=0; u_solo=0; u_expired=0; u_solo_first=1
        u_size=$(printf '%s\n' "$order" | grep -c "^${unit} ")
        if [ "$u_size" -gt 1 ] && [ "${usolo:-0}" = 1 ]; then
          u_solo=1
          solo_at="${usolo_at:-1}"
        fi
      fi
      # A solo turn runs only the dependents left unfinished, without the
      # prerequisite, and each starts only while a refreshed snapshot is
      # fresh; past that, the rest wait for the unit's next turn, which
      # refreshes the prerequisite first.
      if [ "$u_solo" -eq 1 ]; then
        [ "$name" = "$unit" ] && continue
        [ "$(cat "${FAST_STATE}/F.${name}" 2>/dev/null || echo 1)" = 1 ] || continue
        if [ "$solo_at" -gt 1 ] && [ $(( $(date +%s) - solo_at )) -gt "${SEED_FAST_FRESH}" ]; then
          echo "[elf-seed] fast lane: ${unit} snapshot expired, ${name} waits for a refresh"
          u_expired=1
          continue
        fi
      fi
      # One clock reading per job. The limit leaves room for timeout's 30 s
      # kill grace, so the job has ended by its budget or deadline.
      now=$(date +%s)
      elapsed=$(( now - started ))
      if is_consumer "$name"; then
        # An even share of the time to the deadline for each consumer still
        # to run, so the last one (cross-source signals) always gets a turn.
        limit=$(( (SEED_FAST_DEADLINE - elapsed) / consumers_left - 30 ))
        consumers_left=$((consumers_left - 1))
        cap="${SEED_FAST_TIMEOUT}"
      else
        limit=$(( SEED_FAST_BUDGET - elapsed - 30 ))
        cap="${SEED_FAST_TIMEOUT}"
        [ "$name" = seed-fire-detections ] && cap="${SEED_FIRE_TIMEOUT}"
      fi
      [ "$limit" -gt "$cap" ] && limit="$cap"
      if [ "$limit" -le 0 ]; then
        echo "[elf-seed] fast lane: out of time, skipping ${name} this pass"
        u_short=1
        [ "$name" != "$unit" ] && { u_dep_short=1; echo 1 > "${FAST_STATE}/F.${name}"; }
        continue
      fi
      if [ "$u_started" -eq 0 ]; then
        u_started=1; u_at="$now"
        # The front: the first unit this batch started.
        [ "$batch_any" -eq 0 ] && u_front=1
        batch_any=1
      fi
      echo "$now" > "${FAST_STATE}/A.${name}"
      # Only the first dependent a solo turn starts takes its solo slot.
      if [ "$u_solo" -eq 1 ] && [ "$u_solo_first" -eq 1 ]; then
        echo "$now" > "${FAST_STATE}/SA.${name}"
        u_solo_first=0
      fi
      # --foreground keeps the seeder in tini's process group, so a stop
      # signal reaches it and it can release its Redis lock.
      timeout --foreground -k 30 "$limit" node "${SCRIPTS}/${name}.mjs" >/dev/null 2>&1 </dev/null
      rc=$?
      [ "$rc" -eq 0 ] || echo "[elf-seed] fast lane: ${name} exited ${rc}"
      # A prerequisite that exited 0 leaves a snapshot a solo turn may reuse
      # while fresh; a failed one leaves none.
      if [ "$name" = "$unit" ] && [ "$u_size" -gt 1 ]; then
        u_pre_ran=1
        if [ "$rc" -eq 0 ]; then u_pre_at="$now"; else u_pre_at=1; fi
      fi
      if [ "$limit" -lt "$cap" ] && { [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; }; then
        # Cut short by the batch budget rather than its own cap.
        u_short=1
        [ "$name" != "$unit" ] && { u_dep_short=1; echo 1 > "${FAST_STATE}/F.${name}"; }
      elif [ "$name" != "$unit" ]; then
        echo 0 > "${FAST_STATE}/F.${name}"
      fi
    done
    finish_unit
    }
    took=$(( $(date +%s) - started ))
    if [ "$took" -ge "${SEED_FAST_INTERVAL}" ]; then
      echo "[elf-seed] fast lane took ${took}s, longer than its ${SEED_FAST_INTERVAL}s interval"
    else
      echo "[elf-seed] fast lane finished in ${took}s"
      sleep $(( SEED_FAST_INTERVAL - took ))
    fi
  done
}

# Exports the bundle disable switches (and ELF_BUNDLED) for the full lane.
# Kept in this process's own file, so two runs never read each other's.
BUNDLE_EXCLUSIONS=/tmp/elf-seed-bundle-exclusions.$$
full_lane_setup() {
  bundle_exclusions > "${BUNDLE_EXCLUSIONS}" || return 1
  while IFS='=' read -r var members; do
    export "${var}=${members}"
  done < "${BUNDLE_EXCLUSIONS}" || return 1
}

# The full lane's seeders: every bundle, and every seeder that neither a
# bundle (its interval and freshness check decide when it fetches) nor the
# fast lane owns, minus the skip list. One owner per seeder.
full_lane_list() {
  for f in "${SCRIPTS}"/seed-*.mjs; do
    name=$(basename "$f" .mjs)
    case " ${SEED_FAST_SEEDERS} ${ELF_BUNDLED} ${SEED_SKIP} ${SEED_NEVER} " in *" ${name} "*) continue ;; esac
    echo "$name"
  done
}

# One at a time. Bundles cap each of their sections themselves, so (as
# upstream) they get no outer timeout.
full_run() {
  if ! full_lane_setup; then
    echo "[elf-seed] could not work out bundle exclusions" >&2
    return 1
  fi
  for name in $(full_lane_list); do
    # A seeder that cannot reach Redis skips and reports success, so do not
    # walk the list through an outage.
    wait_for_redis
    case "$name" in
      seed-bundle-*) node "${SCRIPTS}/${name}.mjs" >/dev/null 2>&1 ;;
      *) timeout --foreground -k 30 "${SEED_TIMEOUT}" node "${SCRIPTS}/${name}.mjs" >/dev/null 2>&1 ;;
    esac || echo "[elf-seed] full run: ${name} exited $?"
  done
}

# Sleeps for $1 seconds, but exits the container as soon as the fast lane stops.
sleep_watching_fast_lane() {
  end=$(( $(date +%s) + $1 ))
  while [ "$(date +%s)" -lt "$end" ]; do
    kill -0 "$FAST_PID" 2>/dev/null || { echo "[elf-seed] fast lane stopped, exiting" >&2; exit 1; }
    sleep "$POLL"
  done
}

# --print-plan: show what each lane would run, then exit (no Redis needed).
if [ "${1:-}" = --print-plan ]; then
  full_lane_setup || exit 1
  grep '^WM_BUNDLE_' "${BUNDLE_EXCLUSIONS}"
  rm -f "${BUNDLE_EXCLUSIONS}"
  for name in ${SEED_FAST_SEEDERS}; do echo "fast: ${name}"; done
  full_lane_list | sed 's/^/full: /'
  echo "fast budget: ${SEED_FAST_BUDGET} deadline: ${SEED_FAST_DEADLINE}"
  missing=$(missing_fast)
  [ -z "$missing" ] || { echo "missing fast-lane seeders:" ${missing} >&2; exit 1; }
  exit 0
fi

if [ "${SEED_FAST_BUDGET}" -le 30 ] || [ "${SEED_FAST_DEADLINE}" -le "${SEED_FAST_BUDGET}" ]; then
  echo "[elf-seed] SEED_FAST_BUDGET (${SEED_FAST_BUDGET}) must be over 30 and under SEED_FAST_DEADLINE (${SEED_FAST_DEADLINE})" >&2
  exit 1
fi
missing=$(missing_fast)
[ -z "$missing" ] || echo "[elf-seed] fast-lane seeders not in this image, skipped:" ${missing} >&2
[ -n "${WS_RELAY_URL:-}" ] && [ -n "${RELAY_SHARED_SECRET:-}" ] \
  || echo "[elf-seed] WS_RELAY_URL or RELAY_SHARED_SECRET unset: military CII cannot read the relay's flights" >&2

sleep "${SEED_START_DELAY}"
wait_for_redis bounded
fast_lane &
FAST_PID=$!
trap 'kill "$FAST_PID" 2>/dev/null' EXIT
# tini -g has sent every process the stop signal: give running seeders up to
# 25 s to release their Redis locks before this shell (and so the container)
# exits.
on_stop() {
  trap - TERM INT
  n=0
  while pgrep -x node >/dev/null 2>&1 && [ "$n" -lt 25 ]; do sleep 1; n=$((n + 1)); done
  exit 143
}
trap on_stop TERM INT

while true; do
  wait_for_redis
  started=$(date +%s)
  echo "[elf-seed] starting a full seeder run"
  full_run &
  RUN_PID=$!
  # Watch the fast lane during the full run too, not only between runs.
  while kill -0 "$RUN_PID" 2>/dev/null; do
    kill -0 "$FAST_PID" 2>/dev/null || { echo "[elf-seed] fast lane stopped, exiting" >&2; kill "$RUN_PID" 2>/dev/null; exit 1; }
    sleep "$POLL"
  done
  if ! wait "$RUN_PID"; then
    echo "[elf-seed] full run aborted, exiting" >&2
    exit 1
  fi
  echo "[elf-seed] full run finished in $(( $(date +%s) - started ))s, next in ${SEED_INTERVAL}s"
  sleep_watching_fast_lane "${SEED_INTERVAL}"
done
