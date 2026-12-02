<script setup lang="ts">
import { computed } from "vue";
import {
  Activity,
  Clock,
  Coins,
  Flame,
  LoaderCircle,
  PanelLeft,
  PanelRight,
  SlidersHorizontal,
  WifiOff,
  Zap,
} from "@lucide/vue";
import { usd } from "@dna/sdk";
import { layout, toggle } from "../client/layout";
import { go } from "../client/route";
import { agentState, api, attempt, connection, feed, info, now, ui } from "../client/store";

const busy = computed(() => agentState.value?.busy ?? false);
const schedule = computed(() => agentState.value?.schedule);
const countdown = computed(() => {
  if (schedule.value && schedule.value.everyMinutes === null) return "scheduled sweeps off";
  const at = schedule.value ? schedule.value.nextSweepAt : info.value?.nextSweepAt;
  if (!at) return "no sweep scheduled";
  const remaining = Math.max(0, Math.round((Date.parse(at) - now.value) / 1000));
  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor(remaining / 60) % 60;
  const seconds = remaining % 60;
  const duration = hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m` : "";
  return `next sweep in ${duration ? `${duration} ` : ""}${seconds}s`;
});
function every(minutes: number): string {
  if (minutes === 1) return "Every minute";
  if (minutes === 60) return "Every hour";
  if (minutes % 60 === 0) return `Every ${minutes / 60} hours`;
  return `Every ${minutes} min`;
}
const CARD_CHOICES = [3, 5, 7, 10, 15, 20, 30];
async function setCards(value: string) {
  const next = await attempt(() => api.setCardsPerSweep(Number(value)));
  if (next) feed.apply({ type: "schedule", schedule: next });
}
async function setSchedule(value: string) {
  const next = await attempt(() => api.setSchedule(value === "off" ? null : Number(value)));
  if (next) feed.apply({ type: "schedule", schedule: next });
}
/** All time: what the agent's model, jev and image generation have cost on this device. */
const spend = computed(() => agentState.value?.spend);
const firecrawl = computed(() => info.value?.firecrawl);
const creditsLeft = computed(() => firecrawl.value?.creditsLeft?.toLocaleString());
</script>

<template>
  <header class="topbar">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true"><Zap :size="17" /></span>
      <div>
        <strong>Durable News Agent</strong>
        <span class="tagline">News Worth Your Attention</span>
      </div>
    </div>
    <div class="agent-status" data-cap="status" :class="{ working: busy }" aria-live="polite">
      <template v-if="connection !== 'live'"
        ><WifiOff :size="16" /><span>{{
          connection === "unauthorized" ? "Token refused" : "Reconnecting"
        }}</span></template
      >
      <template v-else-if="busy"
        ><LoaderCircle :size="16" class="spin" /><span>Working</span></template
      >
      <template v-else
        ><Clock :size="16" /><span>Waiting, {{ countdown }}</span></template
      >
      <select
        v-if="schedule"
        class="schedule-select"
        data-cap="schedule"
        aria-label="Sweep schedule"
        :value="schedule.everyMinutes ?? 'off'"
        @change="setSchedule(($event.target as HTMLSelectElement).value)"
      >
        <option v-for="m in schedule.presets" :key="m" :value="m">{{ every(m) }}</option>
        <option value="off">Off</option>
      </select>
      <select
        v-if="schedule"
        class="schedule-select"
        aria-label="Cards per sweep"
        title="The most cards one sweep presents; jev ranks the candidates and keeps the top ones"
        :value="schedule.cardsPerSweep"
        @change="setCards(($event.target as HTMLSelectElement).value)"
      >
        <option
          v-for="n in [...new Set([...CARD_CHOICES, schedule.cardsPerSweep])].sort((a, b) => a - b)"
          :key="n"
          :value="n"
        >
          {{ n }} cards
        </option>
      </select>
    </div>
    <div class="topbar-right">
      <button
        class="stat link"
        data-cap="usage"
        :title="
          spend
            ? `Total spend: model ${usd(spend.modelUsd)}, jev ${usd(spend.jevUsd)}, images ${usd(spend.imageUsd)}`
            : 'Total spend'
        "
        @click="go('/executions/usage')"
      >
        <Coins :size="15" />{{ usd(spend?.totalUsd ?? 0) }}
      </button>
      <span
        v-if="firecrawl?.configured"
        class="stat firecrawl-credits"
        data-testid="firecrawl-credits"
        :title="
          creditsLeft === undefined
            ? 'Firecrawl balance unavailable'
            : `Firecrawl account: ${creditsLeft} credits remaining`
        "
      >
        <Flame :size="15" aria-hidden="true" />
        <span
          ><span class="firecrawl-name">Firecrawl </span
          >{{ creditsLeft === undefined ? "Unavailable" : `${creditsLeft} left` }}</span
        >
      </span>
      <button
        class="bar-button"
        data-cap="runs.read"
        aria-label="Executions"
        title="Executions"
        @click="go('/executions')"
      >
        <Activity :size="16" /><span>Executions</span>
      </button>
      <button class="bar-button" aria-label="Settings" title="Settings" @click="ui.settings = true">
        <SlidersHorizontal :size="16" /><span>Settings</span>
      </button>
      <button
        class="bar-button"
        :class="{ on: layout.feed }"
        :aria-pressed="layout.feed"
        aria-label="Toggle the news column"
        title="News column"
        @click="toggle('feed')"
      >
        <PanelLeft :size="16" /><span>News</span>
      </button>
      <button
        class="bar-button"
        :class="{ on: layout.agent }"
        :aria-pressed="layout.agent"
        aria-label="Toggle the agent column"
        title="Agent column"
        @click="toggle('agent')"
      >
        <PanelRight :size="16" /><span>Agent</span>
      </button>
    </div>
  </header>
</template>

<style scoped>
.firecrawl-credits {
  white-space: nowrap;
}
@media (max-width: 1200px) {
  .firecrawl-name {
    display: none;
  }
}
</style>
