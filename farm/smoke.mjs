// Run a fresh, isolated boot without loading the farm database or scheduling jobs.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import request from "supertest";

const dir = mkdtempSync(join(tmpdir(), "fdmm-smoke-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_PATH: dir,
  DATABASE_FILE: ":memory:",
  MEDIA_PATH: join(dir, "media"),
  SAFEMODE_ENABLED: "true",
  ENABLE_PROMETHEUS_METRICS: "false",
  ENABLE_LOKI_LOGGING: "false",
  DISABLE_SWAGGER_OPENAPI: "true",
});
const { createStaticLogger } = await import("../dist/handlers/logging/static.logger.js");
createStaticLogger({ enableFileLogs: false });
const { setupServer } = await import("../dist/server.core.js");
const { setupEnvConfig } = await import("../dist/server.env.js");
setupEnvConfig();
const { httpServer, container } = await setupServer();
await container.resolve("serverHost").boot(httpServer, false, false);
const html = readFileSync(new URL("../dist/farm-client/index.html", import.meta.url), "utf8");
const api = request(httpServer);
const page = await api.get("/printer-grid").set("Accept", "text/html").expect(200);
assert.equal(page.text, html);
for (const [, path] of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
  await api.get(path).expect(200);
}
const history = await container.resolve("changeLogService").history();
assert.ok(history.entries.length);
const state = await container.resolve("powerService").state();
assert.equal(state.enabled, false);
assert.equal(state.attempts.length, 0);
console.log("Isolated boot, dashboard assets, release history and empty dispatch queue verified.");
process.exit(0);
