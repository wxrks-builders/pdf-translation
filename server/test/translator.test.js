// node --test server/test
// The direct engine's translator against a stand-in for the model: what goes out, and what
// happens when the answer is short, cut off or declined.
const test = require("node:test");
const assert = require("node:assert/strict");
const Anthropic = require("@anthropic-ai/sdk");
const translator = require("../services/translator");

// A stand-in client. answer(blocks, request) → the JSON the model would write, or a full message.
function fakeClient(answer) {
  const requests = [];
  return {
    requests,
    beta: {
      messages: {
        create: async (request) => {
          requests.push(request);
          const blocks = JSON.parse(request.messages[0].content).blocks;
          const result = await answer(blocks, request, requests.length);
          if (result?.stop_reason) return { usage: { input_tokens: 10, output_tokens: 5 }, content: [], ...result };
          return {
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{ type: "thinking", thinking: "" }, { type: "text", text: JSON.stringify(result) }],
          };
        },
      },
    },
  };
}
const echo = (blocks) => ({ translations: blocks.map((b) => ({ id: b.id, text: `DE:${b.text}` })) });
const ask = (segments) => translator.translate({ segments, source: "English", target: "German", style: "Formal." });

test("every block comes back under its own id", async () => {
  const client = fakeClient(echo);
  translator.setClient(client);
  const { translated, usage, model } = await ask({ a: "Hello", b: "World", empty: "   " });
  assert.deepEqual(translated, { a: "DE:Hello", b: "DE:World" });
  assert.equal(usage.requests, 1);
  assert.equal(usage.inputTokens, 10);
  assert.equal(model, translator.MODEL);
  const request = client.requests[0];
  assert.match(request.system, /from English into German/);
  assert.match(request.system, /Style the reader asked for: Formal\./);
  assert.equal(request.output_config.format.type, "json_schema");
  assert.equal(request.fallbacks, "default");
});

test("a long document goes out in several requests, each with its neighbours as context", async () => {
  const client = fakeClient(echo);
  translator.setClient(client);
  const segments = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`u${i}`, `${i} `.repeat(1500)])); // 3,000 characters each
  const { translated, usage } = await ask(segments);
  assert.equal(Object.keys(translated).length, 10);
  assert.ok(usage.requests >= 4, `expected several requests, got ${usage.requests}`);
  const sent = client.requests.map((r) => JSON.parse(r.messages[0].content));
  assert.ok(sent.some((p) => p.context_before.length && p.context_after.length));
  // No block is sent for translation twice.
  const ids = sent.flatMap((p) => p.blocks.map((b) => b.id));
  assert.equal(new Set(ids).size, ids.length);
});

test("blocks the model left out are asked for again", async () => {
  const client = fakeClient((blocks, request, n) => (n === 1 ? { translations: [{ id: "a", text: "DE:Hello" }, { id: "zzz", text: "not asked" }] } : echo(blocks)));
  translator.setClient(client);
  const { translated, usage } = await ask({ a: "Hello", b: "World" });
  assert.deepEqual(translated, { a: "DE:Hello", b: "DE:World" });
  assert.equal(usage.requests, 2);
  assert.deepEqual(JSON.parse(client.requests[1].messages[0].content).blocks.map((b) => b.id), ["b"]);
});

test("a model that keeps leaving a block out fails the translation", async () => {
  translator.setClient(fakeClient(() => ({ translations: [] })));
  await assert.rejects(ask({ a: "Hello" }), (err) => err instanceof translator.TranslationError && /without a translation/.test(err.message) && !translator.isTransient(err));
});

test("an answer cut off at the token limit is asked for in halves", async () => {
  const client = fakeClient((blocks) => (blocks.length > 1 ? { stop_reason: "max_tokens" } : echo(blocks)));
  translator.setClient(client);
  const { translated, usage } = await ask({ a: "One", b: "Two" });
  assert.deepEqual(translated, { a: "DE:One", b: "DE:Two" });
  assert.equal(usage.requests, 3);
});

test("a declined text fails for good; a busy model is worth another try", async () => {
  translator.setClient(fakeClient(() => ({ stop_reason: "refusal" })));
  await assert.rejects(ask({ a: "Hello" }), (err) => /declined/.test(err.message) && !translator.isTransient(err));

  const busy = new Anthropic.RateLimitError(429, { type: "error" }, "rate limited", new Headers());
  assert.equal(translator.isTransient(busy), true);
  assert.match(translator.describe(busy), /rate limit/);
  const badKey = new Anthropic.AuthenticationError(401, { type: "error" }, "invalid x-api-key", new Headers());
  assert.equal(translator.isTransient(badKey), false);
  assert.match(translator.describe(badKey), /ANTHROPIC_API_KEY/);
  assert.doesNotMatch(translator.describe(badKey), /invalid x-api-key/);
});

test("text that isn't JSON counts as nothing translated", () => {
  assert.deepEqual(translator.readAnswer({ content: [{ type: "text", text: "Sorry, here you go" }] }, [{ id: "a", text: "x" }]), {});
});
