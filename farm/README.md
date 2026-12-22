# Vulcan farm build

This fork integrates the deployed server customizations with FDM Monster 2.1.2.
The dashboard overlay in `farm/client/src` is relative to upstream
[client 2.4.2](https://github.com/fdm-monster/fdm-monster-client-next/tree/53213c6642f1e3e245a53135c207f14cdfcc772b).
The build verifies that revision before copying the changed files. Each client build
uses a fresh directory under `.build`. Those directories are disposable after the build.

## Build and verify

Use Node 24 with Git and Yarn 4. Run these commands from a fresh checkout with no
production configuration. The first build needs access to GitHub and the package registry.

```sh
yarn install --immutable
yarn build:farm
node farm/smoke.mjs
yarn test
yarn tsc
node node_modules/typescript/bin/tsc --noEmit
```

`build:farm` bundles the server and custom dashboard into `dist`. For a client
test run, use `node farm/build-client.mjs --test` after the server build.
The smoke test uses an in-memory database, separate media, safe mode, and no
registered printers. The ordinary server-only build clears the output directory.
The server serves an installed `MEDIA_PATH/client-dist/dist` first, then
`dist/farm-client`, then the upstream fallback client. Check the served index
and assets when updating a site that already has a dashboard.

## Private configuration

Pass the following variables through the service environment before Node starts.
Keep these values, the database, printer credentials, feeder sessions, camera
images, deployment receipts and uploaded files outside the repository.

- Set `FDMM_B1_PRINTER_URL`, `FDMM_B1_STREAM_URL` and `FDMM_B1_SNAPSHOT_URL` to the
  verified printer and assigned camera endpoints. Missing values leave the
  identity check unavailable. The local analyzer reads `FDMM_BED_CHECK_PYTHON`
  or the existing media virtual environment. Run the analyzer with
  `--self-test` and check its JSON readiness flag before enabling enforcement.
- Set `FDMM_S1_MAC` through `FDMM_S12_MAC` to the verified hardware addresses.
  Unconfigured beds are ineligible. Review the enrolled IDs, names and network
  scope in `src/services/power/sovol-bed-io.ts` before using another installation.
- FlowQ reads `FLOWQ_FEEDER_CONFIG_FILE` when configured. Verify mapping identity,
  session health and dry-run status before relying on notifications.
- Keep the existing database and media paths. Preserve the power, clearance,
  camera, alarm and change-log stores. Preserve the local release manifests.

## AMS settings

See [AMS setup and verification](ams-refill.md) for the B9, B10 and B11 slot
editor, Auto Refill, queue behavior and supervised rollout checks. The client
build packages the matching change-log manifest in `dist/farm-releases`.
Publish it alongside the matching dashboard as described in that guide.

## Deployment

A Git push does not switch a running service. Build in a separate checkout and
verify the server, dashboard and host dependencies together. Take consistent
SQLite backups and record current service paths and artifact hashes. Check
uploads, active jobs, queued or uncertain attempts, reservations and group
heating before a planned cutover. Keep a single active dispatch process.
Verify the dashboard, socket updates and printer telemetry after the switch.
Keep the previous code and environment available for rollback.

The source was recovered from deployed maps, JavaScript and earlier source
backups. Some erased types were reconstructed. The active JavaScript takes
precedence over older source maps. The camera analysis includes the Bambuddy
license and adaptation notice. The Bambu message catalog records its source URLs
and versions. The separate phone helper and printer firmware have independent
release cycles.
