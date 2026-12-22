export interface BambuPrintOptions {
  filamentSource: 'ams' | 'external'
  amsMapping?: number[]
  refillKeys?: (string | null)[]
}

export interface SlicedFilament { id: number; type: string; color: string }
export interface AmsSlot { slot: number; label: string; material: string; color: string; occupied: boolean; spoolKey?: string }
export interface PreparedPrinter {
  printerId: number
  name: string
  filaments: SlicedFilament[]
  filamentCount: number
  ams: { connected: boolean; receivedAt: number | null; slots: AmsSlot[]; autoRefill?: boolean | null }
  printOptions?: BambuPrintOptions
}
export interface PrinterPrintOptions { printerId: number; printOptions: BambuPrintOptions }
export interface PreparedPrintJob { printerId: number; path?: string; jobId?: number; fileStorageId?: string }
export interface FilamentChoice { printer: PreparedPrinter; source: 'ams' | 'external'; slots: Record<number, number | undefined> }

export class FilamentSelectionCancelled extends Error {
  constructor() { super('Filament selection cancelled'); this.name = 'FilamentSelectionCancelled' }
}
export const isFilamentSelectionCancelled = (error: unknown): error is FilamentSelectionCancelled => error instanceof FilamentSelectionCancelled

const materialKey = (value: string) => value.trim().toUpperCase().replace(/\s+/g, '')
export const compatibleSlot = (filament: SlicedFilament, slot: AmsSlot) => slot.occupied && !!materialKey(filament.type) && materialKey(filament.type) === materialKey(slot.material)
export function filamentColor(value: string) {
  const color = value.replace(/^#/, '').slice(0, 6)
  return /^[0-9a-f]{6}$/i.test(color) ? `#${color.toUpperCase()}` : undefined
}
export function initialFilamentChoice(printer: PreparedPrinter): FilamentChoice {
  const slots: FilamentChoice['slots'] = {}
  for (const filament of printer.filaments) {
    const key = printer.printOptions?.refillKeys?.[filament.id]
    const saved = printer.ams.slots.find(slot => slot.slot === printer.printOptions?.amsMapping?.[filament.id] && compatibleSlot(filament, slot) && (!key || slot.spoolKey === key))
    const peer = key && printer.ams.autoRefill && printer.ams.slots.find(slot => slot.spoolKey === key && compatibleSlot(filament, slot))
    const exact = printer.ams.slots.find(slot => compatibleSlot(filament, slot) && !!filamentColor(filament.color) && filamentColor(slot.color) === filamentColor(filament.color))
    slots[filament.id] = (saved || peer || (key ? undefined : exact))?.slot
  }
  return { printer, source: printer.printOptions?.filamentSource === 'external' && printer.filaments.length === 1 ? 'external' : 'ams', slots }
}
export function validFilamentChoice(choice: FilamentChoice) {
  if (choice.source === 'external') return choice.printer.filaments.length === 1
  return choice.printer.ams.connected && choice.printer.filaments.length > 0 && choice.printer.filaments.every(filament => choice.printer.ams.slots.some(slot => slot.slot === choice.slots[filament.id] && compatibleSlot(filament, slot)))
}
export function selectedPrintOptions(choice: FilamentChoice): PrinterPrintOptions {
  if (!validFilamentChoice(choice)) throw new Error(`Select a compatible filament for ${choice.printer.name}.`)
  if (choice.source === 'external') return { printerId: choice.printer.printerId, printOptions: { filamentSource: 'external' } }
  const amsMapping = Array<number>(choice.printer.filamentCount).fill(-1)
  for (const filament of choice.printer.filaments) amsMapping[filament.id] = choice.slots[filament.id]!
  const refillKeys = amsMapping.map(id => choice.printer.ams.slots.find(s => s.slot === id)?.spoolKey ?? null)
  const useRefill = choice.printer.ams.autoRefill && refillKeys.some(Boolean)
  return { printerId: choice.printer.printerId, printOptions: { filamentSource: 'ams', amsMapping, ...(useRefill ? { refillKeys } : {}) } }
}
