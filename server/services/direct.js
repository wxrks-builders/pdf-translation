/**
 * The direct engine (TRANSLATION_ENGINE=direct, services/engine.js): a job translated without
 * the wxrks platform. The app reads each PDF itself, counts its words, sends the text to a
 * translation model (services/translator.js), and builds the same files a PDF wxrks can't read
 * already gets: a Word file from the translated blocks (services/docx.js), the design-kept PDF
 * and the page-image PDF (services/layout.js). A scan gets the Word file only.
 *
 * It writes the same statuses and timeline events as the wxrks engine, so the progress page, the
 * emails and the digest work for both. What it leaves out: the Confidence Score (a wxrks check)
 * and every file type but PDF.
 *
 * The translation runs in this process. If the server restarts while a job is translating, the
 * poller hands the job back (resume): finished file × language pairs are kept, the rest start
 * again.
 */
const path = require("path");
const store = require("../store");
const layout = require("./layout");
const tone = require("./tone");
const translator = require("./translator");
const catalog = require("./catalog");
const docx = require("./docx");
const delivery = require("./delivery");
const spend = require("./spend");
const { normalize } = require("./locales");

const FREE_TIER_MAX_WORDS = parseInt(process.env.FREE_TIER_MAX_WORDS || "2000", 10);
// A job still translating after this long has failed: the model was unreachable all that time.
const GIVE_UP_MS = 2 * 60 * 60 * 1000;

const running = new Set(); // jobs being translated by this process

// The direct engine has no wxrks project: this stands in for one where finished
// (file × language) pairs are recorded (processed_work_units).
const ledger = (jobId) => `direct:${jobId}`;

async function run(jobId) {
  const pipeline = require("./pipeline"); // pipeline.js loads this file in turn
  const job = await store.getJob(jobId);
  if (!job) throw new Error(`job ${jobId} not found`);
  if (!(await layout.isAvailable())) throw new Error("the direct engine needs PyMuPDF to read PDFs (LAYOUT_PYTHON)");
  const targets = job.target_locales;

  // 1. Read every file: OCR for a scan, then its text blocks and where they sit on the page.
  await pipeline.setStatus(jobId, "uploading", "reading_started");
  const files = await store.listJobFiles(jobId);
  let analyzedWords = 0;
  for (const [i, file] of files.entries()) {
    let content = await store.getJobFileContent(file.id);
    content = await pipeline.readScannedPages(job, file, content);
    const read = await layout.extract(content, { maxPages: layout.READER_MAX_PAGES, scans: true });
    await store.updateJobFile(file.id, { status: "uploaded" });
    if (!Object.keys(read.segments).length) {
      await store.updateJobFile(file.id, { layoutStatus: "skipped" });
      continue;
    }
    await store.updateJobFile(file.id, {
      layoutStatus: "pending",
      layoutFilename: `${jobId}-${i + 1}.layout.json`,
      layoutUnits: read.units,
      readerOnly: true,
    });
    analyzedWords += read.words;
    await store.appendJobEvent(jobId, "reader_only", { file: file.original_filename, why: "direct engine", pages: read.pages, words: read.words });
  }

  // 2. Count. One credit is one source word into one language.
  await pipeline.setStatus(jobId, "analyzing");
  const charge = analyzedWords * targets.length;
  await store.updateJob(jobId, { analyzed_words: analyzedWords });
  await store.appendJobEvent(jobId, "analyzed", { words: analyzedWords, readerWords: analyzedWords, charge, targets: targets.length });
  if (analyzedWords === 0) {
    if (job.tier === "free") await store.releaseFreeTierUsage(jobId);
    await pipeline.setStatus(jobId, "no_text");
    return;
  }

  // 3. Gate: the same rules as the wxrks engine (pipeline.js, step 5). Nothing is kept for a
  // file stopped at a price: reading it again takes seconds.
  if (job.tier === "free") {
    await store.setFreeTierUsageWords(jobId, analyzedWords);
    const limit = job.excerpt_of ? Math.round(FREE_TIER_MAX_WORDS * 1.5) : FREE_TIER_MAX_WORDS;
    if (analyzedWords > limit) {
      await store.releaseFreeTierUsage(jobId);
      await pipeline.setStatus(jobId, "over_free_limit", "over_free_limit", { words: analyzedWords, limit: FREE_TIER_MAX_WORDS });
      if (!job.excerpt_of) await require("./excerpt").start(jobId, FREE_TIER_MAX_WORDS);
      return;
    }
  } else if (charge > 0) {
    const result = await store.chargeForJob(job.user_id, jobId, charge);
    if (!result.ok) {
      await pipeline.setStatus(jobId, "needs_credits", "needs_credits", { required: charge, balance: result.balance });
      await require("./excerpt").start(jobId, FREE_TIER_MAX_WORDS);
      return;
    }
    await store.appendJobEvent(jobId, "credits_charged", { amount: charge });
  }

  // 4. Translate. Anything failing from here on refunds (pipeline.markJobFailed).
  // The files are marked before the job is: once the job says 'translating' the poller may pick
  // it up at any moment, and must find its files ready.
  if (job.tone) await store.appendJobEvent(jobId, "tone_applied", { preset: job.tone.preset });
  const readable = (await store.listJobFiles(jobId)).filter((f) => f.layout_status === "pending");
  for (const file of readable) await store.updateJobFile(file.id, { layoutStatus: "translating" });
  await store.appendJobEvent(jobId, "layout_started", { files: readable.length });
  await pipeline.setStatus(jobId, "translating", "approved");
  await translateJob(jobId);
}

// Every (file × language) of a job in 'translating' that isn't stored yet. Handles its own
// failures: a busy or unreachable model leaves the job for the poller to hand back; anything
// else fails it, with a refund.
async function translateJob(jobId) {
  if (running.has(jobId)) return;
  running.add(jobId);
  const pipeline = require("./pipeline");
  try {
    const job = await store.getJob(jobId);
    if (!job || job.status !== "translating") return;
    const style = tone.promptFor(job.tone);
    const usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
    let usd = 0;
    const files = (await store.listJobFiles(jobId)).filter((f) => f.layout_status === "translating");
    if (!files.length) return; // nothing was read for this job: never deliver it empty

    for (const file of files) {
      const unitsDoc = await store.getJobFileLayoutUnits(file.id);
      const segments = Object.fromEntries(unitsDoc.units.filter((u) => u.translate).map((u) => [u.id, u.text]));
      const base = path.basename(file.original_filename, path.extname(file.original_filename));
      for (const target of job.target_locales) {
        const locale = normalize(target);
        if (await store.isProcessed(ledger(jobId), file.layout_filename, locale)) continue;

        const result = await translator.translate({
          segments,
          source: catalog.nameOf(job.source_locale),
          target: catalog.nameOf(target),
          style,
        });
        for (const k of Object.keys(usage)) usage[k] += result.usage[k];
        usd += (await spend.record(result.usage)) || 0; // onto the month's total, which the cap watches
        // Cancelled while the model worked: nothing more is stored.
        if ((await store.getJob(jobId))?.status !== "translating") return;

        const outputs = [{ variant: "translation", filename: `${base}.docx`, content: docx.build(unitsDoc, result.translated, target) }];
        let noPdf = null;
        if (unitsDoc.scan) {
          // Its words are still in the page's picture: a rebuilt page would draw over them.
          noPdf = "a scan";
        } else {
          try {
            const { design, images } = await layout.rebuild(await store.getJobFileContent(file.id), unitsDoc, result.translated);
            outputs.push({ variant: "pdf-design", filename: `${base} (design kept).pdf`, content: design });
            if (images) outputs.push({ variant: "pdf-images", filename: `${base} (page images).pdf`, content: images });
          } catch (err) {
            // A script the bundled fonts lack, or a page the rebuild can't draw: the Word file stands.
            console.warn(`[direct] job ${jobId}: no design-kept PDF for ${file.original_filename} → ${target}: ${err.message}`);
            noPdf = String(err.message).slice(0, 160);
          }
        }
        const stored = await store.storeDeliverable({
          jobId,
          jobFileId: file.id,
          locale,
          projectUuid: ledger(jobId),
          wxrksFilename: file.layout_filename,
          files: outputs,
        });
        if (stored) {
          await store.appendJobEvent(jobId, "deliverable_stored", { file: file.original_filename, locale: target });
          await store.appendJobEvent(
            jobId,
            noPdf ? "layout_pdf_skipped" : "layout_pdf_stored",
            noPdf ? { file: file.original_filename, locale: target, reason: noPdf } : { file: file.original_filename, locale: target }
          );
        }
      }
    }

    // What this job cost: the model, its tokens, and the dollars where the model's price is known.
    if (usage.requests) {
      await store.appendJobEvent(jobId, "model_usage", { model: translator.MODEL, ...usage, usd: translator.price() ? Number(usd.toFixed(4)) : null });
    }
    // Delivered only with every file in every language stored.
    if ((await store.countProcessed(ledger(jobId))) < files.length * job.target_locales.length) return;
    await delivery.complete(jobId);
    console.log(`[direct] job ${jobId} delivered (${usage.requests} requests, ${usage.inputTokens} tokens in, ${usage.outputTokens} out)`);
  } catch (err) {
    // Requests made before it failed were paid for too.
    await spend.record(err?.usage).catch(() => {});
    const job = await store.getJob(jobId).catch(() => null);
    const young = job && Date.now() - new Date(job.created_at).getTime() < GIVE_UP_MS;
    if (translator.isTransient(err) && young && job.status === "translating") {
      console.warn(`[direct] job ${jobId}: ${translator.describe(err)}; trying again shortly`);
      await store.appendJobEvent(jobId, "translation_retry", { reason: translator.describe(err).slice(0, 160) });
    } else {
      await pipeline.markJobFailed(jobId, new Error(translator.describe(err)));
    }
  } finally {
    running.delete(jobId);
  }
}

// From the poller, for every direct job in 'translating': picks up a job this process isn't
// working on (the server restarted mid-job, or the model was unreachable a minute ago).
function resume(job) {
  if (running.has(job.id)) return;
  translateJob(job.id); // not awaited: a long document must not hold up the poller's other jobs
}

module.exports = { run, resume, translateJob };
