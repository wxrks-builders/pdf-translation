/**
 * What the direct engine's translation model has cost this month, and the cap on it.
 *
 *   TRANSLATION_MONTHLY_CAP_USD   default 50; 0 = no cap
 *
 * Every request's tokens are priced (services/translator.js) and added to the month's total
 * (model_spend). Once the total reaches the cap, new uploads are refused until the month turns
 * (UTC); jobs already accepted finish. So the month can end a little over the cap, by the jobs
 * that were under way, and never by more.
 */
const store = require("../store");
const translator = require("./translator");

const CAP = Number(process.env.TRANSLATION_MONTHLY_CAP_USD ?? "50");
if (!Number.isFinite(CAP) || CAP < 0) {
  throw new Error(`TRANSLATION_MONTHLY_CAP_USD must be a number, 0 for no cap (got "${process.env.TRANSLATION_MONTHLY_CAP_USD}")`);
}

const month = (date = new Date()) => date.toISOString().slice(0, 7);

// A cap can only be kept when the model's price is known.
function check() {
  if (CAP > 0 && !translator.price()) {
    throw new Error(
      `TRANSLATION_MONTHLY_CAP_USD is ${CAP} but the price of "${translator.MODEL}" isn't known: set TRANSLATION_PRICE_IN and TRANSLATION_PRICE_OUT (US dollars per million tokens), or TRANSLATION_MONTHLY_CAP_USD=0 for no cap`
    );
  }
}

// → the dollars these tokens cost (null when the model has no price), added to the month.
async function record(usage) {
  if (!usage?.requests) return 0;
  const usd = translator.cost(usage);
  await store.addModelSpend(month(), { requests: usage.requests, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, usd: usd || 0 });
  return usd;
}

// → { month, usd, cap, reached, requests, inputTokens, outputTokens }
async function status() {
  const row = (await store.getModelSpend(month())) || {};
  const usd = row.usd || 0;
  return {
    month: month(),
    usd,
    cap: CAP,
    reached: CAP > 0 && usd >= CAP,
    requests: row.requests || 0,
    inputTokens: row.input_tokens || 0,
    outputTokens: row.output_tokens || 0,
  };
}

module.exports = { CAP, check, record, status, month };
