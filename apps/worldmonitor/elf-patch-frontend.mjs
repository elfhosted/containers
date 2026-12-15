// Build-time edits to upstream's dashboard source, before vite builds it. Each
// is an exact replacement with an expected count, so an upstream change fails
// the build instead of silently undoing the edit.
//
// Dashboard switching (World, Tech, Finance, Commodity, Energy, Happy): on
// worldmonitor.app each dashboard is its own subdomain, so the switcher links
// to upstream's sites. On localhost and in the desktop app upstream switches
// in place instead: it stores the choice in the browser and reloads. A tenant's
// instance has one address, so it switches in place too.
import { readFileSync, writeFileSync } from 'node:fs';

function edit(file, edits) {
  let src = readFileSync(file, 'utf8');
  for (const { from, to, count } of edits) {
    const found = src.split(from).length - 1;
    if (found !== count) {
      console.error(`elf-patch-frontend: ${file}: expected ${count} of ${JSON.stringify(from)}, found ${found}`);
      process.exit(1);
    }
    src = src.split(from).join(to);
  }
  writeFileSync(file, src);
}

const isLocalDev = "const isLocalDev = location.hostname === 'localhost' || location.hostname === '127.0.0.1';";

// Read the stored choice on any host (the subdomain checks above it still
// come first, and never match a tenant's address).
edit('src/config/variant.ts', [
  { from: "  if (h === 'localhost' || h === '127.0.0.1') {\n", to: '  if (h) {\n', count: 1 },
]);
// Switch by storing and reloading, not by leaving for upstream's subdomain.
edit('src/app/event-handlers.ts', [
  { from: isLocalDev, to: 'const isLocalDev = true;', count: 2 },
]);
edit('src/app/mobile-primary-nav.ts', [
  { from: isLocalDev, to: 'const isLocalDev = true;', count: 1 },
]);
edit('src/app/panel-layout.ts', [
  {
    from: "const local = this.ctx.isDesktopApp || location.hostname === 'localhost' || location.hostname === '127.0.0.1';",
    to: 'const local = true;',
    count: 1,
  },
]);
