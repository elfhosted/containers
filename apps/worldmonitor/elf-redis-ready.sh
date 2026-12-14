#!/bin/sh
# Exits 0 when a PING through the Redis REST proxy answers PONG: the proxy and
# Redis behind it both work, with the token. The token goes to node through the
# environment, never argv. Used as the redis-rest readiness probe and by
# elf-seed-loop.sh before each run.
exec node -e '
const token = process.env.SRH_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || process.env.REDIS_TOKEN;
const url = (process.env.UPSTASH_REDIS_REST_URL || "http://127.0.0.1:8079").replace(/\/+$/, "");
if (!token) { console.error("elf-redis-ready: no token"); process.exit(1); }
fetch(url + "/", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
  body: JSON.stringify(["PING"]), signal: AbortSignal.timeout(5000) })
  .then(async (r) => { const j = await r.json().catch(() => ({})); process.exit(r.ok && j.result === "PONG" ? 0 : 1); })
  .catch(() => process.exit(1));
'
