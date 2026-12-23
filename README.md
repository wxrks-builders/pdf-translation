# DocTranslate

Upload documents (PDF, DOCX, TXT, CSV, JSON, …), pick target languages, download translations. Built on the [wxrks](https://wxrks.com) API.

- **Free tier** (anonymous): 1 document/day, up to 2,000 source words (`FREE_TIER_MAX_WORDS`). The upload page shows no meter: the limit and prices show after the upload, every word count with its pages beside it (250 words a page). When a job delivers, the page shows page 1 of the original and of the design-kept translation side by side, and the downloads open once the visitor leaves an email (`POST /api/jobs/:id/unlock`). The app then emails the links once (`?k=` per-job key, so they work on any device). Product news needs its own unticked box. A document that is never translated (over the word limit, or no text) doesn't use up the day, up to 3 tries a day. The email step's guards (headless-browser check, per-address and daily send caps) and the optional `LEAD_WEBHOOK_URL` are described in `server/services/leads.js`. Leads are kept in the `leads` table.
- **Sign-up credit**: a new account starts with $18 in credits, 20,000 words, two of the smallest pack (`SIGNUP_CREDIT_WORDS`; $9 and 10,000 until 2026-11-21), given once when its sign-in link is clicked or when a purchase makes the account; accounts made before 2026-11-09 get nothing. A guest's file over the free limit offers it first, as the file itself when the credit covers it ("Translate this whole file free"), with an email field whose link brings them back to that file (`next=`), and the sign-in email says so when the address has no account. From that offer, the email names the file instead: its pages and languages, the files it brings (a Word file and a PDF per language for a PDF), what pays for them, and how soon they usually come (`email.renderFileLinkEmail`). A link that has expired or was used goes back to the file (`?expired=1`), which asks for a new one. `SIGNUP_CREDIT_DAILY_CAP` (50) bounds how many a day; `SIGNUP_CREDIT_WORDS=0` turns it off (`server/services/signupCredit.js`). It replaced a free first document up to 20,000 words.
- **Over the free limit, or not enough credits**: a sample of a PDF is translated anyway, as a child job (`jobs.excerpt_of`, `server/services/excerpt.js`) that shows a preview page by page and never downloads, next to the price of the pack that covers the whole file. The sample is up to 2,000 words of consecutive pages (at most 10), from the first page with real text, so covers and blank pages are skipped; a scan gives its first 3 pages, read by OCR. After buying, the visitor translates that file without uploading it again (`POST /api/jobs/:id/rerun`). The file's own wxrks project is kept at the price, uploaded, converted and counted but never approved, so it costs nothing (`project_kept`); the paid job takes it over and continues from approval, the steps already done shown as done "earlier". A kept project no one came back for is cancelled after `RETENTION_DAYS` (`project_released`). While the sample is made, the progress page goes on with the sample's steps; the step at work shows its running time and how long it usually takes, from recent jobs of a similar size.
- **One reminder**: a file stopped at a price, whose visitor left an address for it (on the sign-up offer, or for the files while it was read), gets one email a day later: what it needs, the sample, how the sign-up credit covers it, and the day it is deleted (`RETENTION_DAYS`). Never a second one, never to an @wxrks.com address (`server/services/reminders.js`). Off unless `REMINDER_EMAILS=on`; `GET /api/admin/reminders` lists what is due and `/api/admin/reminders/:id` shows each email as it would go.
- **One warning before deletion**: files are kept `RETENTION_DAYS` (30) and deleted the day after (the poller's daily sweep, counted from midnight UTC, so the day an email names always holds). `DELETION_WARNING_DAYS` (7) before, the address a delivered translation is known by gets one email with that day and its download link: one email per address, listing every file due, never a second about the same file, never to @wxrks.com or an example domain (`server/services/retention.js`). Files stopped at a price get no warning: their one reminder already names the day. Off unless `DELETION_WARNINGS=on`; `GET /api/admin/deletion-warnings` lists what is due and `/api/admin/deletion-warnings/:id` shows each email as it would go. The daily digest lists what the sweep deleted and who had the warning.
- **Recently translated here**: on the upload page and the price screen, a light green pill (bottom-left on a computer, at the top on a phone, where the bottom holds the Translate button) plays real translations from the last 7 days, one at a time ("🎉 783 words translated from Portuguese into English"): languages and words, nothing that names a person or a file, a time only while it is fresh ("a few moments ago", "earlier today"), never a day count. Up to three pills once a visit, × ends it, still for Reduce motion (`GET /api/activity/recent`, `client/src/RecentActivity.jsx`). Hidden below three this week.
- **Scanned PDFs**: a PDF page that is only a picture is read with Tesseract (built into PyMuPDF; the Docker image ships the tessdata_fast models for 29 languages in `TESSDATA_PREFIX`). The text goes invisibly over each page's own picture, so wxrks can convert and translate it (`pdf_layout.py ocr`, `readScannedPages` in `server/services/pipeline.js`). A scan gets the Word file only: `pdf_layout.py extract` refuses a design-kept PDF for an OCR layer, which would draw over words still in the picture. A source language without a model ends as `no_text`, with the reason on the job page.
- **Confidence Score**: once a job is delivered, Smells (the wxrks check for meaning problems) scores every translated segment, and the job page and files email show the score per language, how many sentences are worth a second look, and the worst five (`server/services/confidence.js`, wxrks genesis QA routes). It runs once and is stored in `jobs.confidence`, because scores change between runs. The files email waits for it. `CONFIDENCE_SCORE=off` turns it off.
- **Reviewers**: the delivered page and the files email suggest up to three translators from the wxrks marketplace for each target language, Premium Partners first, then Pro, shuffled each time (`server/services/marketplace.js`, which reads marketplace.wxrks.com's directory; `MARKETPLACE_URL` overrides it).
- **Admin and the daily digest**: anyone signed in with a `@wxrks.com` address (`ADMIN_DOMAINS`), plus the addresses in `ADMIN_EMAILS`, sees every job and `/admin` (every upload, its result, score and email). Only in a session a sign-in link opened: an account a purchase made never proved its email (`services/access.js`). Every day at `DIGEST_HOUR` (8) in `DIGEST_TZ` (America/Toronto) the server sends the last day's new people (each email that reached us for the first time, flagged work, school or personal, with the file it came with) to a relay webhook, for instance an n8n workflow that posts to Slack (`DIGEST_RELAY_URL` with `DIGEST_RELAY_SECRET`, sent as the `x-relay-secret` header for the webhook to check; no Slack token in this app). With a token set it sends the whole day instead, with a link to each job: a Slack DM to `SLACK_DIGEST_USER` with `SLACK_DIGEST_TOKEN` (a token with `chat:write`), or else an email to `ADMIN_EMAILS` (`server/services/digest.js`).
- **Buying funnel**: every price on screen (over the free limit, not enough credits, free document used, /pricing, /account) and every sign-up credit offer, every Checkout opened, cancelled or paid, every upload stopped by the free limit, and every sign-up credit given is an `events` row (`server/services/events.js`). /admin and the digest add them up per place, next to Stripe's own list of Checkout Sessions.
- **Did it work?**: thumbs up or down on the delivered page, and one email `FEEDBACK_EMAIL_DAYS` (3) after delivery with a link per answer, never to a job already answered (`server/services/feedback.js`; `FEEDBACK_EMAIL_DAYS=0` turns the email off). Answers and notes show on /admin and in the digest.
- **Tone (Sous-Chef)**: the upload form offers Automatic, Formal, Friendly, Marketing, Legal or Technical, plus a free-text note. Each job with a tone gets its own Sous-Chef agent in wxrks (`/api/v3/agent`), the default of both of its projects, deleted when the job ends (`server/services/tone.js`). Automatic sends no agent, and wxrks works the tone out from the file.
- **CRM**: every account, free-tier email, delivered translation (file, words, languages, tone) and word-pack purchase becomes an event in the `crm_outbox` table and is sent to the CRM (`CRM_EVENTS_URL`, `CRM_EVENTS_SECRET`), which registers the person by email and shows translations and purchases on their timeline (`server/services/crm.js`). Unsent events wait in the outbox and retry on every poller tick; on startup, anything from before is backfilled once.
- **Paid tier**: accounts (magic-link sign-in) with word credits, sold as one-time packs: $9 = 10,000, $29 = 60,000, $99 = 400,000 (`client/src/pricing.js` and `server/services/payments.js`; until 2026-11-09 they were 5,000, 30,000 and 200,000, and a Checkout opened for one of those still grants its words); 1 credit = 1 source word into 1 language. Packs are bought through Stripe Checkout once `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are set (DEPLOY.md); the webhook grants the words to the buyer's email, making the account if needed. Without the keys, a pack opens an email, and you grant credits with `node scripts/grant-credits.js <email> <amount>`.

PDFs are uploaded as-is and **wxrks converts them to DOCX** — the same conversion the dashboard uses, on the API since 2026-10-07: a few seconds after upload the resource is renamed in place to `<name>.pdf.docx`, and the pipeline waits for that before creating work units. Translations come back as DOCX. If a PDF isn't converted in time (3 minutes, plus one per MB, up to 20), wxrks can't read it, and the design-kept path below translates it instead (`reader_only`, see there). So does a PDF wxrks converts but counts no words in. The poller sniffs each deliverable's real format and names it honestly. Limits: 25 MB/file (app), 400 pages per PDF; scanned (image-only) PDFs have no extractable text — no OCR — so the job stops as `no_text` and nothing is charged.

### Design-kept PDFs (beta)

Each PDF also comes back as **"<name> (design kept).pdf"** and **"<name> (page images).pdf"**. The DOCX rebuilds the page in Word and loses the design. Here the original pages stay as they are, and only the text is swapped (`server/layout/pdf_layout.py`, PyMuPDF):

1. At upload, the PDF's text is read as units: lines grouped by paragraph, style, and position. It is stored on the job file as `layout_units`.
2. Once the job is approved, the units go to wxrks as a JSON resource in a **second project** (`doctranslate-<job>-layout`). That project isn't metered again: the job is charged once, for whichever is higher, wxrks's word count or the words sent here.
3. When it delivers, the poller removes the source text from each page, leaving images and vector art untouched. It draws the translation back on the original baselines and colors, in a substitute font (`server/layout/fonts/`, all OFL), shrunk to fit. "Page images" is the same result flattened to one picture per page.

Arabic, Devanagari (Hindi, Marathi, Nepali) and Tamil translations are drawn through MuPDF's HTML layout, which shapes them (joined Arabic letters, right to left; conjuncts and vowel signs), in bundled Noto fonts. Their text reads right on the page but may copy out of the PDF imperfectly; the Word file holds it clean.

This path is soft. If a PDF can't be read, needs a script the bundled fonts don't cover (CJK, Hebrew, …), or has more than `LAYOUT_MAX_PAGES` (100) pages, it gets no PDF. Its DOCX still delivers, and a job never waits more than 20 minutes for its PDFs.

**When wxrks can't read a PDF** (no DOCX in time, or a DOCX with no words), this path is its whole translation (`job_files.reader_only`): it is read at any length up to `LAYOUT_READER_MAX_PAGES` (1,000), counted and priced from its own words, kept out of the first project's work units, and the job waits for it as for any translation. It comes back as a Word file built from the same translated text (`server/services/docx.js`: one paragraph per text block, page breaks kept) plus the design-kept PDF. Past 100 pages it gets no page-image PDF, which would run to tens of MB. If it can't be drawn, the Word file goes alone. Known limits are in `spikes/07-inplace-pdf.py`: phrases split across design elements translate piecewise, inline bold is lost, dense cards cramp, and text inside images stays untranslated.

## Two engines

`TRANSLATION_ENGINE` picks who does the work for new jobs. A job keeps the engine it started with, so the setting can change while jobs are under way.

| | `wxrks` (default) | `direct` |
|---|---|---|
| Reads the file | the wxrks platform converts it to DOCX | this app, with PyMuPDF (`server/layout/pdf_layout.py`) |
| Translates | wxrks AI pre-translation | a Gemini or Claude model, called from `server/services/translator.js` |
| Needs | a wxrks account (`WXRKS_*`) | a Gemini API key on the paid tier (`GEMINI_API_KEY`), or an Anthropic one (`ANTHROPIC_API_KEY`) |
| File types | every type the upload form offers | PDF only |
| Word file | the platform's DOCX, with the layout | plain text in reading order, headings kept (`server/services/docx.js`) |
| Design-kept PDF, page-image PDF | yes | yes |
| Scanned PDFs | OCR, then the Word file | OCR, then the Word file |
| Confidence Score | yes | no |

The direct engine is the path a PDF wxrks can't read already takes, with the translation step swapped: `server/services/direct.js` reads each PDF, counts its words, applies the same free limit and credits, sends the text blocks to the model, and builds the files. It writes the same statuses and timeline events, so the progress page, the emails and the digest don't know the difference. The translation runs in the server's own process; after a restart the poller hands unfinished jobs back.

Only the document's text, the two language names and the chosen tone go to the model: never the file, its name, or who uploaded it. Say so in your privacy notice if you turn this engine on. With Gemini, use a key on the paid tier: on the free tier Google uses what you send to improve its products.

Settings for the direct engine:

| Variable | Default | |
|---|---|---|
| `TRANSLATION_PROVIDER` | `gemini` | or `claude` (`server/services/providers/`) |
| `GEMINI_API_KEY` or `ANTHROPIC_API_KEY` | none | the provider's key; the server won't start on this engine without it |
| `TRANSLATION_MODEL` | `gemini-3.8-flash`, or `claude-haiku-5-5` with `claude` | |
| `TRANSLATION_EFFORT` | `low` | `minimal`, `low`, `medium` or `high`: how long the model thinks before it writes |
| `TRANSLATION_CONCURRENCY` | `4` | requests at once for one document |
| `TRANSLATION_MONTHLY_CAP_USD` | `50` | what the model may cost in a calendar month (UTC); `0` for no cap |
| `TRANSLATION_PRICE_IN`, `TRANSLATION_PRICE_OUT` | the model's list price | US dollars per million tokens, for a model the provider file has no price for |

**The cap.** Every request's tokens are priced and added to the month's total (`model_spend`). Once the total reaches the cap, new uploads get `translation_paused` until the month turns; jobs already accepted finish. Each job's timeline ends with a `model_usage` event (requests, tokens in and out, dollars), and the daily digest carries the month's total. A cap needs a price: with a model the provider file doesn't know, set the two price variables or the server won't start.

Gemini is called over HTTPS with the key in a header, without Google's SDK, which needs Node 22 (the image runs Node 20). Claude goes through Anthropic's SDK.

Tests: `npm test`. The end-to-end ones run real PDFs, broken ones too, through PyMuPDF with a stand-in for the model, and skip themselves when `LAYOUT_PYTHON` has no PyMuPDF.

## Stack

Express 4 + SQLite (better-sqlite3, WAL, idempotent migrate at boot — `./data/` locally, `/var/data/` in production) + React 18/Vite/Tailwind client. Single wxrks service account; org units pinned via env. Deliverables and uploads live in the database as BLOBs, swept after `RETENTION_DAYS`. No external database service.

## Run locally

```bash
npm run install:all
cp .env.example .env   # fill in WXRKS_* and COOKIE_SECRET
npm run dev            # server on :3000
npm run client:dev     # vite on :5173 (proxies /api)
```

Without Mailgun configured, login links are logged to stdout and returned as `devLoginUrl` (non-production only).

## How a job flows

`POST /api/jobs` (multipart) → background pipeline: create wxrks project (tagged with the user id or `free`) → upload resources (filenames prefixed with the job id — wxrks truncates long names and reports everything by filename) → create `TRANSLATION` work units per target locale → pre-analysis logfile for word counts (**requires work units to exist** — verified live) → gate (free word limit / transactional credit charge on the higher of wxrks's count and the design-kept PDFs' words; a job still at zero words after retries stops as `no_text`; failures cancel the wxrks project and refund) → approve (`DRAFT→PENDING→APPROVED`, retrying `422 BWX-002`/`423` races; never passes `calculateCosts`) → the poller (`POLL_INTERVAL_MS`) watches work units, downloads each `DELIVERED` (file × locale) as a ZIP, stores deliverables, and flips the job to `delivered`.

The wxrks webhook (set `APP_BASE_URL/api/webhooks/wxrks` in the wxrks dashboard) is only a latency hint that pokes the poller; the poller alone is sufficient.

## ⚠ Operational prerequisite: task automation on the org unit

Approving a project makes wxrks create one *task* per work unit. Tasks run on the org unit's own settings, so the org unit that `WXRKS_PAID_ORG_UNIT_UUID` points at must be configured (wxrks dashboard) to run TRANSLATION tasks automatically. Verified both ways live: on a unit without automation, work units sit at `workStatus=NEW` with `PENDING` unassigned tasks forever and jobs stall at `translating`.

The settings that work, in the unit's **Translation & Editor Settings**: Pre-translation from **Context Sensitive** and **Machine translation** only; **Translation memory** off, and no translation memory linked to the unit, so an upload is never matched against, or saved into, a TM; **Auto confirm pre-translated segments** on; **Complete task once all segments are confirmed** on. With that, a raw PDF went from upload to `DELIVERED` DOCX in 27s with no pipeline and no person (spike 6). Turning AI on alone is not enough — without auto-confirm the task still waits for a linguist. If jobs ever stall, diagnose with `GET /api/v3/task?projectUuid=…` — unassigned PENDING tasks mean org-unit config, not app code.

## Spikes

`spikes/` holds the live verification scripts run before the app was built (`node spikes/01-….js`). Each file's header comment records its verdict. `spikes/lib/wxrksMin.js` is a standalone client for experiments.

## License

AGPL-3.0 ([LICENSE](LICENSE)). The design-kept PDFs run on PyMuPDF, which is AGPL-3.0, so this whole service is too. Anyone using the running site is entitled to this source, and the site links to it in its footer. The fonts in `server/layout/fonts/` are under the SIL Open Font License; their `OFL-*.txt` files sit beside them.

## Deploy

See **[DEPLOY.md](DEPLOY.md)** — the env-var table, the `/var/data` persistent volume, a verification checklist, and first-deploy troubleshooting. Short version: build the root `Dockerfile`, mount a volume at `/var/data`, set the env vars; all state lives in SQLite on the volume.
