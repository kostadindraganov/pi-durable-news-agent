import { JEV_PROVIDERS, LLM_PROVIDERS, type ProviderInput } from "@dna/sdk";
import { agentState } from "../agent-state.ts";
import { bodyOf, oneOf, str, type Handlers, type RouteDeps } from "./types.ts";

function providerInput(body: ReturnType<typeof bodyOf>): ProviderInput {
  const kind = oneOf(body.kind, "kind", ["llm", "jev"] as const)!;
  const fields = {
    model: str(body, "model", { max: 120 }),
    endpoint: str(body, "endpoint", { max: 2048, optional: true }),
    apiKey: body.apiKey === null ? null : str(body, "apiKey", { max: 4096, optional: true }),
  };
  return kind === "llm"
    ? { kind, provider: oneOf(body.provider, "provider", LLM_PROVIDERS)!, ...fields }
    : { kind, provider: oneOf(body.provider, "provider", JEV_PROVIDERS)!, ...fields };
}

export function providerRoutes({
  app,
}: RouteDeps): Handlers<"providers.get" | "providers.set" | "providers.test"> {
  return {
    "providers.get": async (_req, res) =>
      res.set("Cache-Control", "no-store").json(await app.providerSettings()),
    "providers.set": async (req, res) => {
      const body = bodyOf(req);
      const input =
        body.kind === "firecrawl"
          ? {
              kind: "firecrawl" as const,
              apiKey: body.apiKey === null ? null : str(body, "apiKey", { max: 4096 }),
            }
          : providerInput(body);
      const settings = await app.setProvider(input);
      if (input.kind === "llm")
        app.bus.publish({ type: "agent.state", state: await agentState(app) });
      res.set("Cache-Control", "no-store").json(settings);
    },
    "providers.test": async (req, res) =>
      res.set("Cache-Control", "no-store").json(await app.testProvider(providerInput(bodyOf(req)))),
  };
}
