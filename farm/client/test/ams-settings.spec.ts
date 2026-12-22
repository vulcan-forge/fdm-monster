import { describe, expect, it } from 'vitest'
import { draftSlots, planSettings } from '@/models/ams-settings.model'
import { initialFilamentChoice, selectedPrintOptions } from '@/models/filament-selection.model'
import type { AmsSettings } from '@/backend/ams-settings.service'

function settings(): AmsSettings {
  return {
    name: 'B9', revision: 'source', idle: true, autoRefill: true,
    profiles: [{ id: 'GFL99', material: 'PLA' }],
    slots: [0, 1, 2, 3].map(slot => ({
      slot, label: String(slot + 1), occupied: true, locked: false, material: 'PLA',
      profile: 'GFL99', color: slot < 2 ? '000000FF' : '00AE42FF', spoolKey: (slot < 2 ? 'a' : 'b').repeat(64)
    }))
  }
}

describe('Farm AMS settings', () => {
  it('only sends the edited slot and keeps its profile and refill setting', () => {
    const s = settings()
    const draft = draftSlots(s)
    draft[2].color = '3F1562'
    expect(planSettings(s, draft, true)).toEqual({
      revision: 'source', slots: [{ slot: 2, profile: 'GFL99', color: '3F1562' }]
    })
  })

  it('compares each destination separately and blocks protected or busy targets', () => {
    const draft = draftSlots(settings())
    const target = { ...settings(), name: 'B10', revision: 'target' }
    target.slots[1].color = 'FFFFFFFF'
    expect(planSettings(target, draft, false)).toEqual({ revision: 'target', slots: [draft[1]], autoRefill: false })
    target.slots[1].locked = true
    expect(() => planSettings(target, draft, false)).toThrow(/B10 slot 2/)
    target.idle = false
    expect(() => planSettings(target, draft, true)).toThrow(/busy/)
  })

  it('remembers the actual spool across a color override and project index gaps', () => {
    const s = settings()
    const printer = {
      printerId: 15, name: s.name, filamentCount: 3, filaments: [{ id: 2, color: '#00AE42', type: 'PLA' }],
      ams: { ...s, connected: true, receivedAt: 1 }
    }
    const choice = initialFilamentChoice(printer)
    choice.slots[2] = 0
    const { printOptions } = selectedPrintOptions(choice)
    expect(printOptions.refillKeys).toEqual([null, null, s.slots[0].spoolKey])
    s.slots[0].occupied = false
    expect(initialFilamentChoice({ ...printer, printOptions }).slots[2]).toBe(1)
    printer.ams.autoRefill = false
    expect(initialFilamentChoice({ ...printer, printOptions }).slots[2]).toBeUndefined()
    expect(selectedPrintOptions(initialFilamentChoice(printer)).printOptions).toEqual({ filamentSource: 'ams', amsMapping: [-1, -1, 2] })
  })
})
