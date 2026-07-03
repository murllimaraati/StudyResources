// Formats aqaScanner.js's onDebug events into readable console output for
// `npm run scan:aqa -- --debug`, and (optionally) dumps the raw fetched
// HTML to a local, gitignored file so an admin can inspect exactly what
// the server returned without re-running the scan.

'use strict';

const fs = require('fs');
const path = require('path');

// Strips control characters and caps length — "sanitized" per the task
// spec, not a security boundary (these values only ever get printed to
// the operator's own terminal / written to a local gitignored file).
function sanitize(value, maxLength = 220) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function printPageFetchEvent(event) {
  console.log('');
  console.log('── AQA page fetch ──────────────────────────────────────────');
  console.log(`  Source URL:       ${event.sourceUrl}`);
  if (event.finalUrl !== event.sourceUrl) {
    console.log(`  Final URL:        ${event.finalUrl} (redirected)`);
  }
  console.log(`  HTTP status:      ${event.httpStatus}`);
  console.log(`  Content-Type:     ${event.contentType || '(none)'}`);
  console.log(`  Response length:  ${event.responseLength} chars`);
  console.log(`  Links found:      ${event.totalLinksFound}`);
  console.log(`  PDF-looking links: ${event.pdfLinksFound}`);
  console.log(`  Allowlisted-domain links: ${event.allowlistedLinksFound}`);
  console.log(`  Likely resource candidates (auto-discovered): ${event.likelyResourceLinksFound}`);
  console.log(`  Manual seed candidates: ${event.manualSeedCandidates}`);

  if (event.noDirectPdfLinksFound) {
    console.log('');
    console.log('  ⚠ No direct PDF links found in raw AQA HTML.');
    console.log(`    ${event.noDirectPdfLinksReason}`);
  }

  if (event.possiblyJsRendered) {
    console.log('');
    console.log('  ⚠ This page may be JavaScript-rendered or otherwise not showing');
    console.log('    its real content in the raw HTML this scanner fetched:');
    event.jsRenderedReasons.forEach(reason => console.log(`      - ${reason}`));
    console.log('    Open the source URL above in a real browser and compare it to');
    console.log('    the dumped HTML (see below) to confirm. If confirmed, add');
    console.log('    manually-verified links to functions/scanner/seeds/aqa-manual-links.json');
    console.log('    (see that folder\'s README) instead of relying on automated scraping.');
  }

  console.log('');
  console.log('  First 20 hrefs found (sanitized):');
  if (!event.sampleHrefs.length) {
    console.log('      (none)');
  } else {
    event.sampleHrefs.forEach(href => console.log(`      - ${sanitize(href)}`));
  }

  console.log('');
  console.log('  First 20 PDF candidate links (sanitized):');
  if (!event.samplePdfCandidates.length) {
    console.log('      (none)');
  } else {
    event.samplePdfCandidates.forEach(url => console.log(`      - ${sanitize(url)}`));
  }
  console.log('───────────────────────────────────────────────────────────');
}

function printCandidateDecisionEvent(event) {
  const marker = event.decision === 'ACCEPTED' ? '✓' : '✗';
  console.log(`  ${marker} [${event.decision}] ${sanitize(event.url, 120)}`);
  console.log(`      text: "${sanitize(event.text, 100)}"`);
  console.log(`      reason: ${sanitize(event.reason, 200)}`);
}

// Writes the raw HTML the scanner fetched to a local debug file so it can
// be diffed against what a real browser sees. Never committed (gitignored).
function dumpHtml(subjectKey, html) {
  const debugDir = path.resolve(__dirname, '..', '.debug');
  fs.mkdirSync(debugDir, { recursive: true });
  const filePath = path.join(debugDir, `aqa-${subjectKey}-${Date.now()}.html`);
  fs.writeFileSync(filePath, html, 'utf8');
  return filePath;
}

function createDebugHandler(subjectKey) {
  return function onDebug(event) {
    if (event.type === 'PAGE_FETCH') {
      printPageFetchEvent(event);

      if (typeof event.html === 'string' && event.html.length) {
        const dumpedPath = dumpHtml(subjectKey, event.html);
        console.log(`  Raw HTML saved to: ${dumpedPath}`);
        console.log('───────────────────────────────────────────────────────────');
      }

      console.log('');
      console.log('── Candidate decisions ─────────────────────────────────────');
      return;
    }

    if (event.type === 'CANDIDATE_DECISION') {
      printCandidateDecisionEvent(event);
    }
  };
}

module.exports = { sanitize, createDebugHandler, dumpHtml };
