import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import type { PowerMeterInput, PowerMeterProvider, PowerReading } from "./power.types";

export function normalizeMac(value: unknown): string {
  if (typeof value !== "string") throw new Error("Meter did not report its hardware MAC address.");
  const mac = value.replace(/[:-]/g, "").toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(mac) || /^0+$/.test(mac) || /^F+$/.test(mac))
    throw new Error("Meter reported an invalid hardware MAC address.");
  return mac;
}

export function isPrivateIPv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Only a LAN origin is accepted. A command, credentials, redirect or arbitrary path is never accepted from UI input. */
export function normalizeMeterHost(host: string): string {
  if (typeof host !== "string" || !host.trim() || host.length > 260)
    throw new Error("Enter a local meter IP address or hostname.");
  const raw = host.trim();
  const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error("Meter address must be a plain HTTP or HTTPS LAN address without a path or credentials.");
  if (isIP(url.hostname) && !isPrivateIPv4(url.hostname)) throw new Error("Meter must use a private LAN IPv4 address.");
  if (
    !isIP(url.hostname) &&
    (!/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/.test(url.hostname) ||
      url.hostname.toLowerCase() === "localhost")
  )
    throw new Error("Enter a valid local meter hostname.");
  return url.origin;
}

interface JsonReply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}
export interface MeterRequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  secretKey?: string;
}
export type MeterTransport = (
  origin: string,
  path: string,
  authorization?: string,
  options?: MeterRequestOptions,
) => Promise<JsonReply>;

/** DNS is resolved and pinned for each request; public/loopback results and redirects are rejected. */
export const lanMeterRequest: MeterTransport = async (origin, path, authorization, options) => {
  const url = new URL(normalizeMeterHost(origin));
  const addresses = isIP(url.hostname)
    ? [{ address: url.hostname, family: 4 }]
    : await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some((entry) => !isPrivateIPv4(entry.address)))
    throw new Error("Meter hostname must resolve exclusively to private LAN IPv4 addresses.");
  const address = addresses[0].address;
  const payload = options?.body === undefined ? undefined : JSON.stringify(options.body);
  return await new Promise<JsonReply>((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      {
        protocol: url.protocol,
        hostname: address,
        port: url.port || undefined,
        path,
        method: options?.method || "GET",
        servername: isIP(url.hostname) ? undefined : url.hostname,
        headers: {
          Host: url.host,
          Accept: "application/json",
          ...(authorization ? { Authorization: authorization } : {}),
          ...(options?.secretKey ? { "x-secret-key": options.secretKey } : {}),
          ...(payload === undefined
            ? {}
            : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
        },
        timeout: 4000,
      },
      (response) => {
        const code = response.statusCode || 0;
        if (code >= 300 && code < 400) {
          response.resume();
          reject(new Error("Meter redirects are not allowed. Use its direct LAN address."));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 262144) {
            request.destroy(new Error("Meter response is too large."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            const body = Buffer.concat(chunks).toString("utf8");
            resolve({ status: code, headers: response.headers, body: body ? JSON.parse(body) : null });
          } catch {
            reject(new Error("Meter returned invalid JSON. Check its LAN address and device type."));
          }
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("Meter did not respond within 4 seconds.")));
    request.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code || "";
      reject(
        new Error(
          [
            "DEPTH_ZERO_SELF_SIGNED_CERT",
            "SELF_SIGNED_CERT_IN_CHAIN",
            "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
            "CERT_HAS_EXPIRED",
            "ERR_TLS_CERT_ALTNAME_INVALID",
          ].includes(code)
            ? "Meter HTTPS certificate could not be verified. For Swidget Local, explicitly enable HTTP Access during provisioning and use its http:// LAN address, or install a trusted device certificate."
            : "Cannot reach the meter on the LAN.",
        ),
      );
    });
    request.end(payload);
  });
};

export function shellyDigest(
  challenge: string,
  path: string,
  password: string,
  cnonce = randomBytes(12).toString("hex"),
): string {
  if (!/^Digest\s/i.test(challenge)) throw new Error("Meter authentication challenge is unsupported.");
  const fields: Record<string, string> = {};
  for (const match of challenge.matchAll(/([\w-]+)=(?:"([^"]*)"|([^,\s]+))/g))
    fields[match[1].toLowerCase()] = match[2] ?? match[3];
  if (
    !fields.realm ||
    !fields.nonce ||
    !fields.qop
      ?.split(",")
      .map((value) => value.trim())
      .includes("auth")
  )
    throw new Error("Meter digest authentication challenge is incomplete.");
  const algorithm = (fields.algorithm || "SHA-256").toUpperCase();
  if (!["SHA-256", "MD5"].includes(algorithm)) throw new Error("Meter digest authentication algorithm is unsupported.");
  const hash = (value: string) =>
    createHash(algorithm === "MD5" ? "md5" : "sha256")
      .update(value)
      .digest("hex");
  const nc = "00000001";
  const response = hash(
    `${hash(`admin:${fields.realm}:${password}`)}:${fields.nonce}:${nc}:${cnonce}:auth:${hash(`GET:${path}`)}`,
  );
  const quoted = (value: string) => JSON.stringify(value);
  return `Digest username="admin", realm=${quoted(fields.realm)}, nonce=${quoted(fields.nonce)}, uri=${quoted(path)}, algorithm=${algorithm}, response="${response}", qop=auth, nc=${nc}, cnonce=${quoted(cnonce)}${fields.opaque ? `, opaque=${quoted(fields.opaque)}` : ""}`;
}

function numeric(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100000)
    throw new Error(`Meter returned an invalid ${label}.`);
  return value;
}

export class LanPowerMeterProvider implements PowerMeterProvider {
  private deviceLocks = new Map<string, Promise<void>>();
  private swidgetStateTimes = new Map<string, number>();
  constructor(
    private readonly transport: MeterTransport = lanMeterRequest,
    private readonly now: () => number = Date.now,
  ) {}

  private async withDeviceLock<T>(meter: PowerMeterInput, action: () => Promise<T>): Promise<T> {
    if (meter.driver !== "swidget") return await action();
    const key = normalizeMeterHost(meter.host);
    const previous = this.deviceLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.deviceLocks.set(key, current);
    await previous.catch(() => {});
    try {
      return await action();
    } finally {
      release();
      if (this.deviceLocks.get(key) === current) this.deviceLocks.delete(key);
    }
  }

  private async json(meter: PowerMeterInput, path: string, options?: MeterRequestOptions): Promise<any> {
    const origin = normalizeMeterHost(meter.host);
    const requestOptions = meter.driver === "swidget" ? { ...options, secretKey: meter.password } : options;
    if (meter.driver === "swidget" && path === "/api/v1/state" && this.transport === lanMeterRequest) {
      // Manufacturer recommends no more than two state polls per second. The
      // per-origin device lock also keeps requests and manual writes sequential.
      const previous = this.swidgetStateTimes.get(origin);
      if (previous !== undefined) {
        const delay = Math.max(0, 500 - (performance.now() - previous));
        if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
      this.swidgetStateTimes.set(origin, performance.now());
    }
    let response = requestOptions
      ? await this.transport(origin, path, undefined, requestOptions)
      : await this.transport(origin, path);
    if (response.status === 401 && meter.driver === "shelly" && meter.password) {
      const challenge = response.headers["www-authenticate"];
      response = await this.transport(
        origin,
        path,
        shellyDigest(Array.isArray(challenge) ? challenge[0] : challenge || "", path, meter.password),
      );
    }
    if (response.status === 401 || response.status === 403) throw new Error("Meter password was rejected.");
    if (response.status !== 200 || response.body?.error)
      throw new Error("Meter request failed. Check its device type, password and LAN address.");
    return response.body;
  }

  private tasmotaPath(meter: PowerMeterInput, command: string): string {
    const query = new URLSearchParams({ cmnd: command });
    if (meter.password) {
      query.set("user", meter.username || "admin");
      query.set("password", meter.password);
    }
    return `/cm?${query}`;
  }

  async read(meter: PowerMeterInput): Promise<PowerReading> {
    return await this.withDeviceLock(meter, () => this.readDevice(meter));
  }

  private async readDevice(meter: PowerMeterInput): Promise<PowerReading> {
    const channel = meter.channel ?? 0;
    if (!Number.isInteger(channel) || channel < 0 || channel > 7) throw new Error("Invalid meter output channel.");
    if (meter.driver === "shelly") {
      const info = await this.json(meter, "/rpc/Shelly.GetDeviceInfo");
      const mac = normalizeMac(info.mac);
      if (meter.expectedMac && mac !== normalizeMac(meter.expectedMac))
        throw new Error("Meter identity does not match the saved MAC address. Check its IP assignment.");
      const status = await this.json(meter, `/rpc/Switch.GetStatus?id=${channel}`);
      if (typeof status.output !== "boolean") throw new Error("Meter did not report its relay state.");
      return {
        watts: numeric(status.apower, "wattage"),
        mac,
        relayOn: status.output,
        sampledAt: this.now(),
        ...(status.voltage === undefined ? {} : { voltage: numeric(status.voltage, "voltage") }),
      };
    }
    if (meter.driver === "swidget") {
      // Public local API: https://docs.swidget.com/ . HTTP must be explicitly
      // enabled by local provisioning; HTTPS always retains normal certificate validation.
      const summary = await this.json(meter, "/api/v1/summary");
      const mac = normalizeMac(summary?.mac);
      if (meter.expectedMac && mac !== normalizeMac(meter.expectedMac))
        throw new Error("Meter identity does not match the saved MAC address. Check its IP assignment.");
      if (!Array.isArray(summary?.host?.components) || (summary.host.error !== undefined && summary.host.error !== 0))
        throw new Error("Swidget did not report a healthy host component list.");
      const matching = summary.host.components.filter((value: any) => String(value?.id) === String(channel));
      if (
        matching.length !== 1 ||
        !Array.isArray(matching[0].functions) ||
        !["power", "toggle"].every((value) => matching[0].functions.includes(value))
      )
        throw new Error(
          "Selected Swidget outlet must report both power measurement and on/off control. Select the controllable outlet (component 0 on a standard receptacle).",
        );
      const state = await this.json(meter, "/api/v1/state");
      if (!state?.host?.components || Array.isArray(state.host.components))
        throw new Error("Swidget returned an invalid host state.");
      const component = state.host.components[String(channel)];
      const relay = typeof component?.toggle?.state === "string" ? component.toggle.state.toUpperCase() : "";
      if (!["ON", "OFF"].includes(relay)) throw new Error("Swidget did not report a verifiable outlet on/off state.");
      return {
        watts: numeric(component?.power?.current, "wattage"),
        mac,
        relayOn: relay === "ON",
        sampledAt: this.now(),
      };
    }
    if (meter.driver !== "tasmota") throw new Error("Unsupported meter driver.");
    const status = await this.json(meter, this.tasmotaPath(meter, "Status 0"));
    const watts = status?.StatusSNS?.ENERGY?.Power;
    const power = Array.isArray(watts) ? watts[channel] : channel === 0 ? watts : undefined;
    const relay = status?.StatusSTS?.[`POWER${channel + 1}`] ?? (channel === 0 ? status?.StatusSTS?.POWER : undefined);
    if (relay !== "ON" && relay !== "OFF") throw new Error("Meter did not report its relay state.");
    return {
      watts: numeric(power, "wattage"),
      mac: normalizeMac(status?.StatusNET?.Mac),
      relayOn: relay === "ON",
      sampledAt: this.now(),
      ...(status?.StatusSNS?.ENERGY?.Voltage === undefined
        ? {}
        : { voltage: numeric(status.StatusSNS.ENERGY.Voltage, "voltage") }),
    };
  }

  async switch(meter: PowerMeterInput, on: boolean): Promise<PowerReading> {
    return await this.withDeviceLock(meter, () => this.switchDevice(meter, on));
  }

  private async switchDevice(meter: PowerMeterInput, on: boolean): Promise<PowerReading> {
    // Verify pinned identity immediately before any write. No retry of a switch command.
    const before = await this.readDevice(meter);
    if (!meter.expectedMac || before.mac !== normalizeMac(meter.expectedMac))
      throw new Error("Meter identity does not match. Power was not switched.");
    if (before.relayOn === on) return before;
    if (meter.driver === "shelly")
      await this.json(meter, `/rpc/Switch.Set?id=${meter.channel ?? 0}&on=${on ? "true" : "false"}`);
    else if (meter.driver === "swidget")
      await this.json(meter, "/api/v1/command", {
        method: "POST",
        body: { host: { components: { [String(meter.channel ?? 0)]: { toggle: { state: on ? "ON" : "OFF" } } } } },
      });
    else await this.json(meter, this.tasmotaPath(meter, `Power${(meter.channel ?? 0) + 1} ${on ? "ON" : "OFF"}`));
    const after = await this.readDevice(meter);
    if (after.mac !== before.mac || after.relayOn !== on)
      throw new Error(
        "Power switch command was sent, but its result could not be verified. Check the device before retrying.",
      );
    return after;
  }
}
