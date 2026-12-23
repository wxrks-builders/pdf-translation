// node --test server/test/*.test.js
// Broken and hostile PDFs, from the upload to what the visitor's browser is told: real files
// through the real routes, the real reader (PyMuPDF) and a real database in a temp folder, on the
// direct engine. Files like these once put a Python traceback, with the server's paths, in the
// job's error. Skipped where PyMuPDF isn't installed: point LAYOUT_PYTHON at a Python that has it.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const test = require("node:test");
const assert = require("node:assert/strict");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "broken-pdf-"));
process.env.SQLITE_PATH = path.join(tmp, "test.db");
process.env.TRANSLATION_ENGINE = "direct";
process.env.COOKIE_SECRET = "a test's secret";
delete process.env.MAILGUN_API_KEY; // no email leaves a test

const express = require("express");
const db = require("../db");
const store = require("../store");
const layout = require("../services/layout");
const translator = require("../services/translator");

const PYTHON = process.env.LAYOUT_PYTHON || "python3";
const SCRIPT = path.join(__dirname, "..", "layout", "pdf_layout.py");
const WORKING = ["created", "uploading", "analyzing", "approving", "translating"];

const small = fs.readFileSync(path.join(__dirname, "..", "..", "spikes", "fixtures", "small.pdf"));
const notAPdf = Buffer.from("this is not a pdf at all!\n"); // 26 bytes
const cutOff = small.subarray(0, 1000); // MuPDF can't open it
const cutInAFont = small.subarray(0, 6000); // opens, and MuPDF has an error to report about a font
const noPages = small.subarray(0, 1800); // opens, repaired down to no pages at all

// A one-page PDF: a line of text, and a picture whose data is rubbish for the filter it names.
function pdfWithBadPicture(filter) {
  const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> /Font << /F1 6 0 R >> >> >>",
    stream("", "q 400 0 0 400 100 200 cm /Im0 Do Q BT /F1 12 Tf 72 720 Td (Six words sit above the picture) Tj ET"),
    stream(`/Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /${filter}`, "not a picture at all ".repeat(8)),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.7\n";
  const offsets = objects.map((object, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

// The stand-in model, for a cut-off file that still has its text.
translator.setProvider({
  name: "stand-in",
  keyName: "NO_KEY",
  defaultModel: translator.MODEL,
  hasCredentials: () => true,
  isTransient: () => false,
  describe: (err) => `stand-in: ${err.message}`,
  ask: async (request) => ({
    text: JSON.stringify({ translations: request.payload.blocks.map((b) => ({ id: b.id, text: `ÜB ${b.text}` })) }),
    stop: "end",
    inputTokens: 100,
    outputTokens: 80,
  }),
});

// Nothing of the server in it: no path, no traceback, no message of MuPDF's.
function assertPlain(value, what) {
  const text = JSON.stringify(value);
  for (const leak of ["/", "Traceback", "MuPDF"]) assert.ok(!text.includes(leak), `${what} has "${leak}" in it: ${text}`);
}

// The script run as layout.js runs it → { code, stdout, stderr }
function script(args) {
  return new Promise((resolve) => execFile(PYTHON, [SCRIPT, ...args], { timeout: 60000 }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
}

test("broken and hostile PDFs", async (t) => {
  await db.migrate();
  if (!(await layout.isAvailable())) return t.skip("PyMuPDF is not installed for LAYOUT_PYTHON");

  // The upload route and the job page's route, as server/index.js mounts them.
  const app = express();
  app.set("trust proxy", 1);
  app.use("/api/jobs", require("../routes/jobs"));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const api = `http://127.0.0.1:${server.address().port}/api/jobs`;

  // The detail goes to the server log: kept here to check it, and to keep the test's output short.
  const log = [];
  t.mock.method(console, "warn", (...args) => log.push(args.join(" ")));
  t.mock.method(console, "error", (...args) => log.push(args.join(" ")));

  // Uploads a file as a visitor does and waits, as the progress page does, for the job to stop.
  // → { seen: what GET /api/jobs/:id answered, stored: the job's row }
  let visitors = 0;
  async function upload(name, bytes) {
    const ip = `203.0.113.${(visitors += 1)}`; // a visitor of their own: the free document of the day is per address
    const form = new FormData();
    form.append("files", new Blob([bytes], { type: "application/pdf" }), name);
    form.append("sourceLocale", "en");
    form.append("targetLocales", "de");
    const posted = await fetch(api, { method: "POST", body: form, headers: { "x-forwarded-for": ip } });
    assert.equal(posted.status, 202, `upload of ${name}`);
    const cookie = posted.headers.get("set-cookie").split(";")[0];
    const { jobId } = await posted.json();
    for (const until = Date.now() + 90000; ; ) {
      const seen = await (await fetch(`${api}/${jobId}`, { headers: { cookie, "x-forwarded-for": ip } })).json();
      if (!WORKING.includes(seen.status)) return { seen, stored: await store.getJob(jobId) };
      if (Date.now() > until) throw new Error(`job ${jobId} still ${seen.status}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  for (const [what, name, bytes] of [
    ["a 26-byte file that isn't a PDF, named .pdf", "invoice.pdf", notAPdf],
    ["a PDF cut off after its first 1,000 bytes", "cut off.pdf", cutOff],
  ]) {
    await t.test(`${what}: the job fails as unreadable_pdf, and that is all the visitor is told`, async () => {
      log.length = 0;
      const { seen, stored } = await upload(name, bytes);
      assert.equal(seen.status, "failed");
      assert.equal(seen.error, "unreadable_pdf");
      assert.equal(stored.error, "unreadable_pdf");
      assert.deepEqual(seen.timeline.find((e) => e.event === "failed").detail, { error: "unreadable_pdf" });
      assertPlain({ error: seen.error, timeline: seen.timeline }, "what the visitor is told");
      assertPlain({ error: stored.error, timeline: stored.timeline }, "what is stored");
      // The detail is in the server log, with the job it belongs to on the next line.
      assert.ok(log.some((line) => line.startsWith("[layout] extract failed (unreadable_pdf, exit 6)") && line.includes("Traceback")), log.join("\n"));
      assert.ok(log.some((line) => line.includes(`job ${stored.id} failed: unreadable_pdf`)));
    });
  }

  // MuPDF's message about each of these ("MuPDF error: …") used to land on stdout in front of the
  // script's JSON, and the job failed with "Unexpected token 'M', "MuPDF erro"... is not valid
  // JSON" for its error.
  for (const [what, name, bytes, words] of [
    ["a PDF cut off in the middle of a font", "cut in a font.pdf", cutInAFont, 56],
    ["a PDF with a JBIG2 picture that isn't one", "bad jbig2.pdf", pdfWithBadPicture("JBIG2Decode"), 6],
    ["a PDF with a JPX picture that isn't one", "bad jpx.pdf", pdfWithBadPicture("JPXDecode"), 6],
  ]) {
    await t.test(`${what} is read all the same`, async () => {
      const { seen, stored } = await upload(name, bytes);
      assert.equal(seen.status, "delivered", seen.error);
      assert.equal(seen.error, null);
      assert.equal(seen.analyzedWords, words);
      assertPlain({ error: seen.error, timeline: seen.timeline }, "what the visitor is told");
      assertPlain({ error: stored.error, timeline: stored.timeline }, "what is stored");
    });
  }

  await t.test("the script answers with one JSON object, whatever it is asked about the file", async () => {
    const dir = fs.mkdtempSync(path.join(tmp, "script-"));
    const file = (name, bytes) => {
      fs.writeFileSync(path.join(dir, name), bytes);
      return path.join(dir, name);
    };
    const bad = file("bad.pdf", notAPdf);
    const units = file("units.json", '{"units": [], "pages": 1}');
    const translated = file("translated.json", "{}");
    for (const args of [
      ["extract", bad, dir, "1000", "--scans"],
      ["rebuild", bad, units, translated, dir],
      ["preview", bad, path.join(dir, "page.jpg")],
      ["excerpt", bad, path.join(dir, "sample.pdf"), "2000"],
      ["text", bad, "100"],
      ["ocr", bad, path.join(dir, "out.pdf"), "eng"],
    ]) {
      const ran = await script(args);
      assert.equal(ran.code, 6, `${args[0]} exits 6: ${ran.stderr}`);
      assert.deepEqual(JSON.parse(ran.stdout), { error: "unreadable_pdf" }, args[0]);
      assert.match(ran.stderr, /Traceback/, `${args[0]} keeps the detail for the log`);
    }
    // MuPDF's own messages stay off stdout when the file can still be read.
    const read = await script(["text", file("font.pdf", cutInAFont), "100"]);
    assert.equal(read.code, 0, read.stderr);
    assert.equal(JSON.parse(read.stdout).words, 56);
    assert.ok(!read.stdout.includes("MuPDF"));
  });

  await t.test("a preview of a PDF with no pages left fails at once", async () => {
    // It used to look for the last page of none, and never come back.
    await assert.rejects(layout.preview(noPages), (err) => err instanceof layout.LayoutError && err.message === "unreadable_pdf");
  });

  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
