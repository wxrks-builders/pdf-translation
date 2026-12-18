// npm test
// The direct engine's translator against a stand-in for the model: what goes out, and what
// happens when the answer is short, cut off or declined.
const test = require("node:test");
const assert = require("node:assert/strict");
const translator = require("../services/translator");

// A stand-in provider. answer(blocks, request, n) → the JSON the model would write, or a whole
// answer ({ stop, ... }).
function fakeProvider(answer) {
  const requests = [];
  return {
    requests,
    name: "fake",
    keyName: "FAKE_KEY",
    defaultModel: translator.MODEL,
    prices: { [translator.MODEL]: [1, 10] },
    hasCredentials: () => true,
    isTransient: (err) => Boolean(err.busy),
    describe: (err) => `fake provider: ${err.message}`,
    ask: async (request) => {
      requests.push(request);
      const result = await answer(request.payload.blocks, request, requests.length);
      if (result?.stop) return { text: "", inputTokens: 10, outputTokens: 5, ...result };
      return { text: JSON.stringify(result), stop: "end", inputTokens: 10, outputTokens: 5 };
    },
  };
}
const echo = (blocks) => ({ translations: blocks.map((b) => ({ id: b.id, text: `DE:${b.text}` })) });
const ask = (segments) => translator.translate({ segments, source: "English", target: "German", style: "Formal." });

test("every block comes back under its own id", async () => {
  const provider = fakeProvider(echo);
  translator.setProvider(provider);
  const { translated, usage, model } = await ask({ a: "Hello", b: "World", empty: "   " });
  assert.deepEqual(translated, { a: "DE:Hello", b: "DE:World" });
  assert.deepEqual(usage, { requests: 1, inputTokens: 10, outputTokens: 5 });
  assert.equal(model, translator.MODEL);
  const request = provider.requests[0];
  assert.equal(request.model, translator.MODEL);
  assert.match(request.system, /from English into German/);
  assert.match(request.system, /Style the reader asked for: Formal\./);
  assert.deepEqual(request.schema.required, ["translations"]);
  assert.equal(request.effort, "low");
});

test("a long document goes out in several requests, each with its neighbours as context", async () => {
  const provider = fakeProvider(echo);
  translator.setProvider(provider);
  const segments = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`u${i}`, `${i} `.repeat(1500)])); // 3,000 characters each
  const { translated, usage } = await ask(segments);
  assert.equal(Object.keys(translated).length, 10);
  assert.ok(usage.requests >= 4, `expected several requests, got ${usage.requests}`);
  const sent = provider.requests.map((r) => r.payload);
  assert.ok(sent.some((p) => p.context_before.length && p.context_after.length));
  // No block is sent for translation twice.
  const ids = sent.flatMap((p) => p.blocks.map((b) => b.id));
  assert.equal(new Set(ids).size, ids.length);
});

test("blocks the model left out are asked for again", async () => {
  const provider = fakeProvider((blocks, request, n) => (n === 1 ? { translations: [{ id: "a", text: "DE:Hello" }, { id: "zzz", text: "not asked" }] } : echo(blocks)));
  translator.setProvider(provider);
  const { translated, usage } = await ask({ a: "Hello", b: "World" });
  assert.deepEqual(translated, { a: "DE:Hello", b: "DE:World" });
  assert.equal(usage.requests, 2);
  assert.deepEqual(provider.requests[1].payload.blocks.map((b) => b.id), ["b"]);
});

test("a model that keeps leaving a block out fails the translation, and says what it used", async () => {
  translator.setProvider(fakeProvider(() => ({ translations: [] })));
  await assert.rejects(ask({ a: "Hello" }), (err) => {
    assert.ok(err instanceof translator.TranslationError);
    assert.match(err.message, /without a translation/);
    assert.equal(translator.isTransient(err), false);
    assert.equal(err.usage.requests, 3); // the first try and two more
    return true;
  });
});

test("an answer cut off at the token limit is asked for in halves", async () => {
  const provider = fakeProvider((blocks) => (blocks.length > 1 ? { stop: "max_tokens" } : echo(blocks)));
  translator.setProvider(provider);
  const { translated, usage } = await ask({ a: "One", b: "Two" });
  assert.deepEqual(translated, { a: "DE:One", b: "DE:Two" });
  assert.equal(usage.requests, 3);
});

test("a declined text fails for good; a busy model is worth another try", async () => {
  translator.setProvider(fakeProvider(() => ({ stop: "refused", reason: "SAFETY" })));
  await assert.rejects(ask({ a: "Hello" }), (err) => /declined part of this document \(safety\)/.test(err.message) && !translator.isTransient(err));

  translator.setProvider(
    fakeProvider(() => {
      throw Object.assign(new Error("try later"), { busy: true });
    })
  );
  await assert.rejects(ask({ a: "Hello" }), (err) => translator.isTransient(err) && translator.describe(err) === "fake provider: try later");
});

test("text that isn't JSON counts as nothing translated", () => {
  assert.deepEqual(translator.readAnswer("Sorry, here you go", [{ id: "a", text: "x" }]), {});
  assert.deepEqual(translator.readAnswer("", [{ id: "a", text: "x" }]), {});
});

test("tokens are priced per million, by the model's price or the one set by hand", () => {
  translator.setProvider(fakeProvider(echo)); // $1 in, $10 out
  assert.equal(translator.cost({ inputTokens: 2_000_000, outputTokens: 500_000 }), 7);
  process.env.TRANSLATION_PRICE_IN = "0.5";
  process.env.TRANSLATION_PRICE_OUT = "2";
  assert.equal(translator.cost({ inputTokens: 2_000_000, outputTokens: 500_000 }), 2);
  delete process.env.TRANSLATION_PRICE_IN;
  delete process.env.TRANSLATION_PRICE_OUT;
  translator.setProvider({ ...fakeProvider(echo), prices: {} });
  assert.equal(translator.cost({ inputTokens: 1, outputTokens: 1 }), null);
  translator.setProvider(null);
});
