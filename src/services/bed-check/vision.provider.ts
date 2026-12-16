import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { getMediaPath } from "@/utils/fs.utils";

export interface BedVisionInput {
  reference: Buffer;
  references?: { id: string; image: Buffer }[];
  frames: Buffer[];
  printerName: string;
  /** Normalized camera coordinates, in order around the visible bed. */
  bedPolygon?: [number, number][];
  /** Separate from confirming empty: requires validating the entire bed view. */
  coverageValidated?: boolean;
}

export interface BedVisionResult {
  result: "clear" | "occupied" | "inconclusive" | "unavailable";
  reason: string;
  provider: string;
  coverageValidated?: boolean;
  metrics?: Record<string, unknown>;
  selectedReferenceId?: string | null;
  /** Private diagnostic image; the orchestration service persists it separately. */
  debugImage?: Buffer;
}

export const BED_VISION_REVISION = "local-bambuddy-opencv-v1";
const PROVIDER = BED_VISION_REVISION;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_DEBUG_BYTES = 256 * 1024;
const DEPENDENCIES = { pillow: "13.0.0", opencv: "4.12.0", numpy: "2.2.6" };

function validPolygon(value: unknown): value is [number, number][] {
  if (!Array.isArray(value) || value.length !== 4) return false;
  if (
    value.some(
      (p) =>
        !Array.isArray(p) ||
        p.length !== 2 ||
        p.some((n) => typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1),
    )
  )
    return false;
  const cross = value.map((a, i) => {
    const b = value[(i + 1) % 4],
      c = value[(i + 2) % 4];
    return (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
  });
  const area =
    Math.abs(value.reduce((sum, p, i) => sum + p[0] * value[(i + 1) % 4][1] - value[(i + 1) % 4][0] * p[1], 0)) / 2;
  return area >= 0.08 - 1e-9 && (cross.every((n) => n > 1e-9) || cross.every((n) => n < -1e-9));
}

/** Diagnostics are bounded numbers/text only; never forward arbitrary analyzer fields. */
function safeMetrics(value: unknown, depth = 0): unknown {
  if (depth > 4) throw new Error("Metrics too deep");
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean" || value === null) return value;
  if (typeof value === "string" && value.length <= 160) return value;
  if (Array.isArray(value) && value.length <= 10) return value.map((entry) => safeMetrics(entry, depth + 1));
  if (value && typeof value === "object" && Object.keys(value).length <= 40) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) throw new Error("Invalid metric name");
        return [key, safeMetrics(entry, depth + 1)];
      }),
    );
  }
  throw new Error("Invalid metrics");
}

/** Local image comparison only. No camera connections, motion or cloud calls. */
export class BedVisionProvider {
  private readonly logger;
  private inspecting = false;
  private readyCache?: { key: string; expires: number; value: { configured: boolean; reason?: string } };

  constructor(loggerFactory: ILoggerFactory) {
    this.logger = loggerFactory(BedVisionProvider.name);
  }

  private runtime() {
    const configured = process.env.FDMM_BED_CHECK_PYTHON;
    const python =
      configured ||
      join(
        getMediaPath(),
        "bed-check",
        "venv-opencv",
        process.platform === "win32" ? "Scripts/python.exe" : "bin/python3",
      );
    return { python, script: fileURLToPath(new URL("./vision-analyzer.py", import.meta.url)) };
  }

  readiness(): { configured: boolean; reason?: string } {
    const { python, script } = this.runtime();
    const key = `${python}|${script}`;
    if (this.readyCache?.key === key && this.readyCache.expires > Date.now()) return this.readyCache.value;
    let value: { configured: boolean; reason?: string };
    if (!isAbsolute(python) || !existsSync(python) || !existsSync(script)) {
      value = { configured: false, reason: "The private local Python runtime or image analyzer is not installed." };
    } else {
      const probe = spawnSync(python, [script, "--self-test"], {
        shell: false,
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 1024,
        encoding: "utf8",
      });
      let compatible = false;
      try {
        const result = JSON.parse(probe.stdout);
        compatible =
          probe.status === 0 &&
          result.ready === true &&
          result.provider === PROVIDER &&
          Object.entries(DEPENDENCIES).every(([name, version]) => result.dependencies?.[name] === version);
      } catch {
        /* Missing or incompatible runtime stays unavailable. */
      }
      value = compatible
        ? { configured: true }
        : {
            configured: false,
            reason:
              "The local analyzer requires Pillow 13.0.0, OpenCV headless 4.12.0.88 and NumPy 2.2.6 in its private runtime.",
          };
    }
    this.readyCache = { key, value, expires: Date.now() + 60000 };
    return value;
  }

  async inspect(input: BedVisionInput): Promise<BedVisionResult> {
    const unavailable = (reason: string): BedVisionResult => ({ result: "unavailable", reason, provider: PROVIDER });
    const references = input.references === undefined ? [{ id: "legacy", image: input.reference }] : input.references;
    if (
      !Array.isArray(references) ||
      references.length < 1 ||
      references.length > 5 ||
      references.some(
        (reference) =>
          !reference ||
          typeof reference.id !== "string" ||
          !/^[a-zA-Z0-9_-]{1,80}$/.test(reference.id) ||
          !Buffer.isBuffer(reference.image),
      ) ||
      new Set(references.map((reference) => reference.id)).size !== references.length ||
      !Array.isArray(input.frames) ||
      input.frames.length < 3 ||
      input.frames.length > 5 ||
      input.frames.some((frame) => !Buffer.isBuffer(frame))
    ) {
      return unavailable("A confirmed reference and three to five fresh camera frames are required.");
    }
    if (input.bedPolygon !== undefined && !validPolygon(input.bedPolygon))
      return unavailable("The calibrated bed region must be a valid convex quadrilateral.");
    const images = [...references.map((reference) => reference.image), ...input.frames];
    if (
      images.some((image) => !image.length || image.length > MAX_IMAGE_BYTES) ||
      images.reduce((sum, image) => sum + image.length, 0) > MAX_TOTAL_BYTES
    ) {
      return unavailable("Camera images are empty or exceed the local analyzer's size limits.");
    }
    if (input.frames.every((frame) => frame.equals(input.frames[0]))) {
      return {
        result: "inconclusive",
        reason: "The camera returned identical frames; capture freshness cannot be verified.",
        provider: PROVIDER,
        coverageValidated: false,
      };
    }
    const ready = this.readiness();
    if (!ready.configured) return unavailable(ready.reason!);
    if (this.inspecting) return unavailable("The local image analyzer is busy. Retry the bed check.");
    this.inspecting = true;
    const { python, script } = this.runtime();
    const request = JSON.stringify({
      references: references.map((reference) => ({ id: reference.id, image: reference.image.toString("base64") })),
      frames: input.frames.map((frame) => frame.toString("base64")),
      bedPolygon: input.bedPolygon,
      coverageValidated: input.coverageValidated === true,
    });
    try {
      return await new Promise<BedVisionResult>((resolve) => {
        let settled = false;
        let stdout = "";
        let stderrBytes = 0;
        const child = spawn(python, [script], { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        const finish = (result: BedVisionResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          finish(unavailable("The local image analysis timed out. The bed was not confirmed clear."));
        }, 20000);
        child.stdout.on("data", (data: Buffer) => {
          if (settled) return;
          stdout += data.toString("utf8");
          if (Buffer.byteLength(stdout) > 400 * 1024) {
            child.kill();
            finish(unavailable("The local image analyzer returned an invalid response."));
          }
        });
        child.stderr.on("data", (data: Buffer) => {
          if (settled) return;
          stderrBytes += data.length;
          if (stderrBytes > 8192) {
            child.kill();
            finish(unavailable("The local image analyzer failed. Check its installed runtime."));
          }
        });
        child.on("error", () => finish(unavailable("The local image analyzer could not be started.")));
        child.stdin.on("error", () => {
          /* A failed child may close stdin before its exit event. */
        });
        child.on("close", (code) => {
          if (settled) return;
          if (code !== 0) {
            this.logger.warn("Local bed image analyzer exited without a result; no bed clearance was granted.");
            finish(unavailable("The local image analyzer failed. Check its installed runtime."));
            return;
          }
          try {
            const value = JSON.parse(stdout);
            if (
              !["clear", "occupied", "inconclusive", "unavailable"].includes(value.result) ||
              typeof value.reason !== "string" ||
              !value.reason ||
              value.reason.length > 2000
            )
              throw new Error("Invalid result");
            if (
              value.selectedReferenceId !== undefined &&
              value.selectedReferenceId !== null &&
              !references.some((r) => r.id === value.selectedReferenceId)
            )
              throw new Error("Unknown reference");
            if (value.result === "clear" && !references.some((r) => r.id === value.selectedReferenceId))
              throw new Error("Missing selected reference");
            const metrics =
              value.metrics === undefined ? undefined : (safeMetrics(value.metrics) as Record<string, unknown>);
            if (
              metrics &&
              (Array.isArray(metrics) || typeof metrics !== "object" || JSON.stringify(metrics).length > 16384)
            )
              throw new Error("Invalid metrics");
            let debugImage: Buffer | undefined;
            if (value.debugImageBase64 !== undefined) {
              if (
                typeof value.debugImageBase64 !== "string" ||
                value.debugImageBase64.length > Math.ceil(MAX_DEBUG_BYTES / 3) * 4 ||
                !/^[A-Za-z0-9+/]+={0,2}$/.test(value.debugImageBase64)
              )
                throw new Error("Invalid diagnostic image");
              debugImage = Buffer.from(value.debugImageBase64, "base64");
              if (
                debugImage.length > MAX_DEBUG_BYTES ||
                debugImage.length < 4 ||
                debugImage.toString("base64") !== value.debugImageBase64 ||
                debugImage[0] !== 255 ||
                debugImage[1] !== 216 ||
                debugImage.at(-2) !== 255 ||
                debugImage.at(-1) !== 217
              )
                throw new Error("Invalid diagnostic image");
            }
            const parsed: BedVisionResult = {
              result: value.result,
              reason: value.reason,
              provider: PROVIDER,
              coverageValidated: input.coverageValidated === true && validPolygon(input.bedPolygon),
              ...(metrics ? { metrics } : {}),
              ...(value.selectedReferenceId !== undefined ? { selectedReferenceId: value.selectedReferenceId } : {}),
              ...(debugImage ? { debugImage } : {}),
            };
            // A provider implementation must never bypass incomplete coverage.
            if (value.result === "clear" && (!input.coverageValidated || !input.bedPolygon)) {
              finish({
                ...parsed,
                result: "inconclusive",
                reason: "The visible comparison area looks unchanged, but bed coverage has not been validated.",
                provider: PROVIDER,
                coverageValidated: false,
              });
            } else finish(parsed);
          } catch {
            finish(unavailable("The local image analyzer returned an invalid response."));
          }
        });
        child.stdin.end(request);
      });
    } finally {
      this.inspecting = false;
    }
  }
}
