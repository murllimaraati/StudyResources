// Fixture test for the AQA scanner's parsing logic, decoupled from network
// access. This exists so a scan silently returning zero results can be
// isolated to one of two causes: (a) the parser/classifier is broken, which
// this test would catch, or (b) AQA's live page genuinely has no matching
// links in its raw HTML (JS-rendered, restructured, blocked) — which
// `npm run scan:aqa -- --debug` diagnoses instead. Run with:
//   node --test functions/scanner/test/

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  extractLinkDiagnostics,
  isLikelyResourceLink,
  detectPossiblyJsRendered,
  parseAqaFilename
} = require('../aqaScanner');
const { classifyCandidateLink } = require('../assetClassifier');

const BASE_URL = 'https://www.aqa.org.uk/subjects/science/gcse/biology-8461/assessment-resources';

// Shaped like AQA's known public markup pattern: a resource list with
// direct links to filestore.aqa.org.uk, plus ordinary nav-menu noise that
// should NOT be picked up as a candidate.
const SAMPLE_AQA_HTML = `
<!doctype html>
<html>
<head><title>AQA | GCSE Biology assessment resources</title></head>
<body>
  <nav>
    <a href="/about-us">About us</a>
    <a href="/news">News</a>
    <a href="https://www.aqa.org.uk/contact-us">Contact us</a>
  </nav>
  <main>
    <h1>Assessment resources</h1>
    <table>
      <tr>
        <td>June 2023</td>
        <td><a href="https://filestore.aqa.org.uk/resources/biology/AQA-84611F-QP-JUN23.PDF">Question paper: Paper 1 Foundation - June 2023</a></td>
        <td><a href="https://filestore.aqa.org.uk/resources/biology/AQA-84611F-MS-JUN23.PDF">Mark scheme: Paper 1 Foundation - June 2023</a></td>
      </tr>
      <tr>
        <td>June 2023</td>
        <td><a href="https://filestore.aqa.org.uk/resources/biology/AQA-84611H-QP-JUN23.PDF">Question paper: Paper 1 Higher - June 2023</a></td>
        <td><a href="https://filestore.aqa.org.uk/resources/biology/AQA-84611H-MS-JUN23.PDF">Mark scheme: Paper 1 Higher - June 2023</a></td>
      </tr>
    </table>
    <a href="https://www.physicsandmathstutor.com/biology-revision/">Third-party revision notes (should never be picked up)</a>
  </main>
</body>
</html>
`;

// A minimal client-rendered app shell: no real anchors, just a mount point.
const SAMPLE_JS_SHELL_HTML = `
<!doctype html>
<html>
<head><title>AQA</title></head>
<body>
  <div id="app"></div>
  <script src="/static/app.bundle.js"></script>
</body>
</html>
`;

test('extractLinkDiagnostics finds official filestore links and reports raw counts', () => {
  const stats = extractLinkDiagnostics(SAMPLE_AQA_HTML, BASE_URL);

  assert.equal(stats.allHrefs.length, 8, 'should see every <a href> on the page, including nav noise');
  assert.equal(stats.pdfLinks.length, 4, 'should find exactly the 4 .pdf-looking links');
  // allowlistedLinks intentionally includes nav links to aqa.org.uk itself
  // (3 nav links + 4 filestore PDFs = 7) — isAllowedDomain() allows the
  // whole aqa.org.uk site, not just the filestore host. Narrowing down to
  // actual resource candidates is isLikelyResourceLink()'s job, tested
  // separately below. Only the physicsandmathstutor.com link is dropped here.
  assert.equal(stats.allowlistedLinks.length, 7);

  const pdfCandidates = stats.allowlistedLinks.filter(link => link.isPdfLooking);
  assert.equal(pdfCandidates.length, 4);
  assert.ok(
    pdfCandidates.every(link => new URL(link.url).hostname === 'filestore.aqa.org.uk'),
    'every PDF-looking candidate should be on the official filestore host'
  );
});

test('isLikelyResourceLink accepts filestore/.pdf links and rejects everything else', () => {
  assert.equal(
    isLikelyResourceLink({ url: 'https://filestore.aqa.org.uk/resources/biology/AQA-84611F-QP-JUN23.PDF', text: 'Question paper' }),
    true
  );
  assert.equal(
    isLikelyResourceLink({ url: 'https://www.aqa.org.uk/about-us', text: 'About us' }),
    false
  );
  assert.equal(
    isLikelyResourceLink({ url: 'https://www.aqa.org.uk/some-page', text: 'Mark Scheme download' }),
    true,
    'a non-filestore aqa.org.uk link with a clear resource keyword should still be considered'
  );
});

test('parseAqaFilename extracts paper number, tier, session, and year from known filenames', () => {
  const foundationQp = parseAqaFilename('https://filestore.aqa.org.uk/resources/biology/AQA-84611F-QP-JUN23.PDF');
  assert.deepEqual(foundationQp, { paperNumber: 'Paper 1', tier: 'Foundation', session: 'June', year: '2023' });

  const higherMs = parseAqaFilename('https://filestore.aqa.org.uk/resources/biology/AQA-84611H-MS-JUN23.PDF');
  assert.deepEqual(higherMs, { paperNumber: 'Paper 1', tier: 'Higher', session: 'June', year: '2023' });

  assert.equal(parseAqaFilename('https://filestore.aqa.org.uk/resources/biology/not-a-known-pattern.PDF'), null);
});

test('classifyCandidateLink recognises Question Paper vs Mark Scheme from link text', () => {
  const qp = classifyCandidateLink({
    text: 'Question paper: Paper 1 Foundation - June 2023',
    url: 'https://filestore.aqa.org.uk/resources/biology/AQA-84611F-QP-JUN23.PDF'
  });
  assert.equal(qp.resourceType, 'Question Paper');
  assert.equal(qp.tier, 'Foundation');
  assert.ok(qp.confidenceScore >= 0.9, `expected high confidence for a clear .pdf + keyword match, got ${qp.confidenceScore}`);

  const ms = classifyCandidateLink({
    text: 'Mark scheme: Paper 1 Higher - June 2023',
    url: 'https://filestore.aqa.org.uk/resources/biology/AQA-84611H-MS-JUN23.PDF'
  });
  assert.equal(ms.resourceType, 'Mark Scheme');
  assert.equal(ms.tier, 'Higher');
});

test('end-to-end: candidates extracted from the fixture page classify into exactly QP + MS for both tiers', () => {
  const stats = extractLinkDiagnostics(SAMPLE_AQA_HTML, BASE_URL);
  const candidates = stats.allowlistedLinks.filter(isLikelyResourceLink);
  assert.equal(candidates.length, 4);

  const classified = candidates.map(candidate => ({
    ...classifyCandidateLink(candidate),
    filename: parseAqaFilename(candidate.url)
  }));

  const questionPapers = classified.filter(c => c.resourceType === 'Question Paper');
  const markSchemes = classified.filter(c => c.resourceType === 'Mark Scheme');
  assert.equal(questionPapers.length, 2, 'one QP per tier');
  assert.equal(markSchemes.length, 2, 'one MS per tier');

  const tiers = classified.map(c => c.filename?.tier).sort();
  assert.deepEqual(tiers, ['Foundation', 'Foundation', 'Higher', 'Higher']);
});

test('detectPossiblyJsRendered flags an app-shell page and not a real content page', () => {
  const realPage = detectPossiblyJsRendered(SAMPLE_AQA_HTML);
  assert.equal(realPage.possiblyJsRendered, false);

  const jsShell = detectPossiblyJsRendered(SAMPLE_JS_SHELL_HTML);
  assert.equal(jsShell.possiblyJsRendered, true);
  assert.ok(jsShell.reasons.length > 0);
});
