-- ============================================
-- LandGuard Database Schema
-- Tamil Nadu Land Due Diligence & Court Cases
-- ============================================

PRAGMA foreign_keys = ON;

-- 1. Districts (All 38 Districts of Tamil Nadu)
CREATE TABLE IF NOT EXISTS districts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    name_ta TEXT,
    code TEXT,
    state TEXT DEFAULT 'Tamil Nadu',
    latitude REAL,
    longitude REAL
);

-- 2. Taluks / Sub-districts
CREATE TABLE IF NOT EXISTS taluks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    district_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    name_ta TEXT,
    code TEXT,
    FOREIGN KEY (district_id) REFERENCES districts (id) ON DELETE CASCADE,
    UNIQUE(district_id, name)
);

-- 3. Revenue Villages
CREATE TABLE IF NOT EXISTS villages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    taluk_id INTEGER NOT NULL,
    district_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    name_ta TEXT,
    code TEXT,
    vlist_url TEXT,
    latitude REAL,
    longitude REAL,
    FOREIGN KEY (taluk_id) REFERENCES taluks (id) ON DELETE CASCADE,
    FOREIGN KEY (district_id) REFERENCES districts (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_villages_name ON villages (name);
CREATE INDEX IF NOT EXISTS idx_villages_taluk ON villages (taluk_id);
CREATE INDEX IF NOT EXISTS idx_villages_district ON villages (district_id);

-- 4. Land Parcels (Survey Numbers)
CREATE TABLE IF NOT EXISTS land_parcels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    village_id INTEGER NOT NULL,
    survey_number TEXT NOT NULL,
    subdivision TEXT DEFAULT '',
    extent TEXT,
    classification TEXT DEFAULT 'Agricultural',
    market_value_inr TEXT,
    patta_passbook_no TEXT,
    owner_name TEXT,
    owner_father_name TEXT,
    registration_date TEXT,
    is_demo INTEGER DEFAULT 0,
    source_name TEXT DEFAULT 'Tamil Nadu Land Records Registry (e-Services)',
    source_type TEXT DEFAULT 'GOVERNMENT_LAND_RECORDS',
    source_reference TEXT,
    source_url TEXT DEFAULT 'https://eservices.tn.gov.in',
    retrieved_at TEXT,
    last_verified_at TEXT,
    verification_status TEXT DEFAULT 'DEMO',
    confidence REAL DEFAULT 1.0,
    raw_reference TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (village_id) REFERENCES villages (id) ON DELETE CASCADE,
    UNIQUE(village_id, survey_number)
);

CREATE INDEX IF NOT EXISTS idx_parcels_survey ON land_parcels (village_id, survey_number);

-- 5. Court Cases
CREATE TABLE IF NOT EXISTS court_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parcel_id INTEGER NOT NULL,
    case_number TEXT NOT NULL,
    cnr_number TEXT,
    court_name TEXT NOT NULL,
    case_type TEXT NOT NULL,
    filing_date TEXT,
    petitioner TEXT NOT NULL,
    respondent TEXT NOT NULL,
    current_status TEXT NOT NULL,
    judge_bench TEXT,
    has_stay_injunction INTEGER DEFAULT 0,
    case_summary TEXT,
    source_name TEXT DEFAULT 'eCourts Services (NJDG)',
    source_type TEXT DEFAULT 'JUDICIAL_CAUSE_LIST',
    source_reference TEXT,
    source_url TEXT DEFAULT 'https://ecourts.gov.in',
    retrieved_at TEXT,
    last_updated_at TEXT,
    last_verified_at TEXT,
    verification_status TEXT DEFAULT 'DEMO',
    confidence REAL DEFAULT 1.0,
    raw_reference TEXT,
    is_demo INTEGER DEFAULT 0,
    FOREIGN KEY (parcel_id) REFERENCES land_parcels (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cases_parcel ON court_cases (parcel_id);

-- 6. Case History (Hearings & Proceedings)
CREATE TABLE IF NOT EXISTS case_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id INTEGER NOT NULL,
    hearing_date TEXT NOT NULL,
    business_recorded TEXT,
    next_hearing_date TEXT,
    order_summary TEXT,
    FOREIGN KEY (case_id) REFERENCES court_cases (id) ON DELETE CASCADE
);

-- 7. Encumbrances (Registered Mortgages, Liens, Attachments)
CREATE TABLE IF NOT EXISTS encumbrances (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parcel_id INTEGER NOT NULL,
    document_number TEXT,
    execution_date TEXT,
    registration_date TEXT,
    nature_of_deed TEXT NOT NULL,
    executant TEXT,
    claimant TEXT,
    mortgage_amount_inr TEXT,
    status TEXT DEFAULT 'Active',
    sro_office TEXT,
    source_name TEXT DEFAULT 'TNREGINET',
    source_type TEXT DEFAULT 'SUB_REGISTRAR_REGISTRY',
    source_reference TEXT,
    source_url TEXT DEFAULT 'https://tnreginet.gov.in',
    retrieved_at TEXT,
    last_verified_at TEXT,
    verification_status TEXT DEFAULT 'DEMO',
    confidence REAL DEFAULT 1.0,
    raw_reference TEXT,
    is_demo INTEGER DEFAULT 0,
    FOREIGN KEY (parcel_id) REFERENCES land_parcels (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_encumbrances_parcel ON encumbrances (parcel_id);

-- 8. Search History (per-user; anonymous cookie identity)
-- Stores only user-submitted search parameters + server-computed
-- result status/risk score. No owner/case/sensitive legal data.
CREATE TABLE IF NOT EXISTS search_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    district TEXT NOT NULL,
    taluk TEXT NOT NULL,
    village TEXT NOT NULL,
    survey_number TEXT NOT NULL,
    result_status TEXT NOT NULL,
    risk_score INTEGER,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_search_history_user ON search_history (user_id, created_at DESC, id DESC);

-- 9. Litigation Alert Subscriptions (optional monitoring)
-- Scope: district required; taluk/village/survey number narrow it.
-- Alerts fire only for NEW verified case references from authorized
-- sources (never demo/fabricated). See docs/LITIGATION_MONITORING.md.
CREATE TABLE IF NOT EXISTS litigation_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    contact_email TEXT,
    district TEXT NOT NULL,
    taluk TEXT,
    village TEXT,
    survey_number TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    baseline_done INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_checked_at TEXT,
    last_status TEXT
);
CREATE INDEX IF NOT EXISTS idx_litigation_subs_user ON litigation_subscriptions (user_id, is_active);
CREATE INDEX IF NOT EXISTS idx_litigation_subs_active ON litigation_subscriptions (is_active);

-- Baseline of case references already known to a subscription, so
-- pre-existing cases do not alert; only newly appearing ones do.
CREATE TABLE IF NOT EXISTS litigation_seen_refs (
    subscription_id INTEGER NOT NULL REFERENCES litigation_subscriptions(id) ON DELETE CASCADE,
    case_reference TEXT NOT NULL,
    source TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    PRIMARY KEY (subscription_id, case_reference, source)
);

CREATE TABLE IF NOT EXISTS litigation_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subscription_id INTEGER NOT NULL REFERENCES litigation_subscriptions(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    district TEXT NOT NULL,
    taluk TEXT,
    village TEXT,
    survey_number TEXT,
    source TEXT NOT NULL,
    case_reference TEXT NOT NULL,
    case_summary TEXT,
    detected_at TEXT NOT NULL,
    delivery_status TEXT NOT NULL DEFAULT 'pending',
    delivery_detail TEXT,
    UNIQUE (subscription_id, case_reference, source)
);
CREATE INDEX IF NOT EXISTS idx_litigation_alerts_user ON litigation_alerts (user_id, detected_at DESC, id DESC);
