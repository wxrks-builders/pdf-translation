/**
 * Which engine translates a new job (TRANSLATION_ENGINE):
 *
 *   wxrks   (default) the wxrks platform converts the file, counts its words and translates it.
 *           Every file type the upload form offers, and the Confidence Score.
 *   direct  this app does all of it. It reads the PDF itself (server/layout/pdf_layout.py) and
 *           sends only the text to a translation model (services/translator.js). No wxrks
 *           account. PDFs only: the reader is a PDF reader.
 *
 * A job keeps the engine it started with (jobs.engine), so changing the setting never strands a
 * job halfway: the ones under way finish where they began, and the next upload uses the new one.
 */
const path = require("path");
const { ALLOWED_EXTENSIONS } = require("./filenames");

const ENGINES = ["wxrks", "direct"];
const DIRECT_EXTENSIONS = [".pdf"];

function current() {
  const value = String(process.env.TRANSLATION_ENGINE || "wxrks").trim().toLowerCase();
  if (!ENGINES.includes(value)) throw new Error(`TRANSLATION_ENGINE must be one of ${ENGINES.join(", ")} (got "${value}")`);
  return value;
}

const isDirect = (job) => job?.engine === "direct";

// The file types an engine can read.
const extensions = (engine) => (engine === "direct" ? DIRECT_EXTENSIONS : ALLOWED_EXTENSIONS);

const accepts = (engine, filename) => extensions(engine).includes(path.extname(String(filename)).toLowerCase());

module.exports = { ENGINES, current, isDirect, extensions, accepts };
