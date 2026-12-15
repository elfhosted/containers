// Build step: writes the Redis keys upstream publishes, from upstream's own
// registries in this image, for the REST proxy's overlay (elf-redis-overlay.mjs).
// A thin tenant pod reads only these from the shared data plane.
//
//   - api/health.js: BOOTSTRAP_KEYS, STANDALONE_KEYS, SEED_META (each key, its
//     seed-meta stamp and activation marker) and ACTIVATION_MARKERS;
//   - api/_bootstrap-tier-keys.js: BOOTSTRAP_CACHE_KEYS;
//   - api/_cii-risk-cache-keys.js (its two prefixes as families) and
//     api/_canada-alerts-cutover.js;
//   - api/mcp/registry: every tool's _cacheKeys, _subscriptionCacheKeys (the
//     map's keys; its values are REST paths), _coverageKeys, _datasetKeys and
//     _freshnessChecks, each checked on its own.
//
// An entry ending in ":" is a family (one key per country, say); a key ending
// in a year (":2026") becomes its family, since upstream reads the current
// year's. health.js drops feature-gated keys when their feature is off, so the
// list is made with those features on: a superset, and a key the plane never
// writes is only a miss. Usage:
//   node elf-published-keys.mjs <app dir> <output file>
// Fails, and so fails the build, if a registry is missing or much smaller than
// expected: a renamed registry must not silently shrink what tenants read.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [appDir, outFile] = process.argv.slice(2);
if (!appDir || !outFile) throw new Error('usage: elf-published-keys.mjs <app dir> <output file>');
const api = path.join(appDir, 'api');
const load = (rel) => import(pathToFileURL(path.join(api, rel)).href);

const KEY = /^[A-Za-z0-9_][A-Za-z0-9_:.\-]*$/;
function flat(v, out) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => flat(x, out));
  else if (v && typeof v === 'object') {
    if (typeof v.key === 'string') { out.push(v.key); if (typeof v.activationKey === 'string') out.push(v.activationKey); }
    else Object.values(v).forEach((x) => flat(x, out));
  }
  return out;
}
const counts = {};
const all = new Set();
const YEAR = /:20\d\d$/;
function take(name, values, min) {
  const keys = values.filter((k) => KEY.test(k));
  if (keys.length < min) throw new Error(`${name}: ${keys.length} keys, expected at least ${min}`);
  counts[name] = keys.length;
  keys.forEach((k) => all.add(YEAR.test(k) ? k.replace(YEAR, ':') : k));
}

// health.js keeps its tables private; a copy beside it exports them.
const healthCopy = path.join(api, `.elf-health-${process.pid}.js`);
fs.writeFileSync(healthCopy, `${fs.readFileSync(path.join(api, 'health.js'), 'utf8')}\nexport const __elfTables = { BOOTSTRAP_KEYS, STANDALONE_KEYS, SEED_META, ACTIVATION_MARKERS };\n`);
try {
  const t = (await import(pathToFileURL(healthCopy).href)).__elfTables;
  take('health BOOTSTRAP_KEYS', flat(t.BOOTSTRAP_KEYS, []), 80);
  take('health STANDALONE_KEYS', flat(t.STANDALONE_KEYS, []), 200);
  take('health SEED_META', flat(t.SEED_META, []), 300);
  take('health ACTIVATION_MARKERS', flat(t.ACTIVATION_MARKERS, []), 50);
} finally {
  fs.rmSync(healthCopy, { force: true });
}
take('BOOTSTRAP_CACHE_KEYS', flat((await load('_bootstrap-tier-keys.js')).BOOTSTRAP_CACHE_KEYS, []), 80);
const cii = (await load('_cii-risk-cache-keys.js')).CII_RISK_SCORE_CACHE_KEYS;
for (const f of ['live', 'stale', 'trendHistoryPrefix', 'dailyHistoryPrefix', 'dailyHistoryIndex', 'dailyHistoryMeta']) {
  if (typeof cii?.[f] !== 'string') throw new Error(`CII_RISK_SCORE_CACHE_KEYS.${f} is missing`);
}
const asFamily = (p) => (p.endsWith(':') ? p : `${p}:`);
take('CII_RISK_SCORE_CACHE_KEYS', Object.entries(cii).map(([f, v]) => (/Prefix$/.test(f) ? asFamily(v) : v)), 6);
take('CANADA_ALERTS_CUTOVER_FALLBACK_KEYS', flat((await load('_canada-alerts-cutover.js')).CANADA_ALERTS_CUTOVER_FALLBACK_KEYS, []), 1);
const tools = (await load('mcp/registry/index.js')).TOOL_REGISTRY;
if (!Array.isArray(tools) || tools.length < 50) throw new Error('MCP TOOL_REGISTRY missing or short');
const field = { _cacheKeys: [], _subscriptionCacheKeys: [], _coverageKeys: [], _datasetKeys: [], _freshnessChecks: [] };
for (const tool of tools) {
  flat(tool._cacheKeys ?? [], field._cacheKeys);
  field._subscriptionCacheKeys.push(...Object.keys(tool._subscriptionCacheKeys ?? {}));
  flat(tool._coverageKeys ?? [], field._coverageKeys);
  flat(tool._datasetKeys ?? {}, field._datasetKeys);
  for (const c of tool._freshnessChecks ?? []) if (typeof c?.key === 'string') field._freshnessChecks.push(c.key);
}
// Minimums well under v2.11.11's (114, 2, 67, 16, 84): a renamed
// field fails the build instead of silently dropping its keys.
const MIN = { _cacheKeys: 80, _subscriptionCacheKeys: 1, _coverageKeys: 40, _datasetKeys: 4, _freshnessChecks: 50 };
for (const [f, keys] of Object.entries(field)) take(`MCP ${f}`, [...new Set(keys)], MIN[f]);

const sorted = [...all].sort();
const out = { keys: sorted.filter((k) => !k.endsWith(':')), families: sorted.filter((k) => k.endsWith(':')), counts };
// The families the overlay guards as the plane's own must be here.
for (const f of [asFamily(cii.dailyHistoryPrefix), asFamily(cii.trendHistoryPrefix)]) {
  if (!out.families.includes(f)) throw new Error(`family ${f} missing`);
}
fs.writeFileSync(outFile, `${JSON.stringify(out, null, 1)}\n`);
console.log(`Published keys: ${out.keys.length} keys, ${out.families.length} families (${Object.entries(counts).map(([n, c]) => `${n} ${c}`).join(', ')})`);
