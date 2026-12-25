/**
 * LandGuard — Main Application Server
 * Hardened HTTP Server with security headers, path traversal defense,
 * rate limiting, and centralized error handling.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

// Services & Middleware
const { applySecurityHeaders, resolveSafeStaticPath } = require('./middleware/security');
const { checkRateLimit } = require('./middleware/rateLimiter');
const { getDistricts, getTaluks, getVillages, getSurveyNumbers, searchLandParcel, getDataSourceStatus, RecordClassification } = require('./services/legalDataService');
const { analyzeQuery } = require('./services/aiService');
const { storeAnalysisContext, getAnalysisContext } = require('./services/analysisContextStore');
const { validateDocumentUpload, extractTextFromBuffer, extractDocumentInfo, compareExtractedWithRegistry } = require('./services/documentVerifier');
const { parseMultipart, extractFilePartWithData, getFormField } = require('./services/multipartParser');
const { getOrCreateUserId } = require('./middleware/userIdentity');
const { recordSearch, listHistory, countHistory, deleteEntry, clearHistory, parseLimit } = require('./services/searchHistoryService');
const { validateSubscription, createSubscription, listSubscriptions, deactivateSubscription, listAlerts, runLitigationCheck } = require('./services/litigationAlertService');
const { maybeStartSchedulerFromEnv } = require('./services/litigationScheduler');

// Configuration
const PORT = process.env.PORT || 8765;
const HOST = process.env.HOST || '127.0.0.1';
const FRONTEND_DIR = fs.existsSync(path.resolve(__dirname, '..', 'frontend'))
    ? path.resolve(__dirname, '..', 'frontend')
    : path.resolve(__dirname, '..', 'public');
const PUBLIC_DIR = FRONTEND_DIR;

// MIME types for static assets
const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp'
};

// Helper to parse JSON body safely
function parseJsonBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => {
            body += chunk;
            if (body.length > 1e6) { // 1 MB limit
                req.destroy();
                reject(new Error('Payload too large'));
            }
        });
        req.on('end', () => {
            if (!body || body.trim().length === 0) {
                resolve({});
                return;
            }
            try {
                const parsed = JSON.parse(body);
                resolve(parsed);
            } catch (err) {
                reject(new Error('Malformed JSON payload: ' + err.message));
            }
        });
        req.on('error', reject);
    });
}

// Helper to collect the raw request body as a Buffer (for multipart uploads)
function collectRawBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

// Centralized JSON response helper
function sendJson(res, statusCode, data) {
    applySecurityHeaders(res);
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
}

// Server instance
const server = http.createServer(async (req, res) => {
    try {
        applySecurityHeaders(res);

        // Parse URL using WHATWG URL API
        let parsedUrl;
        let pathname;
        try {
            parsedUrl = new URL(req.url, 'http://127.0.0.1');
            pathname = decodeURIComponent(parsedUrl.pathname);
        } catch (_) {
            sendJson(res, 400, { status: "error", error: "Malformed URL encoding." });
            return;
        }

        // Apply rate limiter to API requests
        if (pathname.startsWith('/api/')) {
            if (!checkRateLimit(req, res)) {
                return;
            }
        }

        // ============================================
        // API Routes
        // ============================================

        // 1. GET /api/districts
        if (pathname === '/api/districts' && req.method === 'GET') {
            const districts = getDistricts();
            sendJson(res, 200, {
                status: "success",
                state: "Tamil Nadu",
                total: districts.length,
                districts: districts
            });
            return;
        }

        // 2. GET /api/taluks?district=...
        if (pathname === '/api/taluks' && req.method === 'GET') {
            const district = parsedUrl.searchParams.get('district') || '';
            if (!district) {
                sendJson(res, 400, { status: "error", error: "District parameter is required." });
                return;
            }
            const taluks = getTaluks(district);
            sendJson(res, 200, {
                status: "success",
                district: district,
                total: taluks.length,
                taluks: taluks
            });
            return;
        }

        // 3. GET /api/villages?district=...&taluk=...&q=...
        if (pathname === '/api/villages' && req.method === 'GET') {
            const district = parsedUrl.searchParams.get('district') || '';
            const taluk = parsedUrl.searchParams.get('taluk') || '';
            const query = parsedUrl.searchParams.get('q') || '';
            const limit = Math.min(Number(parsedUrl.searchParams.get('limit')) || 100, 200);

            const villages = getVillages(district, taluk, query, limit);
            sendJson(res, 200, {
                status: "success",
                district: district,
                taluk: taluk,
                total: villages.length,
                results: villages
            });
            return;
        }

        // 4. GET /api/surveynumbers?village=...&q=...
        if (pathname === '/api/surveynumbers' && req.method === 'GET') {
            const village = parsedUrl.searchParams.get('village') || '';
            const query = parsedUrl.searchParams.get('q') || '';
            if (!village) {
                sendJson(res, 400, { status: "error", error: "Village parameter is required." });
                return;
            }
            const surveys = getSurveyNumbers(village, query);
            sendJson(res, 200, {
                status: "success",
                village: village,
                total: surveys.length,
                results: surveys
            });
            return;
        }

        // 5. POST /api/land/search
        if (pathname === '/api/land/search') {
            if (req.method !== 'POST') {
                sendJson(res, 405, { status: "error", error: "Method Not Allowed. Use POST." });
                return;
            }

            let payload;
            try {
                payload = await parseJsonBody(req);
            } catch (err) {
                sendJson(res, 400, { status: "error", error: err.message });
                return;
            }

            const { district, taluk, village, surveyNumber } = payload;

            // Strict Validations
            if (!district || typeof district !== 'string' || district.trim().length === 0) {
                sendJson(res, 400, { status: "error", field: "district", error: "District is required." });
                return;
            }

            if (!taluk || typeof taluk !== 'string' || taluk.trim().length === 0) {
                sendJson(res, 400, { status: "error", field: "taluk", error: "Taluk is required." });
                return;
            }

            if (!village || typeof village !== 'string' || village.trim().length === 0) {
                sendJson(res, 400, { status: "error", field: "village", error: "Village name is required." });
                return;
            }

            if (!surveyNumber || typeof surveyNumber !== 'string' || surveyNumber.trim().length === 0) {
                sendJson(res, 400, { status: "error", field: "surveyNumber", error: "Survey Number is required." });
                return;
            }

            // Survey number format validation (e.g. 12, 12/1, 142/2A, 45/1B1)
            const cleanSurvey = surveyNumber.trim().toUpperCase();
            const surveyRegex = /^[0-9]+(\/[0-9]+[A-Z0-9]*)?$/i;
            if (!surveyRegex.test(cleanSurvey)) {
                sendJson(res, 400, {
                    status: "error",
                    field: "surveyNumber",
                    error: "Invalid survey number format. Examples: 142, 142/1, 88/2A, 45/1."
                });
                return;
            }

            // Disallow suspicious injection patterns
            if (/[<>;'"\\]/.test(cleanSurvey)) {
                sendJson(res, 400, { status: "error", field: "surveyNumber", error: "Survey number contains illegal characters." });
                return;
            }

            const result = searchLandParcel({
                district: district.trim(),
                taluk: taluk.trim(),
                village: village.trim(),
                surveyNumber: cleanSurvey,
                mode: payload.mode || null,
                checkLive: Boolean(payload.checkLive)
            });

            // The analyst never trusts a browser-posted legal record. Keep the
            // exact backend result briefly and hand the browser an opaque ID.
            result.analysis_context_id = storeAnalysisContext(result);

            // Record this completed search in the caller's own history.
            // Status/risk come from the computed result above — never from
            // client-supplied fields — and only the four search parameters
            // are stored (no sensitive legal information).
            try {
                const historyUserId = getOrCreateUserId(req, res);
                result.history_id = recordSearch(historyUserId, {
                    district: district.trim(),
                    taluk: taluk.trim(),
                    village: village.trim(),
                    surveyNumber: cleanSurvey,
                    resultStatus: result.status,
                    riskScore: result.risk && Number.isFinite(result.risk.score) ? result.risk.score : null
                });
            } catch (historyErr) {
                console.warn('Search history record skipped:', historyErr.message);
                result.history_id = null;
            }

            sendJson(res, 200, result);
            return;
        }

        // 5b. POST /api/documents/upload (secure multipart file upload)
        if (pathname === '/api/documents/upload') {
            if (req.method !== 'POST') {
                sendJson(res, 405, { status: "error", error: "Method Not Allowed. Use POST." });
                return;
            }

            let raw;
            try {
                raw = await collectRawBody(req);
            } catch (err) {
                sendJson(res, 400, { status: "error", error: err.message });
                return;
            }

            const contentType = req.headers['content-type'] || '';
            if (!contentType.toLowerCase().includes('multipart/form-data')) {
                sendJson(res, 415, { status: "error", error: "Content-Type must be multipart/form-data." });
                return;
            }

            const parts = parseMultipart(raw, contentType);
            if (!Array.isArray(parts) || parts.length === 0) {
                sendJson(res, 400, { status: "error", error: "Malformed multipart body." });
                return;
            }

            const filePart = extractFilePartWithData(parts);
            if (!filePart) {
                sendJson(res, 400, { status: "error", error: "No file found in multipart body." });
                return;
            }

            // Client-declared document type (Encumbrance Certificate / Patta-Chitta / Sale deed / Court document).
            const documentTypeField = getFormField(parts, 'documentType');
            const documentType = documentTypeField !== null ? String(documentTypeField) : null;

            // Requirement: validate file type, size, filename, MIME type.
            const validation = validateDocumentUpload({
                filename: filePart.filename,
                mimeType: filePart.mimeType,
                size: filePart.data.length,
                documentType
            });
            if (!validation.ok) {
                sendJson(res, 400, { status: "error", errors: validation.errors });
                return;
            }

            // Requirement: never store the document (in-memory only,
            // never written to disk, so no public access is possible).
            // Extract available information from the document text.
            const text = extractTextFromBuffer(filePart.data, filePart.filename);

            // Gather known registry names for exact matching.
            let knownVillages = [];
            let knownTaluks = [];
            let knownDistricts = [];
            try {
                const villages = getVillages('', '', '', 10000) || [];
                knownVillages = villages.map(v => v.name).filter(Boolean);
                const talukSet = new Set();
                const distSet = new Set();
                villages.forEach(v => {
                    if (v.taluk_name) talukSet.add(v.taluk_name);
                    if (v.district_name) distSet.add(v.district_name);
                });
                knownTaluks = Array.from(talukSet);
                knownDistricts = Array.from(distSet);
            } catch (_) {
                // Registry lookup failure must not crash the upload.
            }

            const extracted = extractDocumentInfo(text, knownVillages, knownTaluks, knownDistricts);

            // Compare extracted survey number / location against LandGuard search.
            const comparison = compareExtractedWithRegistry(extracted, {});

            // Build the response. Missing information is shown as
            // "Not found in document" — nothing is invented.
            const result = {
                status: "success",
                document: {
                    filename: filePart.filename,
                    mimeType: filePart.mimeType,
                    size: raw.length,
                    typeId: validation.value.typeId
                },
                document_type: validation.value.typeId,
                extracted: {
                    surveyNumber: extracted.surveyNumber || "Not found in document",
                    village: extracted.village || "Not found in document",
                    taluk: extracted.taluk || "Not found in document",
                    district: extracted.district || "Not found in document",
                    ownerName: extracted.ownerName || "Not found in document",
                    registrationDetails: extracted.registrationDetails || "Not found in document",
                    documentDate: extracted.documentDate || "Not found in document",
                    caseReferences: extracted.caseReferences.length ? extracted.caseReferences.join(', ') : "Not found in document",
                    encumbranceInformation: extracted.encumbranceInformation ? extracted.encumbranceInformation.join(', ') : "Not found in document"
                },
                comparison: {
                    registryFound: comparison.registryFound,
                    matches: comparison.matches,
                    mismatches: comparison.mismatches
                },
                disclaimer: "Document extraction is best-effort and does not constitute a legal conclusion."
            };

            sendJson(res, 200, result);
            return;
        }

        // 6. GET /api/sources/status (and alias /api/sources)
        if ((pathname === '/api/sources/status' || pathname === '/api/sources') && req.method === 'GET') {
            const status = getDataSourceStatus();
            sendJson(res, 200, {
                status: "success",
                data: status
            });
            return;
        }

        // 7. POST /api/ai/chat
        if (pathname === '/api/ai/chat') {
            if (req.method !== 'POST') {
                sendJson(res, 405, { status: "error", error: "Method Not Allowed. Use POST." });
                return;
            }

            let payload;
            try {
                payload = await parseJsonBody(req);
            } catch (err) {
                sendJson(res, 400, { status: "error", error: err.message });
                return;
            }

            const { query, analysis_context_id: analysisContextId, language } = payload;
            if (!query || typeof query !== 'string' || query.trim().length === 0) {
                sendJson(res, 400, { status: "error", error: "Query string is required." });
                return;
            }

            const record = getAnalysisContext(analysisContextId);
            const analysis = await analyzeQuery(query.trim(), record, language || 'en');
            sendJson(res, 200, {
                status: "success",
                ...analysis
            });
            return;
        }

        // 8. GET /api/stats
        if (pathname === '/api/stats' && req.method === 'GET') {
            const districts = getDistricts();
            const sourceStatus = getDataSourceStatus();
            sendJson(res, 200, {
                status: "success",
                state: "Tamil Nadu",
                total_districts: districts.length,
                total_villages: 14551,
                source_verification: {
                    system_status: sourceStatus.system_status,
                    live_gateways_active: sourceStatus.live_gateways_active,
                    compliance: sourceStatus.compliance_policy
                },
                data_sources: [
                    "eCourts Services (National Judicial Data Grid)",
                    "Tamil Nadu e-Services (eservices.tn.gov.in)",
                    "TNREGINET (tnreginet.gov.in)",
                    "Local Government Directory (LGD)"
                ]
            });
            return;
        }

        // 9. GET /api/health
        if (pathname === '/api/health' && req.method === 'GET') {
            sendJson(res, 200, { status: "ok", uptime: process.uptime() });
            return;
        }

        // 10. Search History (scoped to the caller's anonymous cookie identity)
        // Every query is filtered by the server-issued user ID; client-sent
        // user identifiers are ignored, so one user cannot read or delete
        // another user's history.
        const historyItemMatch = /^\/api\/history\/([^/]+)$/.exec(pathname);
        if (historyItemMatch) {
            if (req.method !== 'DELETE') {
                sendJson(res, 405, { status: "error", error: "Method Not Allowed. Use DELETE." });
                return;
            }
            const rawId = historyItemMatch[1];
            if (!/^\d+$/.test(rawId) || Number(rawId) < 1) {
                sendJson(res, 400, { status: "error", field: "id", error: "History id must be a positive integer." });
                return;
            }
            const historyUserId = getOrCreateUserId(req, res);
            const removed = deleteEntry(historyUserId, Number(rawId));
            if (!removed) {
                // Absent and not-owned are indistinguishable (no existence leak).
                sendJson(res, 404, { status: "error", error: "Search history entry not found." });
                return;
            }
            sendJson(res, 200, { status: "success", deleted: true, id: Number(rawId) });
            return;
        }

        if (pathname === '/api/history') {
            if (req.method === 'GET') {
                const limitResult = parseLimit(parsedUrl.searchParams.get('limit'));
                if (!limitResult.ok) {
                    sendJson(res, 400, { status: "error", field: "limit", error: limitResult.error });
                    return;
                }
                const historyUserId = getOrCreateUserId(req, res);
                const results = listHistory(historyUserId, limitResult.value);
                sendJson(res, 200, {
                    status: "success",
                    total: results.length,
                    count: countHistory(historyUserId),
                    results: results
                });
                return;
            }
            if (req.method === 'DELETE') {
                const historyUserId = getOrCreateUserId(req, res);
                const removedCount = clearHistory(historyUserId);
                sendJson(res, 200, { status: "success", deleted: true, count: removedCount });
                return;
            }
            sendJson(res, 405, { status: "error", error: "Method Not Allowed. Use GET or DELETE." });
            return;
        }

        // 11. Litigation Alerts (optional monitoring, per-user scoped)
        // Subscriptions monitor a District → Taluk → Village → Survey
        // Number scope. Alerts are generated only for NEW verified
        // records from authorized sources (see litigationAlertService).
        if (pathname === '/api/alerts/subscriptions' && req.method === 'POST') {
            let payload;
            try {
                payload = await parseJsonBody(req);
            } catch (err) {
                sendJson(res, 400, { status: "error", error: err.message });
                return;
            }
            // Accept either contactEmail or email from clients.
            if (payload && payload.contactEmail === undefined && payload.email !== undefined) {
                payload.contactEmail = payload.email;
            }
            // Validate first so bad input never creates partial state.
            const validation = validateSubscription(payload || {});
            if (!validation.ok) {
                sendJson(res, 400, { status: "error", field: validation.field, error: validation.error });
                return;
            }
            const alertsUserId = getOrCreateUserId(req, res);
            const created = await createSubscription(alertsUserId, validation.value);
            if (!created.ok) {
                if (created.conflict) {
                    sendJson(res, 409, { status: "error", field: created.field, error: created.error, existingId: created.existingId });
                    return;
                }
                sendJson(res, 400, { status: "error", field: created.field, error: created.error });
                return;
            }
            sendJson(res, 201, { status: "success", subscription: created.value });
            return;
        }

        if (pathname === '/api/alerts/subscriptions' && req.method === 'GET') {
            const alertsUserId = getOrCreateUserId(req, res);
            const includeInactive = parsedUrl.searchParams.get('includeInactive') === '1';
            const results = listSubscriptions(alertsUserId, { activeOnly: !includeInactive });
            sendJson(res, 200, { status: "success", total: results.length, results });
            return;
        }

        const subscriptionMatch = /^\/api\/alerts\/subscriptions\/([^/]+)$/.exec(pathname);
        if (subscriptionMatch) {
            if (req.method !== 'DELETE') {
                sendJson(res, 405, { status: "error", error: "Method Not Allowed. Use DELETE." });
                return;
            }
            const rawId = subscriptionMatch[1];
            if (!/^\d+$/.test(rawId) || Number(rawId) < 1) {
                sendJson(res, 400, { status: "error", field: "id", error: "Subscription id must be a positive integer." });
                return;
            }
            const alertsUserId = getOrCreateUserId(req, res);
            const removed = deactivateSubscription(alertsUserId, Number(rawId));
            if (!removed) {
                sendJson(res, 404, { status: "error", error: "Subscription not found." });
                return;
            }
            sendJson(res, 200, { status: "success", unsubscribed: true, id: Number(rawId) });
            return;
        }

        if (pathname === '/api/alerts' && req.method === 'GET') {
            const limitResult = parseLimit(parsedUrl.searchParams.get('limit'));
            if (!limitResult.ok) {
                sendJson(res, 400, { status: "error", field: "limit", error: limitResult.error });
                return;
            }
            const alertsUserId = getOrCreateUserId(req, res);
            const results = listAlerts(alertsUserId, limitResult.value);
            sendJson(res, 200, { status: "success", total: results.length, results });
            return;
        }

        if (pathname === '/api/alerts/run-check' && req.method === 'POST') {
            // Manual trigger restricted to the caller's own subscriptions.
            // Drain any small body so keep-alive stays healthy.
            try { await collectRawBody(req); } catch (_) { }
            const alertsUserId = getOrCreateUserId(req, res);
            const summary = await runLitigationCheck({ userId: alertsUserId });
            sendJson(res, 200, { status: "success", summary });
            return;
        }

        if (pathname === '/api/alerts/subscriptions' || pathname === '/api/alerts' || pathname === '/api/alerts/run-check') {
            sendJson(res, 405, { status: "error", error: "Method Not Allowed." });
            return;
        }

        // Reject other API routes with 404
        if (pathname.startsWith('/api/')) {
            sendJson(res, 404, { status: "error", error: "API endpoint not found." });
            return;
        }

        // ============================================
        // Static File Serving (public/ ONLY)
        // ============================================
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendJson(res, 405, { status: "error", error: "Method Not Allowed" });
            return;
        }

        // Explicit check for traversal tokens in raw request URL
        if (req.url.includes('..') || req.url.toLowerCase().includes('%2e')) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('403 Forbidden: Traversal Prohibited');
            return;
        }

        const safeFilePath = resolveSafeStaticPath(pathname, PUBLIC_DIR);

        if (!safeFilePath) {
            // Traversal attempt or forbidden file
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('403 Forbidden: Access Denied');
            return;
        }

        fs.stat(safeFilePath, (statErr, stats) => {
            if (statErr || !stats.isFile()) {
                res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('404 Not Found');
                return;
            }

            const ext = path.extname(safeFilePath).toLowerCase();
            const contentType = MIME_TYPES[ext] || 'application/octet-stream';

            res.writeHead(200, {
                'Content-Type': contentType,
                'Content-Length': stats.size,
                'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
            });

            if (req.method === 'HEAD') {
                res.end();
                return;
            }

            const stream = fs.createReadStream(safeFilePath);
            stream.pipe(res);
            stream.on('error', (streamErr) => {
                console.error('File stream error:', streamErr.message);
                if (!res.headersSent) {
                    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('500 Internal Server Error');
                }
            });
        });

    } catch (unexpectedErr) {
        console.error('Unhandled server error:', unexpectedErr);
        if (!res.headersSent) {
            sendJson(res, 500, {
                status: "error",
                error: "Internal Server Error"
            });
        }
    }
});

// Process-level safety guards to prevent unexpected crash
process.on('uncaughtException', (err) => {
    console.error('CRITICAL: Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
    console.error('CRITICAL: Unhandled Rejection:', reason);
});

// Start listening
if (require.main === module) {
    // Optional litigation monitoring scheduler (off unless enabled).
    maybeStartSchedulerFromEnv();
    server.listen(PORT, HOST, () => {
        console.log(`====================================================`);
        console.log(` LandGuard Server Running at http://${HOST}:${PORT}`);
        console.log(` Web Root: ${PUBLIC_DIR}`);
        console.log(` Security: Strict Path Traversal Defense & CSP Enabled`);
        console.log(`====================================================`);
    });
}

module.exports = server;
