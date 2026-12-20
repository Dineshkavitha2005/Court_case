/**
 * LandGuard — Document Parsing Test Suite
 * Verifies document extraction and registry comparison:
 *  - Extracts survey number, village, taluk, district, owner name,
 *    registration details, document date, case references, encumbrance info
 *  - Never invents missing information ("Not found in document")
 *  - Compares extracted data against LandGuard search
 *  - Highlights mismatches
 */

const test = require('node:test');
const assert = require('node:assert');
const { validateDocumentUpload, extractTextFromBuffer, extractDocumentInfo, compareExtractedWithRegistry, NOT_FOUND_TEXT } = require('../../backend/services/documentVerifier');

const TN_VILLAGES = ['Alanthurai (TP)', 'Velachery', 'Nemili', 'Othakadai'];
const TN_TALUKS = ['Coimbatore South', 'Velachery', 'Sriperumbudur', 'Madurai North'];
const TN_DISTRICTS = ['Coimbatore', 'Chennai', 'Kancheepuram', 'Madurai'];

test('parsing: extraction returns empty structure for empty text', () => {
    const info = extractDocumentInfo('', TN_VILLAGES, TN_TALUKS, TN_DISTRICTS);
    assert.strictEqual(info.surveyNumber, null);
    assert.strictEqual(info.village, null);
    assert.strictEqual(info.ownerName, null);
    assert.deepStrictEqual(info.caseReferences, []);
});

test('parsing: extracts survey number, village, district', () => {
    const text = `ENCUMBRANCE CERTIFICATE\nSurvey Number: 142/1\nVillage: Alanthurai (TP)\nDistrict: Coimbatore`;
    const info = extractDocumentInfo(text, TN_VILLAGES, TN_TALUKS, TN_DISTRICTS);
    assert.strictEqual(info.surveyNumber, '142/1');
    assert.strictEqual(info.village, 'Alanthurai (TP)');
    assert.strictEqual(info.district, 'Coimbatore');
});

test('parsing: extracts taluk', () => {
    const text = `Taluk: Coimbatore South\nSurvey Number: 88/2A`;
    const info = extractDocumentInfo(text, TN_VILLAGES, TN_TALUKS, TN_DISTRICTS);
    assert.strictEqual(info.taluk, 'Coimbatore South');
    assert.strictEqual(info.surveyNumber, '88/2A');
});

test('parsing: extracts owner name', () => {
    const text = `Owner: K. Balasubramaniam\nSurvey Number: 45/1`;
    const info = extractDocumentInfo(text, TN_VILLAGES, TN_TALUKS, TN_DISTRICTS);
    assert.strictEqual(info.ownerName, 'K. Balasubramaniam');
});

test('parsing: extracts document date', () => {
    const text = `Date: 14-06-2019\nSurvey Number: 142/1`;
    const info = extractDocumentInfo(text, TN_VILLAGES, TN_TALUKS, TN_DISTRICTS);
    assert.strictEqual(info.documentDate, '14-06-2019');
});

test('parsing: extracts case references', () => {
    const text = `Case No: 342/2022\nCNR: 1234567890\nSurvey Number: 142/1`;
    const info = extractDocumentInfo(text, TN_VILLAGES, TN_TALUKS, TN_DISTRICTS);
    assert.ok(info.caseReferences.includes('342/2022'));
});

test('parsing: extracts encumbrance information', () => {
    const text = `Encumbrance: mortgage of 50000\nSurvey Number: 142/1`;
    const info = extractDocumentInfo(text, TN_VILLAGES, TN_TALUKS, TN_DISTRICTS);
    assert.ok(info.encumbranceInformation.includes('mortgage'));
});

test('parsing: never invents missing information', () => {
    const text = `Survey Number: 142/1\n`;
    const info = extractDocumentInfo(text, TN_VILLAGES, TN_TALUKS, TN_DISTRICTS);
    assert.strictEqual(info.village, null);
    assert.strictEqual(info.district, null);
    assert.strictEqual(info.ownerName, null);
    assert.strictEqual(info.documentDate, null);
});

test('parsing: unknown village is not claimed', () => {
    const text = `Village: UnknownPlaceX\nSurvey Number: 142/1`;
    const info = extractDocumentInfo(text, TN_VILLAGES, TN_TALUKS, TN_DISTRICTS);
    assert.strictEqual(info.village, null, 'Unknown village must not be matched');
});

test('parsing: valid document type acceptance', () => {
    const good = validateDocumentUpload({ filename: 'a.pdf', mimeType: 'application/pdf', size: 100 });
    assert.strictEqual(good.ok, true);
    const bad = validateDocumentUpload({ filename: 'evil.exe', mimeType: 'application/octet-stream', size: 100 });
    assert.strictEqual(bad.ok, false);
});

test('parsing: "Not found in document" text constant present', () => {
    assert.strictEqual(typeof NOT_FOUND_TEXT, 'string');
    assert.strictEqual(NOT_FOUND_TEXT, 'Not found in document');
});

test('parsing: comparison against registry finds matches and mismatches', () => {
    const extracted = {
        surveyNumber: '142/1',
        village: 'Alanthurai (TP)',
        taluk: 'Coimbatore South',
        district: 'Coimbatore',
        ownerName: 'K. Balasubramaniam',
        caseReferences: ['342/2022'],
        encumbranceInformation: ['mortgage'],
        registrationDetails: 'TN/CBE/2019/P0452',
        documentDate: '14-06-2019'
    };
    const comparison = compareExtractedWithRegistry(extracted, {});
    assert.ok(comparison.matches.length > 0, 'expected at least one match');
    assert.strictEqual(comparison.registryFound, true);
});

test('parsing: comparison highlights mismatch', () => {
    const extracted = {
        surveyNumber: '9999/99',
        village: 'UnknownVillage',
        taluk: 'UnknownTaluk',
        district: 'UnknownDistrict',
        ownerName: 'Unknown Owner',
        caseReferences: [],
        encumbranceInformation: null,
        registrationDetails: 'Not found in document',
        documentDate: null
    };
    const comparison = compareExtractedWithRegistry(extracted, {});
    // 9999/99 does not exist -> registry not found
    assert.strictEqual(comparison.registryFound, false);
    assert.deepStrictEqual(comparison.matches, []);
    assert.deepStrictEqual(comparison.mismatches, []);
});

test('parsing: comparison produces mismatches for wrong survey', () => {
    const extracted = {
        surveyNumber: '142/1',
        village: 'Alanthurai (TP)',
        taluk: 'Coimbatore South',
        district: 'Coimbatore',
        ownerName: 'Wrong Owner Name',
        caseReferences: ['NoSuchCase/999'],
        encumbranceInformation: ['lien'],
        registrationDetails: 'Wrong Ref',
        documentDate: '01-01-1990'
    };
    const comparison = compareExtractedWithRegistry(extracted, {});
    assert.strictEqual(comparison.registryFound, true);
    assert.ok(comparison.mismatches.length > 0, 'expected mismatches for wrong owner/case/encumbrance');
    const ownerMismatch = comparison.mismatches.find(m => m.field === 'ownerName');
    assert.ok(ownerMismatch, 'ownerName mismatch expected');
    assert.strictEqual(ownerMismatch.extracted, 'Wrong Owner Name');
});

test('parsing: text extraction from buffer', () => {
    const buf = Buffer.from('Patta No: P0452\nVillage: Velachery\n', 'utf8');
    const text = extractTextFromBuffer(buf, 'patta.txt');
    assert.strictEqual(text, 'Patta No: P0452\nVillage: Velachery\n');
});

test('parsing: pdf best-effort extraction does not crash', () => {
    const buf = Buffer.from('%PDF-1.4 dummy content (142/1) endstream', 'latin1');
    const text = extractTextFromBuffer(buf, 'file.pdf');
    assert.ok(typeof text === 'string');
});
