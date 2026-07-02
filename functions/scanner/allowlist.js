// Official exam-board domain allowlist and SSRF-safety checks.
// Only URLs that pass every check here may ever be fetched by the scanner
// or written into Firestore as an APPROVED / OFFICIAL_DIRECT_PDF asset.

'use strict';

const OFFICIAL_DOMAINS_BY_BOARD = {
  AQA: ['aqa.org.uk', 'www.aqa.org.uk', 'filestore.aqa.org.uk'],
  EDEXCEL: ['qualifications.pearson.com', 'www.pearson.com'],
  OCR: ['ocr.org.uk', 'www.ocr.org.uk'],
  WJEC: ['wjec.co.uk', 'www.wjec.co.uk', 'eduqas.co.uk', 'www.eduqas.co.uk']
};

const ALL_OFFICIAL_DOMAINS = new Set(
  Object.values(OFFICIAL_DOMAINS_BY_BOARD).flat()
);

// Exam boards with a working scanner adapter. Others are recognised for the
// allowlist/domain model but intentionally disabled until an adapter ships.
const ENABLED_EXAM_BOARDS = new Set(['AQA']);

const BLOCKED_HOSTNAME_SUFFIXES = [
  'physicsandmathstutor.com',
  'mathsgenie.co.uk',
  'savemyexams.com',
  'revisionworld.com',
  'papacambridge.com'
];

const PRIVATE_IPV4_RANGES = [
  /^127\./,
  /^10\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^0\./
];

function normalizeHostname(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
}

function isIpLiteral(hostname) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
}

function isPrivateOrLoopbackIp(hostname) {
  if (hostname === 'localhost' || hostname === '::1' || hostname === '0.0.0.0') return true;
  if (PRIVATE_IPV4_RANGES.some(pattern => pattern.test(hostname))) return true;
  if (hostname.startsWith('fc') || hostname.startsWith('fd') || hostname.startsWith('fe80')) return true;
  return false;
}

function isAllowedDomain(hostname) {
  const normalized = normalizeHostname(hostname);
  return ALL_OFFICIAL_DOMAINS.has(normalized);
}

function isBlockedDomain(hostname) {
  const normalized = normalizeHostname(hostname);
  return BLOCKED_HOSTNAME_SUFFIXES.some(blocked => (
    normalized === blocked || normalized.endsWith(`.${blocked}`)
  ));
}

/**
 * SSRF + allowlist gate. Every outbound URL the scanner or validator ever
 * fetches must pass this before a network call is made.
 */
function assertSafeOfficialUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Malformed URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only https:// URLs are allowed.');
  }

  const hostname = normalizeHostname(parsed.hostname);

  if (isIpLiteral(hostname) && isPrivateOrLoopbackIp(hostname)) {
    throw new Error('Private or loopback IP addresses are not allowed.');
  }

  if (hostname === 'localhost' || isPrivateOrLoopbackIp(hostname)) {
    throw new Error('Localhost and private network hosts are not allowed.');
  }

  if (isBlockedDomain(hostname)) {
    throw new Error(`Domain "${hostname}" is on the blocked third-party list.`);
  }

  if (!isAllowedDomain(hostname)) {
    throw new Error(`Domain "${hostname}" is not on the official exam-board allowlist.`);
  }

  return parsed;
}

function getExamBoardDomains(examBoardSlug) {
  const key = String(examBoardSlug || '').toUpperCase();
  return OFFICIAL_DOMAINS_BY_BOARD[key] || [];
}

function isExamBoardEnabled(examBoardSlug) {
  return ENABLED_EXAM_BOARDS.has(String(examBoardSlug || '').toUpperCase());
}

module.exports = {
  OFFICIAL_DOMAINS_BY_BOARD,
  ENABLED_EXAM_BOARDS,
  isAllowedDomain,
  isBlockedDomain,
  assertSafeOfficialUrl,
  getExamBoardDomains,
  isExamBoardEnabled,
  normalizeHostname
};
