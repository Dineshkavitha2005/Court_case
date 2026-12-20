/**
 * LandGuard — Map Integrity Test Suite
 *
 * Proves the map layer never fabricates data:
 * 1. NO random coordinates — every map coordinate is a verified administrative
 *    centroid resolved from the database (district centroid, or village
 *    centroid when present), flagged is_approximate: true with a source tag.
 * 2. NO fake parcel polygon/boundary — the response never contains invented
 *    cadastral geometry; only a single verified point is ever provided.
 * 3. Correct disclaimer — the served page carries the exact approximate
 *    location disclaimer plus accessible map controls.
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const server = require('../../backend/server');

const PORT = 8796;
let mapTestServer = null;

function makeRequest(pathname, method = 'GET', body = null) {
    return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : null;
        const options = {
            hostname: '127.0.0.1',
            port: PORT,
            path: pathname,
            method: method,
            headers: {}
        };
        if (payload) {
            options.headers['Content-Type'] = 'application/json';
            options.headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request(options, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                let parsed;
                try {
                    parsed = JSON.parse(data);
                } catch (_) {
                    parsed = data;
                }
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: parsed
                });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

test('Map Integrity Suite Setup', async () => {
    await new Promise((resolve) => {
        mapTestServer = server.listen(PORT, '127.0.0.1', resolve);
    });
});

test.after(async () => {
    if (mapTestServer) {
        await new Promise((resolve) => mapTestServer.close(resolve));
    }
});

test('map: coordinates are never random — deterministic verified centroids only', async () => {
    // Load the authoritative district centroids from the same database the map consumes.
    const distRes = await makeRequest('/api/districts');
    assert.strictEqual(distRes.statusCode, 200);
    assert.strictEqual(distRes.body.status, 'success');
    const districtByName = new Map();
    for (const d of distRes.body.districts) {
        districtByName.set(d.name.toLowerCase(), { latitude: d.latitude, longitude: d.longitude });
    }

    const searchCases = [
        { district: 'Coimbatore', taluk: 'Coimbatore South', village: 'Alanthurai (TP)', surveyNumber: '142/1' },
        { district: 'Chennai', taluk: 'Velachery', village: 'Velachery', surveyNumber: '45/1' },
        { district: 'Kancheepuram', taluk: 'Sriperumbudur', village: 'Nemili', surveyNumber: '88/2A' },
        { district: 'Madurai', taluk: 'Madurai North', village: 'Othakadai', surveyNumber: '72/3' }
    ];

    for (const c of searchCases) {
        const res = await makeRequest('/api/land/search', 'POST', c);
        assert.strictEqual(res.statusCode, 200, `search failed for ${c.district}`);

        const coords = res.body.location.coordinates;
        assert.ok(coords, `coordinates missing for ${c.district}`);

        // Every coordinate must be a finite number — never undefined, NaN, or random.
        assert.ok(Number.isFinite(coords.latitude), `latitude not finite for ${c.district}`);
        assert.ok(Number.isFinite(coords.longitude), `longitude not finite for ${c.district}`);
        assert.ok(Number.isFinite(coords.latitude) && coords.latitude >= -90 && coords.latitude <= 90);
        assert.ok(Number.isFinite(coords.longitude) && coords.longitude >= -180 && coords.longitude <= 180);

        // Coordinate provenance must be declared and never random.
        assert.ok(['village_centroid', 'district_centroid', 'tn_center_fallback'].includes(coords.source),
            `unexpected coordinate source for ${c.district}: ${coords.source}`);
        assert.strictEqual(coords.is_approximate, true, `is_approximate must be true for ${c.district}`);

        // Deterministic: the map consumes the verified district centroid from the DB.
        // Villages carry no centroids in this database, so district centroid applies.
        const expected = districtByName.get(c.district.toLowerCase());
        if (expected) {
            assert.strictEqual(coords.latitude, expected.latitude,
                `latitude must match verified district centroid for ${c.district}`);
            assert.strictEqual(coords.longitude, expected.longitude,
                `longitude must match verified district centroid for ${c.district}`);
            assert.strictEqual(coords.source, 'district_centroid',
                `source must be district_centroid for ${c.district}`);
        }

        // Repeated lookup must return identical coordinates (no randomness).
        const res2 = await makeRequest('/api/land/search', 'POST', c);
        assert.strictEqual(res2.body.location.coordinates.latitude, coords.latitude);
        assert.strictEqual(res2.body.location.coordinates.longitude, coords.longitude);
    }
});

test('map: no fake parcel polygon or boundary is fabricated', async () => {
    const res = await makeRequest('/api/land/search', 'POST', {
        district: 'Coimbatore',
        taluk: 'Coimbatore South',
        village: 'Alanthurai (TP)',
        surveyNumber: '142/1'
    });
    assert.strictEqual(res.statusCode, 200);

    const loc = res.body.location;
    const parcel = res.body.parcel || {};

    // Coordinates must be a single verified point (lat/lng object), never an
    // array of rings that could be drawn as a parcel boundary polygon.
    assert.ok(loc.coordinates);
    assert.ok(!Array.isArray(loc.coordinates), 'coordinates must not be a coordinate ring / polygon array');
    assert.strictEqual(typeof loc.coordinates.latitude, 'number');
    assert.strictEqual(typeof loc.coordinates.longitude, 'number');

    // No official cadastral geometry exists in the database, so none may be
    // claimed or fabricated on the location or parcel records.
    assert.ok(!loc.cadastralGeometry, 'location must not claim cadastral geometry');
    assert.ok(!loc.boundary, 'location must not contain a fabricated boundary');
    assert.ok(!loc.polygon, 'location must not contain a fabricated polygon');
    assert.ok(!parcel.geometry, 'parcel must not contain fabricated geometry');
    assert.ok(!parcel.cadastralGeometry, 'parcel must not contain fabricated cadastral geometry');

    // Risk scoring fields must not masquerade as geometry.
    assert.ok(!res.body.fakeBoundary, 'no fabricated boundary field');
});

test('map: correct disclaimer and accessible controls on served page', async () => {
    const res = await makeRequest('/');
    assert.strictEqual(res.statusCode, 200);
    // Normalize whitespace so line-wrapped markup matches a plain-text search.
    const html = String(res.body).replace(/\s+/g, ' ');

    // Exact required disclaimer label is present on the page.
    assert.ok(html.includes('Approximate location — not a certified cadastral boundary.'),
        'page must carry the approximate-location disclaimer');

    // Existing approximate-location notice is retained.
    assert.ok(html.includes('Official cadastral parcel boundaries are not published via open GIS layers'),
        'existing cadastral note must be retained');

    // Map container exists with accessible labels.
    assert.ok(html.includes('id="gisMap"'), 'map container must exist');
    assert.ok(html.includes('role="region"'), 'map must expose a region landmark');
    assert.ok(html.includes('aria-label="Approximate village location map"'), 'map must have an accessible label');
    assert.ok(html.includes('aria-labelledby="mapHeading"'), 'map must be labelled by its heading');

    // Reset-location control must be present.
    assert.ok(html.includes('id="btnResetMapLocation"'), 'reset location button must exist');
    assert.ok(html.includes('aria-label="Reset map to verified approximate location"'), 'reset button must be accessible');

    // Map attribution (tile-layer copyright) is referenced in the page assets.
    assert.ok(html.includes('leaflet'), 'Leaflet map library must be loaded');

    // Backend record also carries a statutory disclaimer.
    const searchRes = await makeRequest('/api/land/search', 'POST', {
        district: 'Coimbatore',
        taluk: 'Coimbatore South',
        village: 'Alanthurai (TP)',
        surveyNumber: '142/1'
    });
    assert.strictEqual(searchRes.statusCode, 200);
    assert.ok(typeof searchRes.body.disclaimer === 'string' && searchRes.body.disclaimer.length > 0);
});
