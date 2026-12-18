# Deploying DocTranslate

The repo is self-contained: the root `Dockerfile` builds the client and runs the server on port 3000 (PDF→DOCX conversion happens on the wxrks side — nothing to install). Storage is SQLite on the `/var/data` volume, and the schema creates itself on first boot — there are no database services or migration commands, ever. Any Docker host with a persistent volume and HTTPS in front works.

## One-time setup

### 1. Build and run the image
Build the root `Dockerfile` and expose port 3000 behind your HTTPS proxy. The app runs `app.set("trust proxy", 1)`, so it expects exactly one proxy in front: the rate limiter and the free tier key on the client IP that proxy forwards.

### 2. Persistent volume
Mount a **persistent volume at `/var/data`**. The database file is created there on first boot (`/var/data/doctranslate.db`, WAL mode). All state lives in it, including uploaded files and translated deliverables (BLOBs, swept after `RETENTION_DAYS`). Backups = backing up the volume.

Without the volume the app still boots and works, but **all data is lost on every redeploy** — don't skip it.

### 3. Environment variables

Required:

| Variable | Value |
|---|---|
| `WXRKS_ACCESS_KEY` / `WXRKS_SECRET` | the API key pair of the wxrks account the service runs on |
| `WXRKS_PAID_ORG_UNIT_UUID` | an org unit with automatic translation configured. Do not point at an org unit without task automation: jobs will stall at `translating` forever (see README's operational-prerequisite section). |
| `COOKIE_SECRET` | any long random string (`openssl rand -hex 32`) |
| `APP_BASE_URL` | the public URL, e.g. `https://translate.example.com` |

Required for sign-in (the container runs `NODE_ENV=production`, so there is no dev fallback — **without these, magic-link login errors and only the anonymous free tier works**):

| Variable | Value |
|---|---|
| `MAILGUN_API_KEY` / `MAILGUN_DOMAIN` / `EMAIL_FROM` | Mailgun HTTP-API credentials + sender address |

Optional tuning: `SQLITE_PATH` (defaults to `/var/data/doctranslate.db` in production), `FREE_TIER_MAX_WORDS` (1000), `POLL_INTERVAL_MS` (60000), `RETENTION_DAYS` (30), `MAX_UPLOAD_MB` (25), `WXRKS_FREE_ORG_UNIT_UUID` (separate org unit for free-tier jobs; falls back to the paid one), `LAYOUT_MAX_PAGES` (100; larger PDFs get no design-kept PDF), `LAYOUT_READER_MAX_PAGES` (1000; the longest PDF the design-kept path translates when wxrks can't read it), `REMINDER_EMAILS` (off; `on` sends the one reminder about a file stopped at a price, see README) and `REMINDER_DAILY_CAP` (100), `DELETION_WARNINGS` (off; `on` sends the one warning before a delivered file is deleted, see README), `DELETION_WARNING_DAYS` (7) and `DELETION_WARNING_DAILY_CAP` (200), `SIGNUP_CREDIT_WORDS` (20000) and `SIGNUP_CREDIT_DAILY_CAP` (50), `LEAD_WEBHOOK_URL` (receives each free-tier email as JSON; unset = kept in the `leads` table only), `FILES_EMAIL_DAILY_CAP` (300) and `FILES_EMAIL_PER_ADDRESS_DAILY` (3) for the files email, `EMAIL_REPLY_TO` (help@wxrks.com). `LAYOUT_PYTHON` is set by the Dockerfile (`/opt/layout/bin/python`, with PyMuPDF); without PyMuPDF the app runs normally and skips design-kept PDFs.

Optional, for buying word packs online (without them, a pack opens an email to help@wxrks.com):

| Variable | Value |
|---|---|
| `STRIPE_SECRET_KEY` | A Stripe secret key (`sk_live_…`), or a restricted key with write access to Checkout Sessions |
| `STRIPE_WEBHOOK_SECRET` | The signing secret (`whsec_…`) of the webhook below |

In the Stripe dashboard, add a webhook endpoint at `<APP_BASE_URL>/api/stripe/webhook` for the events `checkout.session.completed` and `checkout.session.async_payment_succeeded`, and copy its signing secret into `STRIPE_WEBHOOK_SECRET`. Prices are sent inline with each Checkout Session (`server/services/payments.js`), so there are no products or prices to create in Stripe. Checkout offers Apple Pay, Google Pay and Link where they are switched on in the dashboard's payment-method settings.

Optional, for the CRM (without them, events wait in the `crm_outbox` table and go out once these are set):

| Variable | Value |
|---|---|
| `CRM_EVENTS_URL` | `https://crm.example.com/s/translate/events` (the CRM's events route) |
| `CRM_EVENTS_SECRET` | A long random string; the same value goes in the CRM app's `TRANSLATE_EVENTS_SECRET` variable |

Optional: `ADMIN_EMAILS` (who sees /admin and gets the daily digest), `DIGEST_RELAY_URL` and `DIGEST_RELAY_SECRET` (the new people to a relay webhook that checks the `x-relay-secret` header), `SLACK_DIGEST_TOKEN` and `SLACK_DIGEST_USER` (the digest as a Slack DM; without either it goes by email), `DIGEST_HOUR` (8) and `DIGEST_TZ` (America/Toronto). Also optional, with their defaults: `CONFIDENCE_SCORE` (on; `off` skips the Smells run after delivery), `MARKETPLACE_URL` (`https://marketplace.wxrks.com`, where reviewer suggestions come from), `TESSDATA_PREFIX` (`/opt/tessdata` in the image, the OCR models for scanned PDFs).

**Translating without wxrks.** Set `TRANSLATION_ENGINE=direct` and `GEMINI_API_KEY` (a key on Google's paid tier), and the app reads PDFs itself and sends their text to a Gemini model: none of the `WXRKS_*` variables are needed, the language list is the app's own, and the upload form offers PDF only. For Claude instead, set `TRANSLATION_PROVIDER=claude` and `ANTHROPIC_API_KEY`. Optional: `TRANSLATION_MODEL` (default `gemini-3.8-flash`), `TRANSLATION_EFFORT` (`low`), `TRANSLATION_CONCURRENCY` (4), and `TRANSLATION_MONTHLY_CAP_USD` (50): once the model has cost that much in a month, new uploads are refused until the month turns, and the daily digest says so. The server won't start on this engine without a key, or with a cap and a model whose price it doesn't know. Jobs already running on wxrks finish on wxrks, so keep the `WXRKS_*` variables until they have. To go back, set `TRANSLATION_ENGINE=wxrks` (or remove it) and restart. README, "Two engines", has what each one gives.

### 4. Restart and verify
Restart the app after setting the vars. Then:

- Container log ends with `DocTranslate listening on :3000`.
- `<APP_BASE_URL>/api/health` → `{"ok":true}`.
- The home page renders the upload screen with language pickers populated (they're fed live from the wxrks `/language` API — if they're empty, the `WXRKS_*` credentials are wrong).
- Full smoke test: upload a small `.txt` anonymously → the job page should reach **delivered** in well under a minute → download the translation.
- PDF smoke test: a text PDF should come back as three files, the DOCX plus "(design kept).pdf" and "(page images).pdf". The job timeline shows `layout_started` and then `layout_pdf_stored`. `layout_skipped` or `layout_pdf_skipped` give the reason when there is no PDF.

### 5. wxrks dashboard webhook (optional)
In the wxrks dashboard, add a webhook pointing at `<APP_BASE_URL>/api/webhooks/wxrks` for events "Work Unit Status Changed" and "Work Unit Translation File Ready". This only shaves delivery latency — the built-in poller delivers everything on its own.

## Day-2 operations

- **Grant credits** (payments aren't wired yet): open a shell in the app container and run `node scripts/grant-credits.js <email> <amount> "note"`. Balance = sum of the append-only ledger.
- **Jobs stuck at `translating`?** Check the wxrks side first: `GET /api/v3/task?projectUuid=…` — unassigned `PENDING` tasks mean the org unit lost its automation config; it's not app code. Jobs auto-fail and refund after 24h.
- **Logs to trust**: `[pipeline]` lines for per-job failures, `[poller]` for delivery issues, `[wxrks]` for cancel/API problems.

## Troubleshooting first deploy

| Symptom | Cause |
|---|---|
| Proxy returns 502/503 | No healthy container — the Docker build failed or the app is crash-looping. Read the container log. |
| Data gone after redeploy | The `/var/data` persistent volume isn't mounted — the SQLite file lived in the container layer. |
| Login returns an error | Mailgun vars not set (production has no dev fallback). |
| Language pickers empty | Bad `WXRKS_ACCESS_KEY`/`WXRKS_SECRET` (wxrks engine only; the direct engine has its own list). |
| Every job fails right after "Translating" on the direct engine | The job's error names the cause: the key (`GEMINI_API_KEY` or `ANTHROPIC_API_KEY`), the model name (`TRANSLATION_MODEL`), or the rate limit. A busy model is retried by the poller for up to two hours. |
| Upload rejected at 413 | File over `MAX_UPLOAD_MB` (25 default). |
