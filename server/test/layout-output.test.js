// node --test server/test/*.test.js
// What leaves services/layout.js when the layout script misbehaves: a fixed code, never what the
// script printed. A stand-in for Python plays the script, so this runs without PyMuPDF. Its lines
// are the kind a broken or hostile PDF once put in a job's error, for the visitor to read.
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const assert = require("node:assert/strict");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "layout-output-"));
const standIn = path.join(tmp, "python");
fs.writeFileSync(
  standIn,
  `#!/bin/sh
[ "$1" = "-c" ] && exit 0 # "import pymupdf": installed
case "$LAYOUT_SAYS" in
  noise) # MuPDF's message where the JSON should be, and a clean exit
    echo "MuPDF error: library error: zlib error: incorrect header check"
    echo ;;
  crash) # a Python traceback, with the server's paths in it
    echo "MuPDF error: format error: cycle in page tree"
    echo "Traceback (most recent call last):" >&2
    echo '  File "/opt/layout/lib/python3.11/site-packages/pymupdf/__init__.py", line 3034, in __init__' >&2
    echo "    doc = mupdf.fz_open_document_with_stream_and_dir(magic, stream, None)" >&2
    exit 1 ;;
  noise-then-json) # the answer is there, after a line nobody asked for
    echo "MuPDF error: syntax error: Failed to read JPX header"
    echo
    echo '{"text": "kept", "words": 1}' ;;
  unreadable) # what pdf_layout.py says about a file it can't open
    echo "pymupdf.FileDataError: Failed to open file '/tmp/layout-x/in.pdf' as type pdf." >&2
    echo '{"error": "unreadable_pdf"}'
    exit 6 ;;
  made-up-code) # a reason that isn't one of the script's own
    echo '{"error": "Traceback /opt/layout/bin/python MuPDF"}'
    exit 6 ;;
  silent) ;; # a clean exit, and none of the files it should have written
esac
`,
  { mode: 0o755 }
);
process.env.LAYOUT_PYTHON = standIn;
process.env.SQLITE_PATH = path.join(tmp, "test.db");
process.env.TRANSLATION_ENGINE = "direct";
delete process.env.MAILGUN_API_KEY; // no email leaves a test

const db = require("../db");
const store = require("../store");
const layout = require("../services/layout");
const pipeline = require("../services/pipeline");
const engine = require("../services/engine");
const { buildWxrksFilename } = require("../services/filenames");

const pdf = Buffer.from("%PDF-1.7\n");
const WORKING = ["created", "uploading", "analyzing", "approving", "translating"];

// Nothing of the server in it: no path, no traceback, no message of MuPDF's.
function assertPlain(value, what) {
  const text = JSON.stringify(value);
  for (const leak of ["/", "Traceback", "MuPDF"]) assert.ok(!text.includes(leak), `${what} has "${leak}" in it: ${text}`);
}

// The LayoutError a call ends in.
async function failure(call) {
  try {
    await call();
  } catch (err) {
    assert.ok(err instanceof layout.LayoutError, `a LayoutError, not ${err?.constructor?.name}: ${err?.message}`);
    assertPlain(err.message, "the error's message");
    return err;
  }
  assert.fail("the call went through");
}

const reads = {
  extract: () => layout.extract(pdf),
  excerpt: () => layout.excerpt(pdf, 2000),
  text: () => layout.text(pdf, 100),
  ocr: () => layout.ocr(pdf, "en"),
};

test("what the layout script prints never leaves layout.js", async (t) => {
  await db.migrate();
  // The log is where the detail goes: kept here to check it, and to keep the test's output short.
  const log = [];
  t.mock.method(console, "warn", (...args) => log.push(args.join(" ")));
  t.mock.method(console, "error", (...args) => log.push(args.join(" ")));

  await t.test("stdout that isn't the script's JSON is a failure with a fixed code", async () => {
    process.env.LAYOUT_SAYS = "noise";
    for (const [name, call] of Object.entries(reads)) {
      const err = await failure(call);
      assert.equal(err.message, "layout_failed", name);
    }
    assert.ok(log.some((line) => line.includes("MuPDF error: library error")), "the server log has what the script printed");
  });

  await t.test("a crash is a failure with a fixed code, and its traceback goes to the log", async () => {
    process.env.LAYOUT_SAYS = "crash";
    log.length = 0;
    for (const call of [...Object.values(reads), () => layout.preview(pdf), () => layout.rebuild(pdf, { units: [], pages: 1 }, {})]) {
      const err = await failure(call);
      assert.equal(err.message, "layout_failed");
      assert.equal(err.soft, false);
    }
    assert.ok(log.some((line) => line.includes("Traceback") && line.includes("site-packages")), "the server log has the traceback");
  });

  await t.test("a line in front of the JSON doesn't cost the answer", async () => {
    process.env.LAYOUT_SAYS = "noise-then-json";
    assert.equal(await layout.text(pdf, 100), "kept");
  });

  await t.test("the script's own reason is passed on; one it never gives is not", async () => {
    process.env.LAYOUT_SAYS = "unreadable";
    const unreadable = await failure(reads.extract);
    assert.equal(unreadable.message, "unreadable_pdf");
    assert.equal(unreadable.code, 6);
    process.env.LAYOUT_SAYS = "made-up-code";
    assert.equal((await failure(reads.extract)).message, "layout_failed");
  });

  await t.test("a file the script should have written and didn't is a failure with a fixed code", async () => {
    process.env.LAYOUT_SAYS = "silent";
    // Node's own message for these names the temp folder: "ENOENT: ... open '/tmp/layout-…/design.pdf'".
    assert.equal((await failure(() => layout.rebuild(pdf, { units: [], pages: 1 }, {}))).message, "layout_failed");
    assert.equal((await failure(() => layout.preview(pdf))).message, "layout_failed");
  });

  await t.test("a job that fails this way stores and shows the code alone", async () => {
    for (const says of ["noise", "crash", "unreadable"]) {
      process.env.LAYOUT_SAYS = says;
      const created = await store.createJob({ tier: "free", sourceLocale: "en", targetLocales: ["de"], engine: engine.current() });
      await store.createJobFile({ jobId: created.id, originalFilename: "report.pdf", wxrksFilename: buildWxrksFilename(created.id, "report.pdf"), sizeBytes: pdf.length, contentType: "application/pdf", content: pdf });
      pipeline.startPipeline(created.id);
      let job = await store.getJob(created.id);
      for (let i = 0; i < 200 && WORKING.includes(job.status); i++) {
        await new Promise((r) => setTimeout(r, 50));
        job = await store.getJob(created.id);
      }
      assert.equal(job.status, "failed", says);
      assert.equal(job.error, says === "unreadable" ? "unreadable_pdf" : "layout_failed");
      // GET /api/jobs/:id answers with these two as they are stored (routes/jobs.js serializeJob).
      assertPlain({ error: job.error, timeline: job.timeline }, `the ${says} job`);
    }
  });

  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
