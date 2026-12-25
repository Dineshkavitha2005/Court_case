/**
 * LandGuard — Search History Security Test Suite
 * Verifies:
 *  1. Completed searches are recorded with district/taluk/village/
 *     survey number, server timestamp, result status, risk score.
 *  2. Status/risk/timestamp/user can NEVER be fabricated by the client.
 *  3. One user cannot list, delete, or clear another user's history.
 *  4. Backend validation (limit, id, fields) rejects bad input.
 *  5. No sensitive legal fields are stored.
 *  6. Per-user retention cap (50) is enforced.
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const server = require('../../backend/server');
const { recordSearch, listHistory, clearHistory, validateHistoryEntry } = require('../../backend/services/searchHistoryService');

const PORT = 8798;
let testServer = null;

const USER_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const USER_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const USER_C = 'cccccccc-3333-4333-8333-333333333333';

function request(pathname, { method = 'GET', body = null, cookie = null } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : null;
        const options = {
            hostname: '127.0.0.1', port: PORT, path: pathname, method,
            headers: {}
        };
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

function cookieFor(userId) {
    return `lg_uid=${userId}`;
}

const BENCHMARK = {
    district: 'Coimbatore',
    taluk: 'Coimbatore South',
    village: 'Alanthurai (TP)',
    surveyNumber: '142/1'
};

test('Search History Suite Setup', async () => {
    await new Promise((resolve) => {
        testServer = server.listen(PORT, '127.0.0.1', resolve);
    });
    clearHistory(USER_A);
    clearHistory(USER_B);
    clearHistory(USER_C);
});

test.after(async () => {
    clearHistory(USER_A);
    clearHistory(USER_B);
    clearHistory(USER_C);
    if (testServer) await new Promise((resolve) => testServer.close(resolve));
});

test('history: a completed search is recorded with server status and risk score', async () => {
    const searchRes = await request('/api/land/search', { method: 'POST', body: BENCHMARK, cookie: cookieFor(USER_A) });
    assert.strictEqual(searchRes.statusCode, 200);
    assert.strictEqual(searchRes.body.status, 'demo_record');
    assert.ok(Number.isInteger(searchRes.body.history_id) && searchRes.body.history_id > 0, 'history_id issued');
    assert.ok(Number.isInteger(searchRes.body.risk.score), 'risk score present in search result');

    const listRes = await request('/api/history', { cookie: cookieFor(USER_A) });
    assert.strictEqual(listRes.statusCode, 200);
    assert.strictEqual(listRes.body.status, 'success');
    assert.strictEqual(listRes.body.results.length, 1);

    const e = listRes.body.results[0];
    assert.strictEqual(e.district, 'Coimbatore');
    assert.strictEqual(e.taluk, 'Coimbatore South');
    assert.strictEqual(e.village, 'Alanthurai (TP)');
    assert.strictEqual(e.surveyNumber, '142/1');
    assert.strictEqual(e.resultStatus, 'demo_record');
    assert.strictEqual(e.riskScore, searchRes.body.risk.score);
    assert.ok(typeof e.createdAt === 'string' && !Number.isNaN(Date.parse(e.createdAt)), 'server timestamp present');
});

test('history: no_record search stores null risk score (nothing invented)', async () => {
    const res = await request('/api/land/search', {
        method: 'POST',
        cookie: cookieFor(USER_A),
        body: { district: 'Coimbatore', taluk: 'Coimbatore South', village: 'Alanthurai (TP)', surveyNumber: '9999/999' }
    });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.status, 'no_record');

    const listRes = await request('/api/history', { cookie: cookieFor(USER_A) });
    const entry = listRes.body.results.find(r => r.surveyNumber === '9999/999');
    assert.ok(entry, 'no_record search recorded');
    assert.strictEqual(entry.resultStatus, 'no_record');
    assert.strictEqual(entry.riskScore, null);
});

test('history: client cannot fabricate status, risk, timestamp, or owner', async () => {
    const before = await request('/api/history', { cookie: cookieFor(USER_A) });
    const countBefore = before.body.results.length;

    const res = await request('/api/land/search', {
        method: 'POST',
        cookie: cookieFor(USER_A),
        body: {
            ...BENCHMARK,
            resultStatus: 'verified_record',
            riskScore: 0,
            createdAt: '1999-01-01T00:00:00.000Z',
            userId: USER_B,
            user_id: USER_B
        }
    });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.status, 'demo_record');

    const listRes = await request('/api/history', { cookie: cookieFor(USER_A) });
    assert.strictEqual(listRes.body.results.length, countBefore + 1);
    const newest = listRes.body.results[0];
    assert.strictEqual(newest.resultStatus, 'demo_record', 'status must come from server result, not client');
    assert.strictEqual(newest.riskScore, res.body.risk.score, 'risk must come from server result, not client');
    assert.ok(new Date(newest.createdAt).getFullYear() >= 2026, 'timestamp must be server-generated');

    // The forged owner must not receive anything.
    const bList = await request('/api/history', { cookie: cookieFor(USER_B) });
    assert.strictEqual(bList.body.results.length, 0);
});

test('history: users cannot see another user\'s history', async () => {
    const bList = await request('/api/history', { cookie: cookieFor(USER_B) });
    assert.strictEqual(bList.statusCode, 200);
    assert.strictEqual(bList.body.results.length, 0);

    // Even if user B supplies user A's id as a query/body parameter.
    const forged = await request(`/api/history?user_id=${USER_A}`, { cookie: cookieFor(USER_B) });
    assert.strictEqual(forged.body.results.length, 0);
});

test('history: users cannot delete another user\'s entry', async () => {
    const aList = await request('/api/history', { cookie: cookieFor(USER_A) });
    const victimId = aList.body.results[0].id;

    const del = await request(`/api/history/${victimId}`, { method: 'DELETE', cookie: cookieFor(USER_B) });
    assert.strictEqual(del.statusCode, 404, 'cross-user delete must look like not-found');

    const aAfter = await request('/api/history', { cookie: cookieFor(USER_A) });
    assert.ok(aAfter.body.results.some(r => r.id === victimId), 'entry must survive cross-user delete attempt');
});

test('history: owner can delete their own entry', async () => {
    const aList = await request('/api/history', { cookie: cookieFor(USER_A) });
    const id = aList.body.results[0].id;
    const del = await request(`/api/history/${id}`, { method: 'DELETE', cookie: cookieFor(USER_A) });
    assert.strictEqual(del.statusCode, 200);
    assert.strictEqual(del.body.deleted, true);

    const aAfter = await request('/api/history', { cookie: cookieFor(USER_A) });
    assert.ok(!aAfter.body.results.some(r => r.id === id));
});

test('history: clear-all only clears the caller\'s history', async () => {
    // Give B one entry of their own via a real search.
    const bSearch = await request('/api/land/search', { method: 'POST', body: BENCHMARK, cookie: cookieFor(USER_B) });
    assert.strictEqual(bSearch.statusCode, 200);
    const bBefore = await request('/api/history', { cookie: cookieFor(USER_B) });
    assert.ok(bBefore.body.results.length >= 1);

    const aCountBefore = (await request('/api/history', { cookie: cookieFor(USER_A) })).body.results.length;
    assert.ok(aCountBefore >= 1);

    const clear = await request('/api/history', { method: 'DELETE', cookie: cookieFor(USER_A) });
    assert.strictEqual(clear.statusCode, 200);
    assert.strictEqual(clear.body.count, aCountBefore);

    const aAfter = await request('/api/history', { cookie: cookieFor(USER_A) });
    assert.strictEqual(aAfter.body.results.length, 0);

    const bAfter = await request('/api/history', { cookie: cookieFor(USER_B) });
    assert.ok(bAfter.body.results.length >= 1, 'B history must be unaffected by A clear-all');
});

test('history validation: invalid limit values are rejected', async () => {
    for (const bad of ['0', '-1', '101', 'abc', '1.5']) {
        const res = await request(`/api/history?limit=${bad}`, { cookie: cookieFor(USER_A) });
        assert.strictEqual(res.statusCode, 400, `limit=${bad} must be rejected`);
        assert.strictEqual(res.body.field, 'limit');
    }
    const ok = await request('/api/history?limit=5', { cookie: cookieFor(USER_A) });
    assert.strictEqual(ok.statusCode, 200);
});

test('history validation: invalid delete ids are rejected', async () => {
    for (const badId of ['abc', '0', '-1', '1.5', '..%2Fetc']) {
        const res = await request(`/api/history/${badId}`, { method: 'DELETE', cookie: cookieFor(USER_A) });
        assert.ok(res.statusCode === 400 || res.statusCode === 404, `id=${badId} must be rejected (got ${res.statusCode})`);
    }
    const missing = await request('/api/history/999999999', { method: 'DELETE', cookie: cookieFor(USER_A) });
    assert.strictEqual(missing.statusCode, 404);
});

test('history validation: wrong methods are rejected', async () => {
    const post = await request('/api/history', { method: 'POST', body: {}, cookie: cookieFor(USER_A) });
    assert.strictEqual(post.statusCode, 405);
    const put = await request('/api/history/1', { method: 'PUT', body: {}, cookie: cookieFor(USER_A) });
    assert.strictEqual(put.statusCode, 405);
});

test('history security: malformed cookie is replaced with a fresh identity', async () => {
    const res = await request('/api/history', { cookie: 'lg_uid=../../etc/passwd' });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.results.length, 0, 'forged cookie gains no history');
    const setCookie = res.headers['set-cookie'];
    assert.ok(setCookie, 'server must issue a fresh identity cookie');
    const cookieStr = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
    assert.ok(cookieStr.includes('lg_uid='), 'fresh lg_uid issued');
    assert.ok(/HttpOnly/i.test(cookieStr), 'cookie must be HttpOnly');
    assert.ok(/SameSite=Lax/i.test(cookieStr), 'cookie must be SameSite=Lax');
});

test('history security: responses contain no sensitive legal fields', async () => {
    await request('/api/land/search', { method: 'POST', body: BENCHMARK, cookie: cookieFor(USER_A) });
    const listRes = await request('/api/history', { cookie: cookieFor(USER_A) });
    assert.ok(listRes.body.results.length >= 1);
    const allowed = new Set(['id', 'district', 'taluk', 'village', 'surveyNumber', 'resultStatus', 'riskScore', 'createdAt']);
    for (const entry of listRes.body.results) {
        for (const key of Object.keys(entry)) {
            assert.ok(allowed.has(key), `unexpected field stored/exposed: ${key}`);
        }
    }
});

test('history validation (service): fabricated entries are rejected', () => {
    const base = { district: 'Coimbatore', taluk: 'Coimbatore South', village: 'Alanthurai (TP)', surveyNumber: '142/1', resultStatus: 'demo_record', riskScore: 70 };
    assert.strictEqual(validateHistoryEntry(base).ok, true);
    assert.strictEqual(validateHistoryEntry({ ...base, resultStatus: 'verified_by_client' }).ok, false);
    assert.strictEqual(validateHistoryEntry({ ...base, riskScore: 101 }).ok, false);
    assert.strictEqual(validateHistoryEntry({ ...base, riskScore: -1 }).ok, false);
    assert.strictEqual(validateHistoryEntry({ ...base, riskScore: 1.5 }).ok, false);
    assert.strictEqual(validateHistoryEntry({ ...base, village: '<script>alert(1)</script>' }).ok, false);
    assert.strictEqual(validateHistoryEntry({ ...base, surveyNumber: 'not-a-survey' }).ok, false);
    assert.strictEqual(validateHistoryEntry({ ...base, district: '' }).ok, false);
    assert.strictEqual(validateHistoryEntry({ ...base, riskScore: null }).ok, true, 'null risk (unavailable) is valid');
});

test('history retention: at most 50 entries are kept per user', async () => {
    clearHistory(USER_C);
    for (let i = 0; i < 55; i++) {
        recordSearch(USER_C, {
            district: 'Coimbatore',
            taluk: 'Coimbatore South',
            village: 'Alanthurai (TP)',
            surveyNumber: '142/1',
            resultStatus: 'demo_record',
            riskScore: 70
        });
    }
    const kept = listHistory(USER_C, 100);
    assert.strictEqual(kept.length, 50);
    // Newest first.
    assert.ok(kept[0].id > kept[kept.length - 1].id);
    clearHistory(USER_C);
    assert.strictEqual(listHistory(USER_C, 100).length, 0);
});
