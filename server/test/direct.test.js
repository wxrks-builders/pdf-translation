// node --test server/test/*.test.js
// The direct engine end to end: real PDFs through the real reader (PyMuPDF) and a real database
// in a temp folder, with a stand-in for the translation model. Skipped where PyMuPDF isn't
// installed: point LAYOUT_PYTHON at a Python that has it (see the Dockerfile).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const test = require("node:test");
const assert = require("node:assert/strict");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "direct-engine-"));
process.env.SQLITE_PATH = path.join(tmp, "test.db");
process.env.TRANSLATION_ENGINE = "direct";
delete process.env.MAILGUN_API_KEY; // no email leaves a test

const Anthropic = require("@anthropic-ai/sdk");
const db = require("../db");
const store = require("../store");
const layout = require("../services/layout");
const pipeline = require("../services/pipeline");
const direct = require("../services/direct");
const engine = require("../services/engine");
const locales = require("../services/locales");
const translator = require("../services/translator");
const { buildWxrksFilename } = require("../services/filenames");

const FIXTURES = path.join(__dirname, "..", "..", "spikes", "fixtures");
const WORKING = ["created", "uploading", "analyzing", "approving", "translating"];

// The stand-in model: every block comes back marked, so a test can tell it was translated.
let calls = 0;
let behaviour = null; // (request) → a message, to answer differently once
translator.setClient({
  beta: {
    messages: {
      create: async (request) => {
        calls += 1;
        if (behaviour) return behaviour(request);
        const { blocks } = JSON.parse(request.messages[0].content);
        const translations = blocks.map((b) => ({ id: b.id, text: `ÜB ${b.text}` }));
        return { stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 80 }, content: [{ type: "text", text: JSON.stringify({ translations }) }] };
      },
    },
  },
});

async function newJob({ file, name, tier = "free", userId = null, targets = ["de"], tone = null }) {
  const job = await store.createJob({ userId, tier, sourceLocale: "en", targetLocales: targets, tone, engine: engine.current() });
  await store.createJobFile({ jobId: job.id, originalFilename: name, wxrksFilename: buildWxrksFilename(job.id, name), sizeBytes: file.length, contentType: "application/pdf", content: file });
  return job;
}

async function settle(jobId, { whileStatus = WORKING, timeoutMs = 90000 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const job = await store.getJob(jobId);
    if (!whileStatus.includes(job.status)) return job;
    if (Date.now() > until) throw new Error(`job ${jobId} still ${job.status}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function runJob(args) {
  const job = await newJob(args);
  pipeline.startPipeline(job.id);
  return settle(job.id);
}

const events = (job) => job.timeline.map((e) => e.event);
const small = fs.readFileSync(path.join(FIXTURES, "small.pdf"));

test("direct engine", async (t) => {
  await db.migrate();
  if (!(await layout.isAvailable())) return t.skip("PyMuPDF is not installed for LAYOUT_PYTHON");

  await t.test("the language list and the file types come from this app", async () => {
    const list = await locales.listLanguages();
    assert.ok(list.some((l) => l.code === "pt_br" && l.name === "Portuguese (Brazil)"));
    assert.equal(await locales.toCanonical("PT-BR"), "pt_br");
    assert.equal(engine.accepts("direct", "Report.PDF"), true);
    assert.equal(engine.accepts("direct", "report.docx"), false);
    assert.equal(engine.accepts("wxrks", "report.docx"), true);
  });

  await t.test("a free PDF: a Word file, a design-kept PDF and a page-image PDF", async () => {
    calls = 0;
    const job = await runJob({ file: small, name: "Quarterly update.pdf", tone: { preset: "formal", note: null } });
    assert.equal(job.status, "delivered", job.error);
    assert.equal(job.engine, "direct");
    assert.equal(job.wxrks_project_uuid, null);
    assert.equal(job.analyzed_words, 56);
    for (const name of ["reader_only", "analyzed", "tone_applied", "approved", "layout_started", "deliverable_stored", "layout_pdf_stored", "model_usage", "delivered"]) {
      assert.ok(events(job).includes(name), `timeline has ${name}: ${events(job).join(", ")}`);
    }
    const usage = job.timeline.find((e) => e.event === "model_usage").detail;
    assert.deepEqual(usage, { model: translator.MODEL, requests: 1, inputTokens: 100, outputTokens: 80 });
    assert.equal(calls, 1);

    const files = await store.listDeliverables(job.id, { withContent: true });
    assert.deepEqual(files.map((f) => `${f.variant}: ${f.filename}`).sort(), [
      "pdf-design: Quarterly update (design kept).pdf",
      "pdf-images: Quarterly update (page images).pdf",
      "translation: Quarterly update.docx",
    ]);
    assert.ok(files.every((f) => f.locale === "de"));
    // The translation is on the rebuilt page and in the Word file.
    const design = files.find((f) => f.variant === "pdf-design").content;
    assert.match(await layout.text(design, 200), /ÜB Quarterly Update/);
    const word = files.find((f) => f.variant === "translation").content;
    const AdmZip = require("adm-zip");
    assert.match(new AdmZip(word).readAsText("word/document.xml"), /ÜB Quarterly Update/);
    assert.equal(job.confidence_status, null); // the Confidence Score is a wxrks check
  });

  await t.test("two languages: one set of files each", async () => {
    const job = await runJob({ file: small, name: "two.pdf", targets: ["de", "pt_br"] });
    assert.equal(job.status, "delivered", job.error);
    const files = await store.listDeliverables(job.id);
    assert.deepEqual([...new Set(files.map((f) => f.locale))].sort(), ["de", "ptbr"]);
    assert.equal(files.length, 6);
  });

  await t.test("a paid job charges one credit per word and language, and stops without credits", async () => {
    const user = await store.upsertUserByEmail("direct-engine@example.test");
    const broke = await runJob({ file: small, name: "paid.pdf", tier: "paid", userId: user.id, targets: ["de", "es"] });
    assert.equal(broke.status, "needs_credits");
    assert.equal(broke.timeline.find((e) => e.event === "needs_credits").detail.required, 112);

    await store.grantCredits(user.id, 500, "grant", "test");
    const paid = await runJob({ file: small, name: "paid.pdf", tier: "paid", userId: user.id, targets: ["de", "es"] });
    assert.equal(paid.status, "delivered", paid.error);
    assert.equal(paid.credits_charged, 112);
    assert.equal(await store.getCreditBalance(user.id), 388);
  });

  await t.test("a file over the free limit stops at the price and gets a translated sample", async () => {
    // Three pages of about 900 words each.
    const big = path.join(tmp, "big.pdf");
    execFileSync(process.env.LAYOUT_PYTHON || "python3", [
      "-c",
      "import sys, pymupdf\n" +
        "doc = pymupdf.open()\n" +
        "for p in range(3):\n" +
        "    page = doc.new_page()\n" +
        "    page.insert_textbox(pymupdf.Rect(50, 50, 545, 800), ' '.join(f'word{p}x{i}' for i in range(900)), fontsize=7)\n" +
        "doc.save(sys.argv[1])\n",
      big,
    ]);
    calls = 0;
    const job = await runJob({ file: fs.readFileSync(big), name: "big.pdf" });
    assert.equal(job.status, "over_free_limit");
    assert.ok(job.analyzed_words > 2000, `counted ${job.analyzed_words} words`);
    // The sample's job is created right after the status changes.
    let sample = null;
    for (let i = 0; i < 100 && !sample; i++) {
      sample = await store.getExcerptFor(job.id);
      if (!sample) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(sample, "a sample job was started");
    assert.equal(sample.engine, "direct");
    const done = await settle(sample.id);
    assert.equal(done.status, "delivered", done.error);
    assert.ok(done.analyzed_words <= 2000);
    assert.ok(calls >= 1, "only the sample went to the model");
    assert.ok((await store.listDeliverables(done.id)).some((f) => f.variant === "pdf-design"));
  });

  await t.test("a busy model leaves the job for the poller, which picks it up", async () => {
    const job = await newJob({ file: small, name: "retry.pdf" });
    behaviour = () => {
      behaviour = null; // the next request is answered normally
      throw new Anthropic.RateLimitError(429, { type: "error" }, "rate limited", new Headers());
    };
    await direct.run(job.id);
    const waiting = await store.getJob(job.id);
    assert.equal(waiting.status, "translating");
    assert.ok(events(waiting).includes("translation_retry"));
    assert.equal((await store.listDeliverables(job.id)).length, 0);

    direct.resume(waiting); // what the poller does each minute
    const done = await settle(job.id);
    assert.equal(done.status, "delivered", done.error);
    assert.equal((await store.listDeliverables(job.id)).length, 3);
  });

  await t.test("a text the model declines fails the job and gives the credits back", async () => {
    const user = await store.upsertUserByEmail("declined@example.test");
    await store.grantCredits(user.id, 100, "grant", "test");
    behaviour = () => ({ stop_reason: "refusal", usage: { input_tokens: 5, output_tokens: 0 }, content: [] });
    const job = await runJob({ file: small, name: "declined.pdf", tier: "paid", userId: user.id });
    behaviour = null;
    assert.equal(job.status, "failed");
    assert.match(job.error, /declined/);
    assert.ok(events(job).includes("credits_refunded"));
    assert.equal(await store.getCreditBalance(user.id), 100);
  });

  await t.test("a scan is read by OCR and gets the Word file only", async (t2) => {
    const job = await runJob({ file: fs.readFileSync(path.join(FIXTURES, "scanned.pdf")), name: "scanned.pdf" });
    if (!events(job).includes("ocr_done")) return t2.skip("no Tesseract language data on this machine");
    assert.equal(job.status, "delivered", job.error);
    const files = await store.listDeliverables(job.id);
    assert.deepEqual(files.map((f) => f.variant), ["translation"]);
    assert.equal(job.timeline.find((e) => e.event === "layout_pdf_skipped").detail.reason, "a scan");
  });

  await t.test("a job with no file ready is never delivered empty", async () => {
    // What the poller could meet in the instant between a job turning 'translating' and its files.
    const job = await newJob({ file: small, name: "early.pdf" });
    await store.updateJob(job.id, { status: "translating" });
    await direct.translateJob(job.id);
    assert.equal((await store.getJob(job.id)).status, "translating");
    await pipeline.cancelJob(job.id);
  });

  await t.test("a PDF with no text ends as no_text and never reaches the model", async () => {
    const blank = path.join(tmp, "blank.pdf");
    execFileSync(process.env.LAYOUT_PYTHON || "python3", ["-c", "import sys, pymupdf\ndoc = pymupdf.open(); doc.new_page(); doc.save(sys.argv[1])", blank]);
    calls = 0;
    const job = await runJob({ file: fs.readFileSync(blank), name: "blank.pdf" });
    assert.equal(job.status, "no_text");
    assert.equal(calls, 0);
  });

  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
