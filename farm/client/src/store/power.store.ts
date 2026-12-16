import { defineStore } from 'pinia'
import { PowerService } from '@/backend/power.service'
import type { PowerBlockedResponse, PowerState } from '@/models/power.model'
import { pendingPowerAttempt } from '@/models/power.model'
import { uploadErrorMessage } from '@/utils/error.utils'
import { powerStartOutcome } from '@/utils/power-result.utils'
import { isBedCheckBlocked } from '@/models/bed-check.model'
import { useBedCheckStore } from '@/store/bed-check.store'
import { useAuthStore } from '@/store/auth.store'

export interface PrinterAlertDismissalResult {
  cleared: number
  failed: number
  error: string
  interrupted: boolean
}

const emptyState = (): PowerState => ({ enabled: false, circuits: [], meters: [], printerSettings: [], attempts: [], alerts: [] })
export const usePowerStore = defineStore('power', {
  state: () => ({
    snapshot: emptyState(),
    loaded: false,
    loading: false,
    error: '',
    updatedAt: 0,
    generation: 0,
    prompts: [] as PowerBlockedResponse[],
    deciding: false,
    savingSettings: false,
    decisionError: '',
    dismissedAlertIds: [] as string[],
    dismissingPrinterIds: [] as number[],
  }),
  getters: {
    prompt: state => state.prompts[0],
    pendingAttempts: state => state.snapshot.attempts.filter(pendingPowerAttempt),
    alertsForPrinter: state => (printerId: number) => state.snapshot.alerts.filter(alert => alert.printerId === printerId),
  },
  actions: {
    async refresh() {
      if (this.loading) return
      this.loading = true
      const generation = this.generation
      try {
        const state = await PowerService.state()
        if (generation !== this.generation) return
        this.snapshot = { ...emptyState(), ...state, enabled: state.enabled === true,
          alerts: state.alerts.filter(alert => !this.dismissedAlertIds.includes(alert.id)) }
        if (!this.snapshot.enabled) this.prompts = []
        this.loaded = true
        this.updatedAt = Date.now()
        this.error = ''
      } catch (error) {
        if (generation === this.generation) this.error = uploadErrorMessage(error)
      } finally { if (generation === this.generation) this.loading = false }
    },
    async handleResponse<T>(response: T): Promise<T> {
      const data = response as T & Partial<PowerBlockedResponse>
      try { powerStartOutcome(data) } catch (error) { await this.refresh(); throw error }
      if (isBedCheckBlocked(data)) await useBedCheckStore().handleBlocked(data)
      if (data?.powerBlocked && data.attemptId) {
        if (!this.prompts.some(prompt => prompt.attemptId === data.attemptId)) this.prompts.push(data as PowerBlockedResponse)
        this.decisionError = ''
      }
      await this.refresh()
      return response
    },
    reopen(id: string) {
      if (!this.snapshot.enabled) return
      const attempt = this.snapshot.attempts.find(attempt => attempt.id === id)
      if (!attempt || this.prompts.some(prompt => prompt.attemptId === id)) return
      this.prompts.push({ powerBlocked: true, attemptId: id, message: attempt.reason || attempt.message || 'This print is waiting for your circuit-capacity decision.', assessment: attempt.assessment })
      this.decisionError = ''
    },
    async decide(minutes?: number) {
      if (!this.prompt || this.deciding) return
      if (minutes !== undefined && !this.snapshot.enabled) {
        this.decisionError = 'Power management is off. Delayed starts are disabled.'
        return
      }
      this.deciding = true
      this.decisionError = ''
      const id = this.prompt.attemptId
      try {
        if (minutes === undefined) await PowerService.cancel(id)
        else await PowerService.schedule(id, minutes)
        this.prompts = this.prompts.filter(prompt => prompt.attemptId !== id)
        await this.refresh()
      } catch (error) { this.decisionError = uploadErrorMessage(error) }
      finally { this.deciding = false }
    },
    async cancel(id: string) {
      await PowerService.cancel(id)
      this.prompts = this.prompts.filter(prompt => prompt.attemptId !== id)
      await this.refresh()
    },
    async dismiss(id: string) {
      await PowerService.dismissAlert(id)
      this.snapshot.alerts = this.snapshot.alerts.filter(alert => alert.id !== id)
      await this.refresh()
    },
    async dismissPrinterAlerts(printerId: number, reviewedIds: readonly string[]): Promise<PrinterAlertDismissalResult> {
      const result: PrinterAlertDismissalResult = { cleared: 0, failed: 0, error: '', interrupted: false }
      if (this.dismissingPrinterIds.includes(printerId)) return { ...result, error: 'Saved alerts are already being cleared for this printer.' }
      // Review is scoped to these exact incidents. New incidents, other printers,
      // live controller faults and capacity reservations are never acknowledged here.
      const ids = [...new Set(reviewedIds)].filter(id => this.snapshot.alerts.some(alert => alert.id === id && alert.printerId === printerId))
      if (!ids.length) return result
      const generation = this.generation
      const auth = useAuthStore()
      const session = [auth.token, auth.refreshToken, auth.loginRequired]
      const current = () => generation === this.generation && session.every((value, index) => value === [auth.token, auth.refreshToken, auth.loginRequired][index])
      this.dismissingPrinterIds.push(printerId)
      try {
        for (const id of ids) {
          if (!current()) { result.interrupted = true; break }
          try {
            await PowerService.dismissAlert(id)
            if (!current()) { result.interrupted = true; break }
            result.cleared++
            this.dismissedAlertIds.push(id)
            this.snapshot.alerts = this.snapshot.alerts.filter(alert => alert.id !== id)
          } catch (error) {
            if (!current()) { result.interrupted = true; break }
            result.failed++
            result.error ||= uploadErrorMessage(error)
          }
        }
        // The regular status poll discovers newer alerts. Tombstones prevent an
        // older poll already in flight from restoring an acknowledged incident.
        if (!current()) result.interrupted = true
        return result
      } finally {
        if (generation === this.generation) this.dismissingPrinterIds = this.dismissingPrinterIds.filter(id => id !== printerId)
      }
    },
    async resolve(id: string) {
      const result = await PowerService.resolve(id)
      await this.refresh()
      return result
    },
    async setEnabled(enabled: boolean) {
      if (this.savingSettings) return
      this.savingSettings = true
      const generation = this.generation
      try {
        const result = await PowerService.saveSettings(enabled)
        if (generation !== this.generation) return
        // Discard any older status response already in flight so it cannot
        // restore the previous master mode after this persisted change.
        this.generation++
        this.loading = false
        this.snapshot.enabled = result.enabled === true
        if (!this.snapshot.enabled) this.prompts = []
        await this.refresh()
      } finally { this.savingSettings = false }
    },
    reset() {
      this.generation++
      this.snapshot = emptyState()
      this.loaded = false
      this.loading = false
      this.updatedAt = 0
      this.savingSettings = false
      this.prompts = []
      this.error = ''
      this.dismissedAlertIds = []
      this.dismissingPrinterIds = []
    }
  }
})
