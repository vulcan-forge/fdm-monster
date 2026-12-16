import { CameraStreamService } from './camera-stream.service'
import { BedClearService } from './bed-clear.service'
import { PrintersService } from './printers.service'
import { useManualBedConfirmationStore } from '@/store/manual-bed-confirmation.store'
import { useBedClearStore } from '@/store/bed-clear.store'
import type { BedClearSnapshot } from '@/models/bed-clear.model'
import { ManualBedConfirmationCancelled } from '@/models/manual-bed-confirmation.model'
import type { PrinterDto } from '@/models/printers/printer.model'
import type { CameraStream } from '@/models/camera-streams/camera-stream'

export interface ManualBedJob { printerId: number; fileName?: string }

function configuration(printer: PrinterDto, cameras: CameraStream[]) {
  return JSON.stringify([
    printer.id, printer.name, printer.printerType, printer.enabled,
    printer.printerURL, printer.webSocketURL, printer.username, printer.apiKey, printer.password,
    cameras.filter(camera => camera.printerId === printer.id).map(camera => [
      camera.id, camera.printerId, camera.streamURL, camera.aspectRatio,
      camera.rotationClockwise, camera.flipHorizontal, camera.flipVertical,
    ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ])
}

function incidents(snapshot: BedClearSnapshot) {
  if (!Array.isArray(snapshot?.states) || snapshot.states.some(state =>
    !Number.isInteger(state.printerId) || (state.required && typeof state.incidentId !== 'string'))) {
    throw new Error('Cannot verify print bed status. Reload and try printing again.')
  }
  return new Map(snapshot.states.filter(state => state.required).map(state => [state.printerId, state.incidentId!]))
}

export class ManualBedConfirmationService {
  static async confirm(jobs: ManualBedJob[]): Promise<void> {
    if (!jobs.length) return
    const manual = useManualBedConfirmationStore()
    const sessionGeneration = manual.sessionGeneration
    const assertSession = () => {
      if (manual.sessionGeneration !== sessionGeneration) throw new ManualBedConfirmationCancelled()
    }
    const selected = [...new Map(jobs.map(job => [job.printerId, { ...job }])).values()]
    // Camera discovery failure is shown as unavailable; it never supplies an old image.
    const [printers, cameras, before] = await Promise.all([
      PrintersService.getPrinters(),
      CameraStreamService.listCameraStreams().catch(() => []),
      BedClearService.state().then(incidents),
    ])
    assertSession()
    if (selected.some(job => !printers.some(printer => printer.id === job.printerId))) {
      throw new Error('Cannot identify the selected printer. Reload the printer list before printing.')
    }
    const reviewed = new Map(selected.map(job => [job.printerId, configuration(printers.find(printer => printer.id === job.printerId)!, cameras)]))
    await manual.request(selected.map(job => ({
      ...job,
      name: printers.find(printer => printer.id === job.printerId)!.name,
      cameras: cameras.filter(camera => camera.printerId === job.printerId),
      incidentId: before.get(job.printerId),
    })))
    assertSession()
    const [currentPrinters, currentCameras, after] = await Promise.all([
      PrintersService.getPrinters(),
      CameraStreamService.listCameraStreams().catch(() => []),
      BedClearService.state().then(incidents),
    ])
    assertSession()
    if (selected.some(job => {
      const current = currentPrinters.find(printer => printer.id === job.printerId)
      return !current || reviewed.get(job.printerId) !== configuration(current, currentCameras)
    })) {
      throw new Error('The selected printer or camera configuration changed. Start printing again to review the correct live feed.')
    }
    if (selected.some(job => before.get(job.printerId) !== after.get(job.printerId))) {
      throw new Error('The print bed status changed while you were reviewing the camera. Start printing again to review and confirm the current bed.')
    }
    for (const job of selected) {
      const incidentId = before.get(job.printerId)
      if (!incidentId) continue
      // Bind acknowledgement to the incident that was displayed, even if another
      // job finishes while these requests are in flight. The server rejects stale IDs.
      const result = await BedClearService.acknowledge(job.printerId, incidentId)
      assertSession()
      if (result?.printerId !== job.printerId || result.required !== false) {
        throw new Error('The bed confirmation could not be saved. Try printing again.')
      }
    }
    await useBedClearStore().refresh()
    assertSession()
  }
}
