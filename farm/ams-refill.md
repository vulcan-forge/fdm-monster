# AMS settings for B9, B10 and B11

## Choose a slot color

1. On the printer grid, open **… → AMS settings** on an idle printer. Confirm the
   name and the physical order of all four spools. The editor reads the printer
   when opened. **Refresh** discards unsaved changes.
2. Select the actual profile for each manual spool. Click its color and
   tap a named color button. Only that slot changes in the draft. Choose the
   same color and profile for matching spools.
3. Turn **Auto Refill** on for backups or off for independent slots. Leave the other printers unchecked for a single
   printer. Checking another printer copies all supported manual assignments
   and the switch, including unchanged source values. The review lists only
   differences. Check every destination against its physical spools.
4. Choose **Save**. For profile changes or multiple printers, choose
   **Review changes** and check the printer names, profiles and colors.
   **Apply** sends each printer its own changes. Check for **Settings confirmed**.
5. In **Choose print filament**, select AMS and map each sliced filament to
   one starting slot. Any compatible spool can be a backup, regardless of
   position. Replenish empty slots between jobs.

The editor supports Generic PLA, PETG, ABS and ASA, plus untagged Bambu PLA
Basic. The latter can set the printer's Bambu brand flag even for a manual
spool. Editing a branded slot requires a supported preset and nozzle range,
an explicit zero tag ID and no active spool UUID. RFID spools and empty
slots remain protected. Use Bambu Studio for other profiles. A missing
Auto Refill report disables the switch.

## What the printer controls

The printer handles mid-print runout. With Auto Refill enabled, it looks for
another compatible spool when the current spool runs out. No pair setup is
needed. Use the same profile and exact color for identical spools. Similar
shades can have different values. Never relabel different materials to force
a match. FDM Monster checks the preset, material, exact RGBA color and nozzle
range when looking for a replacement at job start.

For new AMS selections made with Auto Refill on, the job stores an optional
`refillKeys` array aligned with the original sliced filament indices. Each key
describes the spool selected by the operator, including a deliberate color
override. At dispatch an empty starting slot can use the first loaded exact
match only when Auto Refill is still on. A different spool in an occupied
selected slot blocks the start. Review the assignment in that case. A missing
key leaves the existing occupied-slot check in force. Older jobs, external
spools and other printers keep their previous behavior. No database migration
or new background process is required.

## Scope and failure handling

- The existing farm allowlist requires a Bambu printer named B9, B10 or B11
  with a P1S serial prefix of `01P`. The editor supports one four-slot AMS at
  position A. Operators and admins use `GET` and `PUT /api/v2/ams-settings/:id`
  with the database ID. Demo writes are blocked.
- A fresh full report supplies a revision tied to the printer and spool state.
  The server checks the enabled device and active connection, revision, idle
  state and protected slots before writing. No action runs at startup.
- The adapter sends only status requests, `ams_filament_setting` for selected
  slots and `print_option.auto_switch_filament` for the switch. It checks
  fresh reports before changing the switch and after the write. A delayed
  report can cause another read. Writes are never automatically retried.
- Changes across slots or printers are not atomic. On an unconfirmed result,
  refresh that printer, inspect each slot and correct only the remaining
  differences. To undo, reapply the original profiles, colors and switch.
  Reverting the server alone does not undo printer settings.

## Build, release and verification

Follow the [farm build and deployment instructions](README.md). Run the
server tests, `node farm/build-client.mjs --test` after the server build and
`node farm/smoke.mjs`. The smoke test loads the packaged dashboard and release
metadata in temporary storage. No printer connection is needed.

Publish the built `dist/farm-client` contents as `MEDIA_PATH/client-dist/dist`
at cutover. Place `dist/farm-releases/company-ams-refill-fix.json` beside that
directory in `MEDIA_PATH/client-dist`. Preserve its client `package.json`
(version 2.4.2), existing manifests and receipts. The monitor reads both
client and server package versions on each scan.
The release entry is tied to the built index hash. The monitor records the
observation time unless the deployment supplies an installation timestamp.
Before reverting to older software, drain or reselect pending AMS jobs whose
options contain `refillKeys`. Older versions enforce a strict options schema.

Start with one idle printer. Record its original settings, compare the readback
and groups in Bambu Studio, then supervise a short print using a nearly empty
spool and a matching loaded peer. Check both colors and reverse the starting
slots. Confirm a queued job with an empty selected slot uses its matching
peer and stops if that peer is unavailable. Verify external-spool selection
and that unrelated printer tiles have no AMS settings action. Expand to the
other two printers only after the hardware checks pass.

Protocol references are Bambu Studio's [device command implementation](https://github.com/bambulab/BambuStudio/blob/master/src/slic3r/GUI/DeviceManager.cpp)
and [P1S filament profiles](https://github.com/bambulab/BambuStudio/tree/master/resources/profiles/BBL/filament),
plus the [Bambuddy printer flag implementation](https://github.com/maziggy/bambuddy/blob/main/backend/app/services/bambu_mqtt.py).
