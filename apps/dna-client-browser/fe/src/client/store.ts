// App state: one stream feeds the agent reducer (main conversation) and the feed reducer; REST fills the snapshot
// on every (re)connect, because streams never replay.
import { computed, reactive, ref, shallowRef } from "vue";
import {
  AgentModel,
  DnaClient,
  DnaError,
  FeedModel,
  follow,
  type ConnectionState,
  type Frame,
  type Info,
  type ToolCallRow,
} from "@dna/sdk";

export const api = new DnaClient("/api");
export const feed = new FeedModel();
export const feedState = shallowRef(feed.state);
feed.subscribe(() => (feedState.value = feed.state));
export const agent = new AgentModel();
export const agentView = shallowRef({ ...agent.state });
agent.subscribe(() => (agentView.value = { ...agent.state }));
export const info = shallowRef<Info>();
export const agentState = computed(() => feedState.value.agent);
export const connection = ref<ConnectionState>("connecting");
/** Telemetry rows for the main agent's tool calls, by provider call id: duration, tokens, cost. */
export const toolRows = shallowRef(new Map<string, ToolCallRow>());
export const now = ref(Date.now());
setInterval(() => (now.value = Date.now()), 1000);

/** The composer's text, shared so a card can drop a reference into it. */
export const draft = ref("");
/** Bumped to focus the composer. */
export const composerFocus = ref(0);
/** Append a reference to the composer and focus it. */
export function referenceInChat(text: string) {
  draft.value = draft.value.trim() ? `${draft.value.trimEnd()} ${text} ` : `${text} `;
  composerFocus.value++;
}
/** Listeners for frames the reducers don't keep: the agent's UI actions and keyword changes. */
const listeners = new Set<(frame: Frame) => void>();
export function onFrame(fn: (frame: Frame) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** True once the first snapshot (feed, sweeps, agent) has loaded. */
export const loaded = ref(false);

export const toast = ref<{ text: string; kind: "info" | "bad" }>();
let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function notify(text: string, kind: "info" | "bad" = "info") {
  toast.value = { text, kind };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = undefined), kind === "bad" ? 7000 : 3500);
}

/** Run an API call; failures become a toast and undefined. */
export async function attempt<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (error) {
    notify(
      error instanceof DnaError ? error.message : String((error as Error).message ?? error),
      "bad",
    );
    return undefined;
  }
}

export async function refreshInfo() {
  info.value = await api.info();
}

async function loadSnapshot() {
  const [i, unread, read, sweeps, questions, state] = await Promise.all([
    api.info(),
    api.feed({ limit: 200, read: false }),
    api.feed({ limit: 200, read: true }),
    api.sweeps({ limit: 30 }),
    api.questions("open"),
    api.agent(),
  ]);
  return { info: i, cards: [...unread.items, ...read.items], sweeps, questions, agent: state };
}

let toolTimer: ReturnType<typeof setTimeout> | undefined;
function refreshTools() {
  clearTimeout(toolTimer);
  toolTimer = setTimeout(async () => {
    const rows = await api.toolCalls({ limit: 300 }).catch(() => undefined);
    if (rows) toolRows.value = new Map(rows.map((r) => [r.callId, r]));
  }, 300);
}

export function start(): () => void {
  const stop = new AbortController();
  let cardChanges: Frame[] | undefined;
  const infoTimer = setInterval(() => {
    if (connection.value === "live" && info.value?.firecrawl?.configured)
      void refreshInfo().catch(() => undefined);
  }, 60_000);
  void follow(
    (signal) => api.stream(signal),
    (frame) => {
      if (frame.type === "hello") {
        const changes: Frame[] = [];
        cardChanges = changes;
        void loadSnapshot()
          .then(({ info: snapshotInfo, ...snapshot }) => {
            if (cardChanges !== changes || stop.signal.aborted) return;
            info.value = snapshotInfo;
            feed.load({ ...snapshot, replaceCards: true });
            for (const change of changes) feed.apply(change);
            loaded.value = true;
          })
          .catch((e) => notify(String(e.message ?? e), "bad"))
          .finally(() => {
            if (cardChanges === changes) cardChanges = undefined;
          });
      }
      if (
        frame.type === "feed.card" ||
        frame.type === "feed.card_updated" ||
        frame.type === "feed.read_removed" ||
        frame.type === "ui.highlight"
      )
        cardChanges?.push(frame);
      agent.apply(frame);
      feed.apply(frame);
      for (const fn of listeners) fn(frame);
      if (frame.type === "agent.snapshot") refreshTools();
      if (
        frame.type === "agent.batch" &&
        frame.events.some(
          (e) =>
            e.type === "tool_execution_end" || e.type === "run_end" || e.type === "message_end",
        )
      )
        refreshTools();
    },
    (state) => (connection.value = state),
    stop.signal,
  );
  return () => {
    clearInterval(infoTimer);
    stop.abort();
  };
}

/** Open dialogs and drawers. */
export const ui = reactive({
  settings: false,
  models: false,
  compaction: false,
  card: undefined as number | undefined,
});
