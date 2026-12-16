import { readFlowqJson } from "./flowq-config.js";
import { createHash, randomUUID } from "node:crypto";
import { chmod, rename, unlink, writeFile } from "node:fs/promises";
import { z } from "zod";

const SOVOL_NAMES = new Map([
  [8, "S1"],
  [6, "S2"],
  [7, "S3"],
  [10, "S4"],
  [23, "S5"],
  [24, "S6"],
]);
const stateName = z.string().regex(/^[a-z][a-z0-9_ -]{0,63}$/);
const eventSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  feederId: z.string().uuid(),
  printerId: z.number().int().positive(),
  printerURL: z.string().url(),
  observedAt: z.number().finite().positive(),
  beforeA: stateName.nullable(),
  beforeB: stateName.nullable(),
  stateA: stateName.nullable(),
  stateB: stateName.nullable(),
  job: z.object({
    filename: z.string().min(1).max(512),
    duration: z.number().finite().nonnegative(),
  }),
  phase: z.enum(["queued", "sending"]),
  attempts: z.number().int().min(0).max(5),
  nextAttemptAt: z.number().finite(),
});
function feederState(value) {
  if (value === null || value === void 0) return null;
  const text = typeof value === "string" ? value.trim().toLowerCase() : "unknown";
  return stateName.safeParse(text).success && !/password|secret|token|bearer|credential|api[_ -]?key/.test(text)
    ? text
    : "unknown";
}
function feedingPair(a, b) {
  return (
    (feederState(a) === "active" && feederState(b) === "loaded") ||
    (feederState(a) === "loaded" && feederState(b) === "active")
  );
}
function printingJob(status) {
  const stats = status?.print_stats;
  if (
    status?.webhooks?.state !== "ready" ||
    stats?.state !== "printing" ||
    status?.pause_resume?.is_paused !== false ||
    typeof stats.filename !== "string" ||
    !stats.filename ||
    stats.filename.length > 512 ||
    !Number.isFinite(stats.total_duration) ||
    stats.total_duration < 0
  )
    return null;
  return {
    filename: stats.filename,
    duration: stats.total_duration,
  };
}
function samePrintingJob(before, after) {
  return !!before && !!after && before.filename === after.filename && after.duration >= before.duration - 1;
}
/** Resolve only the existing Moonraker Discord notifier; never persist its secret URL. */
function discordDestination(value) {
  if (typeof value !== "string") throw new Error("Existing Discord notifier is unavailable.");
  let source;
  try {
    source = new URL(value);
  } catch {
    throw new Error("Existing Discord notifier is unsupported.");
  }
  const parts = source.pathname.split("/").filter(Boolean);
  if (
    source.protocol !== "discord:" ||
    source.username ||
    source.password ||
    source.port ||
    source.hash ||
    !/^\d{16,24}$/.test(source.hostname) ||
    parts.length !== 1 ||
    !/^[A-Za-z0-9_.-]+$/.test(parts[0])
  )
    throw new Error("Existing Discord notifier is unsupported.");
  const destination = new URL(`https://discord.com/api/webhooks/${source.hostname}/${parts[0]}`);
  const thread = source.searchParams.get("thread") ?? source.searchParams.get("thread_id");
  if (thread) {
    if (!/^\d{16,24}$/.test(thread)) throw new Error("Existing Discord thread is unsupported.");
    destination.searchParams.set("thread_id", thread);
  }
  return destination.href;
}
function transitionMessage(event) {
  const label = (value) => (value === null ? "Unknown" : value.charAt(0).toUpperCase() + value.slice(1));
  const filename = event.job.filename
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/([\\`*_{}\[\]()<>])/g, "\\$1")
    .slice(0, 900);
  return {
    content: "@everyone",
    allowed_mentions: {
      parse: ["everyone"],
      users: [],
      roles: [],
    },
    embeds: [
      {
        title: `SOVOL ${SOVOL_NAMES.get(event.printerId).slice(1)} needs attention`,
        color: 16096779,
        description:
          "Infinity Flow changed from Active/Loaded while this printer was actively printing. Check filament feed and extrusion.",
        fields: [
          {
            name: "Spool A",
            value: `${label(event.beforeA)} → ${label(event.stateA)}`,
            inline: true,
          },
          {
            name: "Spool B",
            value: `${label(event.beforeB)} → ${label(event.stateB)}`,
            inline: true,
          },
          {
            name: "Print",
            value: filename,
          },
        ],
        timestamp: new Date(event.observedAt).toISOString(),
        footer: { text: `Infinity Flow · ${event.id.slice(0, 12)}` },
      },
    ],
  };
}
/** Edge-triggered notification outbox. This class has no printer-control operations. */
var FlowqTransitionNotifier = class {
  settings;
  baseline = /* @__PURE__ */ new Map();
  latest = /* @__PURE__ */ new Map();
  queue = [];
  writing = Promise.resolve();
  flushing = false;
  storageReady = false;
  error = null;
  sent = 0;
  discarded = 0;
  lastSentAt = null;
  status() {
    return {
      configured: !!this.settings,
      enabled: !!this.settings?.enabled,
      storageReady: this.storageReady,
      pending: this.queue.length,
      armedPrinters: [...this.baseline.values()]
        .filter((item) => !!item.job && item.verified && feedingPair(item.stateA, item.stateB))
        .map((item) => item.printerId),
      sent: this.sent,
      discarded: this.discarded,
      lastSentAt: this.lastSentAt,
      error: this.error,
    };
  }
  async configure(settings) {
    if (JSON.stringify(settings) === JSON.stringify(this.settings)) return;
    await this.writing.catch(() => {});
    this.settings = settings;
    this.baseline.clear();
    this.latest.clear();
    this.queue = [];
    this.storageReady = false;
    this.error = null;
    this.writing = Promise.resolve();
    if (!settings?.enabled) return;
    try {
      try {
        const parsed = z
          .object({
            version: z.literal(1),
            queue: z.array(eventSchema).max(100),
          })
          .parse(await readFlowqJson(settings.stateFile));
        this.queue = parsed.queue.filter(
          (event) => event.phase === "queued" && Date.now() - event.observedAt <= 6e4 && event.observedAt <= Date.now(),
        );
        this.discarded += parsed.queue.length - this.queue.length;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      this.storageReady = true;
      await this.persist();
    } catch {
      this.storageReady = false;
      this.error = "Notification state cannot be read or saved; delivery is disabled.";
    }
  }
  async observe(input) {
    if (!this.settings?.enabled || !this.storageReady) return;
    const observation = {
      ...input,
      stateA: feederState(input.stateA),
      stateB: feederState(input.stateB),
    };
    const previous = this.baseline.get(input.feederId);
    this.baseline.set(input.feederId, observation);
    this.latest.set(input.feederId, observation);
    if (
      !input.verified ||
      !input.job ||
      !SOVOL_NAMES.has(input.printerId) ||
      Date.now() - input.observedAt > 1e4 ||
      input.observedAt > Date.now() + 1e3
    ) {
      this.baseline.delete(input.feederId);
      if (this.queue.some((event) => event.feederId === input.feederId)) {
        this.discarded += this.queue.filter((event) => event.feederId === input.feederId).length;
        this.queue = this.queue.filter((event) => event.feederId !== input.feederId);
        await this.persist();
      }
      return;
    }
    if (
      !previous ||
      !previous.verified ||
      !samePrintingJob(previous.job, input.job) ||
      previous.printerId !== input.printerId ||
      previous.printerURL !== input.printerURL ||
      input.observedAt - previous.observedAt > 1e4 ||
      input.observedAt < previous.observedAt ||
      !feedingPair(previous.stateA, previous.stateB) ||
      feedingPair(observation.stateA, observation.stateB)
    )
      return;
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          input.feederId,
          input.printerId,
          previous.observedAt,
          input.observedAt,
          previous.stateA,
          previous.stateB,
          observation.stateA,
          observation.stateB,
          input.job,
        ]),
      )
      .digest("hex");
    if (this.queue.some((event) => event.id === id)) return;
    if (this.queue.length >= 100) {
      this.error = "Notification queue is full.";
      return;
    }
    this.queue.push({
      id,
      feederId: input.feederId,
      printerId: input.printerId,
      printerURL: input.printerURL,
      observedAt: input.observedAt,
      beforeA: previous.stateA,
      beforeB: previous.stateB,
      stateA: observation.stateA,
      stateB: observation.stateB,
      job: input.job,
      phase: "queued",
      attempts: 0,
      nextAttemptAt: 0,
    });
    await this.persist();
  }
  async invalidate() {
    this.baseline.clear();
    this.latest.clear();
    if (this.queue.length) {
      this.discarded += this.queue.length;
      this.queue = [];
      if (this.storageReady) await this.persist();
    }
  }
  eligible(event) {
    const observation = this.latest.get(event.feederId);
    return (
      !!this.settings?.enabled &&
      this.storageReady &&
      Date.now() - event.observedAt <= 6e4 &&
      !!observation?.verified &&
      observation.printerId === event.printerId &&
      observation.printerURL === event.printerURL &&
      Date.now() - observation.observedAt <= 1e4 &&
      samePrintingJob(event.job, observation.job)
    );
  }
  async flush(io) {
    if (this.flushing || !this.settings?.enabled || !this.storageReady) return;
    this.flushing = true;
    try {
      for (const event of [...this.queue]) {
        if (!this.queue.includes(event)) continue;
        if (!this.eligible(event)) {
          await this.drop(event);
          continue;
        }
        if (event.nextAttemptAt > Date.now()) continue;
        try {
          const first = await io.verify(event);
          if (!this.eligible(event) || !samePrintingJob(event.job, first)) {
            await this.drop(event);
            continue;
          }
          const destination = await io.destination(event);
          const final = await io.verify(event);
          if (!this.eligible(event) || !samePrintingJob(first, final)) {
            await this.drop(event);
            continue;
          }
          event.phase = "sending";
          await this.persist();
          if (!this.eligible(event) || !this.queue.includes(event)) continue;
          let response;
          try {
            response = await (io.post ?? postDiscord)(destination, transitionMessage(event));
          } catch {
            this.error = "Discord delivery outcome is unknown; the message will not be repeated.";
            await this.drop(event);
            continue;
          }
          if (response.status >= 200 && response.status < 300) {
            this.sent++;
            this.lastSentAt = Date.now();
            this.error = null;
            await this.drop(event, false);
          } else if (response.status === 429 || response.status >= 500) {
            event.phase = "queued";
            event.attempts++;
            event.nextAttemptAt =
              Date.now() + Math.max(1e3, Math.min(6e4, response.retryAfterMs ?? 5e3 * event.attempts));
            this.error = "Discord delivery was rejected temporarily; retrying only while the same job is printing.";
            if (event.attempts >= 5) await this.drop(event);
            else await this.persist();
          } else {
            this.error = "Discord rejected notification delivery; verify the existing notifier destination.";
            await this.drop(event);
          }
        } catch {
          this.error = "Printer state or existing Discord destination could not be verified.";
          event.phase = "queued";
          event.nextAttemptAt = Date.now() + 5e3;
          await this.persist();
        }
      }
    } finally {
      this.flushing = false;
    }
  }
  async drop(event, discarded = true) {
    if (!this.queue.includes(event)) return;
    this.queue = this.queue.filter((item) => item !== event);
    if (discarded) this.discarded++;
    await this.persist();
  }
  async persist() {
    if (!this.settings?.enabled || !this.storageReady) return;
    const path = this.settings.stateFile,
      data = JSON.stringify({
        version: 1,
        queue: this.queue,
      });
    const operation = this.writing.then(async () => {
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, data, {
          encoding: "utf8",
          mode: 384,
          flag: "wx",
        });
        await rename(temporary, path);
        if (process.platform !== "win32") await chmod(path, 384);
      } finally {
        await unlink(temporary).catch(() => {});
      }
    });
    this.writing = operation;
    try {
      await operation;
    } catch {
      this.storageReady = false;
      this.error = "Notification state cannot be saved; delivery is disabled.";
    }
  }
};
async function postDiscord(destination, body) {
  const url = new URL(destination);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "discord.com" ||
    !/^\/api\/webhooks\/\d+\/[A-Za-z0-9_.-]+$/.test(url.pathname)
  )
    throw new Error("Unsupported Discord destination.");
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5e3),
  });
  const seconds = Number(response.headers.get("retry-after"));
  await response.body?.cancel();
  return {
    status: response.status,
    ...(seconds > 0 && Number.isFinite(seconds) ? { retryAfterMs: seconds * 1e3 } : {}),
  };
}

export {
  FlowqTransitionNotifier,
  SOVOL_NAMES,
  discordDestination,
  feederState,
  feedingPair,
  printingJob,
  samePrintingJob,
  transitionMessage,
};
