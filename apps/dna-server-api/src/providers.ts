import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createModelCatalog, DEFAULT_MODEL, type ModelCatalog } from "@dna/durable-agent";
import { JevClient, type Decide } from "@dna/jev";
import type { ProviderInput, ProviderSettings, ProviderStatus } from "@dna/sdk";
import type { Config } from "./config.ts";
import { ApiFault, invalid } from "./errors.ts";
import { fixtureDecide } from "./news/fixtures.ts";

const OPENAI_ENDPOINT = "https://api.openai.com/v1";
const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1";
const TYPESAFE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const OPENROUTER_JEV_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";

type ModelLimits = { contextWindow?: number; maxTokens?: number };
type Profile = ProviderInput & { apiKey?: string; modelLimits?: ModelLimits };
type ListedModel = {
  id?: unknown;
  context_length?: unknown;
  max_completion_tokens?: unknown;
};
type DescribedProfile = Omit<ProviderStatus, "hasApiKey" | "hasSavedApiKey"> & {
  kind: ProviderInput["kind"];
  apiKey?: string;
};
type Profiles = Partial<Record<ProviderInput["kind"], Profile>> & { firecrawlKey?: string };

export class Providers {
  private readonly path: string;
  private saved: Profiles;
  private decide: Decide;

  constructor(private readonly config: Config) {
    this.path = join(config.dataDir, "providers.json");
    try {
      this.saved = JSON.parse(readFileSync(this.path, "utf8")) as Profiles;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.saved = {};
    }

    // Existing fixture and environment configurations work before any settings are saved.
    this.decide = this.saved.jev ? this.jevDecide(this.saved.jev) : this.defaultDecide();
  }

  get llm() {
    return this.saved.llm;
  }

  get firecrawlKey() {
    return this.saved.firecrawlKey ?? this.config.firecrawlKey;
  }

  saveFirecrawl(apiKey: string | null) {
    this.persist({ ...this.saved, firecrawlKey: apiKey ?? undefined });
  }

  private defaultDecide(): Decide {
    const backend = this.config.jevBackend;
    if (backend === "fixture") return fixtureDecide();
    let client: JevClient | undefined;
    return (state, questions, opts) => {
      client ??= new JevClient({
        provider: backend === "auto" ? undefined : backend,
        ...(backend === "openrouter" && this.config.openRouterKey
          ? { apiKey: this.config.openRouterKey }
          : {}),
        ...(backend === "typesafe" && this.config.typesafeKey
          ? { apiKey: this.config.typesafeKey }
          : {}),
      });
      return client.systemOne(state, questions, opts);
    };
  }

  runJev: Decide = (state, questions, opts) => this.decide(state, questions, opts);

  private credential(profile: DescribedProfile) {
    if (profile.apiKey) return profile.apiKey;
    if (profile.provider === "openrouter") return this.config.openRouterKey;
    if (profile.provider === "typesafe") return this.config.typesafeKey;
    if (profile.endpoint === OPENAI_ENDPOINT && profile.provider === "openai-compatible")
      return this.config.openaiKey;
    return undefined;
  }

  private status(profile: DescribedProfile): ProviderStatus {
    const endpoint =
      profile.provider === "openrouter"
        ? profile.kind === "llm"
          ? OPENROUTER_ENDPOINT
          : OPENROUTER_JEV_ENDPOINT
        : profile.provider === "typesafe"
          ? TYPESAFE_ENDPOINT
          : profile.endpoint;
    return {
      provider: profile.provider,
      model: profile.model,
      endpoint,
      hasApiKey: Boolean(this.credential(profile)),
      hasSavedApiKey: Boolean(profile.apiKey),
    };
  }

  settings(mainModel: string): ProviderSettings {
    const { config, saved } = this;
    const llm: DescribedProfile = saved.llm ?? {
      kind: "llm",
      provider: config.provider,
      model: DEFAULT_MODEL,
    };
    const backend =
      config.jevBackend === "auto"
        ? config.typesafeKey
          ? "typesafe"
          : config.openRouterKey
            ? "openrouter"
            : "auto"
        : config.jevBackend;
    const jev: DescribedProfile = saved.jev ?? {
      kind: "jev",
      provider: backend,
      model: backend === "openrouter" ? "~typesafe/jev-latest" : "jev-latest",
    };
    return {
      llm: { ...this.status(llm), model: mainModel },
      jev: this.status(jev),
      firecrawl: {
        hasApiKey: Boolean(this.firecrawlKey),
        hasSavedApiKey: Boolean(saved.firecrawlKey),
      },
    };
  }

  prepare(input: ProviderInput): Profile {
    const previous = this.saved[input.kind];
    const needsEndpoint = input.provider === "custom" || input.provider === "openai-compatible";
    let endpoint: string | undefined;
    if (needsEndpoint) {
      const raw =
        input.endpoint ??
        (previous?.provider === input.provider ? previous.endpoint : undefined) ??
        (input.provider === "openai-compatible" ? OPENAI_ENDPOINT : "");
      try {
        const url = new URL(raw);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          throw new Error();
        endpoint = url.href;
        if (input.kind === "llm")
          endpoint = endpoint.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
      } catch {
        throw invalid("Enter an HTTP or HTTPS endpoint without credentials, query or fragment.");
      }
    } else if (input.endpoint !== undefined) {
      throw invalid("This provider uses its built-in endpoint.");
    }
    const apiKey =
      input.apiKey === undefined
        ? previous?.provider === input.provider && previous.endpoint === endpoint
          ? previous.apiKey
          : undefined
        : (input.apiKey ?? undefined);
    if (apiKey && !/^[!-~]+$/.test(apiKey)) throw invalid("Enter a valid API key.");
    const profile: Profile = { ...input, endpoint, apiKey };
    if (
      (profile.provider === "openrouter" || profile.provider === "typesafe") &&
      !this.credential(profile)
    )
      throw invalid("Enter an API key for this provider.");
    if (
      profile.provider === "openai-compatible" &&
      endpoint === OPENAI_ENDPOINT &&
      !this.credential(profile)
    )
      throw invalid("Enter an OpenAI API key.");
    return profile;
  }

  async discoverLlmLimits(profile: Profile): Promise<Profile> {
    if (profile.kind !== "llm" || !profile.endpoint || profile.modelLimits) return profile;
    const apiKey = this.credential(profile);
    try {
      const response = await fetch(`${profile.endpoint}/models`, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return profile;
      }
      const payload = (await response.json()) as { data?: ListedModel[] };
      if (!Array.isArray(payload.data)) return profile;
      const candidates = payload.data.filter(
        (model) =>
          typeof model?.id === "string" && model.id.toLowerCase() === profile.model.toLowerCase(),
      );
      const model =
        candidates.find((candidate) => candidate.id === profile.model) ??
        (candidates.length === 1 ? candidates[0] : undefined);
      if (!model) return profile;
      const positiveInteger = (value: unknown) =>
        typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
      const contextWindow = positiveInteger(model.context_length);
      const maxTokens = positiveInteger(model.max_completion_tokens);
      return contextWindow || maxTokens
        ? { ...profile, modelLimits: { contextWindow, maxTokens } }
        : profile;
    } catch {
      return profile;
    }
  }

  catalog(
    profile: Profile,
    openRouterModels?: Parameters<typeof createModelCatalog>[0]["openRouterModels"],
  ): ModelCatalog {
    if (profile.provider === "typesafe") throw new Error("TypeSafe is a Jev provider");
    return createModelCatalog({
      provider: profile.provider,
      defaultModel: profile.model,
      endpoint: profile.endpoint,
      apiKey: this.credential(profile),
      includeConfiguredModel: true,
      ...profile.modelLimits,
      openRouterModels,
    });
  }

  private jevDecide(profile: Profile): Decide {
    if (profile.provider === "openai-compatible") throw new Error("Expected a Jev provider");
    const { provider, endpoint, model } = profile;
    let client: JevClient | undefined;
    return (state, questions, opts) => {
      client ??= new JevClient({
        provider,
        apiKey: this.credential(profile) ?? "",
        baseUrl: endpoint,
        model,
      });
      return client.systemOne(state, questions, opts);
    };
  }

  save(profile: Profile) {
    this.persist({ ...this.saved, [profile.kind]: profile });
    if (profile.kind === "jev") this.decide = this.jevDecide(profile);
  }

  private persist(next: Profiles) {
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.path);
    } finally {
      rmSync(temp, { force: true });
    }
    this.saved = next;
  }

  async test(profile: Profile) {
    try {
      if (profile.kind === "jev") {
        await this.jevDecide(profile)(
          { text: "The sky is blue." },
          {
            color: {
              type: "choice",
              instructions: "What color is the sky?",
              criteria: { blue: null, red: null },
            },
          },
        );
        return { ok: true as const, model: profile.model };
      }
      const catalog = this.catalog(await this.discoverLlmLimits(profile));
      const ref = catalog.defaultModel;
      const model = catalog.models.getModel(ref.provider, ref.modelId)!;
      const answer = await catalog.models.completeSimple(
        model,
        {
          messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }],
        },
        { maxTokens: 128, signal: AbortSignal.timeout(25_000) },
      );
      if (
        answer.stopReason === "error" ||
        answer.stopReason === "aborted" ||
        !answer.content.some((block) => block.type === "text" && block.text.trim())
      )
        throw new Error(answer.errorMessage ?? "No model response");
      return { ok: true as const, model: ref.modelId };
    } catch (error) {
      const status = (error as Error).message?.match(
        /\b(?:400|401|402|403|404|422|429|5\d\d)\b/,
      )?.[0];
      throw new ApiFault(
        "unavailable",
        status
          ? `Provider returned HTTP ${status}. Check the model, endpoint and API key.`
          : "Provider test failed. Check the endpoint, model, API key and network connection.",
      );
    }
  }
}
