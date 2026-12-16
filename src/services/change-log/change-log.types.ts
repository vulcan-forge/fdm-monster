export type ChangeLogType = "feature" | "improvement" | "fix" | "pilot";

export interface ChangeLogEntry {
  id: string;
  title: string;
  summary: string;
  bullets: string[];
  type: ChangeLogType;
  occurredAt: string;
  timestampSource: string;
  timestampPrecision: "verified" | "recorded";
}

export interface ChangeLogResponse {
  entries: ChangeLogEntry[];
  revision: string;
  updatedAt: string;
  lastCheckedAt: string;
  monitorStatus: "starting" | "ready" | "unavailable";
  lastSuccessfulCheckAt: string | null;
  unreadCount: number | null;
  readEntryIds: string[];
  automatic: true;
}
