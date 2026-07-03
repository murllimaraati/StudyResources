// AQA GCSE past-paper adapter. Scans official AQA "assessment resources"
// pages for a subject, extracts candidate official-domain links, validates
// them, and normalizes them into scannerResults-shaped records.
//
// AQA's public site markup can change over time, and some exam-board sites
// render their resource lists client-side (the initial HTML has no links
// at all until JavaScript runs) — a plain server-side fetch can't see
// those. This module never guesses or fabricates a PDF URL to work around
// that: if the raw HTML genuinely has no matching links, the scan reports
// zero results with diagnostics explaining why (see `onDebug` / --debug on
// the CLI), and admins can add manually-verified official URLs to
// scanner/seeds/aqa-manual-links.json as a fallback — those still go
// through the exact same allowlist/SSRF/live-validation pipeline as
// anything auto-discovered.

'use strict';

const fs = require('fs');
const path = require('path');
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

// A standard browser UA. Some exam-board WAFs block unrecognized/"bot-like"
// user agents outright (403, or a JS-challenge page served with HTTP 200
// and no real content) even for a single, legitimate, low-volume request
// to a public resource page. The distinct suffix keeps the request
// identifiable in server logs.
const REQUEST_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36 StudyResourceLinkScanner/1.0';

const RESOURCE_KEYWORD_PATTERN = /(question paper|mark scheme|examiner|insert|formula sheet|answer booklet|specimen|sample assessment)/i;

const MANUAL_SEED_PATH = path.join(__dirname, 'seeds', 'aqa-manual-links.json');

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

// A link is worth spending a live HEAD/GET validation call on if it looks
// like an actual resource, not just any link on an allowlisted domain
// (aqa.org.uk has plenty of nav/footer links that would otherwise flood
// the candidate list). filestore.aqa.org.uk is AQA's dedicated file host,
// so anything there always counts.
function isLikelyResourceLink({ url, text }) {
  if (/\.pdf(\?|$)/i.test(url)) return true;

  let hostname = '';
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }

  if (hostname === 'filestore.aqa.org.uk') return true;
  return RESOURCE_KEYWORD_PATTERN.test(text || '');
}

// Pulls every <a href>, classifying each into: all raw hrefs (for
// diagnostics), links that look like PDFs by extension, and links on an
// allowlisted domain — independent counts so --debug can show exactly
// where the page stopped yielding candidates.
function extractLinkDiagnostics(html, baseUrl) {
  const $ = cheerio.load(html);
  const allHrefs = [];
  const pdfLinks = [];
  const allowlistedLinks = [];

  $('a[href]').each((_, element) => {
    const href = $(element).attr('href');
    if (!href) return;
    allHrefs.push(href);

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

    const isPdfLooking = /\.pdf(\?|$)/i.test(resolvedUrl);
    if (isPdfLooking) pdfLinks.push(resolvedUrl);

    if (isAllowedDomain(hostname)) {
      allowlistedLinks.push({ url: resolvedUrl, text: $(element).text().trim(), isPdfLooking });
    }
  });

  return { allHrefs, pdfLinks, allowlistedLinks };
}

// Heuristic only — used purely to surface a helpful hint in --debug output,
// never to change scan results. A page that is genuinely just short/plain
// will still be scanned normally; this only adds an explanatory note.
function detectPossiblyJsRendered(html) {
  const reasons = [];
  const anchorCount = (html.match(/<a[\s>]/gi) || []).length;
  const sparseLinks = anchorCount < 5;

  // Length alone is a weak/noisy signal (a legitimately small page would
  // trip it too) — only treat it as meaningful once link count is also
  // sparse, so it corroborates rather than independently triggers.
  if (sparseLinks) {
    reasons.push(`Only ${anchorCount} <a> tag(s) found in the raw HTML.`);
    if (html.length < 3000) {
      reasons.push(`Response body is also very short (${html.length} chars) for a resource-listing page.`);
    }
    if (/id=["'](root|app|__next|__nuxt)["']/i.test(html)) {
      reasons.push('Body looks like a client-side app shell (root/app/__next/__nuxt container) with almost no links.');
    }
  }
  if (/please enable javascript|you need to enable javascript|javascript is disabled/i.test(html)) {
    reasons.push('Page explicitly asks the visitor to enable JavaScript.');
  }
  if (/window\.__NUXT__|window\.__NEXT_DATA__|ng-version=/i.test(html)) {
    reasons.push('Body contains a client-side framework marker (Nuxt/Next/Angular) — content may be injected after page load.');
  }

  return { possiblyJsRendered: reasons.length > 0, reasons };
}

async function fetchAqaPage(resourcesUrl) {
  assertSafeOfficialUrl(resourcesUrl);

  const response = await fetch(resourcesUrl, {
    method: 'GET',
    redirect: 'follow',
    headers: {
      'User-Agent': REQUEST_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    }
  });

  const html = await response.text();

  return {
    html,
    httpStatus: response.status,
    ok: response.ok,
    contentType: response.headers.get('content-type') || '',
    finalUrl: response.url || resourcesUrl,
    responseLength: html.length
  };
}

// Optional, admin-maintained fallback for official links the automated
// crawl can't see (e.g. a JS-rendered resource page). Never fabricated by
// this codebase — the file ships as an empty template; every entry an
// admin adds still passes through classifyCandidateLink + a live
// validateOfficialUrl call + assertSafeOfficialUrl before it can be
// imported, exactly like an automatically discovered link.
function loadManualSeedCandidates(subjectKey) {
  try {
    const raw = fs.readFileSync(MANUAL_SEED_PATH, 'utf8');
    const seedData = JSON.parse(raw);
    const entries = Array.isArray(seedData[subjectKey]) ? seedData[subjectKey] : [];

    return entries
      .filter(entry => entry && typeof entry.url === 'string' && entry.url.trim())
      .map(entry => ({
        url: entry.url.trim(),
        text: [entry.resourceType, entry.seriesTitle, entry.paperName].filter(Boolean).join(' '),
        isPdfLooking: /\.pdf(\?|$)/i.test(entry.url),
        fromSeed: true
      }));
  } catch {
    return [];
  }
}

function buildSeriesTitle(session, year) {
  return `${session} ${year}`;
}

function buildPaperName(paperNumber, tier) {
  return tier === 'Not tiered' ? paperNumber : `${paperNumber} ${tier}`;
}

function emitDebug(onDebug, event) {
  if (typeof onDebug === 'function') onDebug(event);
}

/**
 * Run the AQA GCSE scan for one subject. Returns an array of
 * scannerResults-shaped plain objects. Does not write to Firestore itself —
 * the caller owns persistence so it can attach jobId, requestedBy, and
 * timestamps.
 *
 * `onDebug`, if provided, receives diagnostic events (page fetch stats and
 * one event per candidate accept/reject decision) — purely additive, no
 * effect on results when omitted.
 */
async function runAqaGcseScan({ subjectKey, yearFrom, yearTo, assetTypes, onDebug }) {
  const normalizedSubjectKey = normalizeSubjectKey(subjectKey) || subjectKey;

  if (!isSupportedSubject(normalizedSubjectKey)) {
    throw new Error(`Subject "${subjectKey}" is not yet supported by the AQA GCSE scanner.`);
  }

  const subjectConfig = AQA_GCSE_SUBJECTS[normalizedSubjectKey];
  const page = await fetchAqaPage(subjectConfig.resourcesUrl);
  const linkStats = extractLinkDiagnostics(page.html, subjectConfig.resourcesUrl);
  const dynamicCheck = detectPossiblyJsRendered(page.html);
  const discoveredCandidates = linkStats.allowlistedLinks.filter(isLikelyResourceLink);
  const seedCandidates = loadManualSeedCandidates(normalizedSubjectKey);
  const candidates = [...discoveredCandidates, ...seedCandidates];

  emitDebug(onDebug, {
    type: 'PAGE_FETCH',
    sourceUrl: subjectConfig.resourcesUrl,
    finalUrl: page.finalUrl,
    httpStatus: page.httpStatus,
    contentType: page.contentType,
    responseLength: page.responseLength,
    totalLinksFound: linkStats.allHrefs.length,
    pdfLinksFound: linkStats.pdfLinks.length,
    allowlistedLinksFound: linkStats.allowlistedLinks.length,
    likelyResourceLinksFound: discoveredCandidates.length,
    manualSeedCandidates: seedCandidates.length,
    sampleHrefs: linkStats.allHrefs.slice(0, 20),
    samplePdfCandidates: linkStats.pdfLinks.slice(0, 20),
    possiblyJsRendered: dynamicCheck.possiblyJsRendered,
    jsRenderedReasons: dynamicCheck.reasons,
    html: page.html
  });

  if (!page.ok) {
    throw new Error(`Could not load AQA assessment resources page (HTTP ${page.httpStatus}).`);
  }

  const wantedAssetTypes = new Set(
    (assetTypes && assetTypes.length ? assetTypes : [
      'Question Paper', 'Mark Scheme', 'Insert', 'Examiner Report', 'Answer Booklet', 'Formula Sheet'
    ])
  );

  const results = [];
  const seenAssetIds = new Set();

  for (const candidate of candidates) {
    const classification = classifyCandidateLink(candidate);
    if (candidate.fromSeed) {
      // A human already verified this URL points at an official AQA
      // resource; nudge confidence up slightly, still capped below 1.0
      // and still subject to the same >=0.9 import threshold.
      classification.confidenceScore = Math.min(0.99, classification.confidenceScore + 0.1);
    }

    if (!wantedAssetTypes.has(classification.resourceType)) {
      emitDebug(onDebug, {
        type: 'CANDIDATE_DECISION',
        url: candidate.url,
        text: candidate.text,
        decision: 'REJECTED',
        reason: `Resource type "${classification.resourceType}" not in requested assetTypes.`
      });
      continue;
    }

    const filenameInfo = parseAqaFilename(candidate.url);
    const session = normalizeSession(filenameInfo?.session || candidate.text);
    const tier = normalizeTier(filenameInfo?.tier || classification.tier);
    const year = filenameInfo?.year || (candidate.text.match(/20\d{2}/) || [])[0] || 'Unknown';
    const paperNumber = filenameInfo?.paperNumber || (candidate.text.match(/Paper\s*\d+/i) || ['Paper 1'])[0];

    if (year !== 'Unknown') {
      const yearNumber = Number(year);
      if (yearFrom && yearNumber < Number(yearFrom)) {
        emitDebug(onDebug, {
          type: 'CANDIDATE_DECISION',
          url: candidate.url,
          text: candidate.text,
          decision: 'REJECTED',
          reason: `Year ${year} is before --from ${yearFrom}.`
        });
        continue;
      }
      if (yearTo && yearNumber > Number(yearTo)) {
        emitDebug(onDebug, {
          type: 'CANDIDATE_DECISION',
          url: candidate.url,
          text: candidate.text,
          decision: 'REJECTED',
          reason: `Year ${year} is after --to ${yearTo}.`
        });
        continue;
      }
    }

    const seriesTitle = buildSeriesTitle(session, year);
    const paperName = buildPaperName(paperNumber, tier);
    const paperId = slugify(`gcse-aqa-${normalizedSubjectKey}-${session}-${year}-${paperName}`);
    const assetId = slugify(`${paperId}-${classification.resourceType}`);

    if (seenAssetIds.has(assetId)) {
      emitDebug(onDebug, {
        type: 'CANDIDATE_DECISION',
        url: candidate.url,
        text: candidate.text,
        decision: 'REJECTED',
        reason: `Duplicate of an already-processed asset (${assetId}).`
      });
      continue;
    }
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

    emitDebug(onDebug, {
      type: 'CANDIDATE_DECISION',
      url: candidate.url,
      text: candidate.text,
      decision: 'ACCEPTED',
      reason: `Classified as ${classification.resourceType} (confidence ${classification.confidenceScore.toFixed(2)}), validator status ${validation.status}, final status ${status}${candidate.fromSeed ? ', from manual seed' : ''}.`
    });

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
  runAqaGcseScan,
  // exported for the fixture test and for --debug tooling
  extractLinkDiagnostics,
  isLikelyResourceLink,
  detectPossiblyJsRendered,
  parseAqaFilename
};
