import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { constants, mkdirSync, readFileSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { getMediaPath, superRootPath } from "@/utils/fs.utils";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { ChangeLogEntry, ChangeLogResponse } from "./change-log.types";
import { BadRequestException } from "@/exceptions/runtime.exceptions";

const Sqlite = createRequire(import.meta.url)("better-sqlite3");
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const MAX_MANIFESTS = 100;
const MAX_CODE_FILES = 2000;
const MAX_SCAN_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES = 200;
type Notes = Pick<ChangeLogEntry, "title" | "summary" | "bullets" | "type">;
interface Release {
  key: string;
  clientHash?: string;
  serverHashes: Record<string, string>;
  notes?: Notes;
  minor: boolean;
  occurredAt?: string;
}
interface Snapshot {
  build: string;
  clientHash: string;
  serverHashes: Record<string, string>;
  releases: Release[];
}
interface MonitorState {
  initialized: boolean;
  build: string;
  pending: { fingerprint: string; since: number } | null;
  updatedAt: string;
  lastCheckedAt: string;
  monitorStatus: "starting" | "ready" | "unavailable";
  lastSuccessfulCheckAt: string | null;
}
export interface ChangeLogOptions {
  basePath?: string;
  clientPath?: string;
  serverPath?: string;
  now?: () => number;
  settleMs?: number;
}

/** Observes published local software, never printer activity or private configuration. */
export class ChangeLogService {
  private db: any;
  private clientPath = "";
  private serverPath = "";
  private now: () => number = Date.now;
  private settleMs = 20000;
  private running?: Promise<void>;
  private cache = new Map<string, { stamp: string; hash: string }>();
  private readonly logger;

  constructor(loggerFactory: ILoggerFactory) {
    this.logger = loggerFactory(ChangeLogService.name);
  }

  async initialize(options: ChangeLogOptions = {}): Promise<void> {
    if (this.db) return;
    this.now = options.now || Date.now;
    this.settleMs = options.settleMs ?? 20000;
    this.clientPath = resolve(options.clientPath || join(getMediaPath(), "client-dist"));
    this.serverPath = resolve(options.serverPath || superRootPath());
    const directory = options.basePath || join(getMediaPath(), "change-log");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const database = new Sqlite(join(directory, "change-log.sqlite"));
    try {
      database.pragma("journal_mode = WAL");
      database.pragma("synchronous = FULL");
      database.pragma("busy_timeout = 5000");
      database.exec(
        "CREATE TABLE IF NOT EXISTS entries(id TEXT PRIMARY KEY,occurredAt TEXT NOT NULL,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS seen(kind TEXT NOT NULL,key TEXT NOT NULL,PRIMARY KEY(kind,key)); CREATE TABLE IF NOT EXISTS metadata(id INTEGER PRIMARY KEY,data TEXT NOT NULL);",
      );
      database.exec(
        "CREATE TABLE IF NOT EXISTS read_receipts(reader TEXT NOT NULL,entryId TEXT NOT NULL,readAt TEXT NOT NULL,PRIMARY KEY(reader,entryId)); CREATE INDEX IF NOT EXISTS idx_change_log_read_entry ON read_receipts(entryId);",
      );
      const timestamp = this.iso();
      database.prepare("INSERT OR IGNORE INTO metadata(id,data) VALUES(1,?)").run(
        JSON.stringify({
          initialized: false,
          build: "",
          pending: null,
          updatedAt: timestamp,
          lastCheckedAt: timestamp,
          monitorStatus: "starting",
          lastSuccessfulCheckAt: null,
        }),
      );
      const seed = JSON.parse(readFileSync(new URL("./change-log.seed.json", import.meta.url), "utf8"));
      if (!Array.isArray(seed) || seed.length > MAX_ENTRIES) throw new Error("Invalid change log seed.");
      for (const entry of seed) {
        if (!this.validEntry(entry)) throw new Error("Invalid change log seed entry.");
        database
          .prepare("INSERT OR IGNORE INTO entries(id,occurredAt,data) VALUES(?,?,?)")
          .run(entry.id, entry.occurredAt, JSON.stringify(entry));
      }
      this.db = database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
    this.cache.clear();
  }
  private iso(): string {
    return new Date(this.now()).toISOString();
  }
  private state(): MonitorState {
    return JSON.parse(this.db.prepare("SELECT data FROM metadata WHERE id=1").get().data);
  }
  private save(state: MonitorState): void {
    this.db.prepare("UPDATE metadata SET data=? WHERE id=1").run(JSON.stringify(state));
  }
  private seen(kind: string, key: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM seen WHERE kind=? AND key=?").get(kind, key);
  }
  private remember(kind: string, key: string): void {
    this.db.prepare("INSERT OR IGNORE INTO seen(kind,key) VALUES(?,?)").run(kind, key);
  }

  async history(reader = "local"): Promise<ChangeLogResponse> {
    this.assertReader(reader);
    await this.initialize();
    return this.response(reader);
  }

  private response(reader: string): ChangeLogResponse {
    const entries = this.db
      .prepare("SELECT data FROM entries ORDER BY occurredAt DESC,id ASC LIMIT ?")
      .all(MAX_ENTRIES)
      .map((row: any) => JSON.parse(row.data) as ChangeLogEntry);
    const read = new Set(
      this.db
        .prepare("SELECT entryId FROM read_receipts WHERE reader=?")
        .all(reader)
        .map((row: any) => row.entryId as string),
    );
    const readEntryIds = entries
      .filter((entry: ChangeLogEntry) => read.has(entry.id))
      .map((entry: ChangeLogEntry) => entry.id);
    const state = this.state();
    return {
      entries,
      revision: digest(JSON.stringify(entries)),
      updatedAt: state.updatedAt,
      lastCheckedAt: state.lastCheckedAt,
      automatic: true,
      monitorStatus: state.monitorStatus || "starting",
      lastSuccessfulCheckAt: state.lastSuccessfulCheckAt || null,
      unreadCount: entries.length - readEntryIds.length,
      readEntryIds,
    };
  }

  private assertReader(reader: string): void {
    if (!/^(?:local|user:[1-9]\d{0,15}|api-key:[1-9]\d{0,15})$/.test(reader))
      throw new BadRequestException("A valid change-log reader is required.");
  }

  async markRead(entryIds: string[], reader = "local"): Promise<ChangeLogResponse> {
    this.assertReader(reader);
    if (
      !Array.isArray(entryIds) ||
      entryIds.length > MAX_ENTRIES ||
      new Set(entryIds).size !== entryIds.length ||
      entryIds.some((id) => typeof id !== "string" || !/^[a-z][a-z0-9-]{0,99}$/.test(id))
    )
      throw new BadRequestException("Choose up to 200 unique change-log entries to mark as read.");
    await this.initialize();
    return this.db.transaction(() => {
      const visible = new Set(
        this.db
          .prepare("SELECT id FROM entries ORDER BY occurredAt DESC,id ASC LIMIT ?")
          .all(MAX_ENTRIES)
          .map((row: any) => row.id as string),
      );
      const insert = this.db.prepare("INSERT OR IGNORE INTO read_receipts(reader,entryId,readAt) VALUES(?,?,?)");
      const timestamp = this.iso();
      for (const id of entryIds) if (visible.has(id)) insert.run(reader, id, timestamp);
      this.pruneReadReceipts();
      return this.response(reader);
    })();
  }

  private pruneReadReceipts(): void {
    this.db.prepare("DELETE FROM read_receipts WHERE entryId NOT IN (SELECT id FROM entries)").run();
  }

  async checkForUpdates(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.check().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async check(): Promise<void> {
    await this.initialize();
    const state = this.state();
    state.lastCheckedAt = this.iso();
    try {
      const snapshot = await this.snapshot();
      if (!snapshot) {
        state.pending = null;
        state.monitorStatus = "unavailable";
        this.save(state);
        return;
      }
      state.monitorStatus = "ready";
      state.lastSuccessfulCheckAt = state.lastCheckedAt;
      if (!state.initialized) {
        // Historical company manifests are a baseline, not a source of unrelated backfill.
        for (const release of snapshot.releases)
          if (!release.notes || release.minor) this.remember("release", release.key);
        state.initialized = true;
        state.build = snapshot.build;
        this.remember("build", snapshot.build);
      }
      // Stale or failed manifests cannot block a later, independently published build.
      // Only records whose declared files match the published software can provide notes.
      const releases = snapshot.releases.filter(
        (release) => !this.seen("release", release.key) && this.published(release, snapshot),
      );
      const buildChanged = state.build !== snapshot.build;
      if (!releases.length && !buildChanged) {
        state.pending = null;
        this.save(state);
        return;
      }
      const fingerprint = digest(
        JSON.stringify({ build: snapshot.build, releases: releases.map((release) => release.key).sort() }),
      );
      if (state.pending?.fingerprint !== fingerprint) {
        state.pending = { fingerprint, since: this.now() };
        this.save(state);
        return;
      }
      if (this.now() - state.pending.since < this.settleMs) {
        this.save(state);
        return;
      }
      this.db.transaction(() => {
        let added = false;
        for (const release of releases) {
          if (!release.minor) {
            this.add(this.releaseEntry(release));
            added = true;
          }
          this.remember("release", release.key);
        }
        // One published deployment produces its release notes OR one generic fallback.
        // A declared minor release consumes its build without generating a major entry.
        if (!releases.length && buildChanged && !this.seen("build", snapshot.build)) {
          this.add(this.buildEntry(snapshot.build));
          added = true;
        }
        this.remember("build", snapshot.build);
        state.build = snapshot.build;
        state.pending = null;
        if (added) state.updatedAt = this.iso();
        this.save(state);
      })();
    } catch {
      // A failed scan must not turn partial publication into a release or reveal file contents.
      state.pending = null;
      state.monitorStatus = "unavailable";
      this.save(state);
      this.logger.warn("Automatic change log check was unavailable; the previous history is retained.");
    }
  }

  private add(entry: ChangeLogEntry): void {
    this.db
      .prepare("INSERT OR IGNORE INTO entries(id,occurredAt,data) VALUES(?,?,?)")
      .run(entry.id, entry.occurredAt, JSON.stringify(entry));
    this.db
      .prepare("DELETE FROM entries WHERE id NOT IN (SELECT id FROM entries ORDER BY occurredAt DESC,id ASC LIMIT ?)")
      .run(MAX_ENTRIES);
    this.pruneReadReceipts();
  }

  private releaseEntry(release: Release): ChangeLogEntry {
    return {
      id: `release-${release.key.slice(0, 32)}`,
      ...(release.notes || {
        title: "FDM Monster update installed",
        summary: "A published software update was detected automatically.",
        type: "improvement" as const,
        bullets: [
          "The change log recorded this update without needing a manual entry.",
          "Detailed release notes were not provided for this update.",
        ],
      }),
      occurredAt: release.occurredAt || this.iso(),
      timestampSource: release.occurredAt ? "Deployment record" : "Automatically observed",
      timestampPrecision: "recorded",
    };
  }

  private buildEntry(build: string): ChangeLogEntry {
    return {
      id: `build-${build.slice(0, 32)}`,
      title: "Published software updated",
      summary: "A changed published build or package version was detected automatically.",
      bullets: [
        "The updated software stayed in place before it was added to this history.",
        "Detailed release notes were not provided for this update.",
      ],
      type: "improvement",
      occurredAt: this.iso(),
      timestampSource: "Automatically observed",
      timestampPrecision: "recorded",
    };
  }

  private validText(value: unknown, limit: number): value is string {
    return (
      typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= limit &&
      !/[\u0000-\u001f<>]|https?:\/\/|(?:\b\d{1,3}\.){3}\d{1,3}\b|(?:[A-Z]:\\|\/home\/|\/media\/)|\b(?:password|api[_ -]?key|bearer|secret)\s*[:=]/i.test(
        value,
      )
    );
  }
  private notes(value: any): Notes | undefined {
    if (
      !value ||
      value.major !== true ||
      !this.validText(value.title, 200) ||
      !this.validText(value.summary, 1000) ||
      !["feature", "improvement", "fix", "pilot"].includes(value.type) ||
      !Array.isArray(value.bullets) ||
      value.bullets.length < 2 ||
      value.bullets.length > 8 ||
      !value.bullets.every((bullet: unknown) => this.validText(bullet, 1000))
    )
      return undefined;
    return {
      title: value.title.trim(),
      summary: value.summary.trim(),
      bullets: value.bullets.map((bullet: string) => bullet.trim()),
      type: value.type,
    };
  }
  private validEntry(entry: any): entry is ChangeLogEntry {
    return (
      entry &&
      /^[a-z][a-z0-9-]{0,99}$/.test(entry.id) &&
      this.validText(entry.title, 200) &&
      this.validText(entry.summary, 1000) &&
      Array.isArray(entry.bullets) &&
      entry.bullets.length >= 2 &&
      entry.bullets.length <= 8 &&
      entry.bullets.every((bullet: unknown) => this.validText(bullet, 1000)) &&
      ["feature", "improvement", "fix", "pilot"].includes(entry.type) &&
      ["verified", "recorded"].includes(entry.timestampPrecision) &&
      this.validText(entry.timestampSource, 200) &&
      typeof entry.occurredAt === "string" &&
      this.utc(entry.occurredAt) === entry.occurredAt
    );
  }
  private utc(value: unknown): string | undefined {
    if (typeof value !== "string" || value.length > 60) return undefined;
    const utcValue = value.replace(/\+00:00$/, "Z");
    const compact = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{0,6})Z$/.exec(utcValue);
    const date = compact
      ? `${compact[1]}-${compact[2]}-${compact[3]}T${compact[4]}:${compact[5]}:${compact[6]}.${compact[7].padEnd(3, "0").slice(0, 3)}Z`
      : utcValue;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(date) || !Number.isFinite(Date.parse(date)))
      return undefined;
    const normalized = new Date(date).toISOString();
    return normalized.slice(0, 19) === date.slice(0, 19) ? normalized : undefined;
  }

  private release(name: string, value: any): Release | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value) || (value.state && value.state !== "installed"))
      return undefined;
    const version =
      typeof value.featureVersion === "string" && /^[a-zA-Z0-9._-]{1,120}$/.test(value.featureVersion)
        ? value.featureVersion
        : "unversioned";
    const backupTime =
      typeof value.backup === "string" ? /(?:^|-)(\d{8}T\d{6}\d{0,6}Z)$/.exec(value.backup)?.[1] : undefined;
    const rawTime = value.installedAtUtc ?? value.installedAtUTC ?? value.installedAt ?? backupTime;
    const occurredAt = this.utc(rawTime);
    if (rawTime !== undefined && (!occurredAt || Date.parse(occurredAt) > this.now() + 60000)) return undefined;
    const clientHash = value.clientIndexHash ?? value.clientHashes?.["index.html"];
    if (clientHash !== undefined && !/^[a-f0-9]{64}$/.test(clientHash)) return undefined;
    const serverHashes: Record<string, string> = {};
    if (value.serverHashes && typeof value.serverHashes === "object" && !Array.isArray(value.serverHashes)) {
      const entries = Object.entries(value.serverHashes);
      if (entries.length > 3000) return undefined;
      for (const [path, hash] of entries)
        if (
          /^[a-zA-Z0-9_@./-]+\.(?:js|mjs|cjs|py)$/.test(path) &&
          !path.split("/").includes("..") &&
          typeof hash === "string" &&
          /^[a-f0-9]{64}$/.test(hash)
        )
          serverHashes[path] = hash;
    }
    return {
      key: digest(JSON.stringify([name, version, occurredAt || null, this.utc(backupTime) || null])),
      clientHash,
      serverHashes,
      notes: this.notes(value.releaseNotes),
      minor: value.releaseNotes?.major === false,
      occurredAt,
    };
  }
  private published(release: Release, snapshot: Snapshot): boolean {
    return (
      (!release.clientHash || release.clientHash === snapshot.clientHash) &&
      Object.entries(release.serverHashes).every(([path, hash]) => snapshot.serverHashes[path] === hash)
    );
  }

  private async bytes(path: string, max: number): Promise<Buffer | undefined> {
    const stat = await lstat(path).catch(() => undefined);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > max) return undefined;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const current = await file.stat();
      if (!current.isFile() || current.size > max) return undefined;
      const data = Buffer.alloc(Math.min(max + 1, current.size + 1));
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > max || offset !== current.size) return undefined;
      return data.subarray(0, offset);
    } finally {
      await file.close();
    }
  }
  private async directory(path: string): Promise<boolean> {
    const stat = await lstat(path).catch(() => undefined);
    return !!stat?.isDirectory() && !stat.isSymbolicLink();
  }
  private async codeHash(path: string, budget: { files: number; bytes: number }): Promise<string> {
    if (++budget.files > MAX_CODE_FILES) throw new Error("Published file limit.");
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 20 * 1024 * 1024)
      throw new Error("Invalid published file.");
    budget.bytes += stat.size;
    if (budget.bytes > MAX_SCAN_BYTES) throw new Error("Published byte limit.");
    const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
    const previous = this.cache.get(path);
    if (previous?.stamp === stamp) return previous.hash;
    const bytes = await this.bytes(path, 20 * 1024 * 1024);
    if (!bytes) throw new Error("Published file unavailable.");
    const hash = digest(bytes);
    this.cache.set(path, { stamp, hash });
    return hash;
  }
  private async runtimeFiles(root: string): Promise<string[]> {
    const output: string[] = [];
    let visited = 0;
    const walk = async (path: string): Promise<void> => {
      if (!(await this.directory(path))) throw new Error("Runtime directory unavailable.");
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (++visited > 5000) throw new Error("Runtime directory limit.");
        if (
          entry.isSymbolicLink() ||
          entry.name.startsWith(".") ||
          /^(config|secrets?|credentials?|node_modules|media)$/i.test(entry.name)
        )
          continue;
        const target = join(path, entry.name);
        if (entry.isDirectory()) await walk(target);
        else if (
          entry.isFile() &&
          /\.(?:js|mjs|cjs|py)$/.test(entry.name) &&
          !/\.config\.(?:js|mjs|cjs)$/.test(entry.name)
        )
          output.push(target);
      }
    };
    await walk(root);
    if (!output.length || output.length > MAX_CODE_FILES) throw new Error("No complete runtime build.");
    return output.sort();
  }
  private async version(path: string): Promise<string> {
    const bytes = await this.bytes(path, 128 * 1024);
    if (!bytes) throw new Error("Published version unavailable.");
    const value = JSON.parse(bytes.toString("utf8"));
    if (typeof value.version !== "string" || !/^[a-zA-Z0-9.+-]{1,80}$/.test(value.version))
      throw new Error("Invalid published version.");
    return value.version;
  }
  private async snapshot(): Promise<Snapshot | undefined> {
    if (
      !(await this.directory(this.clientPath)) ||
      !(await this.directory(this.serverPath)) ||
      !(await this.directory(join(this.clientPath, "dist")))
    )
      return undefined;
    const budget = { files: 0, bytes: 0 };
    const indexPath = join(this.clientPath, "dist", "index.html");
    const index = await this.bytes(indexPath, 512 * 1024);
    if (!index || !/<html\b/i.test(index.toString("utf8"))) return undefined;
    const html = index.toString("utf8");
    const assets = new Set<string>();
    for (const match of html.matchAll(/(?:src|href)\s*=\s*["']([^"']+\.(?:js|css)(?:\?[^"']*)?)["']/gi)) {
      const asset = match[1].split("?")[0].replace(/^\//, "");
      if (
        !/^(?:assets\/)?[a-zA-Z0-9_./-]+\.(?:js|css)$/.test(asset) ||
        asset.split("/").some((part) => part === ".." || part.startsWith("."))
      )
        return undefined;
      assets.add(asset);
    }
    if (!assets.size || assets.size > 100) return undefined;
    const client: Record<string, string> = { "index.html": digest(index) };
    for (const asset of [...assets].sort()) {
      const path = resolve(this.clientPath, "dist", asset);
      const parent = relative(join(this.clientPath, "dist"), path);
      if (parent.startsWith(`..${sep}`) || !(await this.directory(join(path, "..")))) return undefined;
      let ancestor = join(this.clientPath, "dist");
      for (const component of asset.split("/").slice(0, -1)) {
        ancestor = join(ancestor, component);
        if (!(await this.directory(ancestor))) return undefined;
      }
      client[asset] = await this.codeHash(path, budget);
    }
    const serverHashes: Record<string, string> = {};
    for (const file of await this.runtimeFiles(join(this.serverPath, "dist")))
      serverHashes[relative(join(this.serverPath, "dist"), file).split(sep).join("/")] = await this.codeHash(
        file,
        budget,
      );
    const versions = [
      await this.version(join(this.clientPath, "package.json")),
      await this.version(join(this.serverPath, "package.json")),
    ];
    const releases: Release[] = [];
    let count = 0;
    let metadataBytes = 0;
    const publishedFiles = await readdir(this.clientPath, { withFileTypes: true });
    if (publishedFiles.length > 1000) throw new Error("Published metadata directory limit.");
    for (const file of publishedFiles) {
      if (!/^company-[a-zA-Z0-9-]+-fix\.json$/.test(file.name) || !file.isFile() || file.isSymbolicLink()) continue;
      if (++count > MAX_MANIFESTS) throw new Error("Deployment manifest limit.");
      const bytes = await this.bytes(join(this.clientPath, file.name), 1024 * 1024);
      if (!bytes) continue;
      metadataBytes += bytes.length;
      if (metadataBytes > 8 * 1024 * 1024) throw new Error("Deployment metadata byte limit.");
      try {
        const release = this.release(file.name, JSON.parse(bytes.toString("utf8")));
        if (release) releases.push(release);
      } catch {
        /* Malformed public metadata is ignored. */
      }
    }
    if (this.cache.size > MAX_CODE_FILES + 200) this.cache.clear();
    return {
      build: digest(JSON.stringify({ client, serverHashes, versions })),
      clientHash: client["index.html"],
      serverHashes,
      releases,
    };
  }
}
