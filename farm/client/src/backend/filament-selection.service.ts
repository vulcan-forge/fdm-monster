import { BaseService } from './base.service'
import { useFilamentSelectionStore } from '@/store/filament-selection.store'
import type { PreparedPrinter, PreparedPrintJob } from '@/models/filament-selection.model'
import type { PrinterDto } from '@/models/printers/printer.model'
import { isConfiguredAmsPrinter } from '@/shared/ams-printer-scope'
import { usePrinterStore } from '@/store/printer.store'
import { ServerApi } from './server.api'
import { PowerService } from './power.service'

export class FilamentSelectionService extends BaseService {
  private static selectPrepared(printers: PreparedPrinter[], configured: PrinterDto[]) {
    const configuredIds = new Set(configured.map(printer => printer.id))
    const prepared = printers.filter(printer => configuredIds.has(printer.printerId) && isConfiguredAmsPrinter({ name: printer.name, printerType: 3 }))
    if ([...configuredIds].some(printerId => !prepared.some(printer => printer.printerId === printerId))) throw new Error('Filament preparation did not return AMS data for every selected AMS printer. Reload the printer list before printing.')
    return useFilamentSelectionStore().select(prepared)
  }
  static async forUpload(printers: PrinterDto[], file: File) {
    if (!printers.length) return []
    await PowerService.checkPrintFilenames(printers.map(printer => ({ printerId: printer.id, path: file.name })))
    const configured = printers.filter(isConfiguredAmsPrinter)
    const printerIds = [...new Set(configured.map(printer => printer.id))]
    if (!printerIds.length) return []
    const form = new FormData()
    form.append('printerIds', JSON.stringify([...new Set(printerIds)]))
    form.append('files[0]', file)
    const response = await this.postUpload('/api/v2/power/prepare-upload', form, { timeout: 0 })
    return this.selectPrepared((response.data as { printers: PreparedPrinter[] }).printers, configured)
  }
  static async forJobs(jobs: PreparedPrintJob[]) {
    if (!jobs.length) return []
    await PowerService.checkPrintFilenames(jobs)
    let printers = usePrinterStore().printers
    // Queue actions can be reached before the printer list has loaded. Resolve
    // unknown identities rather than letting an AMS printer silently bypass selection.
    if (jobs.some(job => !printers.some(printer => printer.id === job.printerId))) printers = await this.get<PrinterDto[]>(ServerApi.printerRoute)
    if (jobs.some(job => !printers.some(printer => printer.id === job.printerId))) throw new Error('Cannot verify the selected printer configuration. Reload the printer list before printing.')
    const requestedIds = new Set(jobs.map(job => job.printerId))
    const configured = printers.filter(printer => requestedIds.has(printer.id) && isConfiguredAmsPrinter(printer))
    const configuredIds = new Set(configured.map(printer => printer.id))
    const configuredJobs = jobs.filter(job => configuredIds.has(job.printerId))
    if (!configuredJobs.length) return []
    const response = await this.post<{ printers: PreparedPrinter[] }>('/api/v2/power/prepare-jobs', { jobs: configuredJobs })
    return this.selectPrepared(response.printers, configured)
  }
}
