import { BaseService } from '@/backend/base.service'
import { ServerApi } from '@/backend/server.api'
import { getHttpClient } from '@/shared/http-client'
import type { FlowqMonitorStatus, FlowqPrinterSnapshot } from '@/models/flowq-feeder.model'

const base = `${ServerApi.base}/flowq-feeder`

export class FlowqFeederService extends BaseService {
  static async printerStatus(signal?: AbortSignal): Promise<FlowqPrinterSnapshot> {
    const client = await getHttpClient(true)
    const response = await client.get<unknown>(`${base}/printer-status`, { timeout: 10000, signal })
    return parseFlowqPrinterSnapshot(response.data)
  }

  static async status() {
    return await this.get<FlowqMonitorStatus>(`${base}/status`)
  }

  static async login(email: string, password: string): Promise<FlowqMonitorStatus> {
    // Login failures must bypass the shared Axios error reporter: its request
    // configuration would contain these credentials. Keep the FDM auth header.
    try {
      const client = await getHttpClient(true, false)
      const response = await client.post<FlowqMonitorStatus>(`${base}/auth/login`, { email, password })
      return response.data
    } catch (error) {
      const response = (error as { response?: { status?: number; data?: { code?: unknown } } })?.response
      const status = response?.status
      const code = response?.data?.code
      throw new Error(status === 401 || status === 403
        ? 'Sign in to FDM Monster with an administrator account, then try again.'
        : status === 400
          ? 'Enter a valid FlowQ email and password, then try again.'
        : status === 429
          ? 'FlowQ is limiting sign-in requests. Wait a moment and try again.'
          : status === 424
            ? 'FlowQ sign-in failed. Check your credentials and that this account can access the configured Infinity Flows.'
            : status === 409 && code === 'busy'
              ? 'A FlowQ sign-in is already in progress. Wait a moment and try again.'
              : status === 409 && code === 'identity_mismatch'
                ? 'This FlowQ account cannot access the configured Infinity Flows. Sign in with the account that owns these feeders.'
                : status === 409 && code === 'configuration'
                  ? 'The server feeder mapping is unavailable or changed during sign-in. Refresh the status and try again.'
                  : 'FlowQ sign-in could not be completed. Check the server connection and try again.')
    }
  }
}

export function parseFlowqPrinterSnapshot(value: unknown): FlowqPrinterSnapshot {
  const invalid = () => new Error('Feeder status is unavailable.')
  if (!value || typeof value !== 'object') throw invalid()
  const snapshot = value as Record<string, unknown>
  const timestamp = (value: unknown): value is string | null => value === null || typeof value === 'string' && value.length <= 30 && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(value) && Number.isFinite(Date.parse(value))
  if (typeof snapshot.configured !== 'boolean' || typeof snapshot.enabled !== 'boolean' || typeof snapshot.stale !== 'boolean' ||
    !timestamp(snapshot.lastSuccessAt) || !Number.isFinite(snapshot.pollingIntervalMs) || (snapshot.pollingIntervalMs as number) < 1000 ||
    !Array.isArray(snapshot.feeders) || snapshot.feeders.length > 20) throw invalid()
  const ids = new Set<number>()
  const feeders = snapshot.feeders.map((value: unknown) => {
    if (!value || typeof value !== 'object') throw invalid()
    const feeder = value as Record<string, unknown>
    const state = (value: unknown) => value === null || typeof value === 'string' && value.length <= 80
    if (!Number.isInteger(feeder.printerId) || (feeder.printerId as number) <= 0 || ids.has(feeder.printerId as number) || typeof feeder.online !== 'boolean' ||
      !state(feeder.stateA) || !state(feeder.stateB) || !timestamp(feeder.receivedAt) || !['healthy', 'fault', 'offline', 'unknown', 'stale'].includes(feeder.health as string)) throw invalid()
    ids.add(feeder.printerId as number)
    return { printerId: feeder.printerId as number, online: feeder.online, stateA: feeder.stateA as string | null, stateB: feeder.stateB as string | null, receivedAt: feeder.receivedAt, health: feeder.health as FlowqPrinterSnapshot['feeders'][number]['health'] }
  })
  return { configured: snapshot.configured, enabled: snapshot.enabled, stale: snapshot.stale, lastSuccessAt: snapshot.lastSuccessAt, pollingIntervalMs: snapshot.pollingIntervalMs as number, feeders }
}
