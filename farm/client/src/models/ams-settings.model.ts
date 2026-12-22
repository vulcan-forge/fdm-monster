import type { AmsSettings, AmsPlan } from '@/backend/ams-settings.service'

export function expectedGroups(settings: AmsSettings) {
  const groups = new Map<string, number[]>()
  for (const slot of settings.slots) {
    if (!slot.occupied || !slot.spoolKey) continue
    const group = groups.get(slot.spoolKey) ?? []
    group.push(slot.slot + 1)
    groups.set(slot.spoolKey, group)
  }
  return [...groups.values()].filter(group => group.length > 1).map(group => group.join(' ↔ '))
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
