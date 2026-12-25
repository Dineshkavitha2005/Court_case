/**
 * LandGuard — Legal Data Service & Adapter
 * Handles querying SQLite database (landguard.db) for Tamil Nadu administrative
 * hierarchy, land parcels, court cases, case history, and encumbrances.
 */

const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { calculateRisk } = require('./riskEngine');
const { runMigrations } = require('../../database/migrate');
const { RecordClassification, VerificationStatus, getDataSourceStatus, buildProvenanceRecord } = require('./dataSourceStatus');

const dbPath = path.resolve(__dirname, '..', '..', 'database', 'landguard.db');
let db = null;

function getDb() {
    if (!db) {
        db = new DatabaseSync(dbPath);
        // Wait briefly for locks instead of failing when another
        // connection/process writes at the same moment.
        try { db.exec('PRAGMA busy_timeout = 5000;'); } catch (_) { }
        try {
            runMigrations(db);
        } catch (err) {
            console.warn('Notice: Migration check warning:', err.message);
        }
    }
    return db;
}

// 1. Get all districts
function getDistricts() {
    const database = getDb();
    const rows = database.prepare(`
        SELECT id, name, name_ta, code, latitude, longitude
        FROM districts
        ORDER BY name ASC
    `).all();
    return rows;
}

// 2. Get taluks for a district
function getTaluks(districtIdentifier) {
    const database = getDb();
    let query;
    let param;

    if (typeof districtIdentifier === 'number' || /^\d+$/.test(districtIdentifier)) {
        query = database.prepare(`
            SELECT id, name, name_ta, code
            FROM taluks
            WHERE district_id = ?
            ORDER BY name ASC
        `);
        param = Number(districtIdentifier);
    } else {
        query = database.prepare(`
            SELECT t.id, t.name, t.name_ta, t.code
            FROM taluks t
            JOIN districts d ON t.district_id = d.id
            WHERE LOWER(d.name) = LOWER(?)
            ORDER BY t.name ASC
        `);
        param = String(districtIdentifier).trim();
    }

    return query.all(param);
}

// 3. Get villages for a district and taluk with optional search query
function getVillages(district, taluk, searchQuery = '', limit = 100) {
    const database = getDb();
    let sql = `
        SELECT v.id, v.name, v.name_ta, v.code, v.vlist_url,
               t.name as taluk_name, d.name as district_name
        FROM villages v
        JOIN taluks t ON v.taluk_id = t.id
        JOIN districts d ON v.district_id = d.id
        WHERE 1=1
    `;
    const params = [];

    if (district) {
        sql += ` AND (LOWER(d.name) = LOWER(?) OR LOWER(d.name_ta) = LOWER(?))`;
        params.push(district.trim(), district.trim());
    }

    if (taluk) {
        sql += ` AND (LOWER(t.name) = LOWER(?) OR LOWER(t.name_ta) = LOWER(?))`;
        params.push(taluk.trim(), taluk.trim());
    }

    if (searchQuery && searchQuery.trim().length > 0) {
        sql += ` AND (LOWER(v.name) LIKE ? OR LOWER(COALESCE(v.name_ta, '')) LIKE ?)`;
        const q = `%${searchQuery.trim().toLowerCase()}%`;
        params.push(q, q);
    }

    sql += ` ORDER BY v.name ASC LIMIT ?`;
    params.push(Number(limit) || 100);

    return database.prepare(sql).all(...params);
}

// 4. Get survey numbers for suggestions in a village
function getSurveyNumbers(villageIdentifier, searchQuery = '', limit = 50) {
    const database = getDb();
    let sql = `
        SELECT DISTINCT p.survey_number
        FROM land_parcels p
        JOIN villages v ON p.village_id = v.id
        WHERE (LOWER(v.name) = LOWER(?) OR v.id = ?)
    `;
    const params = [String(villageIdentifier).trim(), Number(villageIdentifier) || 0];

    if (searchQuery && searchQuery.trim().length > 0) {
        sql += ` AND p.survey_number LIKE ?`;
        params.push(`${searchQuery.trim()}%`);
    }

    sql += ` ORDER BY p.survey_number ASC LIMIT ?`;
    params.push(Number(limit) || 50);

    const rows = database.prepare(sql).all(...params);
    return rows.map(r => r.survey_number);
}

// 5. POST /api/land/search handler
function searchLandParcel({ district, taluk, village, surveyNumber, mode, checkLive }) {
    if (!village || !surveyNumber) {
        return {
            status: "error",
            record_classification: RecordClassification.ERROR,
            error: "Village and Survey Number are required fields."
        };
    }

    const database = getDb();
    const cleanSurvey = surveyNumber.trim().toUpperCase();

    // Coordinate resolution — verified administrative centroids ONLY. Never random.
    const TN_CENTER = { latitude: 11.1271, longitude: 78.6569 };
    let coordinates = {
        latitude: TN_CENTER.latitude,
        longitude: TN_CENTER.longitude,
        source: 'tn_center_fallback',
        is_approximate: true
    };

    if (district && district.trim()) {
        const distRow = database.prepare(`SELECT latitude, longitude FROM districts WHERE LOWER(name) = LOWER(?) LIMIT 1`).get(district.trim());
        if (distRow && distRow.latitude != null && distRow.longitude != null) {
            coordinates = {
                latitude: distRow.latitude,
                longitude: distRow.longitude,
                source: 'district_centroid',
                is_approximate: true
            };
        }
    }

    // CASE: Live Government Source Verification Requested
    // When live mode is requested, check if authorized institutional credentials exist.
    // In accordance with DATA_SOURCES.md, without institutional API credentials and because of statutory CAPTCHA protection,
    // the live government source is unavailable.
    // Crucially: SOURCE_UNAVAILABLE must NEVER become "No litigation found" or "no_record".
    if (mode === 'live' || checkLive === true) {
        const statusObj = getDataSourceStatus();
        if (!statusObj.live_gateways_active) {
            return {
                status: "source_unavailable",
                record_classification: RecordClassification.SOURCE_UNAVAILABLE,
                verified: false,
                is_demo: false,
                message: "Official source currently unavailable. Verification could not be completed.",
                official_notice: "Official source currently unavailable. Verification could not be completed.",
                reason: "Live official government API gateways (eCourts NJDG / TNREGINET / Tamil Nilam) are not accessible without authorized institutional credentials. Automated CAPTCHA bypassing is prohibited by statutory policy.",
                location: {
                    district: district || "Tamil Nadu",
                    taluk: taluk || "N/A",
                    village: village,
                    surveyNumber: cleanSurvey,
                    coordinates: coordinates
                },
                data_source_status: statusObj,
                next_steps: [
                    "Verify Patta / Chitta directly on Tamil Nadu e-Services (eservices.tn.gov.in)",
                    "Apply for an official Encumbrance Certificate at TNREGINET (tnreginet.gov.in)",
                    "Obtain certified Field Measurement Book (FMB) sketch from Taluk Revenue Office",
                    "Engage an enrolled advocate for manual title search at the jurisdictional Sub-Registrar Office"
                ],
                disclaimer: "This application provides information for preliminary due diligence and is not legal advice. Official source downtime or credential absence does not guarantee that a property is free from litigation."
            };
        }
    }

    // Query local database for parcel
    let sql = `
        SELECT p.*,
               v.id as village_id, v.name as village_name, v.name_ta as village_name_ta,
               v.latitude as vill_lat, v.longitude as vill_lng,
               t.name as taluk_name, t.name_ta as taluk_name_ta,
               d.name as district_name, d.name_ta as district_name_ta,
               d.latitude as dist_lat, d.longitude as dist_lng
        FROM land_parcels p
        JOIN villages v ON p.village_id = v.id
        JOIN taluks t ON v.taluk_id = t.id
        JOIN districts d ON v.district_id = d.id
        WHERE (LOWER(p.survey_number) = LOWER(?) OR LOWER(p.survey_number) = LOWER(?))
          AND (LOWER(v.name) LIKE ? OR LOWER(v.name_ta) LIKE ?)
    `;
    const params = [
        cleanSurvey,
        cleanSurvey.replace(/\s+/g, ''),
        `%${village.trim().toLowerCase()}%`,
        `%${village.trim().toLowerCase()}%`
    ];

    if (district && district.trim()) {
        sql += ` AND (LOWER(d.name) = LOWER(?) OR LOWER(d.name_ta) = LOWER(?))`;
        params.push(district.trim(), district.trim());
    }

    if (taluk && taluk.trim()) {
        sql += ` AND (LOWER(t.name) = LOWER(?) OR LOWER(t.name_ta) = LOWER(?))`;
        params.push(taluk.trim(), taluk.trim());
    }

    sql += ` LIMIT 1`;

    const parcelRow = database.prepare(sql).get(...params);

    if (parcelRow) {
        // Verified village centroid takes precedence when present in the registry.
        if (parcelRow.vill_lat != null && parcelRow.vill_lng != null) {
            coordinates = {
                latitude: parcelRow.vill_lat,
                longitude: parcelRow.vill_lng,
                source: 'village_centroid',
                is_approximate: true
            };
        } else if (parcelRow.dist_lat != null && parcelRow.dist_lng != null) {
            coordinates = {
                latitude: parcelRow.dist_lat,
                longitude: parcelRow.dist_lng,
                source: 'district_centroid',
                is_approximate: true
            };
        }
        // Otherwise coordinates remain the verified district centroid / TN center fallback above.
    }

    // CASE 1: No record found in index
    // Notice: NO_RECORD != VERIFIED (verified is strictly false, no fake records or clear certificates generated)
    if (!parcelRow) {
        return {
            status: "no_record",
            record_classification: RecordClassification.NO_RECORD,
            verified: false,
            is_demo: false,
            message: "No verified record found in public legal and revenue registries for this survey number.",
            location: {
                district: district || "Tamil Nadu",
                taluk: taluk || "N/A",
                village: village,
                surveyNumber: cleanSurvey,
                coordinates: coordinates
            },
            data_source_status: getDataSourceStatus(),
            next_steps: [
                "Verify Patta / Chitta directly on Tamil Nadu e-Services (eservices.tn.gov.in)",
                "Apply for a 30-year Encumbrance Certificate at TNREGINET (tnreginet.gov.in)",
                "Obtain certified Field Measurement Book (FMB) sketch from Taluk Revenue Office",
                "Engage an enrolled advocate for manual title search at the jurisdictional Sub-Registrar Office"
            ],
            disclaimer: "This application provides information for preliminary due diligence and is not legal advice. Absence of a result does not guarantee that a property is free from litigation."
        };
    }

    // CASE 2: Record Found -> Load Cases and Encumbrances
    const isDemo = Boolean(parcelRow.is_demo);
    const classification = isDemo ? RecordClassification.DEMO : RecordClassification.VERIFIED;
    const isVerified = isDemo ? false : true;

    // Build Provenance Structure for Ownership Record
    const ownerProvenance = buildProvenanceRecord({
        id: parcelRow.id,
        is_demo: isDemo,
        source_name: parcelRow.source_name || "Tamil Nadu Land Records Registry (e-Services)",
        source_type: parcelRow.source_type || "GOVERNMENT_LAND_RECORDS",
        source_reference: parcelRow.source_reference || parcelRow.patta_passbook_no || parcelRow.survey_number,
        source_url: parcelRow.source_url || "https://eservices.tn.gov.in",
        retrieved_at: parcelRow.retrieved_at || "2026-09-01T10:00:00.000Z",
        last_verified_at: parcelRow.last_verified_at || null,
        raw_reference: parcelRow.raw_reference || `TN-REV-${parcelRow.village_id}-${parcelRow.survey_number}`
    });

    const ownerRecord = {
        name: parcelRow.owner_name || "N/A",
        father_name: parcelRow.owner_father_name || "N/A",
        registration_date: parcelRow.registration_date || "N/A",
        ...ownerProvenance
    };

    const courtCaseRows = database.prepare(`
        SELECT * FROM court_cases WHERE parcel_id = ? ORDER BY id ASC
    `).all(parcelRow.id);

    const courtCasesWithHistory = courtCaseRows.map(c => {
        const history = database.prepare(`
            SELECT hearing_date, business_recorded, next_hearing_date, order_summary
            FROM case_history
            WHERE case_id = ?
            ORDER BY id ASC
        `).all(c.id);

        const isCaseDemo = Boolean(c.is_demo);
        const caseProvenance = buildProvenanceRecord({
            id: c.id,
            is_demo: isCaseDemo,
            source_name: c.source_name || "eCourts Services (NJDG)",
            source_type: c.source_type || "JUDICIAL_CAUSE_LIST",
            source_reference: c.source_reference || c.cnr_number || c.case_number,
            source_url: c.source_url || "https://ecourts.gov.in",
            retrieved_at: c.retrieved_at || "2026-08-28T09:30:00.000Z",
            last_verified_at: c.last_verified_at || null,
            raw_reference: c.raw_reference || c.cnr_number || c.case_number
        });

        return {
            ...c,
            ...caseProvenance,
            has_stay_injunction: Boolean(c.has_stay_injunction),
            last_updated_at: c.last_updated_at || c.last_verified_at,
            history: history
        };
    });

    const encumbranceRows = database.prepare(`
        SELECT * FROM encumbrances WHERE parcel_id = ? ORDER BY id ASC
    `).all(parcelRow.id);

    const encumbrances = encumbranceRows.map(e => {
        const isEncDemo = Boolean(e.is_demo);
        const encProvenance = buildProvenanceRecord({
            id: e.id,
            is_demo: isEncDemo,
            source_name: e.source_name || "TNREGINET",
            source_type: e.source_type || "SUB_REGISTRAR_REGISTRY",
            source_reference: e.source_reference || e.document_number,
            source_url: e.source_url || "https://tnreginet.gov.in",
            retrieved_at: e.retrieved_at || "2026-08-22T11:15:00.000Z",
            last_verified_at: e.last_verified_at || null,
            raw_reference: e.raw_reference || (e.sro_office ? `${e.sro_office}/${e.document_number}` : e.document_number)
        });

        return {
            ...e,
            ...encProvenance
        };
    });

    // Calculate deterministic risk
    const risk = calculateRisk(parcelRow, courtCasesWithHistory, encumbrances);

    return {
        status: isDemo ? "demo_record" : "verified_record",
        record_classification: classification,
        verified: isVerified,
        is_demo: isDemo,
        demo_notice: isDemo ? "DEMO DATA — SAMPLE RECORD FOR ILLUSTRATION ONLY" : null,
        data_source_status: getDataSourceStatus(),
        location: {
            district: parcelRow.district_name,
            district_ta: parcelRow.district_name_ta,
            taluk: parcelRow.taluk_name,
            taluk_ta: parcelRow.taluk_name_ta,
            village: parcelRow.village_name,
            village_ta: parcelRow.village_name_ta,
            surveyNumber: parcelRow.survey_number,
            coordinates: coordinates
        },
        parcel: {
            owner: ownerRecord,
            ownership_record: ownerRecord,
            land: {
                surveyNo: parcelRow.survey_number,
                subdivision: parcelRow.subdivision,
                extent: parcelRow.extent || "N/A",
                classification: parcelRow.classification || "N/A",
                marketValue: parcelRow.market_value_inr || "N/A",
                passbook: parcelRow.patta_passbook_no || "N/A",
                state: "Tamil Nadu"
            },
            source: {
                name: parcelRow.source_name || ownerProvenance.source_name,
                url: parcelRow.source_url || ownerProvenance.source_url,
                last_verified_at: parcelRow.last_verified_at || ownerProvenance.last_verified_at
            }
        },
        courtCases: courtCasesWithHistory,
        encumbrances: encumbrances,
        risk: risk,
        timeline: [
            {
                date: parcelRow.registration_date || "Registration",
                title: "Property Registration",
                desc: `Registered under deed in revenue records with passbook ${parcelRow.patta_passbook_no || 'N/A'}.`,
                dot: "success"
            },
            ...courtCasesWithHistory.map(c => ({
                date: c.filing_date,
                title: `${c.case_type} Filed`,
                desc: `${c.court_name} (${c.case_number}) — Status: ${c.current_status}.`,
                dot: c.has_stay_injunction ? "danger" : "warning"
            }))
        ],
        disclaimer: "This application provides information for preliminary due diligence and is not legal advice. Absence of a result does not guarantee that a property is free from litigation."
    };
}

module.exports = {
    RecordClassification,
    getDataSourceStatus,
    getDb,
    getDistricts,
    getTaluks,
    getVillages,
    getSurveyNumbers,
    searchLandParcel
};
