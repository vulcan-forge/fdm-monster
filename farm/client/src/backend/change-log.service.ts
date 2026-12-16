import { getHttpClient } from '@/shared/http-client'
import type { ChangeLogEntry } from '@/data/change-log'

export interface ChangeLogSnapshot {
  entries: ChangeLogEntry[]
  revision: string
  updatedAt: string
  lastCheckedAt: string
  monitorStatus: 'starting' | 'ready' | 'unavailable'
  lastSuccessfulCheckAt: string | null
  unreadCount: number | null
  readEntryIds: string[]
  automatic: true
}

const invalidResponse = () => new Error('The update history response is incomplete.')
const text = (value: unknown, maximum: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= maximum
const utcTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value))

// Reject an incomplete feed as a whole so it cannot erase the last good history.
export function parseChangeLogSnapshot(value: unknown): ChangeLogSnapshot {
  if (!value || typeof value !== 'object') throw invalidResponse()
  const snapshot = value as Record<string, unknown>
  if (snapshot.automatic !== true || typeof snapshot.revision !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.revision) ||
    !utcTime(snapshot.updatedAt) || !utcTime(snapshot.lastCheckedAt) || !Array.isArray(snapshot.entries) || snapshot.entries.length > 200) throw invalidResponse()
  if (snapshot.monitorStatus !== undefined && !['starting', 'ready', 'unavailable'].includes(snapshot.monitorStatus as string)) throw invalidResponse()
  if (snapshot.lastSuccessfulCheckAt !== undefined && snapshot.lastSuccessfulCheckAt !== null && !utcTime(snapshot.lastSuccessfulCheckAt)) throw invalidResponse()
  const ids = new Set<string>()
  const entries: ChangeLogEntry[] = snapshot.entries.map((value: unknown) => {
    if (!value || typeof value !== 'object') throw invalidResponse()
    const entry = value as Record<string, unknown>
    if (!text(entry.id, 100) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.id) || ids.has(entry.id) ||
      !text(entry.title, 200) || !text(entry.summary, 1000) || !text(entry.timestampSource, 200) || !utcTime(entry.occurredAt) ||
      !['feature', 'improvement', 'fix', 'pilot'].includes(entry.type as string) || !['verified', 'recorded'].includes(entry.timestampPrecision as string) ||
      !Array.isArray(entry.bullets) || entry.bullets.length < 2 || entry.bullets.length > 8 || !entry.bullets.every(bullet => text(bullet, 1000))) throw invalidResponse()
    ids.add(entry.id)
    return {
      id: entry.id, title: entry.title, summary: entry.summary, bullets: [...entry.bullets],
      type: entry.type as ChangeLogEntry['type'], occurredAt: entry.occurredAt,
      timestampSource: entry.timestampSource, timestampPrecision: entry.timestampPrecision as ChangeLogEntry['timestampPrecision'],
    }
  })
  const hasReadState = snapshot.unreadCount !== undefined || snapshot.readEntryIds !== undefined
  if (hasReadState && (!Number.isInteger(snapshot.unreadCount) || (snapshot.unreadCount as number) < 0 || (snapshot.unreadCount as number) > entries.length ||
    !Array.isArray(snapshot.readEntryIds) || snapshot.readEntryIds.length > 200 || !snapshot.readEntryIds.every(id => typeof id === 'string' && ids.has(id)) ||
    new Set(snapshot.readEntryIds).size !== snapshot.readEntryIds.length || snapshot.readEntryIds.length + (snapshot.unreadCount as number) !== entries.length)) throw invalidResponse()
  return {
    entries, revision: snapshot.revision, updatedAt: snapshot.updatedAt, lastCheckedAt: snapshot.lastCheckedAt, automatic: true,
    // Older servers can return history without confirming a healthy monitor.
    monitorStatus: snapshot.monitorStatus as ChangeLogSnapshot['monitorStatus'] ?? 'starting',
    lastSuccessfulCheckAt: snapshot.lastSuccessfulCheckAt as string | null | undefined ?? null,
    unreadCount: hasReadState ? snapshot.unreadCount as number : null,
    readEntryIds: hasReadState ? [...snapshot.readEntryIds as string[]] : [],
  }
}

export class ChangeLogService {
  static async state(signal?: AbortSignal): Promise<ChangeLogSnapshot> {
    const http = await getHttpClient(true)
    const response = await http.get<unknown>('/api/v2/change-log', { timeout: 10000, signal })
    return parseChangeLogSnapshot(response.data)
  }

  static async markRead(entryIds: string[], signal?: AbortSignal): Promise<ChangeLogSnapshot> {
    const http = await getHttpClient(true)
    const response = await http.post<unknown>('/api/v2/change-log/read', { entryIds }, { timeout: 10000, signal })
    return parseChangeLogSnapshot(response.data)
  }
}
