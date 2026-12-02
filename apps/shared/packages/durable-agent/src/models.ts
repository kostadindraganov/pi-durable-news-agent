// Chat model catalogs for OpenRouter, OpenAI-compatible endpoints and offline fixtures.
// DNA_PROVIDER=faux swaps in a free deterministic model with the same 1M window.
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { ModelRef } from "@earendil-works/pi-durable";

export interface CatalogEntry {
  id: string;
  name: string;
  tier: string;
  icon: string;
}

export interface ModelInfo extends CatalogEntry {
  provider: string;
  contextWindow: number;
  reasoning: boolean;
  cost: { input: number; output: number };
}

export const DEFAULT_MODEL = "openrouter/free";
export const FAUX_WINDOW = 1_000_000;
export const FAUX_MODEL = "faux-haiku";

const playground: readonly CatalogEntry[] = [
  { id: "anthropic/claude-haiku-5.5", name: "Claude Haiku 5.5", tier: "A", icon: "anthropic.png" },
  { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", tier: "S+", icon: "anthropic.png" },
  {
    id: "anthropic/claude-sonnet-5.5",
    name: "Claude Sonnet 5.5",
    tier: "S+",
    icon: "anthropic.png",
  },
  { id: "anthropic/claude-fable-5.1", name: "Claude Fable 5.1", tier: "S+", icon: "anthropic.png" },
  { id: "openai/gpt-6-astra", name: "GPT-6 Astra", tier: "S+", icon: "openai.png" },
  { id: "anthropic/claude-opus-5", name: "Opus 5", tier: "S+", icon: "anthropic.png" },
  { id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol", tier: "S+", icon: "openai.png" },
  { id: "anthropic/claude-fable-5", name: "Fable 5", tier: "S", icon: "anthropic.png" },
  { id: "meta/muse-spark-1.3", name: "Muse Spark 1.3", tier: "S", icon: "meta.png" },
  { id: "openai/gpt-6-sol", name: "GPT-6 Sol", tier: "S", icon: "openai.png" },
  { id: "x-ai/grok-4.7", name: "Grok 4.7", tier: "S", icon: "grok.png" },
  { id: "xiaomi/mimo-v2.6-pro", name: "MiMo-V2.6-Pro", tier: "S", icon: "xiaomi.png" },
  { id: "x-ai/grok-4.6", name: "Grok 4.6", tier: "S", icon: "grok.png" },
  { id: "z-ai/glm-5.3", name: "GLM-5.3", tier: "A", icon: "zai.png" },
  { id: "moonshotai/kimi-k3", name: "Kimi K3", tier: "A", icon: "kimi.png" },
  { id: "openai/gpt-5.6-terra", name: "GPT 5.6 Terra", tier: "A", icon: "openai.png" },
  { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash", tier: "A", icon: "gemini.png" },
  { id: "qwen/qwen3.8-2.4t-a95b", name: "Qwen3.8-2.4T-A95B", tier: "A", icon: "qwen.png" },
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    tier: "A",
    icon: "deepseek.png",
  },
  { id: "google/gemini-3.7-flash", name: "Gemini 3.7 Flash", tier: "A", icon: "gemini.png" },
  { id: "anthropic/claude-sonnet-5", name: "Sonnet 5", tier: "A", icon: "anthropic.png" },
  { id: "openai/gpt-6-luna", name: "GPT-6 Luna", tier: "A", icon: "openai.png" },
  { id: "xiaomi/mimo-v2.6-flash", name: "MiMo-V2.6-Flash", tier: "A", icon: "xiaomi.png" },
  { id: "openai/gpt-5.6-luna", name: "GPT 5.6 Luna", tier: "A", icon: "openai.png" },
  {
    id: "deepseek/deepseek-v4-pro-0813",
    name: "DeepSeek V4 Pro 0813",
    tier: "A",
    icon: "deepseek.png",
  },
  { id: "z-ai/glm-5.2", name: "GLM-5.2", tier: "A", icon: "zai.png" },
  { id: "z-ai/glm-5.3-flash", name: "GLM-5.3-Flash", tier: "B", icon: "zai.png" },
  { id: "google/gemini-3.1-pro-preview", name: "Gemini 3.1 Pro", tier: "B", icon: "gemini.png" },
  { id: "minimax/minimax-m3", name: "MiniMax-M3", tier: "B", icon: "minimax.png" },
  {
    id: "google/gemini-3.5-flash-lite",
    name: "Gemini 3.5 Flash-Lite",
    tier: "B",
    icon: "gemini.png",
  },
];

type OpenRouterModel = ReturnType<ReturnType<typeof openrouterProvider>["getModels"]>[number];

const openrouter = openrouterProvider();
const bundled = openrouter.getModels();
const router = bundled.find((model) => model.id === DEFAULT_MODEL)!;
const bundledFree = bundled.filter(
  (model) => model.id.endsWith(":free") && model.cost.input === 0 && model.cost.output === 0,
);

function freeEntry(model: OpenRouterModel): CatalogEntry {
  return { id: model.id, name: model.name, tier: "Free", icon: "lab.png" };
}

export const CATALOG: readonly CatalogEntry[] = [
  ...[router, ...bundledFree].map(freeEntry),
  ...playground,
];

interface OpenRouterListing {
  id: string;
  name: string;
  context_length: number;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  pricing?: { prompt?: string; completion?: string; request?: string };
  supported_parameters?: string[];
  top_provider?: { max_completion_tokens?: number | null };
}

/** Use the current catalog when reachable and the bundled catalog when discovery fails. */
export async function fetchFreeOpenRouterModels(apiKey: string): Promise<OpenRouterModel[]> {
  const response = await fetch("https://openrouter.ai/api/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`OpenRouter models endpoint returned HTTP ${response.status}`);
  const { data } = (await response.json()) as { data: OpenRouterListing[] };
  return data.flatMap((entry): OpenRouterModel[] => {
    const { id, architecture, pricing, supported_parameters: parameters } = entry;
    if (
      !id.endsWith(":free") ||
      !architecture?.input_modalities?.includes("text") ||
      !architecture.output_modalities?.includes("text") ||
      !parameters?.includes("tools") ||
      !pricing?.prompt ||
      Number(pricing.prompt) !== 0 ||
      !pricing.completion ||
      Number(pricing.completion) !== 0 ||
      Number(pricing.request ?? 0) !== 0 ||
      !Number.isInteger(entry.context_length) ||
      entry.context_length <= 0
    )
      return [];
    const known = bundledFree.find((model) => model.id === id);
    return [
      {
        ...router,
        ...known,
        id,
        name: entry.name,
        contextWindow: entry.context_length,
        maxTokens:
          entry.top_provider?.max_completion_tokens ?? known?.maxTokens ?? router.maxTokens,
        input: architecture.input_modalities.includes("image") ? ["text", "image"] : ["text"],
        reasoning: parameters.includes("reasoning") || parameters.includes("include_reasoning"),
      },
    ];
  });
}

export interface ModelCatalog {
  readonly models: MutableModels;
  readonly provider: CatalogProvider;
  readonly defaultModel: ModelRef;
  list(): ModelInfo[];
  /** A catalog id to a pi-durable model reference; throws for ids outside the catalog. */
  ref(id: string): ModelRef;
  info(id: string): ModelInfo | undefined;
}

type CatalogProvider = "openrouter" | "faux" | "custom" | "openai-compatible";

export function createModelCatalog(options: {
  provider: CatalogProvider;
  endpoint?: string;
  apiKey?: string;
  includeConfiguredModel?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  installFaux?: (models: MutableModels) => void;
  defaultModel?: string;
  openRouterModels?: OpenRouterModel[];
}): ModelCatalog {
  const models = createModels();
  if (options.provider === "faux") {
    if (!options.installFaux) throw new Error("A faux catalog needs installFaux");
    options.installFaux(models);
    const free = {
      provider: "faux",
      contextWindow: FAUX_WINDOW,
      reasoning: false,
      cost: { input: 0, output: 0 },
    };
    const all: ModelInfo[] = [
      { id: FAUX_MODEL, name: "Faux Haiku", tier: "T", icon: "lab.png", ...free },
      ...CATALOG.map((c) => ({ ...c, ...free })),
    ];
    return {
      models,
      provider: "faux",
      defaultModel: { provider: "faux", modelId: FAUX_MODEL },
      list: () => all,
      ref: (id) => {
        if (!all.some((m) => m.id === id))
          throw new Error(
            `Unknown model ${id}. The faux catalog mirrors the ${CATALOG.length} catalog models plus ${FAUX_MODEL}.`,
          );
        return { provider: "faux", modelId: id };
      },
      info: (id) => all.find((m) => m.id === id),
    };
  }
  const { provider, defaultModel, apiKey } = options;
  const auth = {
    name: "API key",
    resolve: async () => ({
      auth: apiKey ? { apiKey } : { apiKey: "unused", headers: { Authorization: null } },
    }),
  };
  let entries: ModelInfo[];
  if (provider === "openrouter") {
    const free = [router, ...(options.openRouterModels ?? bundledFree)];
    if (
      options.includeConfiguredModel &&
      defaultModel &&
      !free.some((m) => m.id === defaultModel)
    ) {
      const known = bundled.find((m) => m.id === defaultModel);
      free.push(known ?? { ...router, id: defaultModel, name: defaultModel, reasoning: false });
    }
    models.setProvider({
      ...openrouter,
      ...(apiKey ? { auth: { apiKey: auth } } : {}),
      getModels: () => free,
      getAllModels: () => free,
    });
    entries = free.map((model) => ({
      ...freeEntry(model),
      tier: model.id === DEFAULT_MODEL || model.id.endsWith(":free") ? "Free" : "Configured",
      provider,
      contextWindow: model.contextWindow,
      reasoning: model.reasoning,
      cost: { input: model.cost.input, output: model.cost.output },
    }));
  } else {
    if (!defaultModel || !options.endpoint) throw new Error("Chat model and endpoint are required");
    const model: Model<"openai-completions"> = {
      id: defaultModel,
      name: defaultModel,
      provider,
      api: "openai-completions",
      baseUrl: options.endpoint,
      input: ["text"],
      reasoning: false,
      contextWindow: options.contextWindow ?? 32_768,
      maxTokens: options.maxTokens ?? 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const chatOnly = openAICompletionsApi();
    const noRedirect: typeof fetch = (url, init) => fetch(url, { ...init, redirect: "error" });
    models.setProvider(
      createProvider({
        id: provider,
        baseUrl: options.endpoint,
        auth: { apiKey: auth },
        models: [model],
        api: {
          stream: (m, context, opts) => chatOnly.stream(m, context, { ...opts, fetch: noRedirect }),
          streamSimple: (m, context, opts) =>
            chatOnly.streamSimple(m, context, { ...opts, fetch: noRedirect }),
        },
      }),
    );
    entries = [
      {
        id: model.id,
        name: model.name,
        icon: "lab.png",
        tier: "Configured",
        provider,
        contextWindow: model.contextWindow,
        reasoning: model.reasoning,
        cost: { input: 0, output: 0 },
      },
    ];
  }
  const info = (id: string) => entries.find((model) => model.id === id);
  const ref = (id: string): ModelRef => {
    if (!info(id)) throw new Error(`Unknown model ${id}. Pick a model from the catalog.`);
    return { provider, modelId: id };
  };
  return {
    models,
    provider,
    defaultModel: ref(defaultModel && info(defaultModel) ? defaultModel : DEFAULT_MODEL),
    list: () => entries,
    ref,
    info,
  };
}
