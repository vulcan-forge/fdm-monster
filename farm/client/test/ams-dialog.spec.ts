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
    profiles: [{ id: 'GFA00', material: 'PLA', label: 'Bambu PLA Basic' }],
    slots: [0, 1, 2, 3].map(slot => ({
      slot, label: String(slot), profile: 'GFA00', material: 'PLA', color: 'FFFFFFFF', occupied: true, locked: false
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
        VProgressLinear: true, VIcon: true
      } }
    })
    try {
      await flushPromises()
      expect(read).toHaveBeenCalledTimes(1)
      expect(wrapper.text()).not.toContain('B12')
      const click = (text: string) => wrapper.findAll('button').find(b => b.text().includes(text))!.trigger('click')
      expect(wrapper.text()).not.toMatch(/Expected matches|1 \+ 2 black|3 \+ 4 green/i)
      expect(wrapper.text()).toContain('Bambu PLA Basic')
      const byLabel = (label: string) => wrapper.get('button[aria-label="' + label + '"]')
      await byLabel('Change slot 2 color').trigger('click')
      await wrapper.get('.picker .v-btn, .picker > button').trigger('click')
      expect(byLabel('Change slot 2 color').text()).toContain('White')
      for (const slot of [2, 4]) {
        await byLabel('Change slot ' + slot + ' color').trigger('click')
        await wrapper.findAll('.options button').find(b => b.text() === 'Red')!.trigger('click')
        expect(wrapper.find('.picker').exists()).toBe(false)
        expect(byLabel('Change slot ' + slot + ' color').text()).toContain('Red')
      }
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
        slots: [1, 3].map(slot => ({ slot, color: 'F72323', profile: 'GFA00' }))
      })
      expect(wrapper.text()).toContain('B9 · Settings confirmed')
      expect(wrapper.text()).toContain('B10 · Not confirmed')
      save.mockClear()
      for (const [i, name] of ['Black', 'Green', 'Red', 'Blue'].entries()) {
        await byLabel('Change slot ' + (i + 1) + ' color').trigger('click')
        await wrapper.findAll('.options button').find(b => b.text() === name)!.trigger('click')
      }
      await wrapper.get('.toggle input').setValue(false)
      await click('Save')
      await flushPromises()
      expect(save).toHaveBeenCalledTimes(1)
      expect(save.mock.calls[0][1].slots.map(s => s.color)).toEqual(['161616', '00AE42', 'F72323', '0A2989'])
      expect(save.mock.calls[0][1].autoRefill).toBeUndefined()
    } finally {
      wrapper.unmount()
      vi.restoreAllMocks()
    }
  })
})
