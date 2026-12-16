import { defineStore } from 'pinia'
import { BedCheckService } from '@/backend/bed-check.service'
import { PowerService } from '@/backend/power.service'
import type { BedCheckPrintResponse } from '@/backend/bed-check.service'
import type { BedCheckBlockedResponse, BedCheckMode, BedCheckPrinter, BedPolygon } from '@/models/bed-check.model'
import { isBedCheckBlocked, validBedPolygon } from '@/models/bed-check.model'
import { uploadErrorMessage } from '@/utils/error.utils'

export const useBedCheckStore = defineStore('bed-check', {
  state: () => ({
    printers: [] as BedCheckPrinter[],
    dialogPrinterId: null as number | null,
    selectedAttemptId: null as string | null,
    directBlock: null as BedCheckBlockedResponse | null,
    loaded: false,
    loading: false,
    error: '',
    actionError: '',
    actionMessage: '',
    busy: '',
    generation: 0,
    snapshotVersion: 0,
    referenceVersion: 0,
  }),
  getters: {
    printer: state => (id: number) => state.printers.find(printer => printer.printerId === id),
    dialogPrinter: state => state.printers.find(printer => printer.printerId === state.dialogPrinterId),
    selectedAttempt: state => state.printers.flatMap(printer => printer.blockedAttempts || []).find(attempt => attempt.attemptId === state.selectedAttemptId),
    blockedForPrinter: state => (id: number) => state.printers.find(printer => printer.printerId === id)?.blockedAttempts || [],
  },
  actions: {
    async refresh() {
      if (this.loading) return
      this.loading = true
      const generation = this.generation, version = this.snapshotVersion
      try {
        const snapshot = await BedCheckService.state()
        if (generation !== this.generation || version !== this.snapshotVersion) return
        if (!Array.isArray(snapshot?.printers)) throw new Error('Camera bed check status is unavailable.')
        this.printers = snapshot.printers
        this.loaded = true
        this.error = ''
        // The persisted server state decides whether a request still exists.
        this.directBlock = null
      } catch (error) {
        if (generation === this.generation && version === this.snapshotVersion) this.error = uploadErrorMessage(error)
      } finally {
        if (generation === this.generation && version === this.snapshotVersion) this.loading = false
      }
    },
    applyPrinter(printer: BedCheckPrinter) {
      this.snapshotVersion++
      this.loading = false
      this.printers = [...this.printers.filter(item => item.printerId !== printer.printerId), printer]
      this.loaded = true
      this.error = ''
    },
    open(printerId: number, attemptId?: string) {
      this.dialogPrinterId = printerId
      this.selectedAttemptId = attemptId || null
      this.actionMessage = ''
      void this.refresh()
    },
    close() {
      if (this.busy) return
      this.dialogPrinterId = null
      this.selectedAttemptId = null
      this.directBlock = null
    },
    async handleBlocked(response: BedCheckBlockedResponse) {
      this.dialogPrinterId = response.printerId
      this.selectedAttemptId = response.attemptId
      this.directBlock = response
      this.actionMessage = ''
      await this.refresh()
    },
    async inspect(printerId: number) {
      if (this.busy) return false
      const generation = this.generation
      this.busy = 'inspect'; this.actionError = ''; this.actionMessage = ''
      try {
        const printer = await BedCheckService.inspect(printerId)
        if (generation !== this.generation) return false
        this.applyPrinter(printer)
        this.actionMessage = 'Camera check completed. No print was started.'
        return true
      } catch (error) {
        if (generation === this.generation) this.actionError = uploadErrorMessage(error)
        return false
      } finally { if (generation === this.generation) this.busy = '' }
    },
    async calibrate(printerId: number, confirmEmpty: boolean, label?: string) {
      if (this.busy) return false
      if (!confirmEmpty) { this.actionError = 'Physically confirm that the entire print bed is empty before saving a reference.'; return false }
      if ((this.printer(printerId)?.references?.length || 0) >= 5) { this.actionError = 'Five references are already saved. Delete one before capturing another.'; return false }
      if (label && (!label.trim() || label.trim().length > 80)) { this.actionError = 'Reference labels must contain 1 to 80 characters.'; return false }
      const generation = this.generation
      this.busy = 'calibrate'; this.actionError = ''; this.actionMessage = ''
      try {
        const printer = label ? await BedCheckService.calibrate(printerId, label.trim()) : await BedCheckService.calibrate(printerId)
        if (generation !== this.generation) return false
        this.applyPrinter(printer)
        this.referenceVersion++
        this.actionMessage = 'Empty-bed reference added. Coverage approval was cleared and the pilot returned to test mode. No print was started.'
        return true
      } catch (error) {
        if (generation === this.generation) this.actionError = uploadErrorMessage(error)
        return false
      } finally { if (generation === this.generation) this.busy = '' }
    },
    async renameReference(printerId: number, referenceId: string, label: string) {
      if (!label.trim() || label.trim().length > 80) { this.actionError = 'Reference labels must contain 1 to 80 characters.'; return false }
      return this.updateCalibration('rename-reference', () => BedCheckService.renameReference(printerId, referenceId, label.trim()), 'Reference label saved. Coverage approval was cleared; the pilot is in test mode.')
    },
    async deleteReference(printerId: number, referenceId: string) {
      return this.updateCalibration('delete-reference', () => BedCheckService.deleteReference(printerId, referenceId), 'Reference deleted. Coverage approval was cleared; the pilot is in test mode.')
    },
    async saveRegion(printerId: number, polygon: BedPolygon) {
      if (!validBedPolygon(polygon)) { this.actionError = 'Choose four ordered corners forming a convex region covering at least 8% of the image.'; return false }
      const saved = polygon.map(point => [...point] as [number, number])
      return this.updateCalibration('region', () => BedCheckService.saveRegion(printerId, saved), 'Detection region saved. Drawing a region does not validate full-bed visibility. Coverage approval was cleared; the pilot is in test mode.')
    },
    async approveCoverage(printerId: number, confirmFullBedVisible: boolean, confirmPositionTests: boolean, configuration: string) {
      const printer = this.printer(printerId)
      if (!confirmFullBedVisible || !confirmPositionTests || !configuration || configuration !== printer?.configuration || !printer.references?.length || !validBedPolygon(printer.bedPolygon)) {
        this.actionError = 'Review the current region and references, then explicitly confirm full-bed visibility and completed object tests.'
        return false
      }
      return this.updateCalibration('coverage', () => BedCheckService.approveCoverage(printerId, configuration), 'Coverage approval saved for this calibration. The pilot remains in test mode; no print was started.')
    },
    async updateCalibration(operation: string, request: () => Promise<BedCheckPrinter>, message: string) {
      if (this.busy) return false
      const generation = this.generation
      this.busy = operation; this.actionError = ''; this.actionMessage = ''
      try {
        const printer = await request()
        if (generation !== this.generation) return false
        this.applyPrinter(printer); this.referenceVersion++
        this.actionMessage = message
        return true
      } catch (error) {
        if (generation === this.generation) {
          this.actionError = uploadErrorMessage(error)
          // A rejected mutation may reveal that another client changed the
          // calibration. Discard any poll that began before that rejection.
          this.snapshotVersion++; this.loading = false
          await this.refresh()
        }
        return false
      } finally { if (generation === this.generation) this.busy = '' }
    },
    async saveSettings(printerId: number, mode: BedCheckMode) {
      if (this.busy) return false
      const generation = this.generation
      this.busy = 'settings'; this.actionError = ''; this.actionMessage = ''
      try {
        const printer = await BedCheckService.saveSettings(printerId, mode)
        if (generation !== this.generation) return false
        this.applyPrinter(printer)
        this.actionMessage = mode === 'test' ? 'Test mode saved. Camera results do not block prints.' : 'Enforcement enabled. A blocked or uncertain camera check requires a decision before printing.'
        return true
      } catch (error) {
        if (generation === this.generation) this.actionError = uploadErrorMessage(error)
        return false
      } finally { if (generation === this.generation) this.busy = '' }
    },
    async retry(attemptId: string) {
      const attempt = this.selectedAttempt
      if (this.busy || !attempt || attempt.attemptId !== attemptId) return false
      return this.submitAttempt('retry', () => BedCheckService.retry(attemptId))
    },
    async override(attemptId: string, inspectionId: string, confirmed: boolean, reason: string) {
      const attempt = this.selectedAttempt
      if (this.busy) return false
      if (!attempt || attempt.attemptId !== attemptId || attempt.inspectionId !== inspectionId || !attempt.canOverride || !confirmed || reason.trim().length < 5 || reason.trim().length > 500) {
        this.actionError = 'Review the current request, confirm the one-time override, and enter a reason of 5 to 500 characters before printing.'
        return false
      }
      return this.submitAttempt('override', () => BedCheckService.override(attemptId, inspectionId, reason.trim()))
    },
    async cancel(attemptId: string) {
      const attempt = this.selectedAttempt
      if (this.busy || !attempt || attempt.attemptId !== attemptId) return false
      const generation = this.generation
      this.busy = 'cancel'; this.actionError = ''; this.actionMessage = ''
      try {
        await PowerService.cancel(attemptId)
        if (generation !== this.generation) return false
        this.snapshotVersion++; this.loading = false
        this.selectedAttemptId = null; this.directBlock = null
        this.actionMessage = 'Retained print request cancelled. No print was started.'
        const { usePowerStore } = await import('./power.store')
        await Promise.all([this.refresh(), usePowerStore().refresh()])
        return true
      } catch (error) {
        if (generation === this.generation) this.actionError = uploadErrorMessage(error)
        return false
      } finally { if (generation === this.generation) this.busy = '' }
    },
    async submitAttempt(operation: 'retry' | 'override', request: () => Promise<BedCheckPrintResponse>) {
      const generation = this.generation
      this.busy = operation; this.actionError = ''; this.actionMessage = ''
      try {
        const response = await request()
        if (generation !== this.generation) return false
        this.snapshotVersion++; this.loading = false
        const { usePowerStore } = await import('./power.store')
        await usePowerStore().handleResponse(response)
        if (generation !== this.generation) return false
        if (!isBedCheckBlocked(response)) {
          this.selectedAttemptId = null
          this.directBlock = null
          this.actionMessage = response.message || (response.started ? 'The printer accepted this retained print request.' : 'The server updated this retained print request.')
          if (response.powerBlocked) this.dialogPrinterId = null
        }
        await this.refresh()
        return true
      } catch (error) {
        if (generation === this.generation) {
          this.actionError = uploadErrorMessage(error)
          await this.refresh()
        }
        return false
      } finally { if (generation === this.generation) this.busy = '' }
    },
    reset() {
      this.generation++; this.snapshotVersion++
      this.printers = []; this.dialogPrinterId = null; this.selectedAttemptId = null; this.directBlock = null
      this.loaded = false; this.loading = false; this.error = ''; this.actionError = ''; this.actionMessage = ''; this.busy = ''
      this.referenceVersion++
    },
  },
})
