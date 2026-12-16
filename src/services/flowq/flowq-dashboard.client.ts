import axios, { type AxiosInstance } from "axios";
import { chmod, lstat, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { readFlowqJson } from "./flowq-config";

export const FLOWQ_API_ORIGIN = "https://api.infinityflow3d.com";
const sessionSchema = z.object({ access_token: z.string().min(1).optional(), refresh_token: z.string().min(1) });
const tokenResponseSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional() });
const devicesSchema = z.array(
  z.object({
    id: z.string().uuid(),
    name: z.string().max(256),
    online: z.boolean(),
    state_a: z.string().max(100).nullable(),
    state_b: z.string().max(100).nullable(),
    mac_address: z.string().optional(),
    firmware_version: z.string().optional(),
  }),
);
export type FlowqDevice = z.infer<typeof devicesSchema>[number];
export type FlowqSession = z.infer<typeof sessionSchema>;

/** Public errors deliberately omit response bodies, headers and request configuration. */
export class FlowqConnectionError extends Error {
  constructor(
    public readonly code:
      | "authentication"
      | "rate_limit"
      | "connection"
      | "invalid_response"
      | "session_file"
      | "identity_mismatch"
      | "configuration"
      | "busy",
    public readonly retryAfterMs?: number,
  ) {
    super(
      {
        authentication: "FlowQ sign-in expired or credentials were rejected; sign in again.",
        rate_limit: "FlowQ rate limit reached.",
        connection: "FlowQ could not be reached.",
        invalid_response: "FlowQ returned an unsupported status response.",
        session_file: "FlowQ session file is missing, invalid or cannot be saved.",
        identity_mismatch:
          "This FlowQ account does not contain the configured S1+ hardware. The previous connection was retained.",
        configuration:
          "FlowQ feeder configuration is missing, invalid or changed during sign-in. The previous connection was retained.",
        busy: "A FlowQ sign-in is already in progress.",
      }[code],
    );
  }
}

export class FlowqDashboardClient {
  private session?: FlowqSession;
  private http: AxiosInstance;

  constructor(private readonly sessionFile: string) {
    this.http = axios.create({
      baseURL: FLOWQ_API_ORIGIN,
      timeout: 5000,
      maxRedirects: 0,
      maxContentLength: 1024 * 1024,
    });
  }

  async login(email: string, password: string): Promise<void> {
    try {
      const response = await this.http.post("/api/v1/identity/login", { email, password });
      const tokens = sessionSchema.parse(tokenResponseSchema.parse(response.data));
      await this.persist(tokens);
    } catch (error) {
      throw this.safeError(error);
    }
  }

  /** Stage credentials and verify device ownership before replacing a working session. */
  async loginAndVerifyDevices(
    email: string,
    password: string,
    verify: (devices: FlowqDevice[]) => Promise<void>,
  ): Promise<FlowqDevice[]> {
    try {
      const response = await this.http.post("/api/v1/identity/login", { email, password });
      const tokens = sessionSchema.parse(tokenResponseSchema.parse(response.data));
      const devicesResponse = await this.http.get("/api/v1/s1plus/devices", {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });
      const devices = this.parseDevices(devicesResponse.data);
      await verify(devices);
      await this.persist(tokens);
      return devices;
    } catch (error) {
      throw this.safeError(error);
    }
  }

  async devices(): Promise<FlowqDevice[]> {
    try {
      this.session ??= sessionSchema.parse(await readFlowqJson(this.sessionFile));
    } catch {
      throw new FlowqConnectionError("session_file");
    }
    try {
      if (!this.session.access_token) await this.refresh();
      let response;
      try {
        response = await this.requestDevices();
      } catch (error) {
        if (!this.isUnauthorized(error)) throw error;
        await this.refresh();
        response = await this.requestDevices();
      }
      return this.parseDevices(response.data);
    } catch (error) {
      throw this.safeError(error);
    }
  }

  private parseDevices(data: unknown): FlowqDevice[] {
    const parsed = devicesSchema.safeParse(data);
    if (!parsed.success || new Set(parsed.data.map((device) => device.id)).size !== parsed.data.length) {
      throw new FlowqConnectionError("invalid_response");
    }
    return parsed.data;
  }

  private requestDevices() {
    return this.http.get("/api/v1/s1plus/devices", {
      headers: { Authorization: `Bearer ${this.session!.access_token}` },
    });
  }

  private async refresh(): Promise<void> {
    // Re-read in case the local sign-in helper replaced an expired session.
    try {
      this.session = sessionSchema.parse(await readFlowqJson(this.sessionFile));
    } catch {
      throw new FlowqConnectionError("session_file");
    }
    const response = await this.http.post("/api/v1/identity/token/refresh", {
      refresh_token: this.session.refresh_token,
    });
    const parsed = tokenResponseSchema.safeParse(response.data);
    if (!parsed.success) throw new FlowqConnectionError("invalid_response");
    await this.persist({
      access_token: parsed.data.access_token,
      refresh_token: parsed.data.refresh_token ?? this.session.refresh_token,
    });
  }

  private async persist(session: FlowqSession): Promise<void> {
    const temporary = `${this.sessionFile}.${randomUUID()}.tmp`;
    try {
      try {
        const existing = await lstat(this.sessionFile);
        if (existing.isSymbolicLink() || !existing.isFile()) throw new Error("Invalid session file.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await writeFile(temporary, JSON.stringify(session), { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(temporary, this.sessionFile);
      if (process.platform !== "win32") await chmod(this.sessionFile, 0o600);
      this.session = session;
    } catch {
      throw new FlowqConnectionError("session_file");
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  private isUnauthorized(error: unknown): boolean {
    return axios.isAxiosError(error) && [401, 403, 498].includes(error.response?.status ?? 0);
  }

  private safeError(error: unknown): FlowqConnectionError {
    if (error instanceof FlowqConnectionError) return error;
    if (this.isUnauthorized(error)) return new FlowqConnectionError("authentication");
    if (axios.isAxiosError(error) && error.response?.status === 429) {
      const header = error.response.headers["retry-after"];
      const seconds = Number(header);
      const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(header)) - Date.now();
      return new FlowqConnectionError(
        "rate_limit",
        Number.isFinite(milliseconds) && milliseconds > 0 ? Math.min(3600000, milliseconds) : undefined,
      );
    }
    if (error instanceof z.ZodError) return new FlowqConnectionError("invalid_response");
    return new FlowqConnectionError("connection");
  }
}
