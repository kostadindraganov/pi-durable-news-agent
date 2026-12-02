<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { ProviderSettings } from "@dna/sdk";
import { api, attempt, refreshInfo } from "../client/store";
import ProviderForm from "./ProviderForm.vue";
import FirecrawlForm from "./FirecrawlForm.vue";

const settings = ref<ProviderSettings>();
const loading = ref(false);

async function load() {
  loading.value = true;
  settings.value = await attempt(() => api.providers());
  loading.value = false;
}

function saved(value: ProviderSettings, refresh: boolean) {
  settings.value = value;
  if (refresh) void attempt(refreshInfo);
}

onMounted(load);
</script>

<template>
  <div class="drawer-body">
    <p v-if="loading" role="status">Loading providers…</p>
    <template v-else-if="settings">
      <ProviderForm kind="llm" :status="settings.llm" @saved="saved($event, true)" />
      <ProviderForm kind="jev" :status="settings.jev" @saved="saved($event, false)" />
      <FirecrawlForm :status="settings.firecrawl" @saved="saved($event, true)" />
    </template>
    <button v-else type="button" class="pill" @click="load">Reload providers</button>
  </div>
</template>
