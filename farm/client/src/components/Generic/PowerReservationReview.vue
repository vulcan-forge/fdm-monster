<template>
  <div v-if="canReview" class="power-reservation-review">
    <button type="button" :disabled="busy" @click="review">{{ busy ? 'Verifying idle printers…' : 'Review reservation' }}</button>
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import type { PowerAttempt } from '@/models/power.model'
import { usePowerStore } from '@/store/power.store'
import { useProfileStore } from '@/store/profile.store'
import { uploadErrorMessage } from '@/utils/error.utils'
const props = defineProps<{ attempt: PowerAttempt }>()
const emit = defineEmits<{ resolved: [message: string] }>()
const power = usePowerStore(), profile = useProfileStore()
const busy = ref(false), error = ref('')
const canReview = computed(() => profile.isAdmin && props.attempt.status === 'uncertain' && (power.snapshot.reservations || []).some(reservation => reservation.attemptId === props.attempt.id))
async function review() {
  if (!canReview.value || busy.value) return
  if (!confirm('Review this unconfirmed print start?\n\nCheck the printer screens and clear completed prints from the plates first. The server will verify that every printer in this batch is connected and idle before releasing its startup power reservation.\n\nThis only releases the reservation. It does not upload, resend, resume, cancel, or restart a print.')) return
  busy.value = true; error.value = ''
  try {
    const result = await power.resolve(props.attempt.id)
    emit('resolved', result.message || 'Every printer was verified idle and the startup reservation was released. Nothing was resent.')
  } catch (cause) { error.value = uploadErrorMessage(cause) }
  finally { busy.value = false }
}
</script>
<style scoped>
.power-reservation-review { display:grid; gap:7px; max-width:100%; }.power-reservation-review button { border:1px solid #bda069; color:#ebd3a5; border-radius:6px; padding:9px 12px; font-size:12px; cursor:pointer; }.power-reservation-review button:disabled { opacity:.5; cursor:wait; }.power-reservation-review p { color:#ffb8a8; font-size:12px; line-height:1.5; max-width:360px; overflow-wrap:anywhere; }
</style>
