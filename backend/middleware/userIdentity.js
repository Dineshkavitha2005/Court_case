/**
 * LandGuard — Anonymous User Identity Middleware
 *
 * LandGuard has no login system. To keep each browser's search
 * history private, every visitor is issued an unguessable
 * anonymous ID in a hardened cookie:
 *   lg_uid=<uuid>; HttpOnly; SameSite=Lax; Path=/; Max-Age=1y
 * (+ Secure when the request arrives over HTTPS).
 *
 * A malformed/forged cookie value is never trusted: a fresh ID
 * is issued instead. History endpoints always scope queries by
 * this server-verified ID, never by client-supplied parameters.
 */

const crypto = require('crypto');

const COOKIE_NAME = 'lg_uid';
const COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60; // 1 year
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUserId(value) {
    return typeof value === 'string' && UUID_PATTERN.test(value);
}

function parseCookies(req) {
    const header = (req && req.headers && req.headers.cookie) || '';
    const out = {};
    for (const part of String(header).split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const key = part.slice(0, idx).trim();
        if (!key || key in out) continue;
        let value = part.slice(idx + 1).trim();
        try { value = decodeURIComponent(value); } catch (_) { /* keep raw */ }
        out[key] = value;
    }
    return out;
}

function isSecureRequest(req) {
    if (req.socket && req.socket.encrypted) return true;
    const proto = (req.headers && req.headers['x-forwarded-proto']) || '';
    return String(proto).toLowerCase().split(',')[0].trim() === 'https';
}

/**
 * Returns the caller's anonymous user ID. If the request carries no
 * valid lg_uid cookie, a fresh UUID is generated and set on the
 * response (via res.setHeader) so the browser stores it.
 */
function getOrCreateUserId(req, res) {
    const cookies = parseCookies(req);
    const existing = cookies[COOKIE_NAME];
    if (isValidUserId(existing)) {
        return existing;
    }
    const freshId = crypto.randomUUID();
    if (res && typeof res.setHeader === 'function') {
        const parts = [
            `${COOKIE_NAME}=${freshId}`,
            'HttpOnly',
            'SameSite=Lax',
            'Path=/',
            `Max-Age=${COOKIE_MAX_AGE_SECONDS}`
        ];
        if (isSecureRequest(req)) parts.push('Secure');
        res.setHeader('Set-Cookie', parts.join('; '));
    }
    return freshId;
}

module.exports = {
    COOKIE_NAME,
    isValidUserId,
    parseCookies,
    getOrCreateUserId
};
