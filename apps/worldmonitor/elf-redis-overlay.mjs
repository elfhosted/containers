// ElfHosted additions to upstream's Redis REST proxy (docker/redis-rest-proxy.mjs),
// loaded by it once its own client and command gate exist (elf-patch-redis-rest.mjs
// wires it in). Two features, each off unless its environment is set, plus an
// access line per request and body parsing that never echoes the body:
//
// Read-only token (SRH_READONLY_TOKEN), for the shared data plane. A request
// with it may run only the key reads in READS below (and PING), one at a time
// or in a pipeline, and only of PUBLISHED keys: those upstream's own
// registries publish (see below). Never a write, EVAL, SCAN or a transaction,
// and never an instance's own record. Tenants hold this token, never the
// plane's own.
//
// Overlay (ELF_SHARED_REST_URL + ELF_SHARED_REST_TOKEN), for a tenant's pod.
// Everything runs on the pod's own Redis, as before. A read of a PUBLISHED key
// the pod does not hold is answered from the shared plane instead, with the
// read-only token; any other key is the pod's alone. Ownership is per key,
// decided when the command runs: a key the pod holds is the pod's, whole, and
// nothing is merged across the two stores. So:
//   - writes, EVAL, transactions and SCAN/SSCAN run locally (the API only
//     enumerates its own keys: cache-purge's SCAN, the webhook owner sets);
//   - a key is absent when the pod's Redis says so: a null GET, TTL -2, TYPE
//     none, or an empty reply for a collection (Redis deletes empty ones).
//     Replies that may be empty for a key that exists (a missing hash field, an
//     empty range, an MGET slot holding a non-string) are read together with
//     EXISTS in one transaction, so the probe sees the same state as the read;
//   - a PUBLISHED key is the plane's to build: the pod may cache a whole value
//     of it (SET, MSET, a reviewed whole-value script), which then answers
//     locally until it expires, but never changes part of one (HSET, ZADD,
//     INCR, any other script), in a pipeline or a transaction, since that
//     would start a partial local copy that hides the plane's whole one. A
//     fixed rule, not a probe of the plane: nothing races the plane's writers.
//     A script is judged by the keys it declares. ELF_REDIS_REST_ALLOW_EVAL
//     still lets upstream's unpinned API scripts run on the pod's own keys
//     (OAuth refresh rotation, health verdict fencing, webhook registration):
//     upstream v2.11.11's all touch keys through KEYS[] only, checked by hand,
//     and a script that did not would go unseen here;
//   - nothing is sent for a request whose caller has gone away;
//   - SHARED_ONLY keys are the plane's: reads always ask the plane (a local
//     copy, say from before the overlay, is only the fallback), writes are
//     refused. FAIL_CLOSED keys, the operator's digest revocations, answer an
//     error when the plane cannot answer, which upstream treats as
//     "unreadable" and suppresses on; a script that declares one runs with the
//     plane's copy, mirrored inside that script's own run;
//   - if the shared plane is slow or down, the local answer stands (a miss)
//     within an overall deadline under the API's own (1.5 s per command, 3 s
//     for bootstrap's pipelines), so panels go empty instead of erroring.
//
// PUBLISHED, and so SHARED_ONLY, match the key as stored. NOT_SHARED and
// FAIL_CLOSED match it and, as well, the key without upstream's deployment
// prefix ("<VERCEL_ENV>:<first 8 characters of the commit, or dev>:", for any
// VERCEL_ENV but production; never set here), so either form makes a key
// private, or the revocation list's. NOT_SHARED wins, except over FAIL_CLOSED
// keys, which stay the plane's in any form, so a private prefix can never
// switch their checks off.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';

const isStr = (x) => typeof x === 'string';
const isNullOrStr = (x) => x === null || isStr(x);
const isInt = (x, min = -Infinity, max = Infinity) => Number.isSafeInteger(x) && x >= min && x <= max;
const strArray = (x) => Array.isArray(x) && x.every(isStr);
const pairs = (x) => strArray(x) && x.length % 2 === 0;
const up = (x) => String(x).toUpperCase();

// Reply-shaping options, read by position so an operand (a bound, a member)
// that spells an option is not taken for one.
function zrangeScores(cmd) {
  for (let i = 4; i < cmd.length; i++) {
    const t = up(cmd[i]);
    if (t === 'LIMIT') i += 2;
    else if (t === 'WITHSCORES') return true;
  }
  return false;
}
const zrange = (r, cmd) => (zrangeScores(cmd) ? pairs(r) : strArray(r));
// ZRANDMEMBER key [count [WITHSCORES]]: at most count entries (exactly -count
// when negative, or none for a missing key), doubled with scores.
function zrandmember(r, cmd) {
  if (cmd.length <= 2) return isNullOrStr(r);
  const n = Number(cmd[2]);
  if (!Number.isSafeInteger(n)) return false;
  const width = cmd.length > 3 && up(cmd[3]) === 'WITHSCORES' ? 2 : 1;
  if (!(width === 2 ? pairs(r) : strArray(r))) return false;
  return n >= 0 ? r.length <= n * width : r.length === 0 || r.length === -n * width;
}
function geoFlags(cmd) {
  const f = { dist: false, hash: false, coord: false };
  for (let i = 2; i < cmd.length; i++) {
    const t = up(cmd[i]);
    if (t === 'FROMMEMBER' || t === 'COUNT') i += 1;
    else if (t === 'FROMLONLAT' || t === 'BYRADIUS') i += 2;
    else if (t === 'BYBOX') i += 3;
    else if (t === 'WITHDIST') f.dist = true;
    else if (t === 'WITHHASH') f.hash = true;
    else if (t === 'WITHCOORD') f.coord = true;
  }
  return f;
}
// GEOSEARCH: bare names, or [name, dist?, hash?, [lon, lat]?] in that order.
function geosearch(r, cmd) {
  const { dist, hash, coord } = geoFlags(cmd);
  if (!dist && !hash && !coord) return strArray(r);
  const width = 1 + dist + hash + coord;
  return Array.isArray(r) && r.every((row) => {
    if (!Array.isArray(row) || row.length !== width || !isStr(row[0])) return false;
    let i = 1;
    if (dist && !isStr(row[i++])) return false;
    if (hash && !isInt(row[i++], 0)) return false;
    if (coord && !(strArray(row[i]) && row[i].length === 2)) return false;
    return true;
  });
}

// Key reads: how an empty local reply is judged, and the reply shape the plane
// must send (checked against the command's own arguments). Rules: "null"
// (null means absent), "ttl" (-2), "type" ("none"), "empty" (an empty reply
// means absent: Redis deletes empty collections), "check" (may be empty for a
// key that exists, so EXISTS decides).
const READS = new Map([
  ['GET', { rule: 'null', shape: isNullOrStr }],
  ['STRLEN', { rule: 'check', shape: (r) => isInt(r, 0) }],
  ['TTL', { rule: 'ttl', shape: (r) => isInt(r, -2) }],
  ['PTTL', { rule: 'ttl', shape: (r) => isInt(r, -2) }],
  ['TYPE', { rule: 'type', shape: (r) => ['none', 'string', 'list', 'set', 'zset', 'hash', 'stream', 'ReJSON-RL'].includes(r) }],
  ['HGET', { rule: 'check', shape: isNullOrStr }],
  ['HMGET', { rule: 'check', shape: (r, cmd) => Array.isArray(r) && r.length === cmd.length - 2 && r.every(isNullOrStr) }],
  ['HEXISTS', { rule: 'check', shape: (r) => isInt(r, 0, 1) }],
  ['HGETALL', { rule: 'empty', shape: pairs }],
  ['HKEYS', { rule: 'empty', shape: strArray }],
  ['HVALS', { rule: 'empty', shape: strArray }],
  ['HLEN', { rule: 'empty', shape: (r) => isInt(r, 0) }],
  ['LRANGE', { rule: 'check', shape: strArray }],
  ['LLEN', { rule: 'empty', shape: (r) => isInt(r, 0) }],
  ['SMEMBERS', { rule: 'empty', shape: strArray }],
  ['SCARD', { rule: 'empty', shape: (r) => isInt(r, 0) }],
  ['SISMEMBER', { rule: 'check', shape: (r) => isInt(r, 0, 1) }],
  ['ZRANGE', { rule: 'check', shape: zrange }],
  ['ZRANGEBYSCORE', { rule: 'check', shape: zrange }],
  ['ZREVRANGE', { rule: 'check', shape: zrange }],
  ['ZREVRANGEBYSCORE', { rule: 'check', shape: zrange }],
  ['ZSCORE', { rule: 'check', shape: isNullOrStr }],
  ['ZCARD', { rule: 'empty', shape: (r) => isInt(r, 0) }],
  ['ZRANDMEMBER', { rule: 'check', shape: zrandmember }],
  ['GEOSEARCH', { rule: 'check', shape: geosearch }],
  ['GEOPOS', { rule: 'check', shape: (r, cmd) => Array.isArray(r) && r.length === cmd.length - 2 && r.every((p) => p === null || (strArray(p) && p.length === 2)) }],
  ['GEODIST', { rule: 'check', shape: isNullOrStr }],
  ['MGET', { rule: 'multi' }],
  ['EXISTS', { rule: 'multi' }],
]);
// Commands that replace a key's whole value (or drop it).
const WHOLE_WRITES = new Set([
  'SET', 'SETNX', 'SETEX', 'PSETEX', 'GETSET', 'GETDEL', 'MSET', 'DEL', 'UNLINK', 'COPY',
  'EXPIRE', 'EXPIREAT', 'PEXPIRE', 'PEXPIREAT', 'PERSIST',
]);
// Commands that change part of a key, building on what is there.
const INCREMENTAL = new Set([
  'APPEND', 'SETRANGE', 'SETBIT', 'HSET', 'HSETNX', 'HINCRBY', 'HINCRBYFLOAT', 'HDEL', 'HMSET',
  'LPUSH', 'RPUSH', 'LPUSHX', 'RPUSHX', 'LPOP', 'RPOP', 'LTRIM', 'LREM', 'LSET', 'LINSERT',
  'SADD', 'SREM', 'SPOP', 'SMOVE', 'ZADD', 'ZINCRBY', 'ZREM', 'ZREMRANGEBYSCORE', 'ZREMRANGEBYRANK',
  'ZPOPMIN', 'ZPOPMAX', 'GEOADD', 'INCR', 'DECR', 'INCRBY', 'DECRBY', 'INCRBYFLOAT', 'PFADD',
]);
const WRITES = new Set([...WHOLE_WRITES, ...INCREMENTAL, 'EVAL', 'EVALSHA']);
// Pinned upstream scripts (v2.11.11) the API runs on published keys, reviewed
// as writing only whole values and only keys they declare, by the SHA-1 of
// their exact text: RSS feed renewal and cable-health repair (write only when
// the pod holds the value they read), digest last-good publication (replaces
// whole snapshots) and story-alias publication (lock-fenced SETs). Any other
// script, or a changed one, counts as building on its keys.
const REVIEWED_WHOLE_SCRIPTS = new Set([
  '32752513fde72aa38942f0b5aa0b40e1807194ca', // shared/rss-feed-renew-script.mjs RSS_FEED_RENEW_SCRIPT
  'eda4374d908940f979546a0fd255a1a957396610', // shared/digest-lastgood-publish-script.mjs DIGEST_LASTGOOD_PUBLISH_SCRIPT
  '126e38049b764ff14820d5c118d679b9e237644d', // shared/story-alias-publish-script.mjs STORY_ALIAS_PUBLISH_SCRIPT
  '8ebd6d0fa241cf6e489b545815118d34fb45dffa', // shared/cable-health-repair-script.mjs CABLE_HEALTH_REPAIR_SCRIPT
]);
const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');
// Verbs a log line may name; anything else is logged as unrecognised.
const NAMED = new Set([...READS.keys(), ...WRITES, 'PING', 'ECHO', 'SCAN', 'SSCAN', 'MULTI', 'FLUSHALL', 'FLUSHDB', 'KEYS', 'CONFIG']);

// PUBLISHED: what upstream itself publishes, from its own registries (the
// bootstrap, health and MCP key lists, with their seed-meta stamps and
// activation markers), written at build time by elf-published-keys.mjs into
// elf-published-keys.json beside this file: exact keys, and families (one key
// per country, say) ending in ":". Matched as stored. A tenant reads only these
// from the plane; every other key is the pod's alone, built by its own routes
// as in a standalone pod. A key missing here costs a tenant only the work of
// computing it, never a leak.
//
// NOT_SHARED: published keys that are each instance's own record, never the
// plane's: digest and readout send runs, worker heartbeats, the billing
// catalogue, and their seed-meta / seed-activated copies (the digest sender
// writes the same run record, send counts and errors, to both). Matched in
// either key form; ELF_OVERLAY_PRIVATE_EXTRA adds more.
const NOT_SHARED = ['digest:last-run', 'readout:digest:last-run', 'company-monitoring:', 'shipping:webhook-worker:', 'product-catalog:',
  'seed-meta:digest:last-run', 'seed-meta:readout:digest', 'seed-activated:readout:digest', 'seed-meta:company-monitoring:',
  'seed-activated:company-monitoring:', 'seed-meta:shipping:webhook-worker', 'seed-activated:shipping:webhook-worker', 'seed-meta:product-catalog'];
// Published for a length or existence only: collectors' own records that
// health measures without reading (shadow bets, ingest health).
const LENGTH_ONLY = ['intel-history:ingest-health:', 'forecast:bets:'];
const LENGTH_VERBS = new Set(['STRLEN', 'LLEN', 'HLEN', 'SCARD', 'ZCARD', 'EXISTS', 'TTL', 'PTTL', 'TYPE']);
// SHARED_ONLY: published keys only the plane writes and always answers: the
// CII history (built point by point; the API's own writer would plant a
// one-point local history that hides the plane's series), seed-meta /
// seed-activated (the seeders' freshness records), and the operator's digest
// revocations.
const SHARED_ONLY = ['risk:scores:history:', 'seed-meta:', 'seed-activated:', 'news:digest:revoked-urls:v1'];
// The freshness stamps the API's routes write with their own snapshots (risk
// scores, chokepoints, cable health, temporal anomalies: route-owned upstream,
// api/_redis-key-ownership.js; service statuses and the resilience ranking),
// each with its snapshot: exact keys taken out of SHARED_ONLY, so a tenant
// that builds a snapshot stamps it too. A stamp goes with its snapshot when
// read: the pod's while the pod holds the snapshot, otherwise the plane's,
// since a stamp can outlive its snapshot by days (temporal anomalies: a 1 h
// snapshot, a 7 day stamp).
const ROUTE_STAMPS = new Map([
  ['seed-meta:temporal:anomalies', 'temporal:anomalies:v1'],
  ['seed-meta:intelligence:risk-scores', 'risk:scores:sebuf:v14'],
  ['seed-meta:supply_chain:chokepoints', 'supply_chain:chokepoints:v4'],
  ['seed-meta:cable-health', 'cable-health-v1'],
  ['seed-meta:infra:service-statuses', 'infra:service-statuses:v1'],
  ['seed-meta:resilience:ranking', 'resilience:ranking:v29'],
]);
// FAIL_CLOSED: the digest revocation set, which upstream reads as "unreadable,
// fail closed" on an error. Not in upstream's registries, but the plane's:
// when it cannot answer, the pod gets an error, never "empty". (The
// notification link blocklist is not shared: tenants send no notifications,
// and its raw entries can carry secrets the API hashes.)
const FAIL_CLOSED = ['news:digest:revoked-urls:v1'];

// The published list, read once at start. A pod with neither feature never
// needs it; one with either stops at start without it.
function loadPublished(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const keys = Array.isArray(parsed?.keys) ? parsed.keys.filter(isStr) : [];
  const families = Array.isArray(parsed?.families) ? parsed.families.filter((f) => isStr(f) && f.endsWith(':') && f.length > 1) : [];
  if (keys.length < 100) throw new Error(`${file} lists ${keys.length} published keys; expected upstream's registries`);
  // The plane's point-by-point history must be listed, or its write guard is off.
  if (!families.includes('risk:scores:history:')) throw new Error(`${file} lacks the CII history family`);
  return { keys: new Set(keys), families };
}

// Prefix lists: environment entries ADD to the defaults, never replace them.
function prefixList(defaults, extra) {
  return [...new Set([...defaults, ...String(extra || '').split(/\s+/).filter(Boolean)])];
}
const DEPLOY_PREFIX = /^[^:]+:[^:]{1,8}:/;
// This pod's own record of the mode it runs in (start()): never shared.
const MODE_KEY = 'elf:overlay:mode';
const NO_PROBE_TIME = 'no time left in the startup deadline to ask the shared store';
// The key as stored and, when it has one, without its deployment prefix.
const keyForms = (k) => { const s = String(k); const l = s.replace(DEPLOY_PREFIX, ''); return l === s || !l ? [s] : [s, l]; };
const anyForm = (list, k) => keyForms(k).some((f) => list.some((p) => f.startsWith(p)));
const failsClosed = (k) => keyForms(k).some((f) => FAIL_CLOSED.includes(f));
// The operator's own (unprefixed) name for a suppression list: what the plane holds.
const canonicalClosed = (k) => keyForms(k).find((f) => FAIL_CLOSED.includes(f)) || String(k);
const verbOf = (cmd) => (Array.isArray(cmd) && typeof cmd[0] === 'string' ? cmd[0].toUpperCase() : '');

function readKeys(args) {
  const verb = up(args[0]);
  return verb === 'MGET' || verb === 'EXISTS' ? args.slice(1).map(String) : args.length > 1 ? [String(args[1])] : [];
}
function writtenKeys(args) {
  const verb = up(args[0]);
  const rest = args.slice(1).map(String);
  if (verb === 'EVAL' || verb === 'EVALSHA') return rest.slice(2, 2 + (Number.parseInt(rest[1], 10) || 0));
  if (verb === 'MSET') return rest.filter((_, i) => i % 2 === 0);
  if (verb === 'DEL' || verb === 'UNLINK') return rest;
  if (verb === 'COPY') return rest.slice(1, 2);
  if (verb === 'SMOVE') return rest.slice(0, 2);
  return rest.slice(0, 1);
}
// Whether a command builds on what a key holds. Every script does, unless it
// is one of the reviewed texts above; so does EVALSHA, whose text is not here.
function buildsOnKey(cmd) {
  const verb = verbOf(cmd);
  if (verb === 'EVALSHA') return true;
  if (verb === 'EVAL') return !REVIEWED_WHOLE_SCRIPTS.has(sha1(String(cmd[1])));
  return INCREMENTAL.has(verb);
}

function isEmptyReply(r) {
  if (r === null || r === undefined) return true;
  if (r === 0) return true;
  if (Array.isArray(r)) return r.length === 0 || r.every((x) => x === null || x === undefined);
  return false;
}
// Whether a reply says the key is absent, by the command's own semantics
// ("check" replies can be empty for a key that exists).
function absentReply(rule, r) {
  if (rule === 'null') return r === null || r === undefined;
  if (rule === 'ttl') return Number(r) === -2;
  if (rule === 'type') return r === 'none';
  return isEmptyReply(r);
}

function bytesEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const isTimeout = (err) => err?.name === 'TimeoutError' || err?.name === 'AbortError';
function errorKind(err, status) {
  if (status) return `HTTP ${status}`;
  if (isTimeout(err)) return 'timeout';
  if (err instanceof SyntaxError) return 'unreadable reply';
  return 'connection failed';
}
const tagged = (message, statusCode) => Object.assign(new Error(message), statusCode ? { statusCode } : {});

// A whole number of milliseconds from the environment, within bounds; a bad
// value stops the proxy at start.
function msEnv(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number of milliseconds from ${min} to ${max}`);
  return n;
}

// A Lua long string holding text (plus a trailing space, so its last bracket
// cannot run into the closing one), at a level the text cannot close.
function luaLong(text) {
  const body = `${text} `;
  let eq = '';
  while (body.includes(`]${eq}]`)) eq += '=';
  return `[${eq}[${body}]${eq}]`;
}
// A script that, in one atomic run, fills the suppression lists with the
// plane's copies, runs the body, and removes those copies again, whatever the
// body did. The body is a script's own text, run as a function, so its KEYS,
// ARGV and return work as before.
function wrapScript({ body, mirrors }) {
  return [
    `local __mirror = cjson.decode(${luaLong(JSON.stringify(mirrors))})`,
    'for _, m in ipairs(__mirror) do',
    "  redis.call('DEL', m[1])",
    "  for i = 1, #m[2], 1000 do redis.call('SADD', m[1], unpack(m[2], i, math.min(i + 999, #m[2]))) end",
    'end',
    `local function __body()\n${body}\nend`,
    'local __ok, __res = pcall(__body)',
    "for _, m in ipairs(__mirror) do redis.call('DEL', m[1]) end",
    "if not __ok then if type(__res) == 'table' and __res.err then return redis.error_reply(__res.err) end return redis.error_reply(tostring(__res)) end",
    'return __res',
  ].join('\n');
}

export function createElf({ client, runCommand, commandForExecution, env = process.env }) {
  const roToken = env.SRH_READONLY_TOKEN || '';
  if (roToken) {
    if (!/^[\x21-\x7e]+$/.test(roToken)) throw new Error('SRH_READONLY_TOKEN must contain only visible ASCII characters without spaces');
    if (roToken === (env.SRH_TOKEN || '')) throw new Error('SRH_READONLY_TOKEN must differ from SRH_TOKEN');
  }
  const sharedUrl = (env.ELF_SHARED_REST_URL || '').replace(/\/+$/, '');
  const sharedToken = env.ELF_SHARED_REST_TOKEN || '';
  if (sharedUrl) {
    new URL(sharedUrl); // a bad URL stops the proxy at start, not on the first read
    if (!/^[\x21-\x7e]+$/.test(sharedToken)) throw new Error('ELF_SHARED_REST_URL needs ELF_SHARED_REST_TOKEN (visible ASCII, no spaces)');
    if (typeof commandForExecution !== 'function') throw new Error('overlay needs the proxy command gate');
  }
  // Cleared by start() for a pod that has run full before.
  let overlay = Boolean(sharedUrl);
  // Deadlines, local work included. The plane gets what is left of the overall
  // one (under the API's own: 1.5 s per command, 3 s for bootstrap's
  // pipelines), at most its own timeout. Local work stops at the API's longest
  // (5 s, its general pipeline timeout).
  const deadlineMs = msEnv(env, 'ELF_OVERLAY_DEADLINE_MS', 1200, 100, 60_000);
  const pipelineDeadlineMs = msEnv(env, 'ELF_OVERLAY_PIPELINE_DEADLINE_MS', 2500, 100, 60_000);
  const localDeadlineMs = msEnv(env, 'ELF_OVERLAY_LOCAL_DEADLINE_MS', 5000, 100, 600_000);
  const timeoutMs = msEnv(env, 'ELF_SHARED_TIMEOUT_MS', 800, 50, 60_000);
  const pipelineTimeoutMs = msEnv(env, 'ELF_SHARED_PIPELINE_TIMEOUT_MS', 1500, 50, 60_000);
  const backoffMs = msEnv(env, 'ELF_SHARED_BACKOFF_MS', 15_000, 0, 3_600_000);
  const MIN_SHARED_MS = 50;
  const overlayOrRo = overlay || Boolean(roToken);
  const published = overlayOrRo
    ? loadPublished(env.ELF_OVERLAY_PUBLISHED_FILE || new URL('./elf-published-keys.json', import.meta.url))
    : { keys: new Set(), families: [] };
  // Families added for tests and operators; never a replacement for the list.
  const extraFamilies = prefixList([], env.ELF_OVERLAY_PUBLISHED_EXTRA);
  const notShared = prefixList(NOT_SHARED, env.ELF_OVERLAY_PRIVATE_EXTRA);
  const isPublished = (k) => published.keys.has(k) || published.families.some((p) => k.startsWith(p)) || extraFamilies.some((p) => k.startsWith(p));
  // An instance's own record, in either form, and staging copies
  // (<key>:staging:<run>) in any family: a publication not yet fenced, or one
  // that was rejected.
  const isPrivate = (k) => anyForm(notShared, k) || keyForms(k).some((f) => f.includes(':staging:'));
  const isRouteStamp = (k) => keyForms(k).some((f) => ROUTE_STAMPS.has(f));
  // A published key only the plane writes (a route's own stamp is the pod's);
  // the revocation set is the plane's whatever the private list says.
  const isSharedOnly = (k) => failsClosed(k) || (typeof k === 'string' && isPublished(k) && anyForm(SHARED_ONLY, k) && !isPrivate(k) && !isRouteStamp(k));
  // Readable from the plane: published and not private, or a suppression list.
  const mayBeShared = (k) => typeof k === 'string' && (failsClosed(k) || (isPublished(k) && !isPrivate(k) && !anyForm(LENGTH_ONLY, k)));
  // As mayBeShared, for one verb: a length or existence of a LENGTH_ONLY key.
  const mayBeSharedFor = (verb, k) => mayBeShared(k) || (typeof k === 'string' && LENGTH_VERBS.has(verb)
    && anyForm(LENGTH_ONLY, k) && isPublished(k) && !isPrivate(k));
  // Whether a command names a suppression list anywhere, as upstream's gate
  // will send it (every argument through String()).
  const namesClosed = (cmd) => cmd.slice(1).some((a) => failsClosed(String(a)));
  // A private prefix may carve exceptions out of a shared-only family, never
  // cover one whole, and never touch the revocation set: both sides in every
  // form, so a deployment-prefixed entry is held to the same rule.
  for (const s of SHARED_ONLY) {
    const closed = FAIL_CLOSED.includes(s);
    const clash = notShared.find((p) => keyForms(p).some((q) => keyForms(s).some((f) => f.startsWith(q) || (closed && q.startsWith(f)))));
    if (clash) throw new Error(`private prefix ${JSON.stringify(clash)} overlaps the shared plane's ${JSON.stringify(s)}`);
  }

  const stats = { local: 0, shared: 0, sharedAbsent: 0, sharedEmpty: 0, sharedErrors: 0, outOfTime: 0, refusedWrites: 0 };
  if (overlay) {
    console.log(`Overlay: reads fall back to the shared store at ${new URL(sharedUrl).host} for ${published.keys.size} published keys and ${published.families.length + extraFamilies.length} families`);
    setInterval(() => {
      if (!Object.values(stats).some(Boolean)) return;
      console.log(`Overlay since last report: local reads ${stats.local}, from shared ${stats.shared}, absent on shared ${stats.sharedAbsent}, empty on shared ${stats.sharedEmpty}, shared errors ${stats.sharedErrors}, out of time ${stats.outOfTime}, refused writes ${stats.refusedWrites}`);
      for (const k of Object.keys(stats)) stats[k] = 0;
    }, 15 * 60 * 1000).unref();
  }

  function checkReadOnly(req) {
    if (!roToken) return false;
    const auth = req.headers.authorization || '';
    return auth.startsWith('Bearer ') && bytesEqual(auth.slice(7), roToken);
  }

  // Each request's own scope: a signal that fires when its caller goes away
  // before the answer, so the overlay sends no write it was still preparing
  // (the API has given up on it, and may be retrying).
  const requestScope = new AsyncLocalStorage();
  const requestSignal = () => requestScope.getStore()?.signal;
  const requestGone = () => requestSignal()?.aborted === true;
  const goneError = () => tagged('Request closed before the command was sent');

  // Method, route (never a key or argument), status, duration and token kind.
  // Called first thing in each request, so it also opens the request's scope.
  function accessLog(req, res, auth) {
    const t0 = Date.now();
    const seg = String(req.url || '/').split('?')[0].split('/').filter(Boolean);
    const route = seg.length === 0 ? '/' : seg[0] === 'pipeline' || seg[0] === 'multi-exec' ? `/${seg[0]}`
      : `/${NAMED.has(up(seg[0])) ? seg[0].toLowerCase() : 'unrecognised'}${seg.length > 1 ? '/…' : ''}`;
    const gone = new AbortController();
    requestScope.enterWith({ signal: gone.signal });
    // A response queued behind another on a pipelined connection gets its
    // own close when the socket goes (measured on Node 24).
    res.on('close', () => {
      if (!res.writableFinished) gone.abort();
      console.log(`${req.method} ${route} ${res.writableFinished ? res.statusCode : 'aborted'} ${Date.now() - t0}ms ${auth}`);
    });
  }

  // JSON bodies; a malformed one is a 400 that never repeats the body.
  function parseBody(text) {
    try {
      return JSON.parse(text);
    } catch {
      throw tagged('Malformed JSON body', 400);
    }
  }

  // Logs and returns name only verbs we know; never caller-supplied text. Each
  // distinct refusal is logged at most once a minute (the counters keep the rest).
  const lastRefusal = new Map();
  function refuse(verb, why, statusCode = 403) {
    const what = `${NAMED.has(verb) ? verb : 'an unrecognised command'} ${why}`;
    if (Date.now() - (lastRefusal.get(what) || 0) > 60_000) {
      if (lastRefusal.size > 500) lastRefusal.clear();
      lastRefusal.set(what, Date.now());
      console.error(`Refused: ${what}`);
    }
    return Object.assign(new Error(`Command not allowed: ${what}`), { statusCode, commandNotAllowed: true });
  }
  const sharedRefusal = (verb) => { stats.refusedWrites++; return refuse(verb, 'building on a key of the shared data plane'); };

  // The read-only token: a key read (or PING) of published keys only.
  function assertReadOnly(args) {
    const verb = verbOf(args);
    if (verb === 'PING') return;
    if (!READS.has(verb)) throw refuse(verb, 'with the read-only token');
    // The revocation list only by its own name: the plane holds no other form.
    const ok = (k) => (failsClosed(k) ? FAIL_CLOSED.includes(k) : mayBeSharedFor(verb, k));
    if (!readKeys(args).every(ok)) throw refuse(verb, 'of a key the shared data plane does not share');
  }

  // Overlay: no write to a shared-only key, by any route. A script's declared
  // suppression lists are mirrored for its run (wrapScript), not written.
  // The mode marker has one writer, start(): every route refuses commands that
  // would change or delete it (a cache purge included), in either mode.
  function protectMode(args) {
    if (!Array.isArray(args) || typeof args[0] !== 'string') return args;
    const verb = args[0].toUpperCase();
    if (!WRITES.has(verb) && verb !== 'DEL' && verb !== 'UNLINK' && verb !== 'RENAME' && verb !== 'RENAMENX') return args;
    const keys = verb === 'RENAME' || verb === 'RENAMENX' ? args.slice(1, 3).map(String) : writtenKeys(args);
    if (keys.some((k) => keyForms(k).includes(MODE_KEY))) throw refuse(verb, "on this pod's mode record");
    return args;
  }

  function guard(args) {
    protectMode(args);
    if (!overlay || !Array.isArray(args) || typeof args[0] !== 'string') return args;
    const verb = args[0].toUpperCase();
    if (!WRITES.has(verb)) return args;
    const keys = writtenKeys(args).filter((k) => !((verb === 'EVAL' || verb === 'EVALSHA') && failsClosed(k)));
    if (keys.some(isSharedOnly)) {
      stats.refusedWrites++;
      throw refuse(verb, 'on a key the shared data plane owns');
    }
    return args;
  }

  let lastWarn = 0;
  let downUntil = 0;
  // One POST /pipeline to the plane. Returns its entries, or null when the
  // plane is unavailable or there is no time left to ask. Only a failure at the
  // plane's own timeout (or any other failure) backs off; running out of a
  // short request budget does not.
  async function sharedPipeline(commands, ms, cap) {
    if (ms < MIN_SHARED_MS) { stats.outOfTime++; return null; }
    if (Date.now() < downUntil || requestGone()) return null;
    let status;
    try {
      const gone = requestSignal();
      const resp = await fetch(`${sharedUrl}/pipeline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sharedToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(commands),
        signal: gone ? AbortSignal.any([AbortSignal.timeout(ms), gone]) : AbortSignal.timeout(ms),
      });
      if (!resp.ok) { status = resp.status; throw new Error('status'); }
      const out = await resp.json();
      if (!Array.isArray(out) || out.length !== commands.length) throw new SyntaxError('shape');
      return out;
    } catch (err) {
      if (requestGone()) return null;
      if (isTimeout(err) && ms < cap) { stats.outOfTime++; return null; }
      downUntil = Date.now() + backoffMs;
      if (Date.now() - lastWarn > 60_000) {
        lastWarn = Date.now();
        console.warn(`Overlay: shared store unavailable (${errorKind(err, status)}); answering from the local store for ${Math.round(backoffMs / 1000)} s`);
      }
      return null;
    }
  }

  // The read and an EXISTS per key, in one transaction: the probes see the
  // state the read saw. Any probe error or reply other than 0 or 1, or a
  // transaction that did not run, leaves ownership unknown: the command fails
  // (with Redis's own error for a command Redis refused at queue time).
  async function readWithProbes(cmd, keys, ctx) {
    const tx = client.multi();
    tx.addCommand(commandForExecution(cmd));
    for (const k of keys) tx.addCommand(['EXISTS', k]);
    let replies;
    try {
      replies = await tx.exec();
    } catch (err) {
      if (!Array.isArray(err?.replies)) {
        if (!ctx?.cancelled && !requestGone()) await runCommand(cmd); // throws Redis's own error for a refused command
        throw err;
      }
      replies = err.replies;
    }
    if (!Array.isArray(replies) || replies.length !== keys.length + 1) throw tagged('Unexpected transaction reply');
    if (replies[0] instanceof Error) throw replies[0];
    const probes = replies.slice(1);
    for (const x of probes) {
      if (x instanceof Error) throw x;
      if (x !== 0 && x !== 1) throw tagged('Unexpected EXISTS reply');
    }
    return { result: replies[0], exists: probes.map((x) => x === 1) };
  }

  // Whether a write would build on a published key: refused (see the header).
  // Published and not private, whichever reads it allows (a length-only key too).
  const buildsOnShared = (cmd) => buildsOnKey(cmd) && writtenKeys(cmd).some((k) => !failsClosed(k) && isPublished(k) && !isPrivate(k));

  // The plane's copies of the suppression lists a script declares: no copy,
  // no run.
  async function fetchMirrors(keys, ms, cap) {
    const replies = await sharedPipeline(keys.map((k) => ['SMEMBERS', canonicalClosed(k)]), ms, cap);
    if (!replies || replies.some((e) => !e || e.error !== undefined || !strArray(e.result))) {
      stats.sharedErrors++;
      throw tagged('Shared store unavailable for a suppression list');
    }
    return keys.map((k, i) => [k, replies[i].result]);
  }

  // A write: guarded, then run as is, or (a script declaring the revocation
  // set) inside a wrapper that mirrors the plane's copy for its run.
  async function runWrite(cmd, ctx) {
    const verb = verbOf(cmd);
    guard(cmd);
    if (buildsOnShared(cmd)) throw sharedRefusal(verb);
    const gated = commandForExecution(cmd);
    const closed = verb === 'EVAL' ? [...new Set(writtenKeys(cmd).filter(failsClosed))] : [];
    if (verb === 'EVALSHA' && writtenKeys(cmd).some(failsClosed)) throw sharedRefusal(verb);
    if (ctx.cancelled || requestGone()) throw goneError();
    if (!closed.length) return client.sendCommand(gated);
    const mirrors = await fetchMirrors(closed, (ctx.writeLeft || ctx.left)(), ctx.cap);
    if (ctx.cancelled || requestGone()) throw goneError();
    return client.sendCommand(['EVAL', wrapScript({ body: String(gated[1]), mirrors }), ...gated.slice(2).map(String)]);
  }

  // The route stamps among keys whose snapshot the pod does not hold: those
  // are the plane's for this read, like a shared-only key.
  async function stampsOnPlane(keys) {
    const stamps = [...new Set(keys.filter((k) => ROUTE_STAMPS.has(k) && mayBeShared(k)))];
    if (!stamps.length) return new Set();
    const held = await Promise.all(stamps.map((k) => client.sendCommand(['EXISTS', ROUTE_STAMPS.get(k)])));
    return new Set(stamps.filter((_, i) => held[i] !== 1));
  }

  // Runs one command locally and decides what (if anything) to ask the plane.
  // Returns { result, miss } where miss is null for a local answer.
  async function runLocal(cmd, ctx) {
    const verb = verbOf(cmd);
    const spec = READS.get(verb);
    if (!spec) {
      // A suppression list is read only by the key reads above (answered by the
      // plane) or inside a script (mirrored); anything else naming one (SSCAN,
      // COPY from it) would see the pod's empty copy.
      if (verb !== 'EVAL' && verb !== 'EVALSHA' && namesClosed(cmd)) {
        throw refuse(verb, 'naming a suppression list');
      }
      if (WRITES.has(verb)) return { result: await runWrite(cmd, ctx), miss: null };
      if (ctx.cancelled || requestGone()) throw goneError();
      return { result: await runCommand(cmd), miss: null };
    }
    const multi = verb === 'MGET' || verb === 'EXISTS';
    const onPlane = await stampsOnPlane(multi ? cmd.slice(1).map(String) : cmd.length > 1 ? [String(cmd[1])] : []);
    const planeOwned = (k) => mayBeShared(k) && (isSharedOnly(k) || onPlane.has(k));
    if (multi) {
      const keys = cmd.slice(1).map(String);
      if (!keys.some((k) => mayBeSharedFor(verb, k))) return { result: await runCommand(cmd), miss: null };
      const { result, exists } = await readWithProbes(cmd, keys, ctx);
      const forced = keys.map(planeOwned);
      if (verb === 'MGET') {
        const slots = keys.map((_, j) => j).filter((j) => forced[j] || (result?.[j] === null && !exists[j] && mayBeSharedFor(verb, keys[j])));
        return { result, miss: slots.length ? { kind: 'mget', ask: ['MGET', ...slots.map((j) => canonicalClosed(keys[j]))], slots, closed: slots.some((j) => failsClosed(keys[j])) } : null };
      }
      const ask = keys.filter((k, j) => forced[j] || (!exists[j] && mayBeSharedFor(verb, k)));
      const present = keys.filter((_, j) => exists[j] && !forced[j]).length;
      return { result, miss: ask.length ? { kind: 'exists', ask: ['EXISTS', ...ask.map(canonicalClosed)], present, max: ask.length, closed: ask.some(failsClosed) } : null };
    }
    const key = cmd.length > 1 ? String(cmd[1]) : null;
    if (key === null || !mayBeSharedFor(verb, key)) return { result: await runCommand(cmd), miss: null };
    const miss = { kind: 'whole', verb, cmd, rule: spec.rule, ask: [verb, canonicalClosed(key), ...cmd.slice(2).map(String)], closed: failsClosed(key) };
    if (planeOwned(key)) {
      // The plane answers; the pod's copy, or its error, is only the fallback.
      try {
        return { result: await runCommand(cmd), miss };
      } catch (err) {
        return { result: undefined, miss: { ...miss, localError: err } };
      }
    }
    if (spec.rule === 'check') {
      const { result, exists } = await readWithProbes(cmd, [key], ctx);
      return { result, miss: exists[0] || !absentReply('check', result) ? null : miss };
    }
    const result = await runCommand(cmd);
    return { result, miss: absentReply(spec.rule, result) ? miss : null };
  }

  // A shared entry, checked for the shape this miss needs. Returns
  // { ok, result } or { ok: false } (then the local answer stands).
  function sharedResult(miss, entry) {
    if (!entry || typeof entry !== 'object' || entry.error !== undefined || !Object.hasOwn(entry, 'result')) return { ok: false };
    const r = entry.result;
    if (miss.kind === 'mget') return Array.isArray(r) && r.length === miss.slots.length && r.every(isNullOrStr) ? { ok: true, result: r } : { ok: false };
    if (miss.kind === 'exists') return isInt(r, 0, miss.max) ? { ok: true, result: r } : { ok: false };
    return READS.get(miss.verb).shape(r, miss.cmd) ? { ok: true, result: r } : { ok: false };
  }

  // Runs commands in order as /pipeline does (each {result} or {error}),
  // deciding each command's ownership as it runs, then answers the misses from
  // the plane in one round trip, within the deadlines.
  async function overlayMany(commands, deadline, cap) {
    const started = Date.now();
    const left = () => Math.min(cap, deadline - (Date.now() - started));
    const out = new Array(commands.length);
    const misses = [];
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      // A read gets what is left of the overall deadline (the API gives up on
      // it then anyway); a write keeps the longer local allowance.
      const elapsed = Date.now() - started;
      const writeLeft = localDeadlineMs - elapsed;
      const remaining = READS.has(verbOf(cmd)) ? Math.min(writeLeft, deadline - elapsed) : writeLeft;
      if (writeLeft <= 0 || requestGone()) {
        const err = writeLeft <= 0 ? tagged('Local store did not answer in time') : goneError();
        for (let j = i; j < commands.length; j++) out[j] = { error: err.message, err };
        break;
      }
      if (remaining <= 0) {
        // Past the read deadline only: this read fails, later writes still run.
        const err = tagged('Local store did not answer in time');
        out[i] = { error: err.message, err };
        continue;
      }
      // A write's plane asks (a script's mirrors) get the write allowance, not
      // the read deadline.
      const writeLeftNow = () => Math.min(cap, localDeadlineMs - (Date.now() - started));
      const ctx = { left, writeLeft: writeLeftNow, cap, cancelled: false };
      try {
        let timer;
        const work = runLocal(cmd, ctx);
        work.catch(() => {});
        const { result, miss } = await Promise.race([work, new Promise((_, reject) => {
          timer = setTimeout(() => { ctx.cancelled = true; reject(tagged('Local store did not answer in time')); }, remaining);
        })]).finally(() => clearTimeout(timer));
        out[i] = { result };
        if (miss) misses.push({ i, ...miss });
        else if (READS.has(verbOf(cmd))) stats.local++;
      } catch (err) {
        out[i] = { error: err.message, err };
      }
    }
    if (!misses.length) return out;
    const replies = await sharedPipeline(misses.map((m) => m.ask), left(), cap);
    for (let n = 0; n < misses.length; n++) {
      const m = misses[n];
      const got = replies ? sharedResult(m, replies[n]) : { ok: false };
      if (!got.ok) {
        stats.sharedErrors++;
        if (m.closed) {
          const err = tagged('Shared store unavailable for a suppression list');
          out[m.i] = { error: err.message, err };
        } else if (m.localError) {
          out[m.i] = { error: m.localError.message, err: m.localError };
        }
        continue;
      }
      if (m.kind === 'mget') {
        const merged = [...out[m.i].result];
        m.slots.forEach((j, x) => { merged[j] = got.result[x]; });
        out[m.i].result = merged;
        if (got.result.every((x) => x === null)) stats.sharedAbsent++; else stats.shared++;
      } else if (m.kind === 'exists') {
        out[m.i].result = m.present + got.result;
        if (got.result === 0) stats.sharedAbsent++; else stats.shared++;
      } else {
        out[m.i] = { result: got.result };
        if (m.rule === 'check' ? isEmptyReply(got.result) : absentReply(m.rule, got.result)) {
          if (m.rule === 'check') stats.sharedEmpty++; else stats.sharedAbsent++;
        } else stats.shared++;
      }
    }
    return out;
  }

  // One command, as POST / and the path routes run it.
  async function run(readOnly, args) {
    if (!readOnly) protectMode(args);
    if (readOnly) {
      assertReadOnly(args);
      if (requestGone()) throw goneError();
      return runCommand(args);
    }
    if (!overlay) return runCommand(args);
    const [r] = await overlayMany([args], deadlineMs, timeoutMs);
    if (r.error !== undefined) throw r.err;
    return r.result;
  }

  // POST /pipeline: as upstream, a per-command {result} or {error}, in order.
  async function pipeline(readOnly, commands) {
    if (!Array.isArray(commands)) throw tagged('Malformed pipeline: expected an array of commands', 400);
    if (readOnly || !overlay) {
      const results = [];
      for (const cmd of commands) {
        if (requestGone()) { results.push({ error: goneError().message }); continue; }
        try {
          if (readOnly) assertReadOnly(cmd);
          else protectMode(cmd);
          results.push({ result: await runCommand(cmd) });
        } catch (err) {
          results.push({ error: err.message });
        }
      }
      return results;
    }
    const refused = commands.map((cmd) => { try { protectMode(cmd); return null; } catch (err) { return err.message; } });
    const ran = await overlayMany(commands.filter((_, i) => refused[i] === null), pipelineDeadlineMs, pipelineTimeoutMs);
    let next = 0;
    return refused.map((msg) => {
      if (msg !== null) return { error: msg };
      const r = ran[next++];
      return r.error !== undefined ? { error: r.error } : { result: r.result };
    });
  }

  // POST /multi-exec, overlay. A transaction runs on the pod's Redis alone,
  // so one naming the revocation set (it would read the pod's empty copy) or
  // building on a published key is refused whole, before anything is queued.
  // Returns what to apply to each queued command (nothing, now: kept so the
  // route's wiring does not change).
  async function checkTransaction(commands) {
    // Applied to each command as it is queued, right before the transaction is
    // sent: nothing is sent for a caller that has gone.
    const asIs = (args) => { if (requestGone()) throw goneError(); return args; };
    if (!overlay || !Array.isArray(commands)) return asIs;
    const cmds = commands.filter((c) => Array.isArray(c) && c.length);
    if (cmds.some(namesClosed)) throw refuse('MULTI', 'naming a suppression list');
    if (cmds.some(buildsOnShared)) throw sharedRefusal('MULTI');
    return asIs;
  }

  // Decided once, before the proxy serves anything. The overlay answers from
  // local copies first, so a store that ever held a full pod's seeded data
  // would mask the plane's fresher data with it; some of that data is also the
  // only copy of a history. So a pod reads from the plane only if it has never
  // run full: its store records the mode it started in, and a store that holds
  // no local copy of a shared key (a new install) starts thin if the plane
  // answers a PING within ELF_PLANE_PROBE_MS, full if not. Once full, the
  // pod stays full until its data is reset. Nothing is deleted. The seeder
  // reads the recorded mode through this proxy, so the two always agree.
  // Redis still loading its snapshot is retried; a store that cannot be read
  // or marked stops the proxy rather than guessing.
  async function decideMode() {
    const mode = await client.get(MODE_KEY);
    // A marker this pod keeps must be one Redis restores: an earlier start
    // (this process or one before it) may have set it and failed to save. A
    // marker about to be replaced is saved by record() instead.
    if (!overlay) {
      if (mode === 'full') await durable();
      else await record('full');
      return;
    }
    if (mode === 'thin' || mode === 'full') await durable();
    if (mode === 'thin') return;
    if (mode !== 'full') {
      let held = false;
      for await (const k of client.scanIterator({ COUNT: 1000 })) {
        for (const key of Array.isArray(k) ? k : [k]) {
          // A thin pod writes no plane-only key, so one of those (a CII
          // history, a freshness record) proves a full run as much as a
          // snapshot does.
          if (key !== MODE_KEY && isPublished(key) && !isPrivate(key)) held = true;
        }
        if (held) break;
      }
      // A new store goes thin only if the plane answers now: the chart names
      // the plane on every cluster, and where there is none, or no policy
      // lets this pod reach it, the pod collects its own data as before.
      if (!held && !(await planeAnswers())) {
        await record('full');
        overlay = false;
        console.log('Overlay: off; the shared store did not answer, so this pod collects its own data');
        return;
      }
      if (!held) {
        await record('thin');
        console.log('Overlay: a new store, so this pod reads from the shared store');
        return;
      }
      await record('full');
    }
    overlay = false;
    console.log('Overlay: off; this pod has run full before, so it collects its own data until its data is reset');
  }
  // Saved before serving (a blocking SAVE, only when the mode changes), so a
  // Redis restart restores the marker with the data. A save already running
  // fails this attempt, and the next one saves again.
  const record = async (mode) => { await client.set(MODE_KEY, mode); await client.save(); };
  // Saves only if Redis holds changes since its last save, which a marker
  // that never got saved would be among. Once per proxy start.
  async function durable() {
    const info = await client.info('persistence');
    const m = /rdb_changes_since_last_save:(\d+)/.exec(info);
    if (!m) throw new Error('no rdb_changes_since_last_save in INFO persistence');
    if (Number(m[1]) > 0) await client.save();
  }
  // A PING through the plane's pipeline route, the one every overlay read
  // uses, within a single read's budget: a plane too slow for reads is no
  // plane. Retried until ELF_PLANE_PROBE_MS has passed, so a plane that is
  // restarting does not make a new pod full for good; no attempt runs, and no
  // answer counts, past that window. Never throws.
  // Both bounded at 40 s, so the probe and the save that follows fit inside
  // start()'s 60 s deadline whatever the timeouts are set to.
  const probeMs = msEnv(env, 'ELF_PLANE_PROBE_MS', 20_000, 0, 40_000);
  // A single read gets the smaller of its timeout and the overall deadline.
  const readMs = Math.min(timeoutMs, deadlineMs, 40_000);
  // start()'s own deadline, less the time to record the mode after the probe.
  let probeDeadline = Infinity;
  async function planeAnswers() {
    // A zero window allows exactly one attempt of a single read's budget.
    const until = Math.min(Date.now() + (probeMs || readMs), probeDeadline);
    let asked = false;
    for (;;) {
      // One clock reading per attempt. Its end is checked again after the
      // reply: a stalled event loop can deliver one after its abort timer
      // should have fired.
      const now = Date.now();
      const ms = Math.min(readMs, until - now);
      // No time for one whole first attempt (Redis took the startup budget, or
      // the process was paused): no answer about the plane, so decide nothing
      // and let the restart ask. Judged on this attempt's own clock reading.
      if (!asked && probeDeadline - now < Math.min(readMs, probeMs || readMs)) throw new Error(NO_PROBE_TIME);
      if (ms <= 0) { if (asked) return false; throw new Error(NO_PROBE_TIME); }
      asked = true;
      const attemptEnd = now + ms;
      try {
        const resp = await fetch(`${sharedUrl}/pipeline`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${sharedToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify([['PING']]),
          signal: AbortSignal.timeout(ms),
        });
        const out = resp.ok ? await resp.json() : null;
        // The same entry check every overlay read applies (sharedResult).
        const e = Array.isArray(out) && out.length === 1 ? out[0] : null;
        if (e && typeof e === 'object' && e.error === undefined && e.result === 'PONG' && Date.now() <= attemptEnd) return true;
      } catch {
        // unreachable, refused or slow: try again while the window lasts
      }
      if (probeMs === 0) return false;
      // Back off up to 2 s, but always leave room for one more whole attempt
      // before the window closes (at least 100 ms apart).
      const left = until - Date.now();
      if (left <= 0) return false;
      const wait = left > readMs ? Math.min(2000, left - readMs) : Math.min(100, left);
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  // Attempts run one after another, each only once the last has failed, so
  // two can never decide at once; past the deadline the proxy stops (its
  // restart starts over) rather than leaving an attempt running.
  async function start() {
    // The plane itself (a read-only token, no overlay) has no mode.
    if (roToken && !overlay) return;
    // Redis runs in its own container and may come back from an older
    // snapshot: on a lost connection, during the decision (the plane probe
    // takes up to ELF_PLANE_PROBE_MS) or after it, this process stops, and
    // its restart decides again before serving.
    client.on('reconnecting', () => {
      console.error('Overlay: lost the connection to Redis; restarting to decide the mode again');
      process.exit(1);
    });
    const deadline = Date.now() + 60_000;
    probeDeadline = deadline - 10_000;
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('no decision within 60 s')), 60_000);
    });
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await Promise.race([decideMode(), expired]);
          break;
        } catch (e) {
          const msg = e && e.message ? e.message : String(e);
          // Out of time for a probe only gets worse on retry: restart now.
          if (msg === 'no decision within 60 s' || msg === NO_PROBE_TIME || Date.now() + 2000 > deadline) throw new Error(`Overlay: could not read or record this pod's mode: ${msg}`);
          console.warn(`Overlay: could not read or record this pod's mode (${msg}); retrying`);
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return { start, checkReadOnly, accessLog, parseBody, run, pipeline, guard, checkTransaction, readOnlyError: (what) => refuse(what, 'with the read-only token') };
}
