// Search and scrape for sweeps and agents. The default web mode is free: a chain of free engines (Bing News, then
// Google News, with Hacker News and cached feed matches beside them; see web.ts) and direct fetches with Readability.
// Firecrawl is opt in (DNA_SEARCH_MODE=firecrawl) and budgeted, and it falls back to the free chain on any failure.
import type { SearchEngineHealth } from "@dna/sdk";
import type { Logger } from "@dna/sdk/node";
import type { CachedDoc } from "../../db/repos/sources.ts";
import type { Store } from "../../db/store.ts";
import { extractArticle, htmlLinks, markdownLinks, type PageLink } from "../extract.ts";
import type { Http } from "../http.ts";
import {
  describeReport,
  EngineHealth,
  mergeHits,
  newReport,
  runChain,
  WEB_CHAIN,
  webSearch,
} from "./web.ts";
import { FirecrawlClient, searchCreditsForLimit, searchLimitForCredits } from "./firecrawl.ts";

/** web: free search and direct URLs (the default). firecrawl: opt in with DNA_SEARCH_MODE=firecrawl. */
export type SearchMode = "firecrawl" | "web" | "fixture";

export interface CallRef {
  sweepId?: number;
  conversationId?: number;
  callId?: string;
}

export interface SearchResult {
  hits: SearchHit[];
  via: "firecrawl" | "web";
  /** For web: which engines answered, failed or were resting. */
  engines?: string;
  credits: number;
}

export interface SearchHit {
  url: string;
  title: string;
  excerpt?: string;
  publishedAt?: string;
  imageUrl?: string;
  sourceName?: string;
}

export const SEARCH_MODES = ["auto", "web", "fallback", "firecrawl", "fixture"] as const;

export interface SearchOptions {
  /** auto and fallback mean web. Anything else is reported by modeWarning and searches the web. */
  mode: string;
  firecrawlKey?: string;
  sweepCap: number;
  dailyCap: number;
}

export interface Budget {
  sweepUsed: number;
  dailyUsed: number;
  sweepCap: number;
  dailyCap: number;
  /** Credits still allowed for this sweep and day. */
  available: number;
}

/** firecrawl needs a key; every other mode but fixture, known or not, is the free web. */
export function resolveMode(mode: string, key?: string): SearchMode {
  if (mode === "fixture") return "fixture";
  if (mode === "firecrawl" && key) return "firecrawl";
  return "web";
}

/** What is wrong with DNA_SEARCH_MODE, if anything: an unknown value, or firecrawl without a key. */
export function modeWarning(mode: string, key?: string): string | undefined {
  if (!(SEARCH_MODES as readonly string[]).includes(mode))
    return `DNA_SEARCH_MODE=${mode} is not one of ${SEARCH_MODES.join(", ")}: searching the free web.`;
  if (mode === "firecrawl" && !key)
    return "DNA_SEARCH_MODE=firecrawl needs FIRECRAWL_API_KEY: searching the free web.";
  return undefined;
}

/** A standard page scrape reserves one credit. */
export const SCRAPE_CREDITS = 1;

/** Firecrawl's date filter: a day, a week, a month or a year; none means any date. */
function firecrawlWindow(hours?: number): string | undefined {
  if (hours === undefined) return undefined;
  if (hours <= 24) return "qdr:d";
  if (hours <= 168) return "qdr:w";
  if (hours <= 720) return "qdr:m";
  if (hours <= 8760) return "qdr:y";
  return undefined;
}

export class SearchService {
  private key?: string;
  private creditCache?: { at: number; value: Promise<number | undefined> };
  get mode(): SearchMode {
    return resolveMode(this.options.mode, this.key);
  }

  get firecrawlConfigured(): boolean {
    return !!this.key;
  }
  private readonly pending = { daily: 0, bySweep: new Map<number, number>() };
  private firecrawl?: FirecrawlClient;
  /** Firecrawl for hyper_fetch and deep research: on whenever FIRECRAWL_API_KEY is set, in any search mode. */
  private hyper?: FirecrawlClient;
  private readonly health: EngineHealth;

  constructor(
    private readonly deps: { http: Http; store: Store; log?: Logger },
    private readonly options: SearchOptions,
  ) {
    this.health = new EngineHealth(["bing-news", "google-news", "hn", "bing-web", "duckduckgo"]);
    this.configureFirecrawl(options.firecrawlKey);
    const warning = modeWarning(options.mode, options.firecrawlKey);
    if (warning) deps.log?.warn("search.mode", { warning, mode: this.mode });
  }

  configureFirecrawl(key?: string, credits?: number) {
    this.key = key;
    this.firecrawl =
      this.mode === "fixture"
        ? new FirecrawlClient(this.deps.http, "fixture")
        : this.mode === "firecrawl" && key
          ? new FirecrawlClient(this.deps.http, key)
          : undefined;
    this.hyper = key
      ? this.mode === "firecrawl"
        ? this.firecrawl
        : new FirecrawlClient(this.deps.http, key)
      : undefined;
    this.creditCache =
      credits === undefined ? undefined : { at: Date.now(), value: Promise.resolve(credits) };
    this.health.reset("firecrawl", !!(this.firecrawl || this.hyper));
  }

  async verifyFirecrawlKey(key: string) {
    const credits = await new FirecrawlClient(this.deps.http, key).creditsLeft();
    if (credits === undefined) throw new Error("Firecrawl returned no credit balance");
    return credits;
  }

  /** Firecrawl scrapes hyper_fetch pages when FIRECRAWL_API_KEY is set; without it they are fetched directly. */
  get hyperFetchVia(): "firecrawl" | "http" {
    return this.hyper ? "firecrawl" : "http";
  }

  /** Every engine since the API started, for /v1/info and dna doctor. */
  engineHealth(): SearchEngineHealth[] {
    return this.health.list();
  }

  private get web() {
    return { ...this.deps, health: this.health };
  }

  budget(sweepId?: number): Budget {
    const t = this.deps.store.telemetry;
    const dailyUsed = t.creditsToday();
    const sweepUsed = sweepId ? t.creditsForSweep(sweepId) : 0;
    const available = Math.max(
      0,
      Math.min(this.options.sweepCap - sweepUsed, this.options.dailyCap - dailyUsed),
    );
    return {
      sweepUsed,
      dailyUsed,
      sweepCap: this.options.sweepCap,
      dailyCap: this.options.dailyCap,
      available,
    };
  }

  private allowance(call: CallRef) {
    const budget = this.budget(call.sweepId);
    const sweepPending = call.sweepId ? (this.pending.bySweep.get(call.sweepId) ?? 0) : 0;
    const available = Math.min(
      budget.sweepCap - budget.sweepUsed - sweepPending,
      budget.dailyCap - budget.dailyUsed - this.pending.daily,
    );
    return { budget, sweepPending, available };
  }

  /** Reserve before the request so concurrent searches and scrapes share the same budget. */
  private reserve(
    call: CallRef,
    credits: number,
    allowance?: ReturnType<SearchService["allowance"]>,
  ): (() => void) | undefined {
    if (!this.firecrawl) return undefined;
    const { available, budget, sweepPending } = allowance ?? this.allowance(call);
    if (available < credits) {
      this.deps.log?.debug("firecrawl.budget_exhausted", {
        ...call,
        ...budget,
        pending: this.pending.daily,
        wanted: credits,
      });
      return undefined;
    }
    const sweepId = call.sweepId;
    this.pending.daily += credits;
    if (sweepId) this.pending.bySweep.set(sweepId, sweepPending + credits);
    return () => {
      this.pending.daily -= credits;
      if (!sweepId) return;
      const left = (this.pending.bySweep.get(sweepId) ?? credits) - credits;
      if (left > 0) this.pending.bySweep.set(sweepId, left);
      else this.pending.bySweep.delete(sweepId);
    };
  }

  async search(
    query: string,
    call: CallRef = {},
    /** hours keeps results published in that window; leave it out to search any date. */
    options: { limit?: number; hours?: number } = {},
  ): Promise<SearchResult> {
    const limit = options.limit ?? 10;
    if (this.firecrawl && !this.health.cooling("firecrawl")) {
      const allowance = this.allowance(call);
      const paidLimit = Math.min(limit, searchLimitForCredits(allowance.available));
      const release =
        paidLimit > 0 ? this.reserve(call, searchCreditsForLimit(paidLimit), allowance) : undefined;
      if (release) {
        try {
          return await this.firecrawlSearch(this.firecrawl, query, call, paidLimit, options.hours);
        } catch {
          // Logged; fall through to the free web search.
        } finally {
          release();
        }
      }
    }
    const { hits, report } = await webSearch(this.web, query, options.hours, limit);
    return { hits, via: "web", engines: describeReport(report), credits: 0 };
  }

  /**
   * Deep research search: the whole web, not only news. Firecrawl's web and news search when FIRECRAWL_API_KEY is set,
   * outside the sweep and daily caps like hyper_fetch; otherwise, or when Firecrawl fails, the web chain (Bing web,
   * then DuckDuckGo) plus the free news search. Best match first.
   */
  async deepSearch(
    query: string,
    call: CallRef = {},
    options: { limit?: number; hours?: number } = {},
  ): Promise<SearchResult> {
    const limit = options.limit ?? 10;
    if (this.hyper && !this.health.cooling("firecrawl"))
      try {
        return await this.firecrawlSearch(this.hyper, query, call, limit, options.hours);
      } catch {
        // Logged; fall through to the free search.
      }
    const report = newReport();
    const [web, news] = await Promise.all([
      runChain(this.web, WEB_CHAIN, query, options.hours, limit, report),
      webSearch(this.web, query, options.hours, limit, report),
    ]);
    return {
      hits: mergeHits([web, news.hits], options.hours).slice(0, limit),
      via: "web",
      engines: describeReport(report),
      credits: 0,
    };
  }

  /**
   * Deep research read: one page in full with the links on it. Firecrawl when FIRECRAWL_API_KEY is set (outside the
   * caps), otherwise, or when Firecrawl fails, a direct fetch with Readability. Never cut to the cache's 40k.
   */
  async deepScrape(
    url: string,
    call: CallRef = {},
  ): Promise<{
    title?: string;
    markdown: string;
    links: PageLink[];
    via: "firecrawl" | "http";
    credits: number;
  }> {
    if (this.hyper && !this.health.cooling("firecrawl"))
      try {
        const page = await this.firecrawlScrape(
          this.hyper,
          url,
          call,
          this.deps.store.sources.cached(url),
        );
        return {
          title: page.doc.title,
          markdown: page.markdown,
          links: markdownLinks(page.markdown, url),
          via: "firecrawl",
          credits: page.credits,
        };
      } catch (error) {
        this.deps.log?.warn("firecrawl.deep_scrape_failed", { url, error: String(error), ...call });
      }
    const res = await this.deps.http.get(url, {
      headers: { accept: "text/html,application/xhtml+xml" },
    });
    const article = extractArticle(res.text, res.url, 200_000);
    return {
      title: article.title,
      markdown: article.text,
      links: htmlLinks(res.text, res.url),
      via: "http",
      credits: 0,
    };
  }

  /** Cache first; a fresh scraped body over 200 chars is never fetched again. */
  async scrape(
    url: string,
    call: CallRef = {},
  ): Promise<{ doc: CachedDoc; via: "cache" | "firecrawl" | "http"; credits: number }> {
    const cached = this.deps.store.sources.cached(url);
    if (
      cached &&
      (cached.contentMd?.length ?? 0) > 200 &&
      cached.fetchVia !== "feed" &&
      this.deps.store.sources.isFresh(cached)
    )
      return { doc: cached, via: "cache", credits: 0 };
    const release = this.reserve(call, SCRAPE_CREDITS);
    if (release) {
      try {
        const { doc, credits } = await this.firecrawlScrape(this.firecrawl!, url, call, cached);
        return { doc, via: "firecrawl", credits };
      } catch (error) {
        this.deps.log?.warn("firecrawl.scrape_failed", { url, error: String(error), ...call });
      } finally {
        release();
      }
    }
    const res = await this.deps.http.get(url, {
      headers: { accept: "text/html,application/xhtml+xml" },
    });
    const article = extractArticle(res.text, res.url);
    const doc = this.deps.store.sources.cache({
      url,
      title: article.title ?? cached?.title,
      excerpt: article.excerpt ?? cached?.excerpt,
      contentMd: article.text,
      imageUrl: article.imageUrl,
      publishedAt: article.publishedAt,
      author: article.byline,
      fetchVia: "http",
      ttlMinutes: 24 * 60,
    });
    return { doc, via: "http", credits: 0 };
  }

  /**
   * hyper_fetch: a fresh full-page read the reader asked for. Firecrawl when FIRECRAWL_API_KEY is set (outside the
   * sweep and daily caps); without a key, or when Firecrawl fails, a direct fetch with Readability. Full markdown.
   */
  async hyperFetch(
    url: string,
    call: CallRef = {},
  ): Promise<{ doc: CachedDoc; markdown: string; via: "firecrawl" | "http"; credits: number }> {
    const cached = this.deps.store.sources.cached(url);
    if (this.hyper && !this.health.cooling("firecrawl"))
      try {
        const page = await this.firecrawlScrape(this.hyper, url, call, cached);
        this.deps.log?.info("firecrawl.hyper_fetch", { url, credits: page.credits, ...call });
        return { ...page, via: "firecrawl" };
      } catch (error) {
        this.deps.log?.warn("firecrawl.hyper_fetch_failed", { url, error: String(error), ...call });
      }
    const res = await this.deps.http.get(url, {
      headers: { accept: "text/html,application/xhtml+xml" },
    });
    const article = extractArticle(res.text, res.url, 200_000);
    const doc = this.deps.store.sources.cache({
      url,
      title: article.title ?? cached?.title,
      excerpt: article.excerpt ?? cached?.excerpt,
      contentMd: article.text.slice(0, 40_000),
      imageUrl: article.imageUrl,
      publishedAt: article.publishedAt,
      author: article.byline,
      fetchVia: "http",
      ttlMinutes: 24 * 60,
    });
    this.deps.log?.info("web.hyper_fetch", { url, chars: article.text.length, ...call });
    return { doc, markdown: article.text, via: "http", credits: 0 };
  }

  /** One Firecrawl search: logged with its credits. Throws on failure. */
  private async firecrawlSearch(
    client: FirecrawlClient,
    query: string,
    call: CallRef,
    limit: number,
    hours?: number,
  ): Promise<SearchResult> {
    const started = Date.now();
    try {
      const result = await client.search(query, { limit, tbs: firecrawlWindow(hours) });
      this.health.ok("firecrawl");
      this.deps.store.telemetry.firecrawl({
        endpoint: "search",
        query,
        status: "ok",
        results: result.hits.length,
        creditsUsed: result.credits,
        creditsSource: result.creditsSource,
        elapsedMs: Date.now() - started,
        ...call,
      });
      this.deps.log?.info("firecrawl.search", {
        query,
        results: result.hits.length,
        credits: result.credits,
        ...call,
      });
      return {
        hits: result.hits.map((h) => ({
          url: h.url,
          title: h.title,
          excerpt: h.description,
          publishedAt:
            h.date && Number.isFinite(Date.parse(h.date))
              ? new Date(h.date).toISOString()
              : undefined,
          imageUrl: h.imageUrl,
          sourceName: hostOf(h.url),
        })),
        via: "firecrawl",
        credits: result.credits,
      };
    } catch (error) {
      this.deps.store.telemetry.firecrawl({
        endpoint: "search",
        query,
        status: "error",
        error: String(error).slice(0, 500),
        elapsedMs: Date.now() - started,
        creditsUsed: 0,
        ...call,
      });
      this.deps.log?.warn("firecrawl.search_failed", { query, error: String(error), ...call });
      this.health.fail("firecrawl", error);
      throw error;
    }
  }

  /** One Firecrawl scrape: logged with its credits, cached for a day. Throws on failure. */
  private async firecrawlScrape(
    client: FirecrawlClient,
    url: string,
    call: CallRef,
    cached?: CachedDoc,
  ): Promise<{ doc: CachedDoc; markdown: string; credits: number }> {
    const started = Date.now();
    try {
      const page = await client.scrape(url);
      this.health.ok("firecrawl");
      this.deps.store.telemetry.firecrawl({
        endpoint: "scrape",
        url,
        status: "ok",
        results: 1,
        creditsUsed: page.credits,
        creditsSource: page.creditsSource,
        elapsedMs: Date.now() - started,
        ...call,
      });
      const doc = this.deps.store.sources.cache({
        url,
        title: page.title ?? cached?.title,
        excerpt: page.description ?? cached?.excerpt,
        contentMd: page.markdown.slice(0, 40_000),
        imageUrl: page.imageUrl,
        publishedAt: page.publishedAt,
        fetchVia: this.mode === "fixture" ? "fixture" : "firecrawl",
        ttlMinutes: 24 * 60,
      });
      return { doc, markdown: page.markdown, credits: page.credits };
    } catch (error) {
      this.deps.store.telemetry.firecrawl({
        endpoint: "scrape",
        url,
        status: "error",
        error: String(error).slice(0, 500),
        elapsedMs: Date.now() - started,
        creditsUsed: 0,
        ...call,
      });
      this.health.fail("firecrawl", error);
      throw error;
    }
  }

  async creditsLeft(cached = false): Promise<number | undefined> {
    const client = cached ? this.hyper : this.firecrawl;
    if (!client) return undefined;
    if (cached && this.creditCache && Date.now() - this.creditCache.at < 60_000)
      return this.creditCache.value;
    const value = client.creditsLeft().catch((error: unknown) => {
      this.deps.log?.warn("firecrawl.credits_failed", { error: String(error) });
      return undefined;
    });
    this.creditCache = { at: Date.now(), value };
    return value;
  }
}

export const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
};
