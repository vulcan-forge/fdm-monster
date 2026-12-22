// Overlay only the farm changes on the matching upstream client source.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const revision = "53213c6642f1e3e245a53135c207f14cdfcc772b";
const builds = join(root, ".build");
mkdirSync(builds, { recursive: true });
const client = mkdtempSync(join(builds, "client-"));
execFileSync(
  "git",
  [
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    "2.4.2",
    "https://github.com/fdm-monster/fdm-monster-client-next.git",
    client,
  ],
  { stdio: "inherit" },
);
if (execFileSync("git", ["rev-parse", "HEAD"], { cwd: client, encoding: "utf8" }).trim() !== revision) {
  throw new Error("Unexpected upstream dashboard revision");
}
cpSync(join(root, "farm/client/src"), join(client, "src"), { recursive: true });
if (process.argv.includes("--test")) cpSync(join(root, "farm/client/test"), join(client, "test"), { recursive: true });

function yarn(...args) {
  execFileSync(process.execPath, [".yarn/releases/yarn-4.14.1.cjs", ...args], {
    cwd: client,
    stdio: "inherit",
    env: { ...process.env, YARN_ENABLE_SCRIPTS: "false", SENTRY_AUTH_TOKEN: "" },
  });
}
yarn("install", "--immutable");
yarn("build");
if (process.argv.includes("--test")) yarn("vitest", "run", "--environment", "jsdom");
cpSync(join(client, "dist"), join(root, "dist/farm-client"), { recursive: true });
// The monitor publishes the entry only after the matching dashboard is served.
const manifest = "company-ams-refill-fix.json";
const release = JSON.parse(readFileSync(join(root, "farm/releases", manifest), "utf8"));
release.clientIndexHash = createHash("sha256")
  .update(readFileSync(join(client, "dist/index.html")))
  .digest("hex");
mkdirSync(join(root, "dist/farm-releases"), { recursive: true });
writeFileSync(join(root, "dist/farm-releases", manifest), JSON.stringify(release, null, 2) + "\n");
