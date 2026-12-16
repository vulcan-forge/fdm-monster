import { defineStore } from 'pinia'
import { BedClearService } from '@/backend/bed-clear.service'
import type { BedClearState } from '@/models/bed-clear.model'
import { uploadErrorMessage } from '@/utils/error.utils'

export const useBedClearStore = defineStore('bed-clear', {
  state: () => ({
    states: {} as Record<number, BedClearState>,
    acknowledging: {} as Record<number, string>,
    acknowledgementErrors: {} as Record<number, string>,
    loaded: false,
    loading: false,
    error: '',
    generation: 0,
    snapshotVersion: 0,
  }),
  getters: {
    stateForPrinter: state => (printerId: number) => state.states[printerId],
    requiredForPrinter: state => (printerId: number) => state.states[printerId]?.required === true,
  },
  actions: {
    async refresh() {
      if (this.loading) return
      this.loading = true
      const generation = this.generation
      const version = this.snapshotVersion
      try {
        const snapshot = await BedClearService.state()
        if (generation !== this.generation || version !== this.snapshotVersion) return
        if (!Array.isArray(snapshot?.states)) throw new Error('Print bed confirmation status is unavailable.')
        const next: Record<number, BedClearState> = {}
        for (const state of snapshot.states) {
          if (!state.required) continue
          if (!Number.isInteger(state.printerId) || !state.incidentId) throw new Error('Print bed confirmation status is incomplete.')
          next[state.printerId] = state
        }
        for (const id of Object.keys(this.acknowledgementErrors).map(Number)) {
          if (next[id]?.incidentId !== this.states[id]?.incidentId) delete this.acknowledgementErrors[id]
        }
        this.states = next
        this.loaded = true
        this.error = ''
      } catch (error) {
        if (generation === this.generation && version === this.snapshotVersion) this.error = uploadErrorMessage(error)
      } finally {
        if (generation === this.generation && version === this.snapshotVersion) this.loading = false
      }
    },
    async acknowledge(printerId: number) {
      const incidentId = this.states[printerId]?.incidentId
      if (!incidentId || this.acknowledging[printerId]) return false
      const generation = this.generation
      this.acknowledging[printerId] = incidentId
      this.acknowledgementErrors[printerId] = ''
      try {
        const result = await BedClearService.acknowledge(printerId, incidentId)
        if (generation !== this.generation) return false
        if (result?.printerId !== printerId || result.required !== false) {
          throw new Error('The server did not confirm that the print bed was cleared. Please try again.')
        }
        // A response for an older job must never clear a newer job's reminder.
        if (this.states[printerId]?.incidentId === incidentId) delete this.states[printerId]
        delete this.acknowledgementErrors[printerId]
        // Discard a poll started before this acknowledgement was saved.
        this.snapshotVersion++
        this.loading = false
        await this.refresh()
        return true
      } catch (error) {
        if (generation === this.generation) {
          this.acknowledgementErrors[printerId] = uploadErrorMessage(error)
          await this.refresh()
        }
        return false
      } finally {
        if (generation === this.generation && this.acknowledging[printerId] === incidentId) delete this.acknowledging[printerId]
      }
    },
    reset() {
      this.generation++
      this.snapshotVersion++
      this.states = {}
      this.acknowledging = {}
      this.acknowledgementErrors = {}
      this.loaded = false
      this.loading = false
      this.error = ''
    },
  },
})
