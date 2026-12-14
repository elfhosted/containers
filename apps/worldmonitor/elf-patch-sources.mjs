// Build-time edits to upstream's files. Each is an exact replacement with an
// expected count, so an upstream change fails the build instead of silently
// undoing the edit.
import { readFileSync, writeFileSync } from 'node:fs';

function edit(file, edits, append = '') {
  let src = readFileSync(file, 'utf8');
  for (const { from, to, count } of edits) {
    const found = src.split(from).length - 1;
    if (found !== count) {
      console.error(`elf-patch-sources: ${file}: expected ${count} of ${JSON.stringify(from)}, found ${found}`);
      process.exit(1);
    }
    src = src.split(from).join(to);
  }
  writeFileSync(file, src + append);
}

const hostOf = "(() => { try { return new URL(feedUrl).hostname; } catch { return 'invalid'; } })()";

// The API sidecar logs no query strings: a feed URL is logged by host only,
// and the traffic log by route, with brief hashes, user ids and webhook
// subscriber ids replaced (the same templates as nginx's access log).
// Without a Convex bridge, interest registration and YouTube names would go
// to upstream's hosted API with the caller's cookies: answer 503 instead.
edit('/app/local-api-server.mjs', [
  { from: '(url=${JSON.stringify(feedUrl)})', to: '(host=${' + hostOf + '})', count: 2 },
  { from: '${entry.method} ${entry.path} →', to: '${entry.method} ${__elfRoute(entry.path)} →', count: 1 },
  { from: "path: entry.path?.split('?')[0] ?? entry.path,", to: 'path: __elfRoute(entry.path),', count: 1 },
  { from: "    if (!convexUrl) {\n      const cloudUrl = new URL(requestUrl);",
    to: "    if (!convexUrl && context.mode === 'docker') return json({ error: 'Registration service unavailable' }, 503);\n    if (!convexUrl) {\n      const cloudUrl = new URL(requestUrl);", count: 1 },
  { from: "  if (requestUrl.pathname === '/api/youtube/live') {\n",
    to: "  if (requestUrl.pathname === '/api/youtube/live') {\n    if (context.mode === 'docker') return json({ error: 'YouTube video lookup unavailable' }, 503);\n", count: 1 },
], String.raw`
function __elfRoute(p) {
  return String(p ?? '').split('?')[0].replace(/\/{2,}/g, '/')
    .replace(/^\/api\/brief\/public\/.*/, '/api/brief/public/:hash')
    .replace(/^\/api\/brief\/carousel\/.*/, '/api/brief/carousel/:id')
    .replace(/^\/api\/brief\/(?!public\/|carousel\/)[^/]+\/.*/, '/api/brief/:id')
    .replace(/^\/api\/v2\/shipping\/webhooks\/.*/, '/api/v2/shipping/webhooks/:id');
}
`);

// The widget agent talks to this pod's relay, never upstream's hosted proxy
// (it would send the relay secret, the widget key and the conversation).
edit('/app/api/widget-agent.js', [
  { from: 'var RELAY_BASE = "https://proxy.worldmonitor.app";', to: 'var RELAY_BASE = "http://127.0.0.1:3004";', count: 1 },
]);

// The relay's warm-pings, widget session and widget data reads go to this
// pod's own API (API_BASE_URL, else the dashboard on 127.0.0.1:8080), never
// to upstream's hosted one. Its feed and OpenSky logs carry the host only.
edit('/opt/worldmonitor/scripts/ais-relay.cjs', [
  {
    from: "'https://api.worldmonitor.app/",
    to: "(process.env.API_BASE_URL || 'http://127.0.0.1:8080') + '/",
    count: 5,
  },
  { from: "'[Relay] OpenSky request (MISS):', openskyUrl);", to: "'[Relay] OpenSky request (MISS):', __elfHost(openskyUrl));", count: 1 },
  { from: 'OpenSky upstream ${upstreamStatus} for ${openskyUrl},', to: 'OpenSky upstream ${upstreamStatus} for ${__elfHost(openskyUrl)},', count: 1 },
  { from: "'[Relay] RSS request (MISS):', feedUrl);", to: "'[Relay] RSS request (MISS):', __elfHost(feedUrl));", count: 1 },
  { from: '`[Relay] Following redirect to: ${redirectUrl}`', to: '`[Relay] Following redirect to: ${__elfHost(redirectUrl)}`', count: 1 },
  { from: "'[Relay] RSS 304 revalidated:', feedUrl);", to: "'[Relay] RSS 304 revalidated:', __elfHost(feedUrl));", count: 1 },
  { from: 'RSS upstream ${response.statusCode} for ${feedUrl} ', to: 'RSS upstream ${response.statusCode} for ${__elfHost(feedUrl)} ', count: 1 },
  { from: 'RSS timeout for ${feedUrl} ', to: 'RSS timeout for ${__elfHost(feedUrl)} ', count: 1 },
  // Flight and NOTAM searches: counts and statuses, not the callsign, box,
  // locations or provider response bodies.
  { from: ' hits for "${callsignFilter}"`', to: ' hits`', count: 1 },
  { from: ' flights for bbox ${lamin},${lomin},${lamax},${lomax}`', to: ' flights`', count: 1 },
  { from: ' bytes for ${locations}`', to: ' bytes`', count: 1 },
  { from: ' — ${errBody.slice(0, 200)}`', to: '`', count: 3 },
  { from: 'Unexpected response shape: ${JSON.stringify(data).slice(0, 200)}`', to: 'Unexpected response shape`', count: 1 },
  { from: ' — ${body.slice(0, 200)}`', to: '`', count: 1 },
  { from: ' — ${text.slice(0, 150)}`', to: '`', count: 1 },
  // A provider body that is not JSON reaches the log inside the parse error's
  // message (V8 quotes part of the text, with or without ellipses): every
  // console call drops the quote, and anything quoted before it on the line.
  {
    from: '#!/usr/bin/env node\n',
    to: String.raw`#!/usr/bin/env node
// elf-log-redact-start
{ const r = (s) => String(s).replace(/(?:\.\.\.)?"[\s\S]*"(?:\.\.\.)? is not valid JSON/g, '<response> is not valid JSON');
  for (const l of ['log', 'info', 'warn', 'error', 'debug']) {
    const o = console[l].bind(console);
    console[l] = (...a) => o(...a.map((x) => (typeof x === 'string' ? r(x) : x instanceof Error ? r(x.stack || x) : x)));
  } }
// elf-log-redact-end
`,
    count: 1,
  },
], "\nfunction __elfHost(u) { try { return new URL(String(u)).hostname; } catch { return 'invalid'; } }\n");
// Seeders and the relay's digest helper fall back to the local dashboard too.
for (const f of ['seed-china-decision-signals.mjs', 'seed-insights.mjs', 'seed-resilience-scores.mjs', 'verify-import-hhi-coverage.mjs']) {
  edit(`/opt/worldmonitor/scripts/${f}`, [
    { from: "process.env.API_BASE_URL || 'https://api.worldmonitor.app'", to: "process.env.API_BASE_URL || 'http://127.0.0.1:8080'", count: 1 },
  ]);
}
// The advisories seeder fetches its feeds through this pod's relay.
edit('/opt/worldmonitor/scripts/seed-security-advisories.mjs', [
  { from: "process.env.RELAY_URL || 'https://proxy.worldmonitor.app'", to: "process.env.RELAY_URL || 'http://127.0.0.1:3004'", count: 1 },
]);
edit('/opt/worldmonitor/scripts/lib/classify-digest-request.cjs', [
  { from: 'const DEFAULT_CLASSIFY_API_BASE = `https://${DEFAULT_CLASSIFY_API_HOST}`;', to: "const DEFAULT_CLASSIFY_API_BASE = 'http://127.0.0.1:8080';", count: 1 },
]);

// API handlers: no search text or request URLs in their warnings, and no
// analytics script in server-rendered brief pages.
edit('/app/api/symbol-search.js', [
  { from: ' for q="${q}"`', to: '`', count: 2 },
]);
edit('/app/api/aviation/v1/[rpc].js', [
  { from: '`[Travelpayouts] ${resp.status} for ${url}`', to: "`[Travelpayouts] ${resp.status}`", count: 1 },
]);
for (const f of ['/app/api/brief/public/[hash].js', '/app/api/brief/[userId]/[issueDate].js']) {
  edit(f, [{ from: "var UMAMI_LOADER = '<script", to: "var UMAMI_LOADER = '' && '<script", count: 1 }]);
}

edit('/opt/worldmonitor/scripts/_widget-data-policy.cjs', [
  {
    from: "const API_ORIGIN = 'https://api.worldmonitor.app';",
    to: "const API_ORIGIN = new URL(process.env.API_BASE_URL || 'http://127.0.0.1:8080').origin;",
    count: 1,
  },
]);

// Upstream's REST proxy allows EVAL only for script texts pinned in its own
// copy, which lags the scripts its seeders send (v2.11.11: bundle turns,
// country history, scorecards, supply vulnerability). Here the proxy, Redis
// and every caller are one tenant's pod, on 127.0.0.1 with a per-pod token,
// so ELF_REDIS_REST_ALLOW_EVAL=1 lets any script through. Every other command
// stays on the allowlist.
edit('/opt/redis-rest/redis-rest-proxy.mjs', [
  {
    from: 'function isAllowedEval(args) {\n',
    to: "function isAllowedEval(args) {\n  if (process.env.ELF_REDIS_REST_ALLOW_EVAL === '1') return args.length >= 2;\n",
    count: 1,
  },
]);
