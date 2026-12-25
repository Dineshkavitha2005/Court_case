/**
 * LandGuard — Search History Service
 *
 * Stores each user's previous land searches so they can be
 * reviewed, re-run ("View Report"), deleted individually, or
 * cleared entirely.
 *
 * HARD INVARIANTS:
 *  - An entry is created ONLY from a server-executed search:
 *    result_status and risk_score come from the computed result,
 *    never from client-supplied values.
 *  - Only the four search parameters are stored (district, taluk,
 *    village, survey number). No owner names, case details, or
 *    other sensitive legal information is ever written here.
 *  - Every read/delete is scoped by the server-verified user ID
 *    (anonymous cookie). One user can never see or delete
 *    another user's entries; cross-user deletes return "not found".
 *  - Timestamps are generated server-side at insert time.
 *  - At most MAX_PER_USER entries are retained per user.
 */

const { getDb } = require('./legalDataService');
const { isValidUserId } = require('../middleware/userIdentity');

const MAX_PER_USER = 50;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// Same patterns/limits as /api/land/search validation in server.js.
const SURVEY_NUMBER_REGEX = /^[0-9]+(\/[0-9]+[A-Z0-9]*)?$/i;
const ILLEGAL_CHARS = /[<>;'"\\]/;
const ALLOWED_RESULT_STATUSES = new Set([
    'demo_record',
    'verified_record',
    'no_record',
    'source_unavailable'
]);
const FIELD_LIMITS = { district: 100, taluk: 100, village: 150, surveyNumber: 30 };

function fail(field, error) {
    return { ok: false, field, error };
}

function cleanField(value, field, maxLen) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        return fail(field, `${field} is required.`);
    }
    const trimmed = value.trim();
    if (trimmed.length > maxLen) {
        return fail(field, `${field} exceeds the maximum length.`);
    }
    if (ILLEGAL_CHARS.test(trimmed)) {
        return fail(field, `${field} contains illegal characters.`);
    }
    return trimmed;
}

/**
 * Validate a candidate history entry. Callers pass the already
 * server-validated search inputs plus the server-computed result;
 * anything else (client timestamps, statuses, scores, user ids)
 * is ignored by construction.
 */
function validateHistoryEntry({ district, taluk, village, surveyNumber, resultStatus, riskScore }) {
    const cleanDistrict = cleanField(district, 'district', FIELD_LIMITS.district);
    if (typeof cleanDistrict !== 'string') return cleanDistrict;
    const cleanTaluk = cleanField(taluk, 'taluk', FIELD_LIMITS.taluk);
    if (typeof cleanTaluk !== 'string') return cleanTaluk;
    const cleanVillage = cleanField(village, 'village', FIELD_LIMITS.village);
    if (typeof cleanVillage !== 'string') return cleanVillage;
    const cleanSurvey = cleanField(surveyNumber, 'surveyNumber', FIELD_LIMITS.surveyNumber);
    if (typeof cleanSurvey !== 'string') return cleanSurvey;

    const upperSurvey = cleanSurvey.toUpperCase();
    if (!SURVEY_NUMBER_REGEX.test(upperSurvey)) {
        return fail('surveyNumber', 'Invalid survey number format.');
    }

    if (!ALLOWED_RESULT_STATUSES.has(resultStatus)) {
        return fail('resultStatus', 'Invalid result status.');
    }

    let cleanRiskScore = null;
    if (riskScore !== null && riskScore !== undefined) {
        if (!Number.isInteger(riskScore) || riskScore < 0 || riskScore > 100) {
            return fail('riskScore', 'Invalid risk score.');
        }
        cleanRiskScore = riskScore;
    }

    return {
        ok: true,
        value: {
            district: cleanDistrict,
            taluk: cleanTaluk,
            village: cleanVillage,
            surveyNumber: upperSurvey,
            resultStatus,
            riskScore: cleanRiskScore
        }
    };
}

function toEntry(row) {
    return {
        id: row.id,
        district: row.district,
        taluk: row.taluk,
        village: row.village,
        surveyNumber: row.survey_number,
        resultStatus: row.result_status,
        riskScore: row.risk_score === null || row.risk_score === undefined ? null : Number(row.risk_score),
        createdAt: row.created_at
    };
}

/** Record one completed search for a user. Returns the new entry id. */
function recordSearch(userId, entry) {
    if (!isValidUserId(userId)) {
        throw new Error('Invalid user identity.');
    }
    const validation = validateHistoryEntry(entry || {});
    if (!validation.ok) {
        throw new Error(validation.error);
    }
    const v = validation.value;
    const db = getDb();
    const createdAt = new Date().toISOString();
    let lastErr = null;
    for (let attempt = 0; attempt < 20; attempt++) {
        try {
            const info = db.prepare(`
                INSERT INTO search_history (user_id, district, taluk, village, survey_number, result_status, risk_score, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(userId, v.district, v.taluk, v.village, v.surveyNumber, v.resultStatus, v.riskScore, createdAt);

            // Retain only the newest MAX_PER_USER entries for this user.
            db.prepare(`
                DELETE FROM search_history
                WHERE user_id = ? AND id NOT IN (
                    SELECT id FROM search_history
                    WHERE user_id = ?
                    ORDER BY created_at DESC, id DESC
                    LIMIT ?
                )
            `).run(userId, userId, MAX_PER_USER);

            return Number(info.lastInsertRowid);
        } catch (err) {
            lastErr = err;
            if (!/locked|busy/i.test(String(err.message || ''))) throw err;
            // Synchronous backoff (DatabaseSync blocks): ~25ms between retries.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        }
    }
    throw lastErr;
}

function parseLimit(raw) {
    if (raw === undefined || raw === null || raw === '') return { ok: true, value: DEFAULT_LIMIT };
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
        return fail('limit', `limit must be an integer between 1 and ${MAX_LIMIT}.`);
    }
    return { ok: true, value: n };
}

function listHistory(userId, limit = DEFAULT_LIMIT) {
    if (!isValidUserId(userId)) return [];
    const db = getDb();
    const rows = db.prepare(`
        SELECT id, district, taluk, village, survey_number, result_status, risk_score, created_at
        FROM search_history
        WHERE user_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
    `).all(userId, limit);
    return rows.map(toEntry);
}

function countHistory(userId) {
    if (!isValidUserId(userId)) return 0;
    const db = getDb();
    return db.prepare('SELECT COUNT(*) AS c FROM search_history WHERE user_id = ?').get(userId).c;
}

/** Delete one entry owned by userId. False if absent or not owned. */
function deleteEntry(userId, id) {
    if (!isValidUserId(userId)) return false;
    if (!Number.isInteger(id) || id < 1) return false;
    const db = getDb();
    const info = db.prepare('DELETE FROM search_history WHERE id = ? AND user_id = ?').run(id, userId);
    return Number(info.changes) > 0;
}

/** Delete every entry owned by userId. Returns the number removed. */
function clearHistory(userId) {
    if (!isValidUserId(userId)) return 0;
    const db = getDb();
    const info = db.prepare('DELETE FROM search_history WHERE user_id = ?').run(userId);
    return Number(info.changes);
}

module.exports = {
    MAX_PER_USER,
    DEFAULT_LIMIT,
    MAX_LIMIT,
    ALLOWED_RESULT_STATUSES,
    validateHistoryEntry,
    parseLimit,
    recordSearch,
    listHistory,
    countHistory,
    deleteEntry,
    clearHistory
};
