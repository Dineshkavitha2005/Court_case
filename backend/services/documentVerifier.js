/**
 * LandGuard — Document Verification Service
 *
 * Secure document upload handling, validation, text extraction from
 * supported document formats, and comparison of extracted data
 * against the LandGuard registry.
 *
 * HARD INVARIANTS:
 *  - No executable files are ever accepted.
 *  - No missing information is ever invented; absent fields are
 *    reported as "Not found in document".
 *  - Documents are never persisted to disk (in-memory only).
 *  - No legal conclusion is derived from OCR/extraction alone.
 */

const {
    searchLandParcel
} = require('./legalDataService');

// ============================================
// Configuration
// ============================================

// Supported document types: allowed filename extensions and MIME types.
const SUPPORTED_DOCUMENT_TYPES = [
    {
        id: 'ENCUMBRANCE_CERTIFICATE',
        label: 'Encumbrance Certificate',
        extensions: ['.pdf', '.txt'],
        mimeTypes: ['application/pdf', 'text/plain']
    },
    {
        id: 'PATTA_CHITTA',
        label: 'Patta/Chitta document',
        extensions: ['.pdf', '.txt'],
        mimeTypes: ['application/pdf', 'text/plain']
    },
    {
        id: 'SALE_DEED',
        label: 'Sale deed',
        extensions: ['.pdf', '.txt'],
        mimeTypes: ['application/pdf', 'text/plain']
    },
    {
        id: 'COURT_DOCUMENT',
        label: 'Court document',
        extensions: ['.pdf', '.txt'],
        mimeTypes: ['application/pdf', 'text/plain']
    }
];

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

// Extensions that are never allowed, even if guessed from the MIME type.
const EXECUTABLE_EXTENSIONS = new Set([
    '.exe', '.bat', '.cmd', '.com', '.msi', '.scr', '.sh', '.ps1',
    '.jar', '.vbs', '.vbe', '.lnk', '.sys', '.dll', '.apk', '.rpm'
]);

// Filename safety: reject traversal / control characters.
const UNSAFE_FILENAME_PATTERN = /[<>:"|?*]|[\u0000-\u001f]/;

// ============================================
// Validation
// ============================================

function isExecutableFile(filename) {
    if (!filename || typeof filename !== 'string') return false;
    const lower = filename.toLowerCase();
    return EXECUTABLE_EXTENSIONS.has(pathExt(lower));
}

function pathExt(filename) {
    const idx = filename.lastIndexOf('.');
    return idx === -1 ? '' : filename.slice(idx).toLowerCase();
}

function isSafeFilename(filename) {
    if (!filename || typeof filename !== 'string') return false;
    if (filename.includes('\0') || filename.includes('/')) return false;
    if (filename !== filename.trim()) return false;
    if (UNSAFE_FILENAME_PATTERN.test(filename)) return false;
    return filename.trim().length > 0;
}

function validateDocumentUpload({ filename, mimeType, size, documentType }) {
    const errors = [];

    if (!isSafeFilename(filename)) {
        errors.push('Invalid filename.');
    }
    if (isExecutableFile(filename)) {
        errors.push('Executable files are not allowed.');
    }
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
        errors.push('Invalid file size.');
    } else if (size > MAX_FILE_SIZE) {
        errors.push('File exceeds the maximum allowed size of 5 MB.');
    }
    if (typeof mimeType !== 'string' || mimeType.trim() === '') {
        errors.push('MIME type is required.');
    }

    if (!errors.length) {
        const ext = pathExt(String(filename).toLowerCase());
        const supportedExtension = SUPPORTED_DOCUMENT_TYPES.some(t => t.extensions.includes(ext));
        const supportedMime = SUPPORTED_DOCUMENT_TYPES.some(t => t.mimeTypes.includes(String(mimeType).toLowerCase()));
        if (!supportedExtension) {
            errors.push('Unsupported file type.');
        }
        if (!supportedMime) {
            errors.push('Unsupported MIME type.');
        }
    }

    // Client-declared document type (optional); must be one of the supported ids.
    let resolvedTypeId = null;
    if (documentType && typeof documentType === 'string') {
        const normalized = String(documentType).trim().toUpperCase().replace(/\s+/g, '_');
        const valid = SUPPORTED_DOCUMENT_TYPES.some(t => t.id === normalized);
        if (!valid) {
            errors.push('Unsupported document type.');
        } else {
            resolvedTypeId = normalized;
        }
    }
    // Fall back to extension-based detection if client did not declare a type.
    if (!resolvedTypeId && !errors.length) {
        const ext = pathExt(String(filename).toLowerCase());
        const type = SUPPORTED_DOCUMENT_TYPES.find(t => t.extensions.includes(ext));
        resolvedTypeId = type ? type.id : null;
    }

    if (!errors.length) {
        return { ok: true, errors: [], value: { filename: String(filename), mimeType: String(mimeType).toLowerCase(), size, typeId: resolvedTypeId } };
    }

    return { ok: false, errors };
}

// ============================================
// Extraction (parsing)
// ============================================

function extractTextFromBuffer(buffer, filename) {
    if (!buffer || !buffer.length) return '';
    const ext = pathExt(String(filename || '').toLowerCase());

    if (ext === '.txt' || ext === '.text') {
        // Decode as UTF-8 with replacement to survive binary garbage.
        return buffer.toString('utf8');
    }

    // For PDFs, perform a conservative text extraction: pull literal
    // strings from content streams. This is best-effort only.
    if (ext === '.pdf') {
        return extractPdfText(buffer.toString('latin1'));
    }

    return '';
}

function extractPdfText(content) {
    // Conservative: extract text between parentheses and from simple
    // Tj/TJ operators. Never invents content.
    let text = '';
    const re = /\((?:[^()\\]|\\.)*\)/g;
    let m;
    while ((m = re.exec(content)) !== null) {
        text += m[0].slice(1, -1).replace(/\\([()\\])/g, '$1');
        text += ' ';
    }
    return text;
}

// Regex helpers for known TN registry patterns.
const SURVEY_NUMBER_PATTERN = /\b(\d{1,3}\s*\/\s*\d+[A-Za-z0-9]*)/g;
const DATE_PATTERN = /(\d{1,2}\s*[-\/]\s?\d{1,2}\s*[-\/]\s?\d{2,4})/;
const OWNER_LABEL_PATTERN = /(?:Owner|Registered by|Titleholder|Executor)\s*[:\-]?\s*([A-Za-z][A-Za-z .\-]{2,60})/i;
const CASE_REF_PATTERN = /(?:Case|O\.S\.?|CNR|Case No\.?|Case Number)\s*(?:No\.?|Number)?\s*[:#]?\s*([A-Za-z0-9\/\-]+)/i;

function extractSurveyNumbers(text) {
    const out = [];
    let m;
    const re = new RegExp(SURVEY_NUMBER_PATTERN.source, 'g');
    while ((m = re.exec(text)) !== null) {
        out.push(m[1].replace(/\s+/g, ''));
    }
    return out;
}

function extractDocumentDate(text) {
    if (!text) return null;
    const m = text.match(DATE_PATTERN);
    return m ? m[1] : null;
}

function extractOwnerName(text) {
    if (!text) return null;
    const m = text.match(OWNER_LABEL_PATTERN);
    if (!m) return null;
    // Clean up common noise.
    return m[1].replace(/\s{2,}/g, ' ').trim();
}

function extractCaseReferences(text) {
    if (!text) return [];
    const out = [];
    let m;
    const re = new RegExp(CASE_REF_PATTERN.source, 'gi');
    while ((m = re.exec(text)) !== null) {
        if (!out.includes(m[1])) out.push(m[1]);
    }
    return out;
}

function extractEncumbranceInformation(text) {
    if (!text) return null;
    const lower = text.toLowerCase();
    // Match deed-related encumbrance terms; avoid false positives from
    // document type labels such as "Encumbrance Certificate".
    const found = ['mortgage', 'lien', 'hypothec', 'attachment'].filter(k => lower.includes(k));
    if (!found.length) return null;
    return found;
}

// Field extraction against known registry names.
function extractDocumentInfo(text, knownVillages, knownTaluks, knownDistricts) {
    // known* are arrays of names for exact matching.
    const info = {
        surveyNumber: null,
        village: null,
        taluk: null,
        district: null,
        ownerName: null,
        registrationDetails: null,
        documentDate: null,
        caseReferences: [],
        encumbranceInformation: null
    };

    if (!text) return info;

    const surveys = extractSurveyNumbers(text);
    if (surveys.length) info.surveyNumber = surveys[0];

    // Village / taluk / district: match known registry names exactly.
    for (const v of (knownVillages || [])) {
        if (new RegExp(escapeRegex(v), 'i').test(text)) {
            info.village = v;
            break;
        }
    }
    for (const t of (knownTaluks || [])) {
        if (new RegExp(escapeRegex(t), 'i').test(text)) {
            info.taluk = t;
            break;
        }
    }
    for (const d of (knownDistricts || [])) {
        if (new RegExp(escapeRegex(d), 'i').test(text)) {
            info.district = d;
            break;
        }
    }

    info.ownerName = extractOwnerName(text);
    info.documentDate = extractDocumentDate(text);
    info.caseReferences = extractCaseReferences(text);
    info.encumbranceInformation = extractEncumbranceInformation(text);

    // Registration details: capture the first non-empty labelled line.
    const regMatch = text.match(/(?:Registration|Registered|Deed|Passbook)\s*(?:No\.?|Number)?\s*[:\-]?\s*([^\r\n]+)/i);
    if (regMatch) info.registrationDetails = regMatch[1].trim();

    return info;
}

function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ============================================
// Registry comparison
// ============================================

// Display value used when information is absent.
const NOT_FOUND_TEXT = 'Not found in document';

function compareExtractedWithRegistry(extracted, searchContext) {
    // searchContext: { district, taluk, village, surveyNumber }
    const result = {
        matches: [],
        mismatches: [],
        registryFound: false,
        extractedSummary: {
            surveyNumber: extracted.surveyNumber || NOT_FOUND_TEXT,
            village: extracted.village || NOT_FOUND_TEXT,
            taluk: extracted.taluk || NOT_FOUND_TEXT,
            district: extracted.district || NOT_FOUND_TEXT,
            ownerName: extracted.ownerName || NOT_FOUND_TEXT,
            documentDate: extracted.documentDate || NOT_FOUND_TEXT,
            caseReferences: extracted.caseReferences.length ? extracted.caseReferences.join(', ') : NOT_FOUND_TEXT,
            encumbranceInformation: extracted.encumbranceInformation ? extracted.encumbranceInformation.join(', ') : NOT_FOUND_TEXT,
            registrationDetails: extracted.registrationDetails || NOT_FOUND_TEXT
        }
    };

    // Attempt registry lookup only if survey number is known.
    if (extracted.surveyNumber) {
        const params = searchContext || {};
        const lookup = searchLandParcel({
            district: extracted.district || params.district || undefined,
            taluk: extracted.taluk || params.taluk || undefined,
            village: extracted.village || params.village || undefined,
            surveyNumber: extracted.surveyNumber
        });

        if (lookup && (lookup.status === 'demo_record' || lookup.status === 'verified_record')) {
            result.registryFound = true;
            // Compare extracted fields against registry record.
            compareField(result, 'surveyNumber', extracted.surveyNumber, lookup.location && lookup.location.surveyNumber, 'exact');
            compareField(result, 'village', extracted.village, lookup.location && lookup.location.village, 'exact');
            compareField(result, 'taluk', extracted.taluk, lookup.location && lookup.location.taluk, 'exact');
            compareField(result, 'district', extracted.district, lookup.location && lookup.location.district, 'exact');
            compareField(result, 'ownerName', extracted.ownerName, lookup.parcel && lookup.parcel.owner ? lookup.parcel.owner.name : null, 'exact');
            compareField(result, 'caseReferences', extracted.caseReferences.length ? extracted.caseReferences.join(', ') : null, lookup.courtCases && lookup.courtCases.length ? lookup.courtCases.map(c => c.case_number).join(', ') : null, 'contains');
            compareField(result, 'encumbranceInformation', extracted.encumbranceInformation ? extracted.encumbranceInformation.join(', ') : null, lookup.encumbrances && lookup.encumbrances.length ? lookup.encumbrances.map(e => e.nature_of_deed).join(', ') : null, 'contains');
        }
    }

    return result;
}

function compareField(result, field, extracted, registry, mode) {
    if (extracted === null || extracted === undefined || extracted === '') {
        // Nothing extracted: nothing to compare.
        return;
    }
    if (registry === null || registry === undefined || registry === '') {
        result.mismatches.push({ field, extracted, registry: null, status: 'mismatch' });
        return;
    }
    if (mode === 'exact') {
        const eq = String(extracted).trim().toLowerCase() === String(registry).trim().toLowerCase();
        if (eq) {
            result.matches.push({ field, extracted, registry });
        } else {
            result.mismatches.push({ field, extracted, registry, status: 'mismatch' });
        }
    } else {
        // 'contains': registry list must contain the extracted entry.
        const list = Array.isArray(registry) ? registry : String(registry).split(',').map(s => s.trim()).filter(Boolean);
        const entry = String(extracted).trim();
        if (list.some(x => x.toLowerCase() === entry.toLowerCase() || x.toLowerCase().includes(entry.toLowerCase()))) {
            result.matches.push({ field, extracted, registry });
        } else {
            result.mismatches.push({ field, extracted, registry, status: 'mismatch' });
        }
    }
}

// ============================================
// Module exports
// ============================================

module.exports = {
    SUPPORTED_DOCUMENT_TYPES,
    MAX_FILE_SIZE,
    isExecutableFile,
    isSafeFilename,
    validateDocumentUpload,
    extractTextFromBuffer,
    extractDocumentInfo,
    compareExtractedWithRegistry,
    NOT_FOUND_TEXT
};
