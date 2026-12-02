import { Type } from "@earendil-works/pi-ai";
import { defineAppTool, toolError, toolText } from "@dna/durable-agent";
import type { Deps } from "../../deps.ts";
import {
  resolveYouTubeChannel,
  youtubeChannelUrl,
  youtubeFeedUrl,
} from "../../news/sources/youtube.ts";

export function resolveYouTubeChannelTool({ config, http }: Deps) {
  return defineAppTool({
    name: "resolve_youtube_channel",
    description:
      "Resolve a YouTube channel URL to a validated channel ID and its Atom feed URL. Use it before save_source when the reader asks to follow a YouTube channel.",
    parameters: Type.Object({ channel_url: Type.String({ minLength: 1, maxLength: 500 }) }),
    returns: "JSON with channel_id, channel_url and atom_url. Pass atom_url to save_source.",
    example: { channel_url: "https://www.youtube.com/@owainlewis" },
    replay: "safe",
    execute: async ({ channel_url }, api, ctx) => {
      const url = URL.parse(channel_url.trim());
      if (!url) return toolError("Use a valid YouTube channel URL.");
      const cached = await api.memo<string>("channel", ctx);
      if (cached) return toolText(cached);
      let id: string;
      try {
        id = await resolveYouTubeChannel(http, url, config.sandbaseKey);
      } catch (error) {
        return toolError(error instanceof Error ? error.message : String(error));
      }
      const result = JSON.stringify({
        channel_id: id,
        channel_url: youtubeChannelUrl(id),
        atom_url: youtubeFeedUrl(id),
      });
      await api.memo("channel", result, ctx);
      return toolText(result);
    },
  });
}
