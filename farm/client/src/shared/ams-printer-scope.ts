import { BambuType } from '@/shared/printer-types.constants'

export function isConfiguredAmsPrinter(printer: { name?: string; printerType?: number; username?: string } | undefined): boolean {
  if (printer?.printerType !== BambuType || !/^B(?:9|10|11)$/i.test(printer.name?.trim() || '')) return false
  const serial = printer.username?.trim()
  return !serial || /^01P/i.test(serial)
}
