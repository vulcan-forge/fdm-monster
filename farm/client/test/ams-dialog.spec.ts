import { mount, flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import AmsSettingsDialog from '@/components/PrinterGrid/AmsSettingsDialog.vue'
import { AmsSettingsService, type AmsSettings } from '@/backend/ams-settings.service'
import type { PrinterDto } from '@/models/printers/printer.model'

vi.mock('@/store/printer.store', () => ({
  usePrinterStore: () => ({
    printers: ['B9', 'B10', 'B11', 'B12'].map((name, i) => ({
      id: 15 + i, name, enabled: true, printerType: 3, username: '01P-test'
    }))
  })
}))

function live(id: number): AmsSettings {
  return {
    name: 'B' + (id - 6), revision: String(id), autoRefill: false, idle: true,
    profiles: [{ id: 'GFL99', material: 'PLA' }],
    slots: [0, 1, 2, 3].map(slot => ({
      slot, label: String(slot), profile: 'GFL99', material: 'PLA', color: 'FFFFFFFF', occupied: true, locked: false
    }))
  }
}

describe('AMS review dialog', () => {
  it('previews only opted-in printers and reports a failed save separately', async () => {
    const read = vi.spyOn(AmsSettingsService, 'read').mockImplementation(async id => live(id))
    const save = vi.spyOn(AmsSettingsService, 'save').mockImplementation(async id => {
      if (id === 16) throw new Error('Printer busy')
      return live(id)
    })
    const wrapper = mount(AmsSettingsDialog, {
      props: { printer: { id: 15, name: 'B9' } as PrinterDto },
      global: { stubs: {
        VDialog: { template: '<div><slot /></div>' },
        VBtn: { template: '<button><slot /></button>' },
        VProgressLinear: true
      } }
    })
    try {
      await flushPromises()
      expect(read).toHaveBeenCalledTimes(1)
      expect(wrapper.text()).not.toContain('B12')
      const click = (text: string) => wrapper.findAll('button').find(b => b.text().includes(text))!.trigger('click')
      await click('1 + 2 black')
      await click('3 + 4 green')
      await wrapper.get('.toggle input').setValue(true)
      await wrapper.get('.targets input').setValue(true)
      await click('Review changes')
      await flushPromises()
      expect(save).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('Apply to B9, B10')
      await click('Apply to')
      await flushPromises()
      expect(save.mock.calls.map(([id]) => id)).toEqual([15, 16])
      expect(save.mock.calls[1][1]).toEqual({
        revision: '16', autoRefill: true,
        slots: ['000000', '000000', '00AE42', '00AE42'].map((color, slot) => ({ slot, color, profile: 'GFL99' }))
      })
      expect(wrapper.text()).toContain('B9 · Settings confirmed')
      expect(wrapper.text()).toContain('B10 · Not confirmed')
    } finally {
      wrapper.unmount()
      vi.restoreAllMocks()
    }
  })
})
