/**
 * LandGuard — Litigation Alert Service (optional monitoring)
 *
 * Users subscribe to a hierarchy scope:
 *   District (required) → Taluk → Village → Survey Number
 * A scheduled job re-checks each active subscription against
 * AUTHORIZED/VERIFIED data sources only and generates an alert
 * when a NEW verified legal record appears.
 *
 * HARD INVARIANTS:
 *  - Alerts are generated ONLY for cases that are verified
 *    (verification_status = 'VERIFIED', provenance complete) and
 *    explicitly not demo (is_demo = 0). Demo data NEVER alerts.
 *  - Fabricated data never alerts: a case must carry a non-empty
 *    reference and source before it can alert or enter the baseline.
 *  - When a source is unavailable the subscription is marked
 *    'source_unavailable' — the job NEVER claims "no new case".
 *  - The first successful check establishes a silent baseline of
 *    already-known references; only references appearing AFTER the
 *    baseline generate alerts.
 *  - All reads/writes are scoped by the server-verified user ID
 *    (anonymous cookie); cross-user access is impossible.
 *  - Email delivery is best-effort (see emailNotifier.js); alerts
 *    are always persisted first with their delivery status.
 *
 * No government CAPTCHA or access control is ever bypassed: the
 * default source is LandGuard's own verified local index. Live
 * gateways are used only when authorized institutional credentials
 * are configured (see docs/LITIGATION_MONITORING.md).
 */

const { getDb, getDataSourceStatus } = require('./legalDataService');
const { isValidUserId } = require('../middleware/userIdentity');
const { sendAlertEmail } = require('./emailNotifier');

const SURVEY_NUMBER_REGEX = /^[0-9]+(\/[0-9]+[A-Z0-9]*)?$/i;
const ILLEGAL_CHARS = /[<>;'"\\]/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const FIELD_LIMITS = { district: 100, taluk: 100, village: 150, surveyNumber: 30, contactEmail: 254 };
const LOCAL_INDEX_SOURCE = 'local_verified_index';

function fail(field, error) {
    return { ok: false, field, error };
}

function cleanField(value, field, maxLen, required) {
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
        return required ? fail(field, `${field} is required.`) : null;
    }
    if (typeof value !== 'string') return fail(field, `${field} must be a string.`);
    const trimmed = value.trim();
    if (trimmed.length > maxLen) return fail(field, `${field} exceeds the maximum length.`);
    if (ILLEGAL_CHARS.test(trimmed)) return fail(field, `${field} contains illegal characters.`);
    return trimmed;
}

/**
 * Validate a subscription scope. Hierarchy consistency is enforced:
 * village requires taluk; survey number requires village (and taluk).
 */
function validateSubscription({ district, taluk, village, surveyNumber, contactEmail } = {}) {
    const cleanDistrict = cleanField(district, 'district', FIELD_LIMITS.district, true);
    if (cleanDistrict && cleanDistrict.error) return cleanDistrict;
    const cleanTaluk = cleanField(taluk, 'taluk', FIELD_LIMITS.taluk, false);
    if (cleanTaluk && cleanTaluk.error) return cleanTaluk;
    const cleanVillage = cleanField(village, 'village', FIELD_LIMITS.village, false);
    if (cleanVillage && cleanVillage.error) return cleanVillage;
    const cleanSurvey = cleanField(surveyNumber, 'surveyNumber', FIELD_LIMITS.surveyNumber, false);
    if (cleanSurvey && cleanSurvey.error) return cleanSurvey;

    if (cleanVillage && !cleanTaluk) {
        return fail('taluk', 'Taluk is required when a village is specified.');
    }
    if (cleanSurvey && !cleanVillage) {
        return fail('village', 'Village is required when a survey number is specified.');
    }
    let upperSurvey = null;
    if (cleanSurvey) {
        upperSurvey = cleanSurvey.toUpperCase();
        if (!SURVEY_NUMBER_REGEX.test(upperSurvey)) {
            return fail('surveyNumber', 'Invalid survey number format. Examples: 142, 142/1, 88/2A, 45/1.');
        }
    }

    let cleanEmail = null;
    if (contactEmail !== undefined && contactEmail !== null && String(contactEmail).trim() !== '') {
        const email = String(contactEmail).trim();
        if (email.length > FIELD_LIMITS.contactEmail || !EMAIL_REGEX.test(email)) {
            return fail('contactEmail', 'Invalid email address.');
        }
        cleanEmail = email.toLowerCase();
    }

    return {
        ok: true,
        value: {
            district: cleanDistrict,
            taluk: cleanTaluk || null,
            village: cleanVillage || null,
            surveyNumber: upperSurvey,
            contactEmail: cleanEmail
        }
    };
}

function toSubscription(row) {
    return {
        id: row.id,
        district: row.district,
        taluk: row.taluk || null,
        village: row.village || null,
        surveyNumber: row.survey_number || null,
        contactEmail: row.contact_email || null,
        isActive: Boolean(row.is_active),
        baselineDone: Boolean(row.baseline_done),
        createdAt: row.created_at,
        lastCheckedAt: row.last_checked_at || null,
        lastStatus: row.last_status || null
    };
}

function toAlert(row) {
    return {
        id: row.id,
        subscriptionId: row.subscription_id,
        district: row.district,
        taluk: row.taluk || null,
        village: row.village || null,
        surveyNumber: row.survey_number || null,
        source: row.source,
        caseReference: row.case_reference,
        caseSummary: row.case_summary || null,
        detectedAt: row.detected_at,
        deliveryStatus: row.delivery_status,
        deliveryDetail: row.delivery_detail || null
    };
}

function runWrite(fn) {
    let lastErr = null;
    for (let attempt = 0; attempt < 20; attempt++) {
        try { return fn(); } catch (err) {
            lastErr = err;
            if (!/locked|busy/i.test(String(err.message || ''))) throw err;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        }
    }
    throw lastErr;
}

/**
 * A case may alert (or enter a baseline) ONLY if it is verified,
 * explicitly non-demo, and carries a real reference + source.
 */
function isAlertableCase(c) {
    if (!c || typeof c !== 'object') return false;
    if (c.isDemo === true || c.is_demo === true) return false;
    if (c.verificationStatus !== undefined && c.verificationStatus !== 'VERIFIED') return false;
    if (c.verification_status !== undefined && c.verification_status !== 'VERIFIED') return false;
    const reference = c.reference || c.caseReference || c.case_reference;
    const source = c.source;
    return typeof reference === 'string' && reference.trim() !== '' &&
        typeof source === 'string' && source.trim() !== '';
}

/**
 * Default authorized source: LandGuard's own verified local index.
 * Returns ONLY provenance-complete, non-demo court cases.
 * Never scrapes government portals and never bypasses CAPTCHA.
 */
function fetchVerifiedCasesFromLocalIndex(scope) {
    const status = getDataSourceStatus();
    if (!status.local_database || status.local_database.status !== 'HEALTHY') {
        return { available: false, source: LOCAL_INDEX_SOURCE, reason: 'Local verified index unavailable.' };
    }
    const db = getDb();
    let sql = `
        SELECT cc.cnr_number, cc.case_number, cc.case_summary
        FROM court_cases cc
        JOIN land_parcels p ON p.id = cc.parcel_id
        JOIN villages v ON v.id = p.village_id
        JOIN taluks t ON t.id = v.taluk_id
        JOIN districts d ON d.id = v.district_id
        WHERE cc.is_demo = 0
          AND cc.verification_status = 'VERIFIED'
          AND cc.source_name IS NOT NULL AND cc.source_name != ''
          AND cc.source_reference IS NOT NULL AND cc.source_reference != ''
          AND cc.last_verified_at IS NOT NULL AND cc.last_verified_at != ''
          AND LOWER(d.name) = LOWER(?)
    `;
    const params = [scope.district];
    if (scope.taluk) { sql += ' AND LOWER(t.name) = LOWER(?)'; params.push(scope.taluk); }
    if (scope.village) { sql += ' AND LOWER(v.name) = LOWER(?)'; params.push(scope.village); }
    if (scope.surveyNumber) { sql += ' AND LOWER(p.survey_number) = LOWER(?)'; params.push(scope.surveyNumber); }

    const rows = db.prepare(sql + ' ORDER BY cc.id ASC').all(...params);
    return {
        available: true,
        source: LOCAL_INDEX_SOURCE,
        cases: rows.map(r => ({
            reference: (r.cnr_number && String(r.cnr_number).trim()) || r.case_number,
            summary: r.case_summary || null,
            source: LOCAL_INDEX_SOURCE,
            isDemo: false,
            verificationStatus: 'VERIFIED'
        }))
    };
}

function findActiveDuplicate(userId, scope) {
    const db = getDb();
    const row = db.prepare(`
        SELECT id FROM litigation_subscriptions
        WHERE user_id = ? AND is_active = 1
          AND LOWER(district) = LOWER(?)
          AND (taluk IS ? OR LOWER(taluk) = LOWER(?))
          AND (village IS ? OR LOWER(village) = LOWER(?))
          AND (survey_number IS ? OR LOWER(survey_number) = LOWER(?))
        LIMIT 1
    `).get(
        userId, scope.district,
        scope.taluk, scope.taluk || '',
        scope.village, scope.village || '',
        scope.surveyNumber, scope.surveyNumber || ''
    );
    return row || null;
}

/**
 * Create a subscription and silently baseline the verified cases
 * that already exist for its scope (no alerts for pre-existing cases).
 * options.fetchVerifiedCases may be injected (tests / future gateways).
 */
async function createSubscription(userId, input, options = {}) {
    if (!isValidUserId(userId)) throw new Error('Invalid user identity.');
    const validation = validateSubscription(input || {});
    if (!validation.ok) return validation;
    const scope = validation.value;

    const dup = findActiveDuplicate(userId, scope);
    if (dup) return { ok: false, conflict: true, field: 'subscription', error: 'An identical active subscription already exists.', existingId: dup.id };

    const db = getDb();
    const createdAt = new Date().toISOString();
    const info = runWrite(() => db.prepare(`
        INSERT INTO litigation_subscriptions (user_id, contact_email, district, taluk, village, survey_number, is_active, baseline_done, created_at, last_status)
        VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, NULL)
    `).run(userId, scope.contactEmail, scope.district, scope.taluk, scope.village, scope.surveyNumber, createdAt));
    const subscriptionId = Number(info.lastInsertRowid);

    // Baseline snapshot (silent). If the source is unavailable now,
    // baseline stays pending and the first successful check baselines
    // instead of alerting — no false "new case" burst either way.
    const fetcher = options.fetchVerifiedCases || fetchVerifiedCasesFromLocalIndex;
    try {
        const fetched = await fetcher(scope);
        if (fetched && fetched.available && Array.isArray(fetched.cases)) {
            const valid = fetched.cases.filter(isAlertableCase);
            runWrite(() => {
                const stmt = db.prepare('INSERT OR IGNORE INTO litigation_seen_refs (subscription_id, case_reference, source, first_seen_at) VALUES (?, ?, ?, ?)');
                for (const c of valid) {
                    stmt.run(subscriptionId, String(c.reference || c.caseReference || c.case_reference).trim(), String(c.source).trim(), createdAt);
                }
                db.prepare("UPDATE litigation_subscriptions SET baseline_done = 1, last_status = 'verified', last_checked_at = ? WHERE id = ?")
                    .run(createdAt, subscriptionId);
            });
        } else {
            runWrite(() => db.prepare("UPDATE litigation_subscriptions SET last_status = 'source_unavailable', last_checked_at = ? WHERE id = ?")
                .run(createdAt, subscriptionId));
        }
    } catch (_) {
        runWrite(() => db.prepare("UPDATE litigation_subscriptions SET last_status = 'source_unavailable', last_checked_at = ? WHERE id = ?")
            .run(createdAt, subscriptionId));
    }

    return { ok: true, value: { id: subscriptionId, ...scope, isActive: true, createdAt } };
}

function listSubscriptions(userId, { activeOnly = false } = {}) {
    if (!isValidUserId(userId)) return [];
    const db = getDb();
    const sql = activeOnly
        ? 'SELECT * FROM litigation_subscriptions WHERE user_id = ? AND is_active = 1 ORDER BY created_at DESC, id DESC'
        : 'SELECT * FROM litigation_subscriptions WHERE user_id = ? ORDER BY created_at DESC, id DESC';
    return db.prepare(sql).all(userId).map(toSubscription);
}

/** Soft-unsubscribe (is_active = 0). False if absent or not owned. */
function deactivateSubscription(userId, id) {
    if (!isValidUserId(userId)) return false;
    if (!Number.isInteger(id) || id < 1) return false;
    const db = getDb();
    const info = runWrite(() => db.prepare('UPDATE litigation_subscriptions SET is_active = 0 WHERE id = ? AND user_id = ? AND is_active = 1').run(id, userId));
    return Number(info.changes) > 0;
}

function listAlerts(userId, limit = 20) {
    if (!isValidUserId(userId)) return [];
    const db = getDb();
    return db.prepare(`
        SELECT * FROM litigation_alerts WHERE user_id = ?
        ORDER BY detected_at DESC, id DESC LIMIT ?
    `).all(userId, limit).map(toAlert);
}

/**
 * Run one verification pass over subscriptions (all active ones, or
 * only one user's when userId is given). Returns a summary; never
 * throws for a single bad subscription/source.
 */
async function runLitigationCheck(options = {}) {
    const fetcher = options.fetchVerifiedCases || fetchVerifiedCasesFromLocalIndex;
    const notify = options.notify || sendAlertEmail;
    const nowIso = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
    const db = getDb();

    const subs = options.userId
        ? db.prepare('SELECT * FROM litigation_subscriptions WHERE user_id = ? AND is_active = 1 ORDER BY id ASC').all(options.userId)
        : db.prepare('SELECT * FROM litigation_subscriptions WHERE is_active = 1 ORDER BY id ASC').all();

    const summary = { checked: 0, alertsCreated: 0, unavailable: 0, baselined: 0, skippedInvalid: 0, errors: 0 };

    for (const row of subs) {
        const sub = toSubscription(row);
        const scope = { district: sub.district, taluk: sub.taluk, village: sub.village, surveyNumber: sub.surveyNumber };
        summary.checked++;
        try {
            const fetched = await fetcher(scope);
            if (!fetched || !fetched.available || !Array.isArray(fetched.cases)) {
                // Source unavailable: record that fact only. NEVER
                // claim "no new case exists" from an unavailable source.
                runWrite(() => db.prepare("UPDATE litigation_subscriptions SET last_status = 'source_unavailable', last_checked_at = ? WHERE id = ?")
                    .run(nowIso, sub.id));
                summary.unavailable++;
                continue;
            }

            const validCases = [];
            for (const c of fetched.cases) {
                if (isAlertableCase(c)) validCases.push(c);
                else summary.skippedInvalid++;
            }

            if (!sub.baselineDone) {
                runWrite(() => {
                    const stmt = db.prepare('INSERT OR IGNORE INTO litigation_seen_refs (subscription_id, case_reference, source, first_seen_at) VALUES (?, ?, ?, ?)');
                    for (const c of validCases) {
                        stmt.run(sub.id, String(c.reference || c.caseReference || c.case_reference).trim(), String(c.source).trim(), nowIso);
                    }
                    db.prepare("UPDATE litigation_subscriptions SET baseline_done = 1, last_status = 'verified', last_checked_at = ? WHERE id = ?")
                        .run(nowIso, sub.id);
                });
                summary.baselined++;
                continue;
            }

            for (const c of validCases) {
                const reference = String(c.reference || c.caseReference || c.case_reference).trim();
                const source = String(c.source).trim();
                const seen = db.prepare('SELECT 1 AS x FROM litigation_seen_refs WHERE subscription_id = ? AND case_reference = ? AND source = ?')
                    .get(sub.id, reference, source);
                if (seen) continue;

                let alertId = null;
                runWrite(() => {
                    db.prepare('INSERT OR IGNORE INTO litigation_seen_refs (subscription_id, case_reference, source, first_seen_at) VALUES (?, ?, ?, ?)')
                        .run(sub.id, reference, source, nowIso);
                    const info = db.prepare(`
                        INSERT OR IGNORE INTO litigation_alerts
                            (subscription_id, user_id, district, taluk, village, survey_number, source, case_reference, case_summary, detected_at, delivery_status)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
                    `).run(sub.id, row.user_id, sub.district, sub.taluk, sub.village, sub.surveyNumber,
                        source, reference, c.summary || c.caseSummary || null, nowIso);
                    alertId = Number(info.lastInsertRowid) || null;
                });

                if (alertId) {
                    summary.alertsCreated++;
                    const delivery = await notify(
                        { id: alertId, caseReference: reference, source, detectedAt: nowIso, caseSummary: c.summary || c.caseSummary || null },
                        sub
                    ).catch(err => ({ delivered: false, status: 'failed', detail: String((err && err.message) || err).slice(0, 300) }));
                    runWrite(() => db.prepare('UPDATE litigation_alerts SET delivery_status = ?, delivery_detail = ? WHERE id = ?')
                        .run(delivery.status, delivery.detail || null, alertId));
                }
            }

            runWrite(() => db.prepare("UPDATE litigation_subscriptions SET last_status = 'verified', last_checked_at = ? WHERE id = ?")
                .run(nowIso, sub.id));
        } catch (err) {
            summary.errors++;
            try {
                runWrite(() => db.prepare("UPDATE litigation_subscriptions SET last_status = 'source_unavailable', last_checked_at = ? WHERE id = ?")
                    .run(nowIso, sub.id));
            } catch (_) { /* best effort */ }
        }
    }

    return summary;
}

module.exports = {
    LOCAL_INDEX_SOURCE,
    validateSubscription,
    isAlertableCase,
    fetchVerifiedCasesFromLocalIndex,
    createSubscription,
    listSubscriptions,
    deactivateSubscription,
    listAlerts,
    runLitigationCheck
};
