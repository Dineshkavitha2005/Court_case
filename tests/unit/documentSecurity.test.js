/**
 * LandGuard — Document Security Test Suite
 * Verifies secure document upload handling:
 *  - File type validation
 *  - File size validation
 *  - Filename validation
 *  - MIME type validation
 *  - Executable file rejection
 *  - Documents are never publicly accessible (no disk persistence)
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const server = require('../../backend/server');
const path = require('path');
const fs = require('fs');

const PORT = 8797;
let testServer = null;

function makeMultipartRequest(fields, fileField) {
    return new Promise((resolve, reject) => {
        const boundary = '----LandGuardTestBoundary' + Date.now();
        const parts = [];

        for (const [name, value] of Object.entries(fields)) {
            parts.push(
                Buffer.from(`--${boundary}\r\n`),
                Buffer.from(`Content-Disposition: form-data; name="${name}"\r\n\r\n`),
                Buffer.from(value),
                Buffer.from('\r\n')
            );
        }

        if (fileField) {
            parts.push(
                Buffer.from(`--${boundary}\r\n`),
                Buffer.from(`Content-Disposition: form-data; name="file"; filename="${fileField.filename}"\r\n`),
                Buffer.from(`Content-Type: ${fileField.mimeType || 'application/octet-stream'}\r\n\r\n`),
                fileField.content,
                Buffer.from('\r\n')
            );
        }
        parts.push(Buffer.from(`--${boundary}--\r\n`));

        const body = Buffer.concat(parts);
        const options = {
            hostname: '127.0.0.1',
            port: PORT,
            path: '/api/documents/upload',
            method: 'POST',
            headers: {
                'Content-Type': 'multipart/form-data; boundary=' + boundary,
                'Content-Length': body.length
            }
        };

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
        req.end(body);
    });
}

test('Document Security Suite Setup', async () => {
    await new Promise((resolve) => {
        testServer = server.listen(PORT, '127.0.0.1', resolve);
    });
});

test.after(async () => {
    if (testServer) {
        await new Promise((resolve) => testServer.close(resolve));
    }
});

test('security: accepts a valid document upload', async () => {
    const res = await makeMultipartRequest({}, {
        filename: 'encumbrance.txt',
        mimeType: 'text/plain',
        content: Buffer.from('Survey Number: 142/1\n')
    });
    assert.strictEqual(res.statusCode, 200, 'expected 200: ' + JSON.stringify(res.body));
    assert.strictEqual(res.body.status, 'success');
    assert.strictEqual(res.body.document.filename, 'encumbrance.txt');
});

test('security: rejects executable files (.exe)', async () => {
    const res = await makeMultipartRequest({}, {
        filename: 'evil.exe',
        mimeType: 'application/octet-stream',
        content: Buffer.from('MZ content')
    });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.status, 'error');
    assert.ok(Array.isArray(res.body.errors));
    assert.ok(res.body.errors.some(e => /executable/i.test(e)));
});

test('security: rejects executable files (.bat)', async () => {
    const res = await makeMultipartRequest({}, {
        filename: 'script.bat',
        mimeType: 'application/octet-stream',
        content: Buffer.from('@echo off')
    });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.status, 'error');
    assert.ok(res.body.errors.some(e => /executable/i.test(e)));
});

test('security: rejects executable files (.sh)', async () => {
    const res = await makeMultipartRequest({}, {
        filename: 'payload.sh',
        mimeType: 'text/plain',
        content: Buffer.from('#!/bin/sh')
    });
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.errors.some(e => /executable/i.test(e)));
});

test('security: rejects path traversal filenames', async () => {
    const res = await makeMultipartRequest({}, {
        filename: '../etc/passwd',
        mimeType: 'text/plain',
        content: Buffer.from('data')
    });
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.body.errors.some(e => /filename/i.test(e)));
});

test('security: rejects hidden file names (.env)', async () => {
    const res = await makeMultipartRequest({}, {
        filename: '.env',
        mimeType: 'text/plain',
        content: Buffer.from('secret')
    });
    assert.strictEqual(res.statusCode, 400);
});

test('security: rejects unsupported file extension (.xyz)', async () => {
    const res = await makeMultipartRequest({}, {
        filename: 'file.xyz',
        mimeType: 'application/octet-stream',
        content: Buffer.from('data')
    });
    assert.strictEqual(res.statusCode, 400);
});

test('security: rejects unsupported MIME type', async () => {
    const res = await makeMultipartRequest({}, {
        filename: 'file.txt',
        mimeType: 'image/svg+xml',
        content: Buffer.from('<svg></svg>')
    });
    assert.strictEqual(res.statusCode, 400);
});

test('security: rejects oversized file (> 5 MB)', async () => {
    const big = Buffer.alloc(6 * 1024 * 1024, 0x41);
    const res = await makeMultipartRequest({}, {
        filename: 'big.txt',
        mimeType: 'text/plain',
        content: big
    });
    assert.strictEqual(res.statusCode, 400);
});

test('security: rejects missing filename', async () => {
    const res = await makeMultipartRequest({}, {
        filename: '',
        mimeType: 'text/plain',
        content: Buffer.from('data')
    });
    assert.strictEqual(res.statusCode, 400);
});

test('security: rejects missing file part', async () => {
    const boundary = '----boundary';
    const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${boundary}--\r\n`)
    ]);
    const options = {
        hostname: '127.0.0.1', port: PORT, path: '/api/documents/upload', method: 'POST',
        headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length }
    };
    const res = await new Promise((resolve, reject) => {
        const req = http.request(options, (r) => {
            let d = '';
            r.on('data', c => d += c);
            r.on('end', () => resolve({ statusCode: r.statusCode, headers: r.headers, body: d }));
        });
        req.on('error', reject);
        req.end(body);
    });
    assert.strictEqual(res.statusCode, 400);
});

test('security: rejects non-multipart content type', async () => {
    const options = {
        hostname: '127.0.0.1', port: PORT, path: '/api/documents/upload', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': 2 }
    };
    const res = await new Promise((resolve, reject) => {
        const req = http.request(options, (r) => {
            let d = '';
            r.on('data', c => d += c);
            r.on('end', () => resolve({ statusCode: r.statusCode, headers: r.headers, body: d }));
        });
        req.on('error', reject);
        req.write('{}');
        req.end();
    });
    assert.strictEqual(res.statusCode, 415);
});

test('security: document is not stored on disk', async () => {
    const res = await makeMultipartRequest({}, {
        filename: 'notstored.txt',
        mimeType: 'text/plain',
        content: Buffer.from('Survey Number: 142/1\n')
    });
    assert.strictEqual(res.statusCode, 200);

    // The document directory does not exist / no persisted uploads folder
    const uploadsDir = path.resolve(__dirname, '..', '..', 'uploads');
    const docExists = fs.existsSync(uploadsDir) && fs.readdirSync(uploadsDir).length > 0;
    assert.strictEqual(docExists, false, 'No documents directory should exist');
});

test('security: supports all four document types', async () => {
    const types = [
        { id: 'ENCUMBRANCE_CERTIFICATE', filename: 'ec.txt' },
        { id: 'PATTA_CHITTA', filename: 'patta.txt' },
        { id: 'SALE_DEED', filename: 'sale.txt' },
        { id: 'COURT_DOCUMENT', filename: 'court.txt' }
    ];
    for (const t of types) {
        const boundary = '----boundary' + Date.now();
        const parts = [];
        parts.push(
            Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="documentType"\r\n\r\n${t.id}\r\n`),
            Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${t.filename}"\r\nContent-Type: text/plain\r\n\r\n`),
            Buffer.from(t.id + ' Survey Number: 142/1\n'),
            Buffer.from('\r\n')
        );
        parts.push(Buffer.from(`--${boundary}--\r\n`));
        const body = Buffer.concat(parts);
        const options = {
            hostname: '127.0.0.1', port: PORT, path: '/api/documents/upload', method: 'POST',
            headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length }
        };
        const res = await new Promise((resolve, reject) => {
            const req = http.request(options, (r) => {
                let d = '';
                r.on('data', c => d += c);
                r.on('end', () => {
                    let parsed;
                    try { parsed = JSON.parse(d); } catch (_) { parsed = d; }
                    resolve({ statusCode: r.statusCode, headers: r.headers, body: parsed });
                });
            });
            req.on('error', reject);
            req.end(body);
        });
        assert.strictEqual(res.statusCode, 200, t.filename + ' failed: ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.status, 'success', t.filename + ' wrong status');
        assert.strictEqual(res.body.document.typeId, t.id, t.filename + ' wrong typeId: ' + JSON.stringify(res.body.document));
    }
});
