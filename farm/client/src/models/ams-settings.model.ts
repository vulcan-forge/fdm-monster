import type { AmsSettings, AmsPlan } from '@/backend/ams-settings.service'

// Use the same RGB value for each named shade across all slots and printers.
export const slotColors = {
  Black: '161616', White: 'FFFFFF', Red: 'F72323', Green: '00AE42',
  Blue: '0A2989', Yellow: 'F4EE2A', Orange: 'FF6A13', Purple: '5E43B7',
  Pink: 'F55A74', Brown: '9D432C', Gray: '8E9089', Silver: 'A6A9AA'
}

export function colorName(color: string) {
  return Object.entries(slotColors).find(([, hex]) => hex === color.slice(0, 6))?.[0]
}

export function draftSlots(settings: AmsSettings) {
  return settings.slots.map(s => ({
    slot: s.slot,
    profile: settings.profiles.some(p => p.id === s.profile) ? s.profile : '',
    color: s.color.slice(0, 6)
  }))
}

// Each target must be reviewed against its own live report. Never copy the source revision.
export function planSettings(settings: AmsSettings, draft: AmsPlan['slots'], autoRefill: boolean | null): AmsPlan {
  if (!settings.idle) throw new Error(`${settings.name} is busy. Wait until it is idle.`)
  const plan: AmsPlan = { revision: settings.revision, slots: [] }
  for (const edit of draft) {
    const slot = settings.slots[edit.slot]
    if (!edit.profile || !/^[0-9A-F]{6}$/.test(edit.color))
      throw new Error(`Choose a profile and color for slot ${edit.slot + 1}.`)
    if (slot.occupied && slot.profile === edit.profile && slot.color === edit.color + 'FF') continue
    if (slot.locked || !slot.occupied)
      throw new Error(`${settings.name} slot ${edit.slot + 1} is empty or protected. Review the physical spools.`)
    plan.slots.push({ ...edit })
  }
  if (autoRefill !== null && autoRefill !== settings.autoRefill) {
    if (settings.autoRefill === null) throw new Error(`${settings.name} did not report Auto Refill.`)
    plan.autoRefill = autoRefill
  }
  return plan
}
