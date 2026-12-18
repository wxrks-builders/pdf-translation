/**
 * The translator's Claude side (TRANSLATION_PROVIDER=claude): one request through Anthropic's SDK.
 *
 *   ANTHROPIC_API_KEY   the key (read by the SDK)
 *
 * ask() → { text, stop: "end" | "max_tokens" | "refused", reason, inputTokens, outputTokens }
 */
const Anthropic = require("@anthropic-ai/sdk");

const name = "claude";
const keyName = "ANTHROPIC_API_KEY";
const defaultModel = "claude-haiku-5-5";

// US dollars per million tokens, [input, output]; output includes the model's thinking.
// For another model, set TRANSLATION_PRICE_IN and TRANSLATION_PRICE_OUT.
const prices = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-opus-5-5": [4, 20],
};

// The settings the SDK reads a key from.
const hasCredentials = () =>
  ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID"].some((n) => process.env[n]);

let client = null;
function getClient() {
  if (!client) client = new Anthropic({ maxRetries: 4 }); // the SDK retries 429s, 5xx and dropped connections itself
  return client;
}
// Tests pass their own.
function setClient(fake) {
  client = fake;
}

async function ask({ model, system, payload, schema, effort, maxTokens }) {
  const message = await getClient().beta.messages.create({
    model,
    max_tokens: maxTokens,
    // If the model declines a text on safety grounds, the API tries its default fallback model
    // inside the same call. On a model without one, the request simply runs as it is.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system,
    messages: [{ role: "user", content: JSON.stringify(payload) }],
    output_config: { effort: effort === "minimal" ? "low" : effort, format: { type: "json_schema", schema } },
  });
  const stop = message.stop_reason === "refusal" ? "refused" : message.stop_reason === "max_tokens" ? "max_tokens" : "end";
  return {
    text: message.content?.find((b) => b.type === "text")?.text || "",
    stop,
    reason: stop === "refused" ? message.stop_details?.category || "refusal" : null,
    inputTokens: message.usage?.input_tokens || 0,
    outputTokens: message.usage?.output_tokens || 0,
  };
}

function isTransient(err) {
  if (err instanceof Anthropic.RateLimitError || err instanceof Anthropic.APIConnectionError) return true;
  return err instanceof Anthropic.APIError && Number(err.status) >= 500;
}

// A line for the log and the job's error, without the request in it.
function describe(err, model) {
  if (err instanceof Anthropic.AnthropicError && !(err instanceof Anthropic.APIError)) {
    return `the translation model has no key on this server (${keyName})`;
  }
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return `the translation model did not accept this server's key (${keyName})`;
  }
  if (err instanceof Anthropic.NotFoundError) return `the translation model "${model}" was not found (TRANSLATION_MODEL)`;
  if (err instanceof Anthropic.RateLimitError) return "the translation model is over its rate limit";
  if (err instanceof Anthropic.APIConnectionError) return "the translation model could not be reached";
  if (err instanceof Anthropic.APIError) return `the translation model answered ${err.status}: ${String(err.message).slice(0, 200)}`;
  return err?.message || String(err);
}

module.exports = { name, keyName, defaultModel, prices, ask, isTransient, describe, hasCredentials, setClient };
