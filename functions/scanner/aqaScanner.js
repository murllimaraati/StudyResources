// AQA GCSE past-paper adapter. Scans official AQA "assessment resources"
// pages for a subject, extracts candidate filestore.aqa.org.uk PDF links,
// validates them, and normalizes them into scannerResults-shaped records.
//
// AQA's public site markup can change over time. This adapter parses
// generic <a href> link + surrounding text patterns rather than depending
// on brittle CSS selectors, and falls back to filename parsing
// (AQA's filestore filenames follow a stable "SPEC-PAPER-TYPE-SESSION"
// convention, e.g. AQA-84611F-QP-JUN23.PDF) when link text is ambiguous.

'use strict';

const cheerio = require('cheerio');
const { assertSafeOfficialUrl, isAllowedDomain } = require('./allowlist');
const { validateOfficialUrl } = require('./urlValidator');
const { classifyCandidateLink } = require('./assetClassifier');
const {
  normalizeSubjectKey,
  normalizeSession,
  normalizeTier,
  slugify
} = require('./normalizer');

// GCSE subjects supported in the first release. Each maps to AQA's public
// specification code and assessment-resources page.
const AQA_GCSE_SUBJECTS = {
  biology: {
    subjectName: 'Biology',
    specificationCode: '8461',
    resourcesUrl: 'https://www.aqa.org.uk/subjects/science/gcse/biology-8461/assessment-resources'
  },
  chemistry: {
    subjectName: 'Chemistry',
    specificationCode: '8462',
    resourcesUrl: 'https://www.aqa.org.uk/subjects/science/gcse/chemistry-8462/assessment-resources'
  },
  physics: {
    subjectName: 'Physics',
    specificationCode: '8463',
    resourcesUrl: 'https://www.aqa.org.uk/subjects/science/gcse/physics-8463/assessment-resources'
  },
  maths: {
    subjectName: 'Maths',
    specificationCode: '8300',
    resourcesUrl: 'https://www.aqa.org.uk/subjects/mathematics/gcse/mathematics-8300/assessment-resources'
  },
  combinedScience: {
    subjectName: 'Combined Science',
    specificationCode: '8464',
    resourcesUrl: 'https://www.aqa.org.uk/subjects/science/gcse/combined-science-trilogy-8464/assessment-resources'
  }
};

const MONTH_CODE_TO_SESSION = {
  jun: 'June',
  nov: 'November',
  jan: 'November', // legacy January series folded into "November" bucket if seen
  spec: 'Specimen',
  sam: 'Sample'
};

function isSupportedSubject(subjectKey) {
  return Object.prototype.hasOwnProperty.call(AQA_GCSE_SUBJECTS, subjectKey);
}

function getSupportedSubjectKeys() {
  return Object.keys(AQA_GCSE_SUBJECTS);
}

// Parses AQA filestore filenames such as "AQA-84611F-QP-JUN23.PDF" into
// paper number / tier / session / year, when link text alone is ambiguous.
function parseAqaFilename(url) {
  const filename = decodeURIComponent(String(url).split('/').pop() || '');
  const match = filename.match(
    /AQA-(\d{4,6})-?([12])?([FH])?-([A-Z]{2,4})-([A-Za-z]{3})(\d{2})/i
  );

  if (!match) return null;

  const [, , paperNumberRaw, tierLetter, , monthCode, yearShort] = match;
  const tier = tierLetter === 'F' ? 'Foundation' : tierLetter === 'H' ? 'Higher' : 'Not tiered';
  const session = MONTH_CODE_TO_SESSION[monthCode.toLowerCase()] || 'Unknown';
  const year = yearShort ? `20${yearShort}` : 'Unknown';
  const paperNumber = paperNumberRaw ? `Paper ${paperNumberRaw}` : 'Paper 1';

  return { paperNumber, tier, session, year };
}

function extractCandidateLinks(html, baseUrl) {
  const $ = cheerio.load(html);
  const candidates = [];

  $('a[href]').each((_, element) => {
    const href = $(element).attr('href');
    if (!href) return;

    let resolvedUrl;
    try {
      resolvedUrl = new URL(href, baseUrl).toString();
    } catch {
      return;
    }

    let hostname;
    try {
      hostname = new URL(resolvedUrl).hostname;
    } catch {
      return;
    }

    if (!isAllowedDomain(hostname)) return;
    if (!/\.pdf(\?|$)/i.test(resolvedUrl)) return;

    candidates.push({
      url: resolvedUrl,
      text: $(element).text().trim()
    });
  });

  return candidates;
}

async function fetchAssessmentResourcesPage(resourcesUrl) {
  assertSafeOfficialUrl(resourcesUrl);
  const response = await fetch(resourcesUrl, {
    method: 'GET',
    redirect: 'follow',
    headers: { 'User-Agent': 'StudyResourceLinkScanner/1.0 (+official-source-validation)' }
  });

  if (!response.ok) {
    throw new Error(`Could not load AQA assessment resources page (HTTP ${response.status}).`);
  }

  return response.text();
}

function buildSeriesTitle(session, year) {
  return `${session} ${year}`;
}

function buildPaperName(paperNumber, tier) {
  return tier === 'Not tiered' ? paperNumber : `${paperNumber} ${tier}`;
}

/**
 * Run the AQA GCSE scan for one subject. Returns an array of
 * scannerResults-shaped plain objects. Does not write to Firestore itself —
 * the caller (startPastPaperScan) owns persistence so it can attach jobId,
 * requestedBy, and timestamps.
 */
async function runAqaGcseScan({ subjectKey, yearFrom, yearTo, assetTypes }) {
  const normalizedSubjectKey = normalizeSubjectKey(subjectKey) || subjectKey;

  if (!isSupportedSubject(normalizedSubjectKey)) {
    throw new Error(`Subject "${subjectKey}" is not yet supported by the AQA GCSE scanner.`);
  }

  const subjectConfig = AQA_GCSE_SUBJECTS[normalizedSubjectKey];
  const html = await fetchAssessmentResourcesPage(subjectConfig.resourcesUrl);
  const candidates = extractCandidateLinks(html, subjectConfig.resourcesUrl);

  const wantedAssetTypes = new Set(
    (assetTypes && assetTypes.length ? assetTypes : [
      'Question Paper', 'Mark Scheme', 'Insert', 'Examiner Report', 'Answer Booklet', 'Formula Sheet'
    ])
  );

  const results = [];
  const seenAssetIds = new Set();

  for (const candidate of candidates) {
    const classification = classifyCandidateLink(candidate);
    if (!wantedAssetTypes.has(classification.resourceType)) continue;

    const filenameInfo = parseAqaFilename(candidate.url);
    const session = normalizeSession(filenameInfo?.session || candidate.text);
    const tier = normalizeTier(filenameInfo?.tier || classification.tier);
    const year = filenameInfo?.year || (candidate.text.match(/20\d{2}/) || [])[0] || 'Unknown';
    const paperNumber = filenameInfo?.paperNumber || (candidate.text.match(/Paper\s*\d+/i) || ['Paper 1'])[0];

    if (year !== 'Unknown') {
      const yearNumber = Number(year);
      if (yearFrom && yearNumber < Number(yearFrom)) continue;
      if (yearTo && yearNumber > Number(yearTo)) continue;
    }

    const seriesTitle = buildSeriesTitle(session, year);
    const paperName = buildPaperName(paperNumber, tier);
    const paperId = slugify(`gcse-aqa-${normalizedSubjectKey}-${session}-${year}-${paperName}`);
    const assetId = slugify(`${paperId}-${classification.resourceType}`);

    if (seenAssetIds.has(assetId)) continue;
    seenAssetIds.add(assetId);

    let validation;
    try {
      validation = await validateOfficialUrl(candidate.url);
    } catch (error) {
      validation = { status: 'NEEDS_REVIEW', httpStatus: null, contentType: '', reason: error.message };
    }

    let status = 'PENDING_REVIEW';
    if (validation.status === 'BROKEN_LINK') status = 'BROKEN_LINK';
    else if (validation.status === 'RESTRICTED') status = 'RESTRICTED';
    else if (validation.status === 'NEEDS_REVIEW') status = 'NEEDS_REVIEW';
    else if (validation.status === 'VALID_PDF' && classification.confidenceScore >= 0.9) status = 'PENDING_REVIEW';
    else if (validation.status === 'VALID_PDF') status = 'NEEDS_REVIEW';
    else if (validation.status === 'VALID_PAGE') status = 'NEEDS_REVIEW';

    results.push({
      qualification: 'GCSE',
      examBoard: 'AQA',
      examBoardSlug: 'aqa',
      subjectKey: normalizedSubjectKey,
      subjectName: subjectConfig.subjectName,
      specificationCode: subjectConfig.specificationCode,
      seriesTitle,
      year,
      session,
      paperName,
      paperNumber,
      tier,
      assetType: classification.assetType,
      resourceType: classification.resourceType,
      officialUrl: validation.finalUrl || candidate.url,
      linkType: validation.linkType || 'OFFICIAL_DIRECT_PDF',
      sourceDomain: new URL(candidate.url).hostname,
      httpStatus: validation.httpStatus,
      contentType: validation.contentType || '',
      confidenceScore: classification.confidenceScore,
      status,
      notes: validation.reason ? [validation.reason] : [],
      paperId,
      assetId
    });
  }

  return results;
}

module.exports = {
  AQA_GCSE_SUBJECTS,
  isSupportedSubject,
  getSupportedSubjectKeys,
  runAqaGcseScan
};
