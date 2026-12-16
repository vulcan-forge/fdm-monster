export interface RestSample {
  target: number;
  idle: boolean;
  recoveryPending: boolean | null;
  restTarget: number | null;
  /** MCU clock in seconds, as reported by toolhead.estimated_print_time. */
  uptime: number;
  printing: boolean;
  /** null if Moonraker's command history could not be verified. */
  commandedCooldown?: boolean | null;
  cooldownCommandAt?: number | null;
}

export interface RestMemory {
  sampledAt: number;
  uptime: number;
  target: number;
  printing: boolean;
  manualCooldown: boolean;
  coldSince: number | null;
  acknowledgedCooldown?: number | null;
}

const stableIdleMs = 60_000;
const maxObservationGapMs = 90_000;

/** The newest relevant journal entry wins. Moonraker returns entries oldest first. */
export function latestCooldownEntry<T extends { type: string; message: string }>(entries: T[]): T | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const { type, message } = entries[i];
    if (type === "response" && /^\/\/\s*Bed held at [\d.]+ C for the next print\s*$/i.test(message)) return null;
    if (type !== "command") continue;
    const lines = message.toUpperCase().split(/\r?\n/);
    for (let j = lines.length - 1; j >= 0; j--) {
      const line = lines[j].split(";")[0].trim();
      if (/^TURN_OFF_HEATERS\b/.test(line)) return entries[i];
      if (/^(?:FIRMWARE_RESTART|RESTART|SDCARD_PRINT_FILE|_VULCAN_KEEP_WARM|START_PRINT)\b/.test(line)) return null;
      if (/^M(?:140|190)\b/.test(line)) {
        const value = line.match(/\s[SR]\s*([+-]?[\d.]+)/)?.[1];
        return value === undefined || Number(value) === 0 ? entries[i] : null;
      }
      if (/^SET_HEATER_TEMPERATURE\b/.test(line) && /\sHEATER=["']?HEATER_BED["']?(?:\s|$)/.test(line)) {
        const value = line.match(/\sTARGET=["']?([+-]?[\d.]+)/)?.[1];
        return value === undefined || Number(value) === 0 ? entries[i] : null;
      }
    }
  }
  return null;
}

export function currentJournalAllowsRest(
  sample: Pick<RestSample, "commandedCooldown" | "cooldownCommandAt">,
  acknowledged?: number | null,
): boolean {
  if (sample.commandedCooldown === null) return false;
  if (!sample.commandedCooldown) return true;
  return typeof acknowledged === "number" && Number.isFinite(acknowledged) && acknowledged === sample.cooldownCommandAt;
}

export function rearmRest(sample: RestSample, now: number, acknowledgedCooldown: number | null): RestMemory {
  const initial = observeRest(undefined, sample, now);
  const armed = { ...initial, manualCooldown: false, acknowledgedCooldown };
  return observeRest(armed, sample, now);
}

export function observeRest(previous: RestMemory | undefined, sample: RestSample, now: number): RestMemory {
  const gapMs = previous ? now - previous.sampledAt : Infinity;
  const validClock = Number.isFinite(sample.uptime) && sample.uptime >= 0;
  // Across a disconnect, an MCU reboot can still leave a larger uptime
  // than the last reading. A new MCU cannot be older than the gap itself.
  const rebooted =
    !!previous &&
    validClock &&
    (sample.uptime + 1 < previous.uptime ||
      (sample.uptime <= gapMs / 1000 && previous.uptime + gapMs / 1000 - sample.uptime > 10));

  let manualCooldown = previous?.manualCooldown ?? false;
  let acknowledgedCooldown = previous?.acknowledgedCooldown ?? null;
  if (sample.printing || sample.target > 0) {
    manualCooldown = false;
    acknowledgedCooldown = null;
  } else if (sample.commandedCooldown === true && !currentJournalAllowsRest(sample, acknowledgedCooldown)) {
    manualCooldown = true;
  } else if (
    sample.idle &&
    sample.target === 0 &&
    previous &&
    previous.target > 0 &&
    !previous.printing &&
    validClock &&
    !rebooted
  ) {
    // Preserve a locally requested heater-off. A new job or deliberate
    // positive bed target arms resting again, including after an FDMM restart.
    manualCooldown = true;
  }
  const coldIdle =
    sample.idle &&
    !sample.printing &&
    sample.recoveryPending === false &&
    sample.commandedCooldown !== null &&
    sample.target === 0 &&
    validClock &&
    sample.restTarget !== null &&
    Number.isFinite(sample.restTarget) &&
    sample.restTarget > 0 &&
    sample.restTarget <= 60 &&
    !manualCooldown;
  const continuous = previous && gapMs >= 0 && gapMs <= maxObservationGapMs && !rebooted;
  return {
    sampledAt: now,
    uptime: sample.uptime,
    target: sample.target,
    printing: sample.printing,
    manualCooldown,
    acknowledgedCooldown,
    coldSince: coldIdle ? (continuous ? (previous.coldSince ?? now) : now) : null,
  };
}

export function restRequested(memory: RestMemory): boolean {
  return memory.coldSince !== null && memory.sampledAt - memory.coldSince >= stableIdleMs;
}
