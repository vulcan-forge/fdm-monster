<template>
  <section class="alarm-settings">
    <h3>Print finish alarm</h3>
    <p class="text-body-2 mb-3">Play a sound in open FDM Monster dashboards when a printer completes a job.</p>
    <v-alert v-if="error" type="error" density="compact" class="mb-2">{{ error }}</v-alert>
    <v-btn v-if="!alarm.config && error" size="small" @click="load">Retry</v-btn>
    <template v-if="alarm.config">
      <v-switch :model-value="alarm.config.enabled" :disabled="busy || !canEdit" label="Enable farm alarm"
        color="primary" hide-details @update:model-value="toggle" />
      <v-select v-model="source" label="Sound source" :items="sources" :disabled="busy || !canEdit" />
      <v-text-field v-if="source === 'youtube'" v-model="youtubeUrl" label="YouTube video link"
        placeholder="https://www.youtube.com/watch?v=…" :disabled="busy || !canEdit"
        hint="Requires an embeddable video. Background tabs play a chime." persistent-hint />
      <template v-if="source === 'mp3'">
        <p v-if="alarm.config?.mp3Name" class="text-body-2 mb-2">Uploaded track: {{ alarm.config?.mp3Name }}</p>
        <v-file-input v-model="file" label="Choose MP3 (up to 20 MiB)" accept=".mp3,audio/mpeg"
          :disabled="busy || !canEdit" clearable />
      </template>
      <div class="d-flex flex-wrap ga-2">
        <v-btn v-if="canEdit" color="primary" :loading="busy" :disabled="!valid || !dirty" @click="save">Save sound</v-btn>
        <v-btn :disabled="busy || dirty" variant="outlined" @click="alarm.play()">Test saved sound</v-btn>
      </div>
      <p v-if="status" role="status" class="text-body-2 mt-2">{{ status }}</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { isAxiosError } from 'axios'
import { FinishAlarmService, type FinishAlarmSettings } from '@/backend/finish-alarm.service'
import { useFinishAlarmStore } from '@/store/finish-alarm.store'
import { useAuthStore } from '@/store/auth.store'
import { useProfileStore } from '@/store/profile.store'

const alarm = useFinishAlarmStore()
const auth = useAuthStore()
const profile = useProfileStore()
const canEdit = computed(() => !profile.isDemoUser && (profile.isAdmin || auth.loginRequired === false))
const sources = [{ title: 'Built-in chime', value: 'chime' }, { title: 'YouTube video', value: 'youtube' }, { title: 'Uploaded MP3', value: 'mp3' }]
const source = ref<FinishAlarmSettings['source']>('chime')
const youtubeUrl = ref('')
const file = ref<File | File[] | null>(null)
const chosen = computed(() => Array.isArray(file.value) ? file.value[0] : file.value)
const busy = ref(false)
const error = ref('')
const status = ref('')
function savedUrl(settings: FinishAlarmSettings) {
  return settings.youtubeId ? 'https://www.youtube.com/watch?v=' + settings.youtubeId : ''
}
function changedFrom(settings: FinishAlarmSettings) {
  return source.value !== settings.source ||
    (source.value === 'youtube' && youtubeUrl.value.trim() !== savedUrl(settings)) ||
    (source.value === 'mp3' && !!chosen.value)
}
const dirty = computed(() => !!alarm.config && changedFrom(alarm.config))
const valid = computed(() => source.value === 'mp3' ? !!(chosen.value || alarm.config?.mp3Name) :
  source.value === 'youtube' ? !!youtubeUrl.value.trim() : true)

function explain(err: unknown) {
  if (isAxiosError(err)) {
    const data = err.response?.data
    return [data?.message, data?.error?.message, data?.error, err.message].find(value => typeof value === 'string') || 'Could not save the alarm.'
  }
  return err instanceof Error ? err.message : 'Could not update the alarm.'
}
function sync(settings: FinishAlarmSettings) {
  source.value = settings.source
  youtubeUrl.value = savedUrl(settings)
  file.value = null
}
let previousSettings: FinishAlarmSettings | null = null
watch(() => alarm.config, settings => {
  if (!settings) return
  if (!previousSettings || !changedFrom(previousSettings)) sync(settings)
  previousSettings = settings
}, { immediate: true, flush: 'sync' })
async function load() {
  error.value = ''
  try { await alarm.refresh() } catch (err) { error.value = explain(err) }
}
async function toggle(enabled: boolean | null) {
  const current = alarm.config
  if (!current || busy.value || !canEdit.value) return
  busy.value = true
  error.value = ''; status.value = ''
  try { alarm.apply(await FinishAlarmService.save(!!enabled, current.source)) }
  catch (err) { error.value = explain(err) } finally { busy.value = false }
}
async function save() {
  if (!alarm.config || busy.value || !canEdit.value) return
  busy.value = true
  error.value = ''; status.value = ''
  try {
    if (source.value === 'mp3' && chosen.value) {
      if (chosen.value.size > 20 * 1024 * 1024) throw new Error('Choose an MP3 of 20 MiB or less.')
      alarm.apply(await FinishAlarmService.upload(chosen.value))
    } else {
      alarm.apply(await FinishAlarmService.save(alarm.config.enabled, source.value,
        source.value === 'youtube' ? youtubeUrl.value.trim() : undefined))
    }
    sync(alarm.config)
    status.value = 'Alarm sound saved.'
  } catch (err) { error.value = explain(err) } finally { busy.value = false }
}
onMounted(load)
</script>

<style scoped>
.alarm-settings { max-width: 42rem; padding: 16px 0; }
</style>
