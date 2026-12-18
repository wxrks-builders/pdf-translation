/**
 * The languages the direct engine offers (TRANSLATION_ENGINE=direct). With the wxrks engine the
 * list comes from the platform (GET /language); without it, from here. Codes keep wxrks's
 * spelling, lowercase with an underscore (pt_br, zh_cn), which the rest of the app expects
 * (services/locales.js). The name is what the picker shows and what the translation model is told.
 */
const LANGUAGES = [
  ["en", "English"],
  ["en_us", "English (United States)"],
  ["en_gb", "English (United Kingdom)"],
  ["es", "Spanish"],
  ["es_es", "Spanish (Spain)"],
  ["es_mx", "Spanish (Mexico)"],
  ["es_419", "Spanish (Latin America)"],
  ["pt_br", "Portuguese (Brazil)"],
  ["pt_pt", "Portuguese (Portugal)"],
  ["fr", "French"],
  ["fr_ca", "French (Canada)"],
  ["de", "German"],
  ["it", "Italian"],
  ["nl", "Dutch"],
  ["sv", "Swedish"],
  ["da", "Danish"],
  ["nb", "Norwegian"],
  ["fi", "Finnish"],
  ["is", "Icelandic"],
  ["pl", "Polish"],
  ["cs", "Czech"],
  ["sk", "Slovak"],
  ["hu", "Hungarian"],
  ["ro", "Romanian"],
  ["bg", "Bulgarian"],
  ["hr", "Croatian"],
  ["sr", "Serbian"],
  ["sl", "Slovenian"],
  ["lt", "Lithuanian"],
  ["lv", "Latvian"],
  ["et", "Estonian"],
  ["el", "Greek"],
  ["tr", "Turkish"],
  ["uk", "Ukrainian"],
  ["ru", "Russian"],
  ["ca", "Catalan"],
  ["ar", "Arabic"],
  ["he", "Hebrew"],
  ["fa", "Persian"],
  ["ur", "Urdu"],
  ["hi", "Hindi"],
  ["bn", "Bengali"],
  ["gu", "Gujarati"],
  ["mr", "Marathi"],
  ["ta", "Tamil"],
  ["te", "Telugu"],
  ["th", "Thai"],
  ["vi", "Vietnamese"],
  ["id", "Indonesian"],
  ["ms", "Malay"],
  ["tl", "Filipino"],
  ["sw", "Swahili"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
  ["zh_cn", "Chinese (Simplified)"],
  ["zh_tw", "Chinese (Traditional)"],
].map(([code, name]) => ({ code, name }));

const key = (code) => String(code || "").toLowerCase().replace(/[-_]/g, "");

// "pt_br" → "Portuguese (Brazil)". A code from the other engine's list falls back to its base
// language ("it_it" → "Italian"), then to the code itself.
function nameOf(code) {
  const exact = LANGUAGES.find((l) => key(l.code) === key(code));
  if (exact) return exact.name;
  const base = String(code || "").toLowerCase().split(/[-_]/)[0];
  return LANGUAGES.find((l) => l.code === base)?.name || String(code);
}

module.exports = { LANGUAGES, nameOf };
