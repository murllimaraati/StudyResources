// Turns a raw candidate link (URL text + surrounding link text) discovered
// on an official AQA page into a classified asset type + confidence score.

'use strict';

const { normalizeResourceType } = require('./normalizer');

const ASSET_TYPE_PATTERNS = [
  { pattern: /mark\s*scheme/i, resourceType: 'Mark Scheme' },
  { pattern: /examiner'?s?\s*report/i, resourceType: 'Examiner Report' },
  { pattern: /\binsert\b/i, resourceType: 'Insert' },
  { pattern: /answer\s*booklet/i, resourceType: 'Answer Booklet' },
  { pattern: /formula\s*sheet/i, resourceType: 'Formula Sheet' },
  { pattern: /question\s*paper/i, resourceType: 'Question Paper' }
];

const TIER_PATTERNS = [
  { pattern: /\bfoundation\b/i, tier: 'Foundation' },
  { pattern: /\bhigher\b/i, tier: 'Higher' }
];

/**
 * Classify a candidate link found on an official AQA page.
 * `text` is the anchor text / filename, `url` is the resolved href.
 */
function classifyCandidateLink({ text = '', url = '' }) {
  const haystack = `${text} ${url}`;
  const matched = ASSET_TYPE_PATTERNS.find(entry => entry.pattern.test(haystack));
  const resourceType = matched ? matched.resourceType : normalizeResourceType(text);

  const tierMatch = TIER_PATTERNS.find(entry => entry.pattern.test(haystack));
  const tier = tierMatch ? tierMatch.tier : 'Not tiered';

  const isPdfLink = /\.pdf(\?|$)/i.test(url);

  // Confidence: direct .pdf link with a recognised resource-type keyword is
  // high confidence. Ambiguous text or non-pdf links score lower and are
  // routed to PENDING_REVIEW instead of auto-approval.
  let confidenceScore = 0.5;
  if (isPdfLink) confidenceScore += 0.3;
  if (matched) confidenceScore += 0.15;
  if (tierMatch) confidenceScore += 0.05;
  confidenceScore = Math.min(confidenceScore, 0.99);

  return {
    resourceType,
    assetType: resourceType.toLowerCase().replace(/[^a-z]+/g, '_'),
    tier,
    isPdfLink,
    confidenceScore
  };
}

module.exports = { classifyCandidateLink };
