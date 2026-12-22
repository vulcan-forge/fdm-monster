<template>
  <v-dialog :model-value="true" max-width="350" aria-labelledby="ams-color-title" @update:model-value="emit('cancel')">
    <section class="picker" @click.stop>
      <h3 id="ams-color-title">{{ printer }} · Slot {{ slot + 1 }} color</h3>
      <div class="options">
        <button v-for="(hex, name) in slotColors" :key="hex" type="button"
          :aria-pressed="hex === color" @click="emit('choose', hex)">
          <span :style="{ backgroundColor: '#' + hex }" />{{ name }}
        </button>
      </div>
      <v-btn variant="text" block @click="emit('cancel')">Cancel</v-btn>
    </section>
  </v-dialog>
</template>

<script setup lang="ts">
import { slotColors } from '@/models/ams-settings.model'

defineProps<{ printer: string; slot: number; color: string }>()
const emit = defineEmits<{ cancel: []; choose: [color: string] }>()
</script>

<style scoped>
.picker { padding: 20px; border-radius: 14px; overflow: auto; max-height: 90dvh; background: rgb(var(--v-theme-surface)); color: rgb(var(--v-theme-on-surface)); font-size: 14px; }
h3 { font-size: 18px; }
.options { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 16px 0 10px; }
.options button { display: flex; align-items: center; gap: 10px; padding: 10px; border: 1px solid #818e8880; border-radius: 7px; cursor: pointer; }
.options button:hover { border-color: currentColor; }
.options button[aria-pressed=true] { box-shadow: inset 0 0 0 2px rgb(var(--v-theme-primary)); }
span { width: 22px; height: 22px; border-radius: 50%; border: 1px solid #999; }
</style>
