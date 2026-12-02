// Open everything the server runs: dna.sqlite, the Judge, search, images, the durable Harness with both agents,
// the telemetry projector, and the root news-desk conversation. Close it all on shutdown.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Conversation, SubmissionId } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";
import type {
  CompactionState,
  FirecrawlProviderInput,
  ProviderInput,
  ProviderSettings,
} from "@dna/sdk";
import {
  createModelCatalog,
  DEFAULT_POINTS,
  fetchFreeOpenRouterModels,
  fit,
  fits,
  installScriptedFaux,
  openDurableHarness,
  startProjector,
  toPolicy,
  type CompactionPoints,
  type DurableHarness,
  type ModelCatalog,
} from "@dna/durable-agent";
import { createLogger, type Logger } from "@dna/sdk/node";
import { createAgents, type Agents } from "./agents/index.ts";
import { fauxRules } from "./agents/faux-script.ts";
import type { Config } from "./config.ts";
import { openStore } from "./db/store.ts";
import type { Deps } from "./deps.ts";
import { Bus } from "./events.ts";
import { ApiFault, invalid } from "./errors.ts";
import { Providers } from "./providers.ts";
import { deepResearchSetting, setDeepResearch } from "./news/deep-research.ts";
import { Dates } from "./news/dates.ts";
import { fixtureHttp } from "./news/fixtures.ts";
import { Judge } from "./news/hfs.ts";
import { liveHttp } from "./news/http.ts";
import { Images } from "./news/images.ts";
import { pruneReadCards } from "./news/read-retention.ts";
import { Quick } from "./news/quick.ts";
import { Schedule } from "./news/schedule.ts";
import { closeStalledSweeps, withdrawStuckSweeps } from "./news/sweep.ts";
import { SearchService } from "./news/search/index.ts";

export interface CompactionSetting {
  points: CompactionPoints;
  enabled: boolean;
}

export interface App extends Deps {
  harness: DurableHarness;
  providerSettings(): Promise<ProviderSettings>;
  setProvider(input: ProviderInput | FirecrawlProviderInput): Promise<ProviderSettings>;
  testProvider(input: ProviderInput): Promise<{ ok: true; model: string }>;
  withModelSettings<T>(change: () => Promise<T>): Promise<T>;
  ctx: Context;
  agents: Agents;
  main: Conversation;
  compaction: CompactionSetting;
  /** The main agent's model id and context window, read live. */
  mainModel(): Promise<{ id: string; window: number }>;
  setCompaction(next: Partial<CompactionSetting>): CompactionSetting;
  /** The points, the switch, and the main model's window the points must fit. */
  compactionState(): CompactionState;
  /** Re-read the main model's window after a model change; refit saved points that no longer fit. */
  refreshModel(): Promise<{ id: string; window: number }>;
  readonly startedAt: number;
  close(): Promise<void>;
}

export async function openApp(config: Config, options: { log?: Logger } = {}): Promise<App> {
  mkdirSync(config.dataDir, { recursive: true });
  const log = options.log ?? createLogger("api").child({ device: config.device });
  const providers = new Providers(config);
  const store = openStore(config.dataDir, config.configDir);
  const http = config.searchMode === "fixture" ? fixtureHttp() : liveHttp(log);
  const openRouterKey =
    providers.llm?.provider === "openrouter"
      ? (providers.llm.apiKey ?? config.openRouterKey)
      : config.openRouterKey;
  const openRouterModels =
    (providers.llm?.provider ?? config.provider) === "openrouter" && openRouterKey
      ? await fetchFreeOpenRouterModels(openRouterKey).catch((error) => {
          log.warn("models.discovery_failed", { error: String(error) });
          return undefined;
        })
      : undefined;
  const defaults = createModelCatalog({
    apiKey: config.openRouterKey,
    openRouterModels,
    provider: config.provider,
    installFaux: (models) => installScriptedFaux(models, fauxRules()),
    defaultModel: config.provider === "faux" ? undefined : config.model,
  });
  let activeCatalog = providers.llm
    ? providers.catalog(await providers.discoverLlmLimits(providers.llm), openRouterModels)
    : defaults;
  const models = defaults.models;
  function register(next: ModelCatalog) {
    for (const provider of next.models.getProviders()) models.setProvider(provider);
  }
  register(activeCatalog);
  const catalog: ModelCatalog = {
    models,
    get provider() {
      return activeCatalog.provider;
    },
    get defaultModel() {
      return activeCatalog.defaultModel;
    },
    list: () => activeCatalog.list(),
    ref: (id) => activeCatalog.ref(id),
    info: (id) => activeCatalog.info(id),
  };
  const judge = new Judge({
    decide: providers.runJev,
    store,
    log,
    dir: join(config.promptsDir, "jev"),
  });
  const search = new SearchService(
    { http, store, log },
    {
      mode: config.searchMode,
      firecrawlKey: providers.firecrawlKey,
      sweepCap: config.sweepCredits,
      dailyCap: config.dailyCredits,
    },
  );
  const images = new Images({
    store,
    http,
    log,
    dataDir: config.dataDir,
    promptsDir: config.promptsDir,
    model: config.imageModel,
    openaiKey: config.openaiKey,
    quality: config.imageQuality,
    offline: config.provider === "faux" || config.searchMode === "fixture",
  });
  const bus = new Bus();
  const quick = new Quick({ catalog, store, log });
  if (catalog.provider !== "faux") {
    const { modelId } = catalog.defaultModel;
    if (!catalog.info(quick.setting().model)) quick.set({ model: modelId });
    if (!catalog.info(deepResearchSetting(store).model))
      setDeepResearch(store, log, { model: modelId });
  }
  const dates = new Dates({ http, store, log, quick });
  const deps: Deps = {
    config,
    log,
    store,
    bus,
    judge,
    search,
    images,
    http,
    catalog,
    researchModel: () =>
      !providers.llm && catalog.provider !== "faux" && catalog.info(config.researchModel)
        ? config.researchModel
        : catalog.defaultModel.modelId,
    quick,
    dates,
    schedule: new Schedule({ store, cronSchedule: config.cronSchedule }),
  };
  const agents = createAgents(deps);

  const compaction: CompactionSetting = store.settings.get("compaction", {
    points: DEFAULT_POINTS,
    enabled: true,
  });
  let window = 1_000_000;
  const harness = await openDurableHarness({
    dbPath: join(config.dataDir, "agent.sqlite"),
    catalog,
    extensions: agents.all,
    defaults: agents.defaults,
    compaction: () => toPolicy(window, compaction.points, compaction.enabled),
    logger: log,
  });
  const stopProjector = startProjector(harness.harness, store.telemetry, log);
  const ctx = harness.ctx;
  const main = await harness.harness.root(ctx, {
    agent: { model: catalog.defaultModel, thinkingLevel: "low" },
  });
  const savedModel = (await main.agent(ctx)).model;
  if (
    catalog.provider !== "faux" &&
    (!savedModel || savedModel.provider !== catalog.provider || !catalog.info(savedModel.modelId))
  ) {
    await main.configure({ model: catalog.defaultModel }, ctx);
    store.settings.set("model", catalog.defaultModel.modelId);
  }
  const mainModel = async () => {
    const agent = await main.agent(ctx);
    const id = agent.model?.modelId ?? catalog.defaultModel.modelId;
    return { id, window: catalog.info(id)?.contextWindow ?? 1_000_000 };
  };
  window = (await mainModel()).window;
  if (!fits(window, compaction.points)) {
    compaction.points = fit(window, compaction.points);
    store.settings.set("compaction", compaction);
  }
  harness.harness.resume();

  const cleanRead = () => {
    try {
      pruneReadCards(deps);
    } catch (error) {
      log.warn("feed.read_prune_failed", { error: String(error) });
    }
  };
  cleanRead();
  const stallTimer = setInterval(() => {
    cleanRead();
    closeStalledSweeps({ store, log, config, bus });
    withdrawStuckSweeps(
      { store, log, bus },
      {
        mainId: main.id as number,
        withdraw: (id) => harness.harness.abortSubmission(id as SubmissionId, ctx, main.id),
      },
    ).catch((error) => log.warn("sweep.withdraw_failed", { error: String(error) }));
  }, 60_000);
  stallTimer.unref();

  const initialModel = (await mainModel()).id;
  log.info("app.opened", {
    device: config.device,
    provider: catalog.provider,
    model: initialModel,
    searchMode: search.mode,
    jev: providers.settings(initialModel).jev.provider,
    dataDir: config.dataDir,
    mainConversation: main.id,
  });

  let applyingModelSettings = false;
  async function withModelSettings<T>(change: () => Promise<T>): Promise<T> {
    if (applyingModelSettings)
      throw new ApiFault("busy", "Another model settings change is in progress.");
    applyingModelSettings = true;
    try {
      return await change();
    } finally {
      applyingModelSettings = false;
    }
  }

  let applyingFirecrawlSettings = false;
  const providerSettings = async () => providers.settings((await mainModel()).id);
  const app: App = {
    ...deps,
    providerSettings,
    withModelSettings,
    testProvider: (input) => providers.test(providers.prepare(input)),
    async setProvider(input) {
      if (input.kind === "firecrawl") {
        if (applyingFirecrawlSettings)
          throw new ApiFault("busy", "Another Firecrawl settings change is in progress.");
        if (input.apiKey !== null && !/^[!-~]+$/.test(input.apiKey))
          throw invalid("Enter a valid Firecrawl API key.");
        applyingFirecrawlSettings = true;
        try {
          const credits = input.apiKey
            ? await search.verifyFirecrawlKey(input.apiKey).catch(() => {
                throw new ApiFault(
                  "unavailable",
                  "Could not read the Firecrawl balance. Check the API key and try again.",
                );
              })
            : undefined;
          providers.saveFirecrawl(input.apiKey);
          search.configureFirecrawl(providers.firecrawlKey, credits);
          return providerSettings();
        } finally {
          applyingFirecrawlSettings = false;
        }
      }
      if (input.kind === "jev") {
        providers.save(providers.prepare(input));
        return providerSettings();
      }
      return withModelSettings(async () => {
        const profile = await providers.discoverLlmLimits(providers.prepare(input));
        const next = providers.catalog(profile, openRouterModels);
        const graph = await harness.harness.taskGraph(ctx);
        try {
          if (Object.keys(graph.value.tasks).length)
            throw new ApiFault(
              "busy",
              "Wait for the agent to finish before changing the LLM provider.",
            );
        } finally {
          graph.dispose();
        }
        const previous = activeCatalog;
        const previousModel = (await main.agent(ctx)).model;
        register(next);
        try {
          await main.configure({ model: next.defaultModel }, ctx);
          providers.save(profile);
        } catch (error) {
          register(previous);
          await main.configure({ model: previousModel ?? previous.defaultModel }, ctx);
          throw error;
        }
        activeCatalog = next;
        quick.set({ model: profile.model });
        setDeepResearch(store, log, { model: profile.model });
        store.settings.set("model", profile.model);
        await app.refreshModel();
        return providerSettings();
      });
    },
    harness,
    ctx,
    agents,
    main,
    compaction,
    mainModel,
    startedAt: Date.now(),
    compactionState: () => ({ ...compaction.points, enabled: compaction.enabled, window }),
    async refreshModel() {
      const model = await mainModel();
      window = model.window;
      if (!fits(window, compaction.points)) {
        const before = compaction.points;
        compaction.points = fit(window, compaction.points);
        store.settings.set("compaction", compaction);
        log.warn("agent.compaction_refit", {
          model: model.id,
          window,
          before,
          after: compaction.points,
        });
      }
      return model;
    },
    setCompaction(next) {
      if (next.points) compaction.points = next.points;
      if (next.enabled !== undefined) compaction.enabled = next.enabled;
      store.settings.set("compaction", compaction);
      log.info("agent.compaction_set", { ...compaction.points, enabled: compaction.enabled });
      return { ...compaction };
    },
    async close() {
      clearInterval(stallTimer);
      stopProjector();
      await harness.close();
      store.close();
      log.info("app.closed", {});
    },
  };
  return app;
}
