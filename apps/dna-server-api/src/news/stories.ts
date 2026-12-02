import { createHash } from "node:crypto";
import type { Deps } from "../deps.ts";
import type { Item } from "../db/repos/news.ts";
import { yes } from "@dna/jev";
import { pageText } from "./page.ts";
import {
  DEFAULT_STORY_SHORTLIST,
  shortlist,
  storyAction,
  STORY_THRESHOLDS,
  type StoryAction,
  type StoryVerdict,
} from "./story-policy.ts";

type StoryDeps = Pick<Deps, "store" | "judge" | "http" | "log" | "bus">;

const RELATIONSHIP_REVIEW = "Story relationship uncertain";
const SCREEN_ARTICLE_CHARS = 400;
const MIN_SCREEN_REDUCTION = 1000;

type Comparison =
  | { action: StoryAction; verdict: StoryVerdict }
  | { action: "different"; verdict: Pick<StoryVerdict, "same"> };

export function needsRelationshipReview(item: Item): boolean {
  return item.lastError?.startsWith(RELATIONSHIP_REVIEW) ?? false;
}

/** One matcher per sweep. Page reads are shared, verdicts persist across process restarts. */
export class StoryMatcher {
  private pages = new Map<number, Promise<string | undefined>>();
  constructor(private readonly deps: StoryDeps) {}

  private async evidence(item: Item) {
    if (!this.pages.has(item.id)) this.pages.set(item.id, pageText(this.deps, item, 6000));
    const text = await this.pages.get(item.id);
    return {
      title: item.title,
      source_url: item.url,
      source: item.sourceName ?? "unknown",
      published_at: item.publishedAt ?? "unknown",
      excerpt: item.excerpt ?? "",
      article_text: text ?? "",
      article_available: !!text,
      findings: this.deps.store.news
        .findings(item.id)
        .slice(-2)
        .map((f) => ({
          summary: f.summary,
          claims: f.claimSupport,
          evidence_urls: f.evidence,
        })),
    };
  }

  async compare(candidate: Item, other: Item, sweepId?: number): Promise<Comparison> {
    const { store, judge, log } = this.deps;
    const membership = store.news.membership(other.id);
    const members = membership
      ? store.news.storyMembers(membership.storyId).filter((i) => i.id !== candidate.id)
      : [other];
    const relevant = shortlist(candidate, members, 10);
    const selected = [
      ...new Map([other, ...relevant, ...members.slice(-10)].map((i) => [i.id, i])).values(),
    ].slice(0, 20);
    const developments = [];
    // Bounded page fetching, with one shared promise per article.
    for (const member of selected)
      developments.push({
        role: store.news.membership(member.id)?.role ?? "development",
        ...(await this.evidence(member)),
      });
    const state = {
      candidate: await this.evidence(candidate),
      existing: {
        title: other.title,
        developments,
        history_truncated: selected.length < members.length,
      },
    };
    const stateJson = JSON.stringify(state);
    const hash = createHash("sha256").update(stateJson).digest("hex");
    const version = judge.commands["same-story"].version;
    const screenVersion = judge.commands["same-story-screen"].version;
    const screenHash = `screen:${screenVersion}:${hash}`;
    const prior = store.db
      .prepare(`SELECT evidence_hash, answers_json FROM story_decisions
      WHERE item_id=? AND other_item_id=? AND version=? AND evidence_hash IN (?, ?)
      ORDER BY (evidence_hash = ?) DESC LIMIT 1`)
      .get(candidate.id, other.id, version, hash, screenHash, hash) as
      | { evidence_hash: string; answers_json: string }
      | undefined;
    const save = (result: Comparison, evidenceHash: string, evidenceJson: string) => {
      store.db
        .prepare(`INSERT OR IGNORE INTO story_decisions
        (item_id, other_item_id, version, evidence_hash, state_json, answers_json, action, sweep_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          candidate.id,
          other.id,
          version,
          evidenceHash,
          evidenceJson,
          JSON.stringify(result.verdict),
          result.action,
          sweepId ?? null,
          new Date().toISOString(),
        );
      return result;
    };
    const ref = { itemId: candidate.id, sweepId };
    if (prior?.evidence_hash === screenHash)
      return { action: "different", verdict: JSON.parse(prior.answers_json) };
    if (!prior && !state.existing.history_truncated) {
      const shorten = <T extends { article_text: string }>(evidence: T) => ({
        ...evidence,
        article_text: evidence.article_text.slice(0, SCREEN_ARTICLE_CHARS),
      });
      const compact = {
        candidate: shorten(state.candidate),
        existing: { ...state.existing, developments: developments.map(shorten) },
      };
      const compactJson = JSON.stringify(compact);
      if (stateJson.length - compactJson.length >= MIN_SCREEN_REDUCTION) {
        let same: number | undefined;
        try {
          const result = await judge.run("same-story-screen", compact, ref);
          same = yes(result.answers.same, "same");
        } catch (error) {
          log.warn("sweep.same_story_screen_failed", {
            ...ref,
            otherId: other.id,
            error: String(error),
          });
        }
        if (same !== undefined && same <= judge.policy("same-story-screen", "same_max", 0.05))
          return save({ action: "different", verdict: { same } }, screenHash, compactJson);
      }
    }
    let verdict: StoryVerdict;
    if (prior) {
      verdict = JSON.parse(prior.answers_json);
    } else {
      const { answers } = await judge.run("same-story", state, ref);
      verdict = {
        same: yes(answers.same, "same"),
        development: yes(answers.development, "development"),
        covered: yes(answers.covered, "covered"),
        addition: yes(answers.addition, "addition"),
        sufficient: yes(answers.sufficient, "sufficient"),
      };
    }
    const thresholds = Object.fromEntries(
      Object.entries(STORY_THRESHOLDS).map(([key, fallback]) => [
        key,
        judge.policy("same-story", key, fallback),
      ]),
    ) as typeof STORY_THRESHOLDS;
    const result = { action: storyAction(verdict, thresholds), verdict };
    return prior ? result : save(result, hash, stateJson);
  }

  publish(storyId: number) {
    for (const id of this.deps.store.news.storyCardIds(storyId)) {
      const card = this.deps.store.news.card(id)!;
      this.deps.bus.publish({ type: "feed.card_updated", card });
    }
  }

  async review(item: Item, sweepId = item.sweepId): Promise<StoryAction | "new" | undefined> {
    if (!needsRelationshipReview(item)) return undefined;
    const { store, judge, log } = this.deps;
    const findings = store.news.findings(item.id).length > 0;
    let action: StoryAction | "new" = "uncertain";
    if (findings) {
      const matches = store.news.reviewMatches(item.id);
      // Failed comparisons may leave no saved matches to recheck.
      const history = matches.length
        ? matches
        : store.news.storyHistory(judge.policy("same-story", "history_days", 14));
      if (history.length) action = await this.classify(item, history, sweepId, true);
    }
    store.news.ensureStory(item);
    store.news.updateItem(item.id, { lastError: undefined });
    log.info("story.reviewed", { itemId: item.id, sweepId, action, findings });
    return action;
  }

  /** Each candidate is resolved before the next one, so same-sweep coverage sees the full story accumulated so far. */
  async classify(
    item: Item,
    history: Item[],
    sweepId?: number,
    reconsider = false,
  ): Promise<StoryAction | "new"> {
    const { store, judge, log } = this.deps;
    const existing = store.news.membership(item.id);
    if (existing && (!reconsider || store.news.storyMembers(existing.storyId).length > 1))
      return "new";
    const options = shortlist(
      item,
      history,
      judge.policy("same-story", "shortlist", DEFAULT_STORY_SHORTLIST),
    );
    const seen = new Set<string>();
    const matches: (Comparison & { other: Item })[] = [];
    let failed = false;
    // Compare a candidate with at most one representative per story, in bounded batches.
    const candidates = options.filter((other) => {
      const key = String(store.news.membership(other.id)?.storyId ?? `item:${other.id}`);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    for (let n = 0; n < candidates.length; n += 4) {
      await Promise.all(
        candidates.slice(n, n + 4).map(async (other) => {
          try {
            matches.push({ other, ...(await this.compare(item, other, sweepId)) });
          } catch (error) {
            failed = true;
            log.warn("sweep.same_story_failed", {
              itemId: item.id,
              otherId: other.id,
              error: String(error),
            });
          }
        }),
      );
    }
    const confident = matches.filter((m) =>
      ["duplicate", "evidence", "development"].includes(m.action),
    );
    const ambiguous = matches.some((m) => m.action === "uncertain" && m.verdict.same >= 0.5);
    // During review, an unresolved competing match keeps the candidate separate.
    if (confident.length === 1 && !failed && (!reconsider || !ambiguous)) {
      const match = confident[0];
      const role =
        match.action === "duplicate" ? "coverage" : (match.action as "evidence" | "development");
      const id = store.news.attachStory(item, match.other, role);
      this.publish(id);
      log.info("story.linked", {
        itemId: item.id,
        otherId: match.other.id,
        storyId: id,
        action: match.action,
        verdict: match.verdict,
        sweepId,
      });
      return match.action;
    }
    store.news.ensureStory(item);
    const uncertain =
      failed || matches.some((m) => m.action === "uncertain") || confident.length > 1;
    if (uncertain)
      store.news.updateItem(item.id, {
        lastError: `${RELATIONSHIP_REVIEW}: research before suppressing or linking`,
      });
    return uncertain ? "uncertain" : "new";
  }
}
