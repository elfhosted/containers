// Build-time edits to upstream's Redis REST proxy (docker/redis-rest-proxy.mjs).
// Each is an exact replacement with an expected count, so an upstream change
// fails the build instead of silently undoing the edit.
//   node elf-patch-redis-rest.mjs [path]   (default: the image's copy)
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2] || '/opt/redis-rest/redis-rest-proxy.mjs';
let src = readFileSync(file, 'utf8');
function edit(from, to, count) {
  const found = src.split(from).length - 1;
  if (found !== count) {
    console.error(`elf-patch-redis-rest: ${file}: expected ${count} of ${JSON.stringify(from)}, found ${found}`);
    process.exit(1);
  }
  src = src.split(from).join(to);
}

// Upstream allows EVAL only for script texts pinned in its own copy, which
// lags the scripts its seeders send (v2.11.11: bundle turns, country history,
// scorecards, supply vulnerability). ELF_REDIS_REST_ALLOW_EVAL=1 lets any script
// through where the proxy, Redis and every caller holding the token are one
// pod's (or one data plane's). The read-only token never runs EVAL. Every
// other command stays on the allowlist.
edit(
  'function isAllowedEval(args) {\n',
  "function isAllowedEval(args) {\n  if (process.env.ELF_REDIS_REST_ALLOW_EVAL === '1') return args.length >= 2;\n",
  1,
);

// PTTL is a read upstream's API sends (api/_humanitarian-retention.js) but its
// allowlist lacks, so that pipeline fails as a whole; TTL is already allowed.
edit("  'TTL', 'EXPIRE', 'EXPIREAT', 'PEXPIRE', 'EXISTS', 'TYPE',\n", "  'TTL', 'PTTL', 'EXPIRE', 'EXPIREAT', 'PEXPIRE', 'EXISTS', 'TYPE',\n", 1);

// The read-only token and the tenant overlay (elf-redis-overlay.mjs, beside this
// file). Loaded after runCommand, so it runs every command through upstream's
// own gate.
edit(
  'async function runCommand(args) {\n  return client.sendCommand(commandForExecution(args));\n}\n',
  "async function runCommand(args) {\n  return client.sendCommand(commandForExecution(args));\n}\n" +
    "const __elf = (await import('./elf-redis-overlay.mjs')).createElf({ client, runCommand, commandForExecution });\n" +
    "await __elf.start();\n",
  1,
);
// Which token the request carried: the full one, the read-only one, or none;
// and one access line per request (method, route, status, duration, token
// kind; never a key, argument or body).
edit(
  '  if (!checkAuth(req)) {\n',
  '  const __elfReadOnly = !checkAuth(req) && __elf.checkReadOnly(req);\n' +
    "  __elf.accessLog(req, res, __elfReadOnly ? 'read-only' : checkAuth(req) ? 'full' : 'none');\n" +
    '  if (!__elfReadOnly && !checkAuth(req)) {\n',
  1,
);
// Request bodies: a malformed one is a 400 that never repeats the body.
edit('JSON.parse(await readBody(req))', '__elf.parseBody(await readBody(req))', 3);
// POST /, and the GET and POST path routes: one command each.
edit('const result = await runCommand(body);', 'const result = await __elf.run(__elfReadOnly, body);', 1);
edit('const result = await runCommand(parts);', 'const result = await __elf.run(__elfReadOnly, parts);', 2);
// POST /pipeline: the same per-command {result} or {error}, misses answered
// from the shared store in one round trip.
edit(
  '      const results = [];\n' +
    '      for (const cmd of commands) {\n' +
    '        try {\n' +
    '          const result = await runCommand(cmd);\n' +
    '          results.push({ result });\n' +
    '        } catch (err) {\n' +
    '          results.push({ error: err.message });\n' +
    '        }\n' +
    '      }\n',
  '      const results = await __elf.pipeline(__elfReadOnly, commands);\n',
  1,
);
// POST /multi-exec: never with the read-only token (refused before the body
// is read), and in the overlay never a partial copy of a plane-held key.
edit(
  "    if (req.method === 'POST' && req.url === '/multi-exec') {\n",
  "    if (req.method === 'POST' && req.url === '/multi-exec') {\n      if (__elfReadOnly) throw __elf.readOnlyError('MULTI');\n",
  1,
);
edit('      const multi = client.multi();\n', '      const __elfTx = await __elf.checkTransaction(commands);\n      const multi = client.multi();\n', 1);
// POST /multi-exec, overlay: the write guard (shared-only keys) applies inside
// transactions too, and a command building on a key the plane holds is queued
// inside the overlay's atomic check. A refusal is tagged, so the route answers 403.
edit('          queuedCommand = commandForExecution(cmd);\n', '          queuedCommand = __elfTx(__elf.guard(commandForExecution(cmd)));\n', 1);
// Nothing else may call runCommand directly, or it would skip the read-only
// check: the five call sites above are all of them.
if (src.split('await runCommand(').length - 1 !== 0) {
  console.error('elf-patch-redis-rest: a runCommand call is left unrouted');
  process.exit(1);
}

writeFileSync(file, src);
