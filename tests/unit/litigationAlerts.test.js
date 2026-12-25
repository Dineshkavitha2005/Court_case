/**
 * LandGuard — Litigation Alert Test Suite
 * Verifies:
 *  1. Subscriptions validate hierarchy/survey/email; duplicates conflict.
 *  2. Baseline: pre-existing verified cases do NOT alert.
 *  3. A NEW verified case alerts exactly once (dedup on re-run).
 *  4. Demo cases NEVER alert (injected fetcher + real DB demo parcel).
 *  5. Fabricated cases (missing reference/source) never alert.
 *  6. Unavailable source => 'source_unavailable', never "no new case".
 *  7. Unconfigured email => alert recorded as skipped_no_credentials.
 *  8. Inactive subscriptions are not checked.
 *  9. Cross-user isolation over HTTP (list/delete/run-check/alerts).
 * 10. Scheduler ticks and stops cleanly.
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const server = require('../../backend/server');
const {
    validateSubscription,
    isAlertableCase,
    createSubscription,
    listSubscriptions,
    deactivateSubscription,
    listAlerts,
    runLitigationCheck
} = require('../../backend/services/litigationAlertService');
const { createLitigationScheduler } = require('../../backend/services/litigationScheduler');
const { getDb } = require('../../backend/services/legalDataService');

const PORT = 8799;
let testServer = null;
const savedSmtpEnv = {};

const USER_A = 'dddddddd-4444-4444-8444-444444444444';
const USER_B = 'eeeeeeee-5555-4555-8555-555555555555';
const USER_D = 'ffffffff-6666-4666-8666-666666666666';
const SCOPE = { district: 'Coimbatore', taluk: 'Coimbatore South', village: 'Alanthurai (TP)', surveyNumber: '142/1' };

function fetcherReturning(cases, source = 'test_verified_gateway') {
    return async () => ({ available: true, source, cases });
}
function verifiedCase(reference) {
    return { reference, summary: 'Verified test record', source: 'test_verified_gateway', isDemo: false, verificationStatus: 'VERIFIED' };
}
function request(pathname, { method = 'GET', body = null, cookie = null } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : null;
        const options = { hostname: '127.0.0.1', port: PORT, path: pathname, method, headers: {} };
        if (payload) {
            options.headers['Content-Type'] = 'application/json';
            options.headers['Content-Length'] = Buffer.byteLength(payload);
        }
        if (cookie) options.headers['Cookie'] = cookie;
        const req = http.request(options, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                let parsed;
                try { parsed = JSON.parse(data); } catch (_) { parsed = data; }
                resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}
const cookieFor = u => `lg_uid=${u}`;

function cleanupUser(userId) {
    for (const s of listSubscriptions(userId, { activeOnly: false })) deactivateSubscription(userId, s.id);
}

function wipeUserRows(userId) {
    // Full isolation between runs: persisted alerts/seen refs from a
    // previous run must not leak into baseline assertions.
    cleanupUser(userId);
    const db = getDb();
    db.prepare('DELETE FROM litigation_seen_refs WHERE subscription_id IN (SELECT id FROM litigation_subscriptions WHERE user_id = ?)').run(userId);
    db.prepare('DELETE FROM litigation_alerts WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM litigation_subscriptions WHERE user_id = ?').run(userId);
}

test('Litigation Alert Suite Setup', async () => {
    for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'SMTP_SECURE']) {
        savedSmtpEnv[k] = process.env[k];
        delete process.env[k];
    }
    await new Promise((resolve) => { testServer = server.listen(PORT, '127.0.0.1', resolve); });
    wipeUserRows(USER_A); wipeUserRows(USER_B); wipeUserRows(USER_D);
});

test.after(async () => {
    wipeUserRows(USER_A); wipeUserRows(USER_B); wipeUserRows(USER_D);
    for (const [k, v] of Object.entries(savedSmtpEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (testServer) await new Promise((resolve) => testServer.close(resolve));
});

test('alerts: isAlertableCase rejects demo and fabricated cases', () => {
    assert.strictEqual(isAlertableCase(verifiedCase('OS 1/2026')), true);
    assert.strictEqual(isAlertableCase({ ...verifiedCase('OS 1/2026'), isDemo: true }), false);
    assert.strictEqual(isAlertableCase({ ...verifiedCase('OS 1/2026'), verificationStatus: 'DEMO' }), false);
    assert.strictEqual(isAlertableCase({ ...verifiedCase('OS 1/2026'), verificationStatus: 'UNVERIFIED' }), false);
    assert.strictEqual(isAlertableCase({ source: 'x', isDemo: false, verificationStatus: 'VERIFIED' }), false, 'missing reference');
    assert.strictEqual(isAlertableCase({ reference: 'OS 1/2026', isDemo: false, verificationStatus: 'VERIFIED' }), false, 'missing source');
    assert.strictEqual(isAlertableCase(null), false);
});

test('alerts: subscription validation enforces hierarchy, survey, email', () => {
    assert.strictEqual(validateSubscription({ district: 'Coimbatore' }).ok, true, 'district-only scope valid');
    assert.strictEqual(validateSubscription({ ...SCOPE }).ok, true);
    assert.strictEqual(validateSubscription({}).ok, false, 'district required');
    assert.strictEqual(validateSubscription({ district: 'Coimbatore', village: 'Alanthurai (TP)' }).ok, false, 'village requires taluk');
    assert.strictEqual(validateSubscription({ district: 'Coimbatore', taluk: 'Coimbatore South', surveyNumber: '142/1' }).ok, false, 'survey requires village');
    assert.strictEqual(validateSubscription({ ...SCOPE, surveyNumber: 'bad-survey' }).ok, false);
    assert.strictEqual(validateSubscription({ ...SCOPE, district: '<script>' }).ok, false);
    assert.strictEqual(validateSubscription({ ...SCOPE, contactEmail: 'not-an-email' }).ok, false);
    assert.strictEqual(validateSubscription({ ...SCOPE, contactEmail: 'Owner@Example.com' }).value.contactEmail, 'owner@example.com');
});

test('alerts: baseline suppresses pre-existing cases; new verified case alerts once', async () => {
    const created = await createSubscription(USER_A, { ...SCOPE, contactEmail: 'owner@example.com' }, {
        fetchVerifiedCases: fetcherReturning([verifiedCase('OS 100/2025')])
    });
    assert.strictEqual(created.ok, true, JSON.stringify(created));

    // Re-check with the same pre-existing case: baseline, no alert.
    let summary = await runLitigationCheck({ userId: USER_A, fetchVerifiedCases: fetcherReturning([verifiedCase('OS 100/2025')]) });
    assert.strictEqual(summary.alertsCreated, 0);
    assert.strictEqual(listAlerts(USER_A).length, 0);

    // A new verified case appears: exactly one alert.
    summary = await runLitigationCheck({
        userId: USER_A,
        fetchVerifiedCases: fetcherReturning([verifiedCase('OS 100/2025'), verifiedCase('OS 200/2026')])
    });
    assert.strictEqual(summary.alertsCreated, 1);
    const alerts = listAlerts(USER_A);
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].caseReference, 'OS 200/2026');
    assert.strictEqual(alerts[0].deliveryStatus, 'skipped_no_credentials', 'no SMTP credentials in test env');

    // Re-run: dedup — no second alert for the same reference.
    summary = await runLitigationCheck({ userId: USER_A, fetchVerifiedCases: fetcherReturning([verifiedCase('OS 200/2026')]) });
    assert.strictEqual(summary.alertsCreated, 0);
    assert.strictEqual(listAlerts(USER_A).length, 1);
});

test('alerts: demo and fabricated cases never alert', async () => {
    const demoCase = { reference: 'OS DEMO/2026', source: 'test_verified_gateway', isDemo: true, verificationStatus: 'DEMO' };
    const fabricated = { summary: 'no reference here', source: 'test_verified_gateway', isDemo: false, verificationStatus: 'VERIFIED' };
    const summary = await runLitigationCheck({
        userId: USER_A,
        fetchVerifiedCases: fetcherReturning([demoCase, fabricated])
    });
    assert.strictEqual(summary.alertsCreated, 0);
    assert.ok(summary.skippedInvalid >= 2, 'demo/fabricated cases counted as skipped-invalid');
    assert.strictEqual(listAlerts(USER_A).length, 1, 'still only the one legitimate alert');
});

test('alerts: unavailable source never claims "no new case"', async () => {
    const summary = await runLitigationCheck({
        userId: USER_A,
        fetchVerifiedCases: async () => ({ available: false, source: 'test_verified_gateway', cases: [] })
    });
    assert.ok(summary.unavailable >= 1);
    assert.strictEqual(summary.alertsCreated, 0);
    const sub = listSubscriptions(USER_A).find(s => s.surveyNumber === '142/1');
    assert.strictEqual(sub.lastStatus, 'source_unavailable');
});

test('alerts: inactive subscriptions are not checked', async () => {
    const created = await createSubscription(USER_B, { district: 'Chennai', taluk: 'Velachery', village: 'Velachery', surveyNumber: '45/1' }, {
        fetchVerifiedCases: fetcherReturning([])
    });
    assert.strictEqual(created.ok, true);
    assert.strictEqual(deactivateSubscription(USER_B, created.value.id), true);
    const summary = await runLitigationCheck({ userId: USER_B, fetchVerifiedCases: fetcherReturning([verifiedCase('OS 300/2026')]) });
    assert.strictEqual(summary.checked, 0);
    assert.strictEqual(listAlerts(USER_B).length, 0);
});

test('alerts: default local source never alerts on the demo benchmark parcel', async () => {
    const created = await createSubscription(USER_D, { ...SCOPE });
    assert.strictEqual(created.ok, true, JSON.stringify(created));
    // The benchmark parcel's case is DEMO in the real DB.
    const summary = await runLitigationCheck({ userId: USER_D });
    assert.strictEqual(summary.alertsCreated, 0);
    assert.strictEqual(listAlerts(USER_D).length, 0);
});

test('alerts API: create, duplicate conflict, validation errors', async () => {
    cleanupUser(USER_A);
    const bad = await request('/api/alerts/subscriptions', { method: 'POST', cookie: cookieFor(USER_A), body: { district: 'Coimbatore', surveyNumber: '142/1' } });
    assert.strictEqual(bad.statusCode, 400, 'survey without village rejected');

    const badEmail = await request('/api/alerts/subscriptions', { method: 'POST', cookie: cookieFor(USER_A), body: { district: 'Coimbatore', contactEmail: 'nope' } });
    assert.strictEqual(badEmail.statusCode, 400);

    const ok = await request('/api/alerts/subscriptions', { method: 'POST', cookie: cookieFor(USER_A), body: { ...SCOPE, email: 'a@example.com' } });
    assert.strictEqual(ok.statusCode, 201, JSON.stringify(ok.body));
    assert.strictEqual(ok.body.subscription.contactEmail, 'a@example.com');

    const dup = await request('/api/alerts/subscriptions', { method: 'POST', cookie: cookieFor(USER_A), body: { ...SCOPE } });
    assert.strictEqual(dup.statusCode, 409);
});

test('alerts API: cross-user isolation for list, unsubscribe, run-check, alerts', async () => {
    const bList = await request('/api/alerts/subscriptions', { cookie: cookieFor(USER_B) });
    assert.strictEqual(bList.body.results.length, 0);

    const aSubs = await request('/api/alerts/subscriptions', { cookie: cookieFor(USER_A) });
    const victimId = aSubs.body.results[0].id;
    const bDel = await request(`/api/alerts/subscriptions/${victimId}`, { method: 'DELETE', cookie: cookieFor(USER_B) });
    assert.strictEqual(bDel.statusCode, 404);

    const aAfter = await request('/api/alerts/subscriptions', { cookie: cookieFor(USER_A) });
    assert.ok(aAfter.body.results.some(s => s.id === victimId && s.isActive), 'A subscription survives B delete attempt');

    const bCheck = await request('/api/alerts/run-check', { method: 'POST', body: {}, cookie: cookieFor(USER_B) });
    assert.strictEqual(bCheck.statusCode, 200);
    assert.strictEqual(bCheck.body.summary.checked, 0, 'B run-check touches only B subscriptions');

    const bAlerts = await request('/api/alerts', { cookie: cookieFor(USER_B) });
    assert.strictEqual(bAlerts.body.results.length, 0);

    const badId = await request('/api/alerts/subscriptions/abc', { method: 'DELETE', cookie: cookieFor(USER_A) });
    assert.strictEqual(badId.statusCode, 400);

    const wrongMethod = await request('/api/alerts/subscriptions', { method: 'PUT', body: {}, cookie: cookieFor(USER_A) });
    assert.strictEqual(wrongMethod.statusCode, 405);
});

test('alerts API: unsubscribe then run-check skips it', async () => {
    const aSubs = await request('/api/alerts/subscriptions', { cookie: cookieFor(USER_A) });
    const id = aSubs.body.results[0].id;
    const unsub = await request(`/api/alerts/subscriptions/${id}`, { method: 'DELETE', cookie: cookieFor(USER_A) });
    assert.strictEqual(unsub.statusCode, 200);
    assert.strictEqual(unsub.body.unsubscribed, true);

    const active = await request('/api/alerts/subscriptions', { cookie: cookieFor(USER_A) });
    assert.strictEqual(active.body.results.length, 0);
    const all = await request('/api/alerts/subscriptions?includeInactive=1', { cookie: cookieFor(USER_A) });
    assert.ok(all.body.results.some(s => s.id === id && s.isActive === false));

    const check = await request('/api/alerts/run-check', { method: 'POST', body: {}, cookie: cookieFor(USER_A) });
    assert.strictEqual(check.body.summary.checked, 0);
});

test('scheduler: ticks repeatedly and stops cleanly', async () => {
    let ticks = 0;
    const scheduler = createLitigationScheduler({ intervalMs: 40, runOnce: async () => { ticks++; return { checked: 0 }; } });
    scheduler.start();
    assert.strictEqual(scheduler.isRunning(), true);
    await new Promise(r => setTimeout(r, 200));
    scheduler.stop();
    assert.strictEqual(scheduler.isRunning(), false);
    assert.ok(ticks >= 2, `expected >=2 ticks, got ${ticks}`);
});
