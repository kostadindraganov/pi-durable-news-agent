// Firecrawl v2 over plain fetch: search, scrape, credit usage. Every call reports its credits.
import { HttpError } from "@dna/sdk";
import type { Http } from "../http.ts";

export const FIRECRAWL_API = "https://api.firecrawl.dev";

const SEARCH_SOURCES = [{ type: "web" }, { type: "news" }];
const RESULTS_PER_CREDIT_BLOCK = 10;
const CREDITS_PER_SEARCH_BLOCK = 2;

function searchCredits(results: number): number {
  return Math.max(1, Math.ceil(results / RESULTS_PER_CREDIT_BLOCK)) * CREDITS_PER_SEARCH_BLOCK;
}

/** Firecrawl applies the result limit separately to web and news. */
export function searchCreditsForLimit(limit: number): number {
  return searchCredits(limit * SEARCH_SOURCES.length);
}

export function searchLimitForCredits(credits: number): number {
  const blocks = Math.floor(Math.max(0, credits) / CREDITS_PER_SEARCH_BLOCK);
  return Math.floor((blocks * RESULTS_PER_CREDIT_BLOCK) / SEARCH_SOURCES.length);
}

export interface FirecrawlHit {
  url: string;
  title: string;
  description?: string;
  date?: string;
  imageUrl?: string;
  source: "web" | "news";
}

export interface FirecrawlSearch {
  hits: FirecrawlHit[];
  credits: number;
  creditsSource: "reported" | "estimated";
}

export interface FirecrawlScrape {
  markdown: string;
  title?: string;
  description?: string;
  imageUrl?: string;
  publishedAt?: string;
  credits: number;
  creditsSource: "reported" | "estimated";
}

export class FirecrawlClient {
  constructor(
    private readonly http: Http,
    private readonly apiKey: string,
    private readonly base = FIRECRAWL_API,
  ) {}

  private headers() {
    return { authorization: `Bearer ${this.apiKey}` };
  }

  private parse(res: { status: number; text: string }, what: string): any {
    let body: any;
    try {
      body = JSON.parse(res.text);
    } catch {
      throw new HttpError(res.status, `Firecrawl ${what}: invalid JSON`);
    }
    if (res.status >= 400 || body?.success === false)
      throw new HttpError(
        res.status,
        `Firecrawl ${what} HTTP ${res.status}: ${String(body?.error ?? "").slice(0, 200)}`,
      );
    return body;
  }

  async search(
    query: string,
    options: { limit?: number; tbs?: string } = {},
  ): Promise<FirecrawlSearch> {
    const res = await this.http.postJson(
      `${this.base}/v2/search`,
      {
        query,
        limit: options.limit ?? 10,
        sources: SEARCH_SOURCES,
        ...(options.tbs ? { tbs: options.tbs } : {}),
        ignoreInvalidURLs: true,
      },
      this.headers(),
    );
    const body = this.parse(res, "search");
    const data = body.data ?? {};
    const hits: FirecrawlHit[] = [
      ...(data.news ?? []).map((n: any) => ({
        url: n.url,
        title: n.title,
        description: n.snippet ?? n.description,
        date: n.date,
        imageUrl: n.imageUrl,
        source: "news" as const,
      })),
      ...(data.web ?? []).map((w: any) => ({
        url: w.url,
        title: w.title,
        description: w.description ?? w.snippet,
        source: "web" as const,
      })),
    ].filter((h) => h.url && h.title);
    const reported = typeof body.creditsUsed === "number";
    return {
      hits,
      credits: reported
        ? body.creditsUsed
        : searchCredits((data.news?.length ?? 0) + (data.web?.length ?? 0)),
      creditsSource: reported ? "reported" : "estimated",
    };
  }

  async scrape(url: string): Promise<FirecrawlScrape> {
    const res = await this.http.postJson(
      `${this.base}/v2/scrape`,
      { url, formats: ["markdown"], onlyMainContent: true, timeout: 45_000 },
      this.headers(),
      { timeoutMs: 60_000 },
    );
    const body = this.parse(res, "scrape");
    const meta = body.data?.metadata ?? {};
    const reported = typeof meta.creditsUsed === "number" || typeof body.creditsUsed === "number";
    const published = meta.publishedTime ?? meta["article:published_time"];
    return {
      markdown: String(body.data?.markdown ?? ""),
      title: meta.title ?? meta.ogTitle,
      description: meta.description ?? meta.ogDescription,
      imageUrl: meta.ogImage ?? meta["og:image"],
      publishedAt:
        published && Number.isFinite(Date.parse(published))
          ? new Date(published).toISOString()
          : undefined,
      credits: reported ? (meta.creditsUsed ?? body.creditsUsed) : 1,
      creditsSource: reported ? "reported" : "estimated",
    };
  }

  async creditsLeft(): Promise<number | undefined> {
    const res = await this.http.get(`${this.base}/v2/team/credit-usage`, {
      headers: this.headers(),
      timeoutMs: 5000,
      noRetryOn: [429, 500, 502, 503, 504],
    });
    const body = this.parse(res, "credit-usage");
    const left = body.data?.remainingCredits ?? body.data?.remaining_credits;
    return typeof left === "number" && Number.isFinite(left) ? left : undefined;
  }
}
