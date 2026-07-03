// Normalizes scanner findings into consistent subject/session/tier/resource
// metadata and builds stable slugs so subjects, papers, and assets can be
// upserted idempotently without creating duplicates.

'use strict';

const SUBJECT_KEY_MAP = {
  biology: 'biology',
  chemistry: 'chemistry',
  physics: 'physics',
  maths: 'maths',
  mathematics: 'maths',
  'combined science': 'combinedScience',
  'combined science: trilogy': 'combinedScience',
  'combined science: synergy': 'combinedScience',
  combinedscience: 'combinedScience'
};

const SESSION_VALUES = ['June', 'November', 'Sample', 'Specimen'];

const RESOURCE_TYPE_MAP = {
  question_paper: 'Question Paper',
  'question paper': 'Question Paper',
  mark_scheme: 'Mark Scheme',
  'mark scheme': 'Mark Scheme',
  insert: 'Insert',
  examiner_report: 'Examiner Report',
  'examiner report': 'Examiner Report',
  'examiner’s report': 'Examiner Report',
  answer_booklet: 'Answer Booklet',
  'answer booklet': 'Answer Booklet',
  formula_sheet: 'Formula Sheet',
  'formula sheet': 'Formula Sheet'
};

const ASSET_TYPE_BY_RESOURCE_TYPE = {
  'Question Paper': 'question_paper',
  'Mark Scheme': 'mark_scheme',
  Insert: 'insert',
  'Examiner Report': 'examiner_report',
  'Answer Booklet': 'answer_booklet',
  'Formula Sheet': 'formula_sheet'
};

function normalizeSubjectKey(rawSubject) {
  const key = String(rawSubject || '').trim().toLowerCase();
  return SUBJECT_KEY_MAP[key] || key.replace(/[^a-z0-9]+/g, '');
}

function normalizeSession(rawSession) {
  const value = String(rawSession || '').trim();
  const match = SESSION_VALUES.find(session => session.toLowerCase() === value.toLowerCase());
  return match || 'Unknown';
}

function normalizeTier(rawTier) {
  const value = String(rawTier || '').trim().toLowerCase();
  if (value.startsWith('found')) return 'Foundation';
  if (value.startsWith('high')) return 'Higher';
  return 'Not tiered';
}

function normalizeResourceType(rawType) {
  const key = String(rawType || '').trim().toLowerCase();
  return RESOURCE_TYPE_MAP[key] || 'Question Paper';
}

function assetTypeForResourceType(resourceType) {
  return ASSET_TYPE_BY_RESOURCE_TYPE[resourceType] || 'question_paper';
}

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function buildSubjectId({ qualification, examBoardSlug, subjectKey }) {
  return slugify(`${qualification}-${examBoardSlug}-${subjectKey}`);
}

function buildPaperId({ qualification, examBoardSlug, subjectKey, year, session, paperName }) {
  return slugify(`${qualification}-${examBoardSlug}-${subjectKey}-${session}-${year}-${paperName}`);
}

function buildAssetId({ paperId, resourceType }) {
  return slugify(`${paperId}-${resourceType}`);
}

module.exports = {
  normalizeSubjectKey,
  normalizeSession,
  normalizeTier,
  normalizeResourceType,
  assetTypeForResourceType,
  slugify,
  buildSubjectId,
  buildPaperId,
  buildAssetId
};
