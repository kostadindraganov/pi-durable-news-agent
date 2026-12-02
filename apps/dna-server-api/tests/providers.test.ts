import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { duplexPair } from "node:stream";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DnaClient, DnaError, type ProviderInput } from "@dna/sdk";
import { createLogger } from "@dna/sdk/node";
import { createHttpApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openApp } from "../src/runtime.ts";

// Use the real HTTP parser, middleware and SDK without binding a port.
function requestInMemory(server: Server, url: URL, init?: RequestInit): Promise<Response> {
  const [client, peer] = duplexPair();
  server.emit("connection", peer);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: init?.method,
        headers: Object.fromEntries(new Headers(init?.headers)),
        createConnection: () => client,
      },
      async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode,
              headers: res.headers as Record<string, string>,
            }),
          );
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end(init?.body);
  });
}

test("provider settings route inference immediately and survive a restart", async (t) => {
  const calls: { url: string; key?: string; model: string }[] = [];
  const origin = "https://provider.test";
  const apiOrigin = "http://api.test";
  let http: Server;
  const client = new DnaClient(apiOrigin, "test-client-token");
  const cron = new DnaClient(apiOrigin, "test-cron-token");
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === apiOrigin) return requestInMemory(http, url, init);
    if (url.origin === "https://api.firecrawl.dev") {
      assert.equal(url.pathname, "/v2/team/credit-usage");
      const key = req.headers.get("authorization");
      if (key === "Bearer test-firecrawl-secret")
        return Response.json({
          success: true,
          data: { remainingCredits: 1_178, planCredits: 1_200 },
        });
      if (key === "Bearer test-env-firecrawl-key")
        return Response.json({ success: true, data: { remainingCredits: 25, planCredits: 1_200 } });
      return Response.json({ success: false }, { status: 401 });
    }
    assert.ok([origin, "https://api.typesafe.ai", "https://openrouter.ai"].includes(url.origin));
    if (url.pathname === "/v1/models") {
      assert.equal(req.method, "GET");
      return Response.json({
        data: [{ id: "Fixture-Chat", context_length: 128_000, max_completion_tokens: 8192 }],
      });
    }
    const body = (await req.json()) as {
      model: string;
      stream?: boolean;
      questions?: Record<string, { type: string }>;
    };
    calls.push({
      url: url.pathname,
      key: req.headers.get("authorization") ?? undefined,
      model: body.model,
    });
    if (url.pathname.endsWith("/systemone") || url.pathname === "/api/alpha/decisions") {
      assert.ok(body.questions?.color?.type === "choice" || "same" in (body.questions ?? {}));
      return Response.json({
        model: body.model,
        answers: body.questions?.color
          ? {
              color: {
                type: "choice",
                choice: "blue",
                probabilities: { blue: 1, red: 0 },
                confidence: 1,
              },
            }
          : { same: { type: "noul", noul: 0.1 } },
        usage: { input_tokens: 9, output_tokens: 1 },
      });
    }
    assert.ok(["/v1/chat/completions", "/api/v1/chat/completions"].includes(url.pathname));
    assert.equal(body.stream, true);
    const stream = `data: ${JSON.stringify({
      id: "chatcmpl-fixture",
      object: "chat.completion.chunk",
      created: 0,
      model: body.model,
      choices: [
        { index: 0, delta: { role: "assistant", content: "Provider reply" }, finish_reason: null },
      ],
    })}\n\ndata: ${JSON.stringify({
      id: "chatcmpl-fixture",
      model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 42, completion_tokens: 2, total_tokens: 44 },
    })}\n\ndata: [DONE]\n\n`;
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  });

  const dir = mkdtempSync(join(tmpdir(), "dna-providers-"));
  const config = loadConfig([], {
    DNA_DATA_DIR: dir,
    DNA_PROVIDER: "faux",
    DNA_SEARCH_MODE: "web",
    JEV_BACKEND: "fixture",
    FIRECRAWL_API_KEY: "test-env-firecrawl-key",
    DNA_CLIENT_TOKEN: "test-client-token",
    DNA_CRON_TOKEN: "test-cron-token",
  });
  const log = createLogger("api", { dir: join(dir, "logs") });
  let app = await openApp(config, { log });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  http = createServer(createHttpApp(app).http);
  await assert.rejects(cron.providers(), (e: unknown) => e instanceof DnaError && e.status === 403);
  const initial = await client.providers();
  assert.equal(initial.llm.provider, "faux");
  assert.equal(initial.jev.provider, "fixture");
  const llm: ProviderInput = {
    kind: "llm",
    provider: "custom",
    endpoint: `${origin}/v1/chat/completions`,
    model: "fixture-chat",
    apiKey: "test-llm-secret",
  };
  const jev: ProviderInput = {
    kind: "jev",
    provider: "custom",
    endpoint: `${origin}/systemone`,
    model: "fixture-jev",
    apiKey: "test-jev-secret",
  };
  await assert.rejects(
    client.setProvider({ ...llm, endpoint: "file:///etc/hosts" }),
    (e: unknown) => e instanceof DnaError && e.status === 400,
  );
  assert.equal((await client.testProvider(llm)).model, llm.model);
  assert.equal((await client.testProvider(jev)).model, jev.model);
  assert.deepEqual(await client.providers(), initial);
  assert.deepEqual(calls, [
    { url: "/v1/chat/completions", key: "Bearer test-llm-secret", model: llm.model },
    { url: "/systemone", key: "Bearer test-jev-secret", model: jev.model },
  ]);
  assert.equal((await client.setProvider(jev)).llm.provider, "faux");
  const judgment = await app.judge.run("same-story-screen", {
    candidate: { title: "Two unrelated stories" },
    existing: { title: "A different story" },
  });
  assert.equal(judgment.meta.resolvedModel, jev.model);
  assert.deepEqual(calls.at(-1), {
    url: "/systemone",
    key: "Bearer test-jev-secret",
    model: jev.model,
  });
  const saved = await client.setProvider(llm);
  assert.equal(saved.llm.endpoint, `${origin}/v1`);
  assert.equal(saved.llm.hasSavedApiKey, true);
  assert.equal(saved.jev.model, jev.model);
  assert.doesNotMatch(JSON.stringify(saved), /test-(llm|jev)-secret/);
  assert.equal(statSync(join(dir, "providers.json")).mode & 0o777, 0o600);
  assert.equal((await app.mainModel()).id, llm.model);
  assert.equal(app.quick.setting().model, llm.model);
  assert.equal(
    app.store.settings.get<{ model: string }>("deepResearch", { model: "" }).model,
    llm.model,
  );
  assert.equal(app.researchModel(), llm.model);
  assert.equal(app.catalog.defaultModel.modelId, llm.model);
  assert.equal((await client.agent()).contextWindow, 128_000);
  assert.equal(app.catalog.models.getModel("custom", llm.model)?.maxTokens, 8192);
  assert.equal((await app.quick.ask("provider-test", "Be brief.", "Hello")).text, "Provider reply");
  const answer = await client.send({ content: "Hello", requestId: "provider-test", waitMs: 2000 });
  assert.equal(answer.status, "done");
  if (answer.status === "done") assert.equal(answer.answer.text, "Provider reply");
  await app.close();
  app = await openApp(config, { log });
  http = createServer(createHttpApp(app).http);
  assert.deepEqual(await client.providers(), saved);
  assert.equal((await client.info()).firecrawl?.creditsLeft, 25);
  await assert.rejects(
    client.setProvider({ kind: "firecrawl", apiKey: "bad-firecrawl-key" }),
    (error: unknown) => error instanceof DnaError && error.status === 503,
  );
  assert.equal((await client.info()).firecrawl?.creditsLeft, 25);
  const updated = await client.setProvider({ kind: "firecrawl", apiKey: "test-firecrawl-secret" });
  assert.deepEqual(updated.firecrawl, { hasApiKey: true, hasSavedApiKey: true });
  assert.doesNotMatch(JSON.stringify(updated), /test-firecrawl-secret/);
  assert.equal((await client.info()).firecrawl?.creditsLeft, 1178);
  assert.equal((await client.info()).searchMode, "web");
  await app.close();
  app = await openApp(config, { log });
  http = createServer(createHttpApp(app).http);
  assert.equal((await client.info()).firecrawl?.creditsLeft, 1178);
  const cleared = await client.setProvider({ kind: "firecrawl", apiKey: null });
  assert.deepEqual(cleared.firecrawl, { hasApiKey: true, hasSavedApiKey: false });
  assert.equal((await client.info()).firecrawl?.creditsLeft, 25);
  assert.equal((await client.agent()).contextWindow, 128_000);
  await client.testProvider({ ...jev, apiKey: undefined });
  assert.deepEqual(calls.at(-1), {
    url: "/systemone",
    key: "Bearer test-jev-secret",
    model: jev.model,
  });
  await client.testProvider({ ...llm, provider: "openai-compatible", apiKey: undefined });
  assert.deepEqual(calls.at(-1), { url: "/v1/chat/completions", key: undefined, model: llm.model });
  await client.testProvider({ ...jev, apiKey: null });
  assert.deepEqual(calls.at(-1), { url: "/systemone", key: undefined, model: jev.model });
  await client.testProvider({
    kind: "llm",
    provider: "openrouter",
    model: "openrouter/free",
    apiKey: "test-router-key",
  });
  assert.deepEqual(calls.at(-1), {
    url: "/api/v1/chat/completions",
    key: "Bearer test-router-key",
    model: "openrouter/free",
  });
  for (const [provider, model, url] of [
    ["typesafe", "jev-latest", "/v1/systemone"],
    ["openrouter", "~typesafe/jev-latest", "/api/alpha/decisions"],
  ] as const) {
    await client.testProvider({ kind: "jev", provider, model, apiKey: "test-service-key" });
    assert.deepEqual(calls.at(-1), { url, key: "Bearer test-service-key", model });
  }
});
