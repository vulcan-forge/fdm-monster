<template>
  <div>
    <div v-if="smAndDown" class="settings-mobile-nav"><label for="settings-section">Settings section</label><select id="settings-section" :value="route.path" @change="navigateSettings"><option v-for="item in visibleItems" :key="item.path" :value="item.path">{{ item.title }}</option></select></div>
    <v-row no-gutters>
      <v-navigation-drawer v-if="!smAndDown" :permanent="true">
        <v-list
          density="compact"
          nav
        >
          <v-list-item
            v-for="item in visibleItems"
            :key="item.title"
            :to="item.path"
            link
            :prepend-icon="item.icon"
            :title="item.title"
            router-link
            :style="item.divider ? 'border-bottom: 1px solid gray' : ''"
          />
        </v-list>
      </v-navigation-drawer>

      <v-col>
        <router-view />
      </v-col>
    </v-row>
  </div>
</template>

<script lang="ts" setup>
import { computed, onMounted } from 'vue'
import { settingPage, settingsPage } from '@/router/setting.constants'
import { useProfileStore } from '@/store/profile.store'
import { useDisplay } from 'vuetify'
import { useRoute, useRouter } from 'vue-router'

const profileStore = useProfileStore()
const { smAndDown } = useDisplay()
const route = useRoute(), router = useRouter()
function navigateSettings(event: Event) {
  const path = (event.target as HTMLSelectElement).value
  if (Object.values(settingsPage).some(item => item.path === path)) void router.push(path)
}

// Make sure we have profile info to drive admin-only filtering.
onMounted(async () => {
  if (!profileStore.userId) {
    try {
      await profileStore.getProfile()
    } catch (error) {
      console.error('Failed to load profile for settings nav:', error)
    }
  }
})

// Filter out admin-only settings entries when the user lacks ADMIN.
const ADMIN_ONLY = new Set<string>([settingPage.apiKeys, settingPage.flowqFeeder])
const visibleItems = computed(() => {
  if (profileStore.isAdmin) return settingsPage
  const filtered: Record<string, (typeof settingsPage)[keyof typeof settingsPage]> = {}
  for (const [key, value] of Object.entries(settingsPage)) {
    if (key === settingPage.power && !profileStore.roles.includes('OPERATOR')) continue
    if (!ADMIN_ONLY.has(key)) filtered[key] = value
  }
  return filtered as typeof settingsPage
})
</script>
<style scoped>
.settings-mobile-nav { display:grid; gap:6px; padding:12px 16px 0; min-width:0; }.settings-mobile-nav label { color:#a9bcaf; font-size:11px; }.settings-mobile-nav select { width:100%; color:#edf4ef; background:#222c26; border:1px solid #50695a; border-radius:6px; padding:10px; font-size:13px; appearance:auto; }
</style>
