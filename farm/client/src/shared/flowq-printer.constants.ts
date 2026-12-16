import type { PrinterDto } from '@/models/printers/printer.model'
import { MoonrakerType } from '@/shared/printer-types.constants'

const flowqPrinters: Readonly<Record<number, string>> = { 8: 'S1', 6: 'S2', 7: 'S3', 10: 'S4', 23: 'S5', 24: 'S6' }

export function hasFlowqFeeder(printer?: Pick<PrinterDto, 'id' | 'name' | 'printerType'>): boolean {
  return !!printer && printer.printerType === MoonrakerType && flowqPrinters[printer.id] === printer.name.trim().toUpperCase()
}
