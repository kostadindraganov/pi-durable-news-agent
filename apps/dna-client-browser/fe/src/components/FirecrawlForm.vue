<script setup lang="ts">
import { ref } from "vue";
import type { FirecrawlProviderStatus, ProviderSettings } from "@dna/sdk";
import { api } from "../client/store";

defineProps<{ status: FirecrawlProviderStatus }>();
const emit = defineEmits<{ saved: [settings: ProviderSettings] }>();
const key = ref("");
const saving = ref(false);
const result = ref<{ text: string; error: boolean }>();

async function save(apiKey: string | null) {
  saving.value = true;
  result.value = undefined;
  try {
    const settings = await api.setProvider({ kind: "firecrawl", apiKey });
    key.value = "";
    emit("saved", settings);
    result.value = { text: apiKey ? "Firecrawl key saved." : "Saved key removed.", error: false };
  } catch (error) {
    result.value = { text: (error as Error).message, error: true };
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <form class="provider-form" @submit.prevent="save(key.trim())">
    <fieldset :disabled="saving">
      <legend>Firecrawl</legend>
      <label>
        API key
        <input
          v-model="key"
          type="password"
          autocomplete="new-password"
          :placeholder="status.hasApiKey ? 'Key configured' : 'Enter an API key'"
          maxlength="4096"
          required
        />
      </label>
      <div class="provider-actions">
        <button type="submit" class="pill" :disabled="!key.trim()">
          {{ saving ? "Saving…" : "Save" }}
        </button>
        <button v-if="status.hasSavedApiKey" type="button" class="pill" @click="save(null)">
          Clear saved key
        </button>
      </div>
    </fieldset>
    <p v-if="result" :role="result.error ? 'alert' : 'status'">{{ result.text }}</p>
  </form>
</template>

<style scoped src="./provider-form.css"></style>
