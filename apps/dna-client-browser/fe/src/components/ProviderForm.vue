<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  JEV_PROVIDERS,
  LLM_PROVIDERS,
  type ProviderInput,
  type ProviderSettings,
  type ProviderStatus,
} from "@dna/sdk";
import { api } from "../client/store";

const props = defineProps<{ kind: "llm" | "jev"; status: ProviderStatus }>();
const emit = defineEmits<{ saved: [settings: ProviderSettings] }>();

const labels: Record<string, string> = {
  openrouter: "OpenRouter",
  "openai-compatible": "OpenAI Compatible",
  custom: "Custom Endpoint",
  typesafe: "typesafe.ai",
  faux: "Faux (offline)",
  fixture: "Fixture (offline)",
  mock: "Mock (offline)",
  auto: "Automatic",
};
const choices = computed<readonly string[]>(() =>
  props.kind === "llm" ? LLM_PROVIDERS : JEV_PROVIDERS,
);
const provider = ref(props.status.provider);
const model = ref(props.status.model);
const endpoint = ref(props.status.endpoint ?? "");
const apiKey = ref("");
const clearKey = ref(false);
const form = ref<HTMLFormElement>();
const busy = ref<"test" | "save">();
const message = ref("");
const failed = ref(false);

const hasEndpoint = computed(() => ["custom", "openai-compatible"].includes(provider.value));
const sameEndpoint = computed(
  () =>
    provider.value === props.status.provider &&
    (!hasEndpoint.value || endpoint.value.trim() === props.status.endpoint),
);
const selectable = computed(() => choices.value.includes(provider.value));

function reset(status: ProviderStatus) {
  provider.value = status.provider;
  model.value = status.model;
  endpoint.value = status.endpoint ?? "";
  apiKey.value = "";
  clearKey.value = false;
}
watch(
  () => props.status,
  (next, previous) => {
    if (
      next.provider !== previous.provider ||
      next.model !== previous.model ||
      next.endpoint !== previous.endpoint ||
      next.hasSavedApiKey !== previous.hasSavedApiKey
    )
      reset(next);
  },
);

function selectProvider() {
  message.value = "";
  if (provider.value === props.status.provider) {
    reset(props.status);
    return;
  }
  endpoint.value = provider.value === "openai-compatible" ? "https://api.openai.com/v1" : "";
  model.value =
    props.kind === "llm"
      ? provider.value === "openrouter"
        ? "openrouter/free"
        : ""
      : provider.value === "openrouter"
        ? "~typesafe/jev-latest"
        : "jev-latest";
  apiKey.value = "";
  clearKey.value = false;
}

function input(): ProviderInput {
  const values = {
    model: model.value.trim(),
    endpoint: hasEndpoint.value ? endpoint.value.trim() || undefined : undefined,
    apiKey: apiKey.value.trim() || (clearKey.value && sameEndpoint.value ? null : undefined),
  };
  return props.kind === "llm"
    ? { kind: "llm", provider: provider.value as (typeof LLM_PROVIDERS)[number], ...values }
    : { kind: "jev", provider: provider.value as (typeof JEV_PROVIDERS)[number], ...values };
}

async function apply(action: "test" | "save") {
  busy.value = action;
  message.value = "";
  failed.value = false;
  try {
    if (action === "test") {
      await api.testProvider(input());
      message.value = "Connection test passed.";
    } else {
      const updated = await api.setProvider(input());
      reset(updated[props.kind]);
      emit("saved", updated);
      message.value = "Provider saved.";
    }
  } catch (error) {
    failed.value = true;
    message.value = (error as Error).message;
  } finally {
    busy.value = undefined;
  }
}
</script>

<template>
  <form ref="form" class="provider-form" @submit.prevent="apply('save')" @input="message = ''">
    <fieldset :disabled="!!busy">
      <legend>{{ kind === "llm" ? "LLM" : "Jev" }}</legend>
      <label>
        Provider
        <select v-model="provider" @change="selectProvider">
          <option v-if="!choices.includes(status.provider)" :value="status.provider" disabled>
            {{ labels[status.provider] ?? status.provider }}
          </option>
          <option v-for="choice in choices" :key="choice" :value="choice">
            {{ labels[choice] }}
          </option>
        </select>
      </label>
      <template v-if="selectable">
        <label v-if="hasEndpoint">
          {{ kind === "llm" ? "API base URL" : "System One endpoint URL" }}
          <input
            v-model="endpoint"
            type="url"
            :required="provider === 'custom'"
            :placeholder="
              kind === 'llm' ? 'http://localhost:8000/v1' : 'http://localhost:8000/v1/systemone'
            "
            maxlength="2048"
          />
        </label>
        <label>
          Model ID
          <input v-model="model" type="text" required maxlength="120" spellcheck="false" />
        </label>
        <label>
          API key
          <input
            v-model="apiKey"
            type="password"
            autocomplete="new-password"
            :placeholder="sameEndpoint && status.hasApiKey ? 'Key configured' : 'Enter an API key'"
            maxlength="4096"
          />
        </label>
        <label v-if="sameEndpoint && status.hasSavedApiKey && !apiKey" class="provider-clear">
          <input v-model="clearKey" type="checkbox" />
          Clear saved key
        </label>
        <div class="provider-actions">
          <button type="button" class="pill" @click="form?.reportValidity() && apply('test')">
            {{ busy === "test" ? "Testing…" : "Test connection" }}
          </button>
          <button type="submit" class="pill">{{ busy === "save" ? "Saving…" : "Save" }}</button>
        </div>
      </template>
    </fieldset>
    <p v-if="message" :role="failed ? 'alert' : 'status'">{{ message }}</p>
  </form>
</template>

<style scoped src="./provider-form.css"></style>
