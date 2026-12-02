// GET /healthz (open) and GET /v1/info.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Info } from "@dna/sdk";
import { nextRun } from "../config.ts";
import type { Handlers, RouteDeps } from "./types.ts";
import { packageVersion } from "../version.ts";

const versionOf = (file: string) => {
  try {
    return String(JSON.parse(readFileSync(file, "utf8")).version ?? "0.0.0");
  } catch {
    return "unknown";
  }
};

export function infoRoutes({ app }: RouteDeps): Handlers<"healthz" | "info"> {
  const version = versionOf(join(import.meta.dirname, "../../../../package.json"));
  const piDurable = packageVersion("@earendil-works/pi-durable");
  return {
    healthz: (_req, res) =>
      res.json({
        ok: true,
        version,
        device: app.config.device,
        uptime: Math.round((Date.now() - app.startedAt) / 1000),
      }),
    info: async (_req, res) => {
      const creditsLeft = app.search.firecrawlConfigured
        ? await app.search.creditsLeft(true)
        : undefined;
      const budget = app.search.budget();
      const model = await app.mainModel();
      const info: Info = {
        ok: true,
        device: app.config.device,
        deviceName: app.config.deviceName,
        mode: app.config.mode,
        version,
        piDurable,
        searchMode: app.search.mode,
        models: app.catalog.list(),
        defaultModel: model.id,
        cronSchedule: app.config.cronSchedule,
        nextSweepAt: app.schedule.next()?.toISOString(),
        firecrawl: {
          creditsToday: budget.dailyUsed,
          dailyCap: budget.dailyCap,
          sweepCap: budget.sweepCap,
          configured: app.search.firecrawlConfigured,
          creditsLeft,
        },
        search: { engines: app.search.engineHealth() },
      };
      res.json(info);
    },
  };
}
