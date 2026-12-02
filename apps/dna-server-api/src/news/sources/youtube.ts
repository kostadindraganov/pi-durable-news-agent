import { parseHTML } from "linkedom";
import { HttpError } from "@dna/sdk";
import type { Http } from "../http.ts";

const YOUTUBE = "https://www.youtube.com";
const SANDBASE_CHANNEL_ID = "https://api.sandbase.ai/v1/api/youtube/web/channel-id-v2";
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const FEED_PATH = /^\/(?:xml\/)?feeds\/videos\.xml\/?$/;
const CHANNEL_ALIAS = /^\/(?:@[^/]+|(?:c|user)\/[^/]+)(?=\/|$)/;

export function isYouTube(url: URL): boolean {
  return /^(?:(?:www|m)\.)?youtube\.com$/i.test(url.hostname);
}

export function isYouTubeChannelUrl(url: URL): boolean {
  return (
    isYouTube(url) &&
    (CHANNEL_ALIAS.test(url.pathname) ||
      url.pathname.startsWith("/channel/") ||
      (FEED_PATH.test(url.pathname) && url.searchParams.has("channel_id")))
  );
}

export function youtubeChannelId(url: URL): string | undefined {
  if (!isYouTube(url)) return undefined;
  const id = FEED_PATH.test(url.pathname)
    ? url.searchParams.get("channel_id")
    : url.pathname.match(/^\/channel\/([^/]+)/)?.[1];
  return id && CHANNEL_ID.test(id) ? id : undefined;
}

export function youtubeFeedUrl(id: string): string {
  return `${YOUTUBE}/feeds/videos.xml?channel_id=${id}`;
}

export function youtubeChannelUrl(id: string): string {
  return `${YOUTUBE}/channel/${id}`;
}

async function lookupSandbaseChannel(http: Http, page: string, key: string): Promise<string> {
  let response;
  try {
    response = await http.postJson(
      SANDBASE_CHANNEL_ID,
      { channel_url: page },
      { authorization: `Bearer ${key}` },
      { timeoutMs: 10_000 },
    );
  } catch (error) {
    const status = error instanceof HttpError ? ` (HTTP ${error.status})` : "";
    throw new Error(`Sandbase could not resolve the YouTube channel${status}.`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(response.text);
  } catch {
    throw new Error("Sandbase returned invalid JSON for the YouTube channel.");
  }
  const outputs = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && "outputs" in payload
      ? payload.outputs
      : undefined;
  const data = Array.isArray(outputs) ? outputs[0]?.data : undefined;
  const id: unknown = data?.channel_id;
  if (typeof id !== "string" || !CHANNEL_ID.test(id))
    throw new Error("Sandbase did not return a valid YouTube channel ID.");
  if (typeof data.channel_url === "string" && data.channel_url !== youtubeChannelUrl(id))
    throw new Error("Sandbase returned a channel URL that does not match the YouTube channel ID.");
  return id;
}

export async function resolveYouTubeChannel(
  http: Http,
  url: URL,
  sandbaseKey?: string,
): Promise<string> {
  if (!/^https?:$/.test(url.protocol) || !isYouTubeChannelUrl(url))
    throw new Error("Use a YouTube channel link (youtube.com/@handle or /channel/UC…).");
  const id = youtubeChannelId(url);
  if (id) return id;

  const alias = url.pathname.match(CHANNEL_ALIAS)?.[0];
  if (!alias) throw new Error("Use a YouTube channel link (youtube.com/@handle or /channel/UC…).");
  const page = `${YOUTUBE}${alias}`;
  if (sandbaseKey) return lookupSandbaseChannel(http, page, sandbaseKey);
  const res = await http.get(page, { headers: { accept: "text/html" }, timeoutMs: 10_000 });
  const redirected = URL.parse(res.url);
  const redirectedId = redirected && youtubeChannelId(redirected);
  if (redirectedId) return redirectedId;

  const { document } = parseHTML(res.text);
  const channelId = document.querySelector('meta[itemprop="channelId"]')?.getAttribute("content");
  if (channelId && CHANNEL_ID.test(channelId)) return channelId;
  for (const link of document.querySelectorAll(
    'link[rel="canonical"], link[rel~="alternate"], meta[property="og:url"]',
  )) {
    const href = link.getAttribute("href") ?? link.getAttribute("content");
    if (!href) continue;
    const target = URL.parse(href, page);
    const targetId = target && youtubeChannelId(target);
    if (targetId) return targetId;
  }

  for (const script of document.querySelectorAll("script")) {
    const data = script.textContent?.trim().match(/^var ytInitialData\s*=\s*([\s\S]+?);?$/)?.[1];
    if (!data) continue;
    try {
      const initial = JSON.parse(data) as {
        metadata?: { channelMetadataRenderer?: { externalId?: unknown } };
      } | null;
      const externalId = initial?.metadata?.channelMetadataRenderer?.externalId;
      if (typeof externalId === "string" && CHANNEL_ID.test(externalId)) return externalId;
    } catch {
      // The page may return an incomplete script. Only use successfully parsed channel metadata.
    }
  }
  throw new Error(`Could not resolve the YouTube channel at ${page}. Use its /channel/UC… link.`);
}
