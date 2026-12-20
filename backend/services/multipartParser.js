/**
 * LandGuard — Minimal Multipart Parser
 * Parses multipart/form-data bodies (enough for file uploads).
 */

function extractBoundary(contentType) {
    if (typeof contentType !== 'string') return null;
    const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    if (!m) return null;
    return (m[1] || m[2] || '').replace(/"/g, '').trim() || null;
}

function parsePart(partText) {
    // partText: headers + \r\n\r\n + data
    const sepIdx = partText.indexOf('\r\n\r\n');
    if (sepIdx === -1) {
        return { headers: {}, data: '' };
    }
    const headerBlock = partText.slice(0, sepIdx);
    const data = partText.slice(sepIdx + 4);
    const headers = {};
    for (const line of headerBlock.split('\r\n')) {
        if (!line.trim()) continue;
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        const key = line.slice(0, idx).trim().toLowerCase();
        const val = line.slice(idx + 1).trim();
        if (!(key in headers)) headers[key] = val;
    }
    return { headers, data };
}

function parseMultipart(buffer, contentType) {
    const boundary = extractBoundary(contentType);
    if (!boundary || !buffer || !buffer.length) return [];
    const text = buffer.toString('latin1');
    const delim = '--' + boundary;
    const rawParts = [];
    let idx = text.indexOf(delim);
    while (idx !== -1) {
        idx += delim.length;
        // Skip the CRLF after the boundary delimiter.
        if (text[idx] === '\r') idx++;
        if (text[idx] === '\n') idx++;
        const end = text.indexOf(delim, idx);
        if (end === -1) break;
        let part = text.slice(idx, end);
        // Strip the trailing CRLF that precedes the next boundary.
        part = part.replace(/\r\n$/, '');
        rawParts.push(part);
        idx = end;
    }

    return rawParts.map(parsePart).filter(p => p && (p.headers['content-disposition'] || p.headers['content-type']));
}

/**
 * Extract file parts from parsed multipart result.
 * A file part has a Content-Disposition with filename=...
 */
function extractFilePart(parts) {
    for (const p of parts) {
        const cd = p.headers['content-disposition'] || '';
        const fnMatch = /filename="?([^";]+)"?/i.exec(cd);
        if (fnMatch && fnMatch[1]) {
            return {
                filename: fnMatch[1],
                mimeType: (p.headers['content-type'] || 'application/octet-stream').toLowerCase()
            };
        }
    }
    return null;
}

/**
 * Extract file part (with its data) from parsed multipart result.
 */
function extractFilePartWithData(parts) {
    if (!Array.isArray(parts)) return null;
    for (const p of parts) {
        const cd = p.headers['content-disposition'] || '';
        const fnMatch = /filename="?([^";]+)"?/i.exec(cd);
        if (fnMatch && fnMatch[1]) {
            return {
                filename: fnMatch[1],
                mimeType: (p.headers['content-type'] || 'application/octet-stream').toLowerCase(),
                data: Buffer.from(p.data || '', 'binary')
            };
        }
    }
    return null;
}

/**
 * Get the value of a text form field by name from parsed multipart parts.
 */
function getFormField(parts, name) {
    if (!Array.isArray(parts)) return null;
    for (const p of parts) {
        const cd = p.headers['content-disposition'] || '';
        const nmMatch = /name="?([^";]+)"?/i.exec(cd);
        if (nmMatch && nmMatch[1] === name && !/filename=/i.test(cd)) {
            return p.data || '';
        }
    }
    return null;
}

module.exports = {
    parseMultipart,
    extractFilePart,
    extractFilePartWithData,
    getFormField
};
