// npm test
// The two providers against stand-ins for their services: the request each one sends, and how
// each answer is read. No request leaves the machine.
const test = require("node:test");
const assert = require("node:assert/strict");
const Anthropic = require("@anthropic-ai/sdk");
const gemini = require("../services/providers/gemini");
const claude = require("../services/providers/claude");

const SCHEMA = { type: "object", properties: { translations: { type: "array" } }, required: ["translations"] };
const REQUEST = { model: "the-model", system: "Translate.", payload: { blocks: [{ id: "a", text: "Hello" }] }, schema: SCHEMA, effort: "low", maxTokens: 16000 };
const KEY = "test-key-not-a-real-one";

function geminiAnswer(over = {}) {
  return {
    data: {
      candidates: [{ finishReason: "STOP", content: { parts: [{ thought: true, text: "thinking" }, { text: '{"translations":' }, { text: "[]}" }] } }],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40, thoughtsTokenCount: 25 },
      ...over,
    },
  };
}

test("gemini: the request, and the answer with its thinking counted as output", async () => {
  process.env.GEMINI_API_KEY = KEY;
  const calls = [];
  gemini.setClient(async (url, body, config) => {
    calls.push({ url, body, config });
    return geminiAnswer();
  });
  const answer = await gemini.ask({ ...REQUEST, model: "gemini-3.8-flash" });
  assert.deepEqual(answer, { text: '{"translations":[]}', stop: "end", reason: null, inputTokens: 120, outputTokens: 65 });

  const { url, body, config } = calls[0];
  assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent");
  assert.ok(!url.includes(KEY), "the key travels in a header, never in the address");
  assert.equal(config.headers["x-goog-api-key"], KEY);
  assert.equal(body.systemInstruction.parts[0].text, "Translate.");
  assert.deepEqual(JSON.parse(body.contents[0].parts[0].text), REQUEST.payload);
  assert.equal(body.generationConfig.responseMimeType, "application/json");
  assert.deepEqual(body.generationConfig.responseJsonSchema, SCHEMA);
  assert.equal(body.generationConfig.maxOutputTokens, 16000);
  assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: "LOW" });
});

test("gemini: a cut-off answer, a blocked text and a blocked request", async () => {
  gemini.setClient(async () => geminiAnswer({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: '{"tr' }] } }] }));
  assert.equal((await gemini.ask(REQUEST)).stop, "max_tokens");

  gemini.setClient(async () => geminiAnswer({ candidates: [{ finishReason: "RECITATION" }] }));
  assert.deepEqual(await gemini.ask(REQUEST), { text: "", stop: "refused", reason: "RECITATION", inputTokens: 120, outputTokens: 65 });

  gemini.setClient(async () => ({ data: { promptFeedback: { blockReason: "PROHIBITED_CONTENT" }, usageMetadata: { promptTokenCount: 9 } } }));
  assert.deepEqual(await gemini.ask(REQUEST), { text: "", stop: "refused", reason: "PROHIBITED_CONTENT", inputTokens: 9, outputTokens: 0 });
});

test("gemini: a busy service is asked again; a bad key is not, and never shows in the error", async () => {
  const waits = [];
  gemini.setPause(async (ms) => waits.push(ms));
  let n = 0;
  gemini.setClient(async () => {
    n += 1;
    if (n < 3) throw Object.assign(new Error("busy"), { response: { status: 503, data: { error: { message: "The model is overloaded." } } } });
    return geminiAnswer();
  });
  assert.equal((await gemini.ask(REQUEST)).stop, "end");
  assert.equal(n, 3);
  assert.deepEqual(waits, [1000, 2000]);

  n = 0;
  const badKey = Object.assign(new Error("Request failed with status code 400"), {
    config: { headers: { "x-goog-api-key": KEY } },
    response: { status: 400, data: { error: { message: "API key not valid. Please pass a valid API key." } } },
  });
  gemini.setClient(async () => {
    n += 1;
    throw badKey;
  });
  await assert.rejects(gemini.ask(REQUEST));
  assert.equal(n, 1, "a refused key is not retried");
  assert.equal(gemini.isTransient(badKey), false);
  assert.match(gemini.describe(badKey, "m"), /did not accept this server's key \(GEMINI_API_KEY\)/);
  assert.ok(!gemini.describe(badKey, "m").includes(KEY));

  const quota = { response: { status: 429, data: { error: { message: "Quota exceeded" } } } };
  assert.equal(gemini.isTransient(quota), true);
  assert.match(gemini.describe(quota, "m"), /rate limit or its quota/);
  assert.match(gemini.describe({ response: { status: 404, data: {} } }, "gemini-9"), /"gemini-9" was not found/);
  assert.equal(gemini.isTransient(new Error("socket hang up")), true);
  assert.match(gemini.describe(new Error("socket hang up"), "m"), /could not be reached/);
  gemini.setPause(null);
});

test("gemini: the key decides whether the engine may start", () => {
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  assert.equal(gemini.hasCredentials(), false);
  process.env.GEMINI_API_KEY = KEY;
  assert.equal(gemini.hasCredentials(), true);
});

test("claude: the request, and how its answers are read", async () => {
  const calls = [];
  const reply = (over) => ({ stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 80 }, content: [{ type: "thinking", thinking: "" }, { type: "text", text: '{"translations":[]}' }], ...over });
  let next = reply();
  claude.setClient({ beta: { messages: { create: async (request) => (calls.push(request), next) } } });

  assert.deepEqual(await claude.ask({ ...REQUEST, model: "claude-haiku-5-5" }), { text: '{"translations":[]}', stop: "end", reason: null, inputTokens: 100, outputTokens: 80 });
  const request = calls[0];
  assert.equal(request.model, "claude-haiku-5-5");
  assert.equal(request.max_tokens, 16000);
  assert.equal(request.system, "Translate.");
  assert.deepEqual(JSON.parse(request.messages[0].content), REQUEST.payload);
  assert.deepEqual(request.output_config, { effort: "low", format: { type: "json_schema", schema: SCHEMA } });
  assert.equal(request.fallbacks, "default");
  assert.deepEqual(request.betas, ["server-side-fallback-2026-07-01"]);

  next = reply({ stop_reason: "max_tokens" });
  assert.equal((await claude.ask(REQUEST)).stop, "max_tokens");
  next = reply({ stop_reason: "refusal", stop_details: { category: "bio" }, content: [] });
  assert.deepEqual(await claude.ask(REQUEST), { text: "", stop: "refused", reason: "bio", inputTokens: 100, outputTokens: 80 });
});

test("claude: which failures are worth another try", () => {
  const busy = new Anthropic.RateLimitError(429, { type: "error" }, "rate limited", new Headers());
  assert.equal(claude.isTransient(busy), true);
  assert.match(claude.describe(busy, "m"), /rate limit/);
  const badKey = new Anthropic.AuthenticationError(401, { type: "error" }, "invalid x-api-key", new Headers());
  assert.equal(claude.isTransient(badKey), false);
  assert.match(claude.describe(badKey, "m"), /ANTHROPIC_API_KEY/);
  assert.doesNotMatch(claude.describe(badKey, "m"), /invalid x-api-key/);
});
