/**
 * The translator's Gemini side (TRANSLATION_PROVIDER=gemini, the default): one request to the
 * Gemini API, over HTTPS with the key in a header. No SDK: Google's needs Node 22, and this app's
 * image runs Node 20.
 *
 *   GEMINI_API_KEY   a key on the paid tier. On the free tier Google uses what you send to
 *                    improve its products, which a visitor's document must never be.
 *
 * ask() → { text, stop: "end" | "max_tokens" | "refused", reason, inputTokens, outputTokens }
 */
const axios = require("axios");

const name = "gemini";
const keyName = "GEMINI_API_KEY";
const defaultModel = "gemini-3.8-flash";
const BASE = "https://generativelanguage.googleapis.com/v1beta";

// US dollars per million tokens, [input, output]; output includes the model's thinking. Read from
// Google's price list on 2026-12-18: these are the prices from 2027-01-01 (half that until then).
// For another model, set TRANSLATION_PRICE_IN and TRANSLATION_PRICE_OUT.
const prices = {
  "gemini-3.8-flash": [1.5, 7.5],
  "gemini-3.6-flash": [1.5, 7.5],
};

// TRANSLATION_EFFORT → how long the model thinks before it writes. gemini-3.8-flash answers 400 to
// MINIMAL (seen 2026-12-18), so the lowest level sent is LOW.
const LEVELS = { minimal: "LOW", low: "LOW", medium: "MEDIUM", high: "HIGH" };
// The model stopped because of what the text is, not because of a fault: asking again won't help.
const REFUSALS = ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "LANGUAGE", "MODEL_ARMOR"];
const RETRY_STATUS = [408, 429, 500, 502, 503, 504];
const TRIES = 4;

const key = () => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
const hasCredentials = () => Boolean(key());

// The call that leaves the server; tests put their own in its place.
let post = (url, body, config) => axios.post(url, body, config);
function setClient(fake) {
  post = fake;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pause = sleep;
// Tests skip the waiting.
function setPause(fn) {
  pause = fn || sleep;
}

async function ask({ model, system, payload, schema, effort, maxTokens }) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: JSON.stringify(payload) }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: schema,
      maxOutputTokens: maxTokens,
      thinkingConfig: { thinkingLevel: LEVELS[effort] || LEVELS.low },
    },
  };
  // How long one answer may take: a minute, plus ten seconds per thousand characters sent. A
  // call normally returns in seconds, but the first one after a quiet spell has taken 80 to 110
  // seconds for two short sentences (seen 2026-12-18) while the next took two: so a call that
  // hangs is dropped and asked again, which is quick.
  const timeout = 60000 + body.contents[0].parts[0].text.length * 10;
  let res = null;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await post(`${BASE}/models/${encodeURIComponent(model)}:generateContent`, body, {
        headers: { "x-goog-api-key": key(), "content-type": "application/json" },
        timeout,
      });
      break;
    } catch (err) {
      // A busy, slow or briefly unreachable service: wait 1, 2, 4 seconds and ask again.
      if (attempt >= TRIES || !isTransient(err)) throw err;
      await pause(1000 * 2 ** (attempt - 1));
    }
  }

  const data = res.data || {};
  const usage = data.usageMetadata || {};
  const counts = { inputTokens: usage.promptTokenCount || 0, outputTokens: (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0) };
  const candidate = data.candidates?.[0];
  if (!candidate) return { text: "", stop: "refused", reason: data.promptFeedback?.blockReason || "no answer", ...counts };
  const text = (candidate.content?.parts || [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  const finish = candidate.finishReason;
  const stop = finish === "MAX_TOKENS" ? "max_tokens" : REFUSALS.includes(finish) ? "refused" : "end";
  return { text, stop, reason: stop === "refused" ? finish : null, ...counts };
}

// Worth another try later: no answer at all, or the service says it is busy.
function isTransient(err) {
  return !err?.response || RETRY_STATUS.includes(err.response.status);
}

// A line for the log and the job's error. Built from the answer only: the request, which carries
// the key, is never part of it.
function describe(err, model) {
  const status = err?.response?.status;
  const message = String(err?.response?.data?.error?.message || "");
  if (!status) return "the translation model could not be reached";
  if (status === 401 || status === 403 || /api key/i.test(message)) return `the translation model did not accept this server's key (${keyName})`;
  if (status === 404) return `the translation model "${model}" was not found (TRANSLATION_MODEL)`;
  if (status === 429) return "the translation model is over its rate limit or its quota";
  return `the translation model answered ${status}: ${message.slice(0, 200)}`;
}

module.exports = { name, keyName, defaultModel, prices, ask, isTransient, describe, hasCredentials, setClient, setPause };
