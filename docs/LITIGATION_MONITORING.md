# LandGuard — Litigation Monitoring (Alerts)

Optional monitoring: a user subscribes to a parcel scope
(**District → Taluk → Village → Survey Number**) and LandGuard
alerts them when a **new verified legal record** appears for it.

## Invariants (non-negotiable)

1. **Alerts fire only on verified data.** A case must be
   `verification_status = 'VERIFIED'`, `is_demo = 0`, with complete
   provenance (source name, source reference, verification date).
2. **Demo data never alerts.** Demo/benchmark records are excluded
   at the query level *and* re-checked in the job (`isAlertableCase`).
3. **Fabricated data never alerts.** A case needs a non-empty
   reference and source to alert or to enter the baseline.
4. **Source unavailable ≠ "no new case".** If a source cannot be
   checked, the subscription is marked `source_unavailable` and
   **no claim is made** about new cases. No alert is generated.
5. **No CAPTCHA/access-control bypass, ever.** LandGuard never
   scrapes government portals. The default source is LandGuard's own
   verified local index. Live eCourts / TNREGINET / Tamil Nilam
   gateways are used only with authorized institutional credentials.
6. **Baseline first.** On subscribe (and on the first successful
   check), already-known verified references are recorded silently.
   Only references appearing *after* the baseline alert.
7. **Deduplicated forever.** `(subscription_id, case_reference, source)`
   is unique in `litigation_alerts` and `litigation_seen_refs`, so a
   case alerts at most once per subscription.

## Data model (`database/migrate.js`, `database/schema.sql`)

| Table | Purpose |
|---|---|
| `litigation_subscriptions` | `user_id` (anonymous cookie identity, see Step 7), optional `contact_email`, scope (`district` required; `taluk`, `village`, `survey_number` narrow it), `is_active`, `baseline_done`, `created_at`, `last_checked_at`, `last_status` |
| `litigation_seen_refs` | Baseline/seen case references per subscription |
| `litigation_alerts` | One row per alert: scope snapshot, `source`, `case_reference`, `case_summary`, `detected_at`, `delivery_status` (`pending` → `sent` / `skipped_no_credentials` / `skipped_no_recipient` / `failed`) |

## API (all scoped to the caller's cookie identity)

| Endpoint | Description |
|---|---|
| `POST /api/alerts/subscriptions` | Create (validates hierarchy, survey format, email; `409` on duplicate active scope) |
| `GET /api/alerts/subscriptions` | List own subscriptions (`?includeInactive=1` for all) |
| `DELETE /api/alerts/subscriptions/:id` | Unsubscribe (soft: `is_active = 0`); cross-user → `404` |
| `GET /api/alerts?limit=` | List own alerts, newest first |
| `POST /api/alerts/run-check` | Run one check over **only the caller's** subscriptions |

## The check job (`backend/services/litigationAlertService.js`)

`runLitigationCheck({ userId?, fetchVerifiedCases?, notify? })` —
for each active subscription: fetch verified cases → filter with
`isAlertableCase` → if baseline pending, record silently; else
alert on unseen references → persist alert → attempt email
delivery → update delivery status. One subscription's failure
never stops the pass. Sources are injectable for tests and for
future authorized gateways, e.g.:

```js
// Future authorized gateway adapter (credentials from env only):
async function fetchFromAuthorizedGateway(scope) {
  if (!process.env.ECOURTS_API_KEY) return { available: false, source: 'ecourts', cases: [] };
  // ...call the authorized institutional API here...
}
```

## Email notifications (`backend/services/emailNotifier.js`)

Delivery only when configured:

```ini
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=alerts@example.com
SMTP_PASS=********
SMTP_FROM=LandGuard Alerts <alerts@example.com>
```

Without credentials (or without the `nodemailer` package installed),
alerts are still recorded with `delivery_status = 'skipped_no_credentials'`
— the alert is never lost. Delivery never throws into the job.

## Running in production

### Option A — external scheduler (recommended, multi-instance safe)

One-shot CLI; safe to run concurrently (unique constraints make
alerts idempotent):

```bash
# cron — daily at 07:00
0 7 * * *  cd /srv/landguard && node scripts/litigationCheck.js >> /var/log/landguard-litigation.log 2>&1

# systemd timer
# /etc/systemd/system/landguard-litigation.service
[Unit]
Description=LandGuard litigation check
After=network.target
[Service]
WorkingDirectory=/srv/landguard
ExecStart=/usr/bin/node scripts/litigationCheck.js
# /etc/systemd/system/landguard-litigation.timer
[Timer]
OnCalendar=daily
Persistent=true
[Install]
WantedBy=timers.target
```

### Option B — in-process scheduler (single instance only)

```ini
LITIGATION_MONITORING_ENABLED=true
LITIGATION_CHECK_INTERVAL_MS=86400000
```

The server starts `litigationScheduler.js` (an `unref`'d
`setInterval`; checks never overlap). Do **not** enable this on
every replica in a multi-instance deployment — use Option A there.

### Manual trigger

`POST /api/alerts/run-check` runs the job for the caller's own
subscriptions only — useful for "Check now" in the UI. There is
deliberately no unauthenticated "run for everyone" HTTP endpoint;
operations use the CLI.

## Files

- `backend/services/litigationAlertService.js` — subscriptions, baseline, job
- `backend/services/litigationScheduler.js` — optional in-process timer
- `backend/services/emailNotifier.js` — credentials-gated email delivery
- `scripts/litigationCheck.js` — one-shot CLI for cron/systemd
- Tables: `litigation_subscriptions`, `litigation_seen_refs`, `litigation_alerts`
