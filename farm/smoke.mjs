// Run a fresh, isolated boot without loading the farm database or scheduling jobs.
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
// Simulate publishing the matching dashboard and metadata in a separate, disposable store.
const { ChangeLogService } = await import("../dist/services/change-log/change-log.service.js");
const { LoggerFactory } = await import("../dist/handlers/logger-factory.js");
const monitor = new ChangeLogService(LoggerFactory());
const clientPath = join(dir, "release-preview");
cpSync(new URL("../dist/farm-client", import.meta.url), join(clientPath, "dist"), { recursive: true });
cpSync(new URL("../dist/farm-releases", import.meta.url), clientPath, { recursive: true });
cpSync(
  new URL("../node_modules/@fdm-monster/client-next/package.json", import.meta.url),
  join(clientPath, "package.json"),
);
await monitor.initialize({
  basePath: join(dir, "preview-log"),
  clientPath,
  serverPath: fileURLToPath(new URL("../", import.meta.url)),
  settleMs: 0,
});
for (let scan = 0; scan < 3; scan++) await monitor.checkForUpdates();
const releases = (await monitor.history()).entries.filter(
  (entry) => entry.title === "Choose a color for each AMS slot",
);
assert.equal(releases.length, 1);
monitor.close();
const state = await container.resolve("powerService").state();
assert.equal(state.enabled, false);
assert.equal(state.attempts.length, 0);
console.log("Isolated boot, dashboard assets, release history and empty dispatch queue verified.");
process.exit(0);
