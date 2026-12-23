/**
 * Design-kept PDFs (beta): wraps server/layout/pdf_layout.py (PyMuPDF). extract() turns a PDF
 * into translatable segments plus the layout needed to put them back; rebuild() draws a
 * translation into the original pages. The pipeline sends the segments through a second,
 * unmetered wxrks project; the poller rebuilds when it delivers. Every failure here is soft —
 * the DOCX deliverable never depends on it — except for a PDF wxrks can't read (job_files
 * .reader_only): this path is then its whole translation, and services/docx.js builds its Word
 * file from the same translated segments.
 *
 * A failure leaves this file as a LayoutError whose message is one of REASONS: a fixed code, safe
 * to store on a job and to show a visitor. What the script said about it (file paths on this
 * server, a Python traceback, MuPDF's own messages) is written to the server log here and goes
 * no further: a visitor can upload a file made to fail.
 */
const { execFile } = require("child_process");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");

const PYTHON = process.env.LAYOUT_PYTHON || "python3";
const SCRIPT = path.join(__dirname, "..", "layout", "pdf_layout.py");
const TIMEOUT_MS = 5 * 60 * 1000;
// Pages a design-kept PDF is made for, next to wxrks's DOCX (pdf_layout.py reads the same env).
const LAYOUT_MAX_PAGES = parseInt(process.env.LAYOUT_MAX_PAGES || "100", 10);
// Pages read when wxrks can't read a PDF at all: this path is then its only translation, so it
// takes long documents too (a 400-page rebuild runs in about 30 s). Past LAYOUT_MAX_PAGES such a
// file gets no page-image PDF, which would run to tens of MB.
const READER_MAX_PAGES = parseInt(process.env.LAYOUT_READER_MAX_PAGES || "1000", 10);

let available = null;

// Why the script failed, in its own word for it (pdf_layout.py fail()). layout_failed is also
// what anything else is called: a crash, a timeout, an answer that isn't the script's JSON.
const REASONS = ["fonts_not_covered", "too_many_pages", "scanned_pdf", "unreadable_pdf", "layout_failed"];

class LayoutError extends Error {
  constructor(reason, code) {
    super(REASONS.includes(reason) ? reason : "layout_failed");
    // The script's exit code: 3 = script not covered by the bundled fonts, 4 = too many pages,
    // 5 = a scan, 6 = not a PDF that can be read.
    this.code = code;
    this.soft = code === 3 || code === 4 || code === 5;
  }
}

// The end of a text, on one line, for the log: a traceback says what went wrong in its last lines.
// One line, and no control characters: part of it can come from the uploaded file.
const tail = (text, max = 2000) =>
  String(text || "").trim().slice(-max).replace(/\s*[\r\n]+\s*/g, " | ").replace(/[\x00-\x1f\x7f]/g, "");

// The script's answer: the JSON object on the last line of its stdout, or null. Whatever else
// landed on stdout is never parsed and never passed on.
function answer(stdout) {
  try {
    const parsed = JSON.parse(String(stdout || "").trim().split("\n").pop());
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

// Tesseract's model for a wxrks locale ("pt_br" → "por"). The Docker image installs these
// (TESSDATA_LANGS in the Dockerfile); a language left out here is read as not supported.
const TESSERACT = {
  en: "eng", es: "spa", pt: "por", fr: "fra", de: "deu", it: "ita", nl: "nld", pl: "pol", ru: "rus", uk: "ukr",
  tr: "tur", sv: "swe", da: "dan", nb: "nor", nn: "nor", no: "nor", fi: "fin", cs: "ces", ro: "ron", hu: "hun",
  el: "ell", ja: "jpn", ko: "kor", ar: "ara", he: "heb", iw: "heb", hi: "hin", vi: "vie", id: "ind", th: "tha",
};

// "por+eng": the source language first, English second for the English words most documents carry.
function ocrLanguages(locale) {
  const [base, region = ""] = String(locale || "").toLowerCase().split(/[-_]/);
  const lang = base === "zh" ? (/^(tw|hk|mo|hant)/.test(region) ? "chi_tra" : "chi_sim") : TESSERACT[base];
  if (!lang) return "";
  return lang === "eng" ? "eng" : `${lang}+eng`;
}

// → the script's answer (null for a subcommand that prints none). expectAnswer: the caller needs
// one, so stdout without it is a failure too.
function run(args, { timeoutMs = TIMEOUT_MS, expectAnswer = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(PYTHON, [SCRIPT, ...args], { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      const said = answer(stdout);
      if (err) {
        const failure = new LayoutError(said?.error, err.code);
        console.warn(`[layout] ${args[0]} failed (${failure.message}, exit ${err.code ?? err.signal}): ${tail(stderr || err.message)}`);
        return reject(failure);
      }
      if (expectAnswer && !said) {
        console.warn(`[layout] ${args[0]} answered with something other than its JSON: ${tail(stdout, 300)}`);
        return reject(new LayoutError("layout_failed"));
      }
      resolve(said);
    });
  });
}

async function isAvailable() {
  if (available === null) {
    available = await new Promise((resolve) =>
      execFile(PYTHON, ["-c", "import pymupdf"], { timeout: 20000 }, (err) => resolve(!err))
    );
    if (!available) console.warn(`[layout] ${PYTHON} has no PyMuPDF — design-kept PDFs are off`);
  }
  return available;
}

async function withTempDir(fn) {
  let dir;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "layout-"));
    return await fn(dir);
  } catch (err) {
    if (err instanceof LayoutError) throw err;
    // A file the script should have written and didn't, or one that isn't JSON, a full disk:
    // these messages name paths on this server.
    console.warn(`[layout] ${tail(err?.stack || err)}`);
    throw new LayoutError("layout_failed");
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
}

// → { units (object, kept for rebuild), segments ({id: text}, the text to translate), words, pages, scan }.
// maxPages: LAYOUT_MAX_PAGES unless wxrks can't read the file (READER_MAX_PAGES).
// scans: read a scan's OCR text too, instead of refusing it (LayoutError code 5). The direct
// engine asks for this: it has no other reader. Such a file comes back with scan: true (also in
// units), and must not be rebuilt as a design-kept PDF.
async function extract(pdfBuffer, { maxPages = LAYOUT_MAX_PAGES, scans = false } = {}) {
  return withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "in.pdf"), pdfBuffer);
    const args = ["extract", path.join(dir, "in.pdf"), dir, String(maxPages)];
    const summary = await run(scans ? [...args, "--scans"] : args, { expectAnswer: true });
    return {
      units: JSON.parse(await fs.readFile(path.join(dir, "units.json"), "utf8")),
      segments: JSON.parse(await fs.readFile(path.join(dir, "segments.json"), "utf8")),
      words: summary.words,
      pages: summary.pages,
      scan: Boolean(summary.scan),
    };
  });
}

// → { design (Buffer, live text), images (Buffer, one picture per page; null past LAYOUT_MAX_PAGES) }
async function rebuild(pdfBuffer, units, translated) {
  const pages = units.pages || 0; // units extracted before pages were stored: short files
  const images = pages <= LAYOUT_MAX_PAGES;
  return withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "in.pdf"), pdfBuffer);
    await fs.writeFile(path.join(dir, "units.json"), JSON.stringify(units));
    await fs.writeFile(path.join(dir, "translated.json"), JSON.stringify(translated));
    const args = ["rebuild", path.join(dir, "in.pdf"), path.join(dir, "units.json"), path.join(dir, "translated.json"), dir];
    await run(images ? args : [...args, "--no-images"], { timeoutMs: TIMEOUT_MS + pages * 1000 });
    return {
      design: await fs.readFile(path.join(dir, "design.pdf")),
      images: images ? await fs.readFile(path.join(dir, "images.pdf")) : null,
    };
  });
}

// → one page of a PDF (0-based, default the first) as a JPEG Buffer
async function preview(pdfBuffer, page = 0) {
  return withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "in.pdf"), pdfBuffer);
    await run(["preview", path.join(dir, "in.pdf"), path.join(dir, "page.jpg"), String(page)]);
    return fs.readFile(path.join(dir, "page.jpg"));
  });
}

// The sample of a file over the free limit (pdf_layout.py excerpt): up to maxWords words of
// consecutive pages, from the first page with real text.
// → { pdf (Buffer) or null when there is no sample, pages, firstPage (1-based), words, totalPages, scan }
async function excerpt(pdfBuffer, maxWords) {
  return withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "in.pdf"), pdfBuffer);
    const summary = await run(["excerpt", path.join(dir, "in.pdf"), path.join(dir, "sample.pdf"), String(maxWords)], { expectAnswer: true });
    return {
      pdf: summary.pages ? await fs.readFile(path.join(dir, "sample.pdf")) : null,
      pages: summary.pages,
      firstPage: summary.first,
      words: summary.words,
      totalPages: summary.total_pages,
      scan: summary.scan,
    };
  });
}

// → the PDF's text in reading order, at most maxWords words (paragraphs split by blank lines).
async function text(pdfBuffer, maxWords) {
  return withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "in.pdf"), pdfBuffer);
    return (await run(["text", path.join(dir, "in.pdf"), String(maxWords)], { expectAnswer: true })).text;
  });
}

// A scanned PDF with its text read off the pictures and laid invisibly on top.
// → { pdf (Buffer) or null when nothing was read, scanned (pages that were pictures), pages, words, reason }
async function ocr(pdfBuffer, locale) {
  return withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "in.pdf"), pdfBuffer);
    const summary = await run(["ocr", path.join(dir, "in.pdf"), path.join(dir, "out.pdf"), ocrLanguages(locale)], { expectAnswer: true });
    return {
      pdf: summary.pages && summary.words ? await fs.readFile(path.join(dir, "out.pdf")) : null,
      scanned: summary.scanned,
      pages: summary.pages,
      words: summary.words,
      reason: summary.reason,
    };
  });
}

module.exports = { isAvailable, extract, rebuild, preview, excerpt, text, ocr, ocrLanguages, LayoutError, LAYOUT_MAX_PAGES, READER_MAX_PAGES };
