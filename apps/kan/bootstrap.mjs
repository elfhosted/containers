// Equivalent of upstream's /app/bootstrap.cjs. Upstream require()s the ESM
// server.js, which needs Node >= 20.19; Alpine's nodejs package is older, so we
// use a dynamic import instead.
//
// 1. Regenerate public/__ENV.js with the runtime NEXT_PUBLIC_* variables
//    (next-runtime-env). The file is symlinked to /tmp for read-only rootfs.
// 2. Start the bundled API, unless KAN_API_URL points at one running elsewhere
//    (for example `/entrypoint.sh api` in another container).
// 3. Start the Next.js standalone server.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const envVars = {};
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith("NEXT_PUBLIC_")) envVars[key] = value;
}
writeFileSync("/tmp/__ENV.js", `self.__ENV = ${JSON.stringify(envVars)};`);

if (!process.env.KAN_API_URL) {
  const port = process.env.API_PORT || "4000";
  const url = `http://127.0.0.1:${port}`;
  const api = spawn(process.execPath, ["/app/api/main.mjs"], {
    // Migrations were already applied by /entrypoint.sh; upstream's own runner
    // looks for a folder this image does not ship.
    env: { ...process.env, API_PORT: port, RUN_MIGRATIONS: "false" },
    stdio: "inherit",
  });
  // Exit with the API so the container restarts instead of serving without one.
  api.on("exit", (code) => process.exit(code || 1));
  process.on("exit", () => api.kill());
  process.env.KAN_API_URL = url;

  // Wait (up to 60s overall, 2s per request) for the API before taking web
  // requests.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const ok = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2_000) }).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

await import("/app/apps/web/server.js");
