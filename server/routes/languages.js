const express = require("express");
const locales = require("../services/locales");
const engine = require("../services/engine");

const router = express.Router();

router.get("/", async (req, res) => {
  try {
    const list = await locales.listLanguages();
    // fileTypes: what the engine in use can read, so the upload form offers only those.
    res.json({ languages: list.map((l) => ({ code: l.code, name: l.name })), fileTypes: engine.extensions(engine.current()) });
  } catch (err) {
    res.status(502).json({ error: "languages_unavailable" });
  }
});

module.exports = router;
