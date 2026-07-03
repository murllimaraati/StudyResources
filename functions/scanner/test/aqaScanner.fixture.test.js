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
  isDirectPdfLooking,
  matchesGenericNavPath,
  detectPossiblyJsRendered,
  parseAqaFilename,
  runAqaGcseScan
} = require('../aqaScanner');
const { classifyCandidateLink } = require('../assetClassifier');

const BASE_URL = 'https://www.aqa.org.uk/subjects/science/gcse/biology-8461/assessment-resources';

// Shaped like AQA's known public markup pattern: a resource list with
// direct links to filestore.aqa.org.uk, plus real nav-menu links copied
// from the actual false-positive bug report (/exams-administration/... and
// "Become an examiner") that must NEVER be picked up as a candidate.
const SAMPLE_AQA_HTML = `
<!doctype html>
<html>
<head><title>AQA | GCSE Biology assessment resources</title></head>
<body>
  <nav>
    <a href="/about-us">About us</a>
    <a href="/news">News</a>
    <a href="https://www.aqa.org.uk/contact-us">Contact us</a>
    <a href="https://www.aqa.org.uk/exams-administration/exams/exam-papers-and-stationery">Question papers and stationery</a>
    <a href="https://www.aqa.org.uk/exams-administration/become-an-examiner">Become an examiner</a>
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

// Reproduces the real live scan: AQA's resource list genuinely has zero
// direct PDF links in raw HTML, only generic nav pages.
const SAMPLE_AQA_HTML_NO_PDFS = `
<!doctype html>
<html>
<head><title>AQA | GCSE Biology assessment resources</title></head>
<body>
  <nav>
    <a href="/about-us">About us</a>
    <a href="https://www.aqa.org.uk/exams-administration/exams/exam-papers-and-stationery">Question papers and stationery</a>
    <a href="https://www.aqa.org.uk/exams-administration/become-an-examiner">Become an examiner</a>
    <a href="https://www.aqa.org.uk/subjects/science/gcse">Science</a>
  </nav>
  <main>
    <h1>Assessment resources</h1>
    <p>Resources for this subject load in your browser once the page has finished loading.</p>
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

  assert.equal(stats.allHrefs.length, 10, 'should see every <a href> on the page, including nav noise');
  assert.equal(stats.pdfLinks.length, 4, 'should find exactly the 4 .pdf-looking links');
  // allowlistedLinks intentionally includes nav links to aqa.org.uk itself
  // (5 nav links + 4 filestore PDFs = 9) — isAllowedDomain() allows the
  // whole aqa.org.uk site, not just the filestore host. Narrowing down to
  // actual resource candidates is isLikelyResourceLink()'s job, tested
  // separately below. Only the physicsandmathstutor.com link is dropped here.
  assert.equal(stats.allowlistedLinks.length, 9);

  const pdfCandidates = stats.allowlistedLinks.filter(link => link.isPdfLooking);
  assert.equal(pdfCandidates.length, 4);
  assert.ok(
    pdfCandidates.every(link => new URL(link.url).hostname === 'filestore.aqa.org.uk'),
    'every PDF-looking candidate should be on the official filestore host'
  );
});

test('isDirectPdfLooking requires filestore host, .pdf extension, or the AQA filestore filename pattern — never link text', () => {
  assert.equal(isDirectPdfLooking('https://filestore.aqa.org.uk/resources/biology/AQA-84611F-QP-JUN23.PDF'), true);
  assert.equal(isDirectPdfLooking('https://www.aqa.org.uk/some/path/AQA-8461-something.PDF'), true, 'AQA filename pattern anywhere in the URL should count');
  assert.equal(isDirectPdfLooking('https://www.aqa.org.uk/exams-administration/exams/exam-papers-and-stationery'), false, 'a generic admin page must never look like a direct PDF regardless of its name');
  assert.equal(isDirectPdfLooking('https://www.aqa.org.uk/about-us'), false);
});

test('matchesGenericNavPath flags administration/recruitment/hub sections', () => {
  assert.equal(matchesGenericNavPath('https://www.aqa.org.uk/exams-administration/exams/exam-papers-and-stationery'), true);
  assert.equal(matchesGenericNavPath('https://www.aqa.org.uk/exams-administration/become-an-examiner'), true);
  assert.equal(matchesGenericNavPath('https://www.aqa.org.uk/about-us'), true, 'exact segment with no trailing slash must still match');
  assert.equal(matchesGenericNavPath('https://filestore.aqa.org.uk/resources/biology/AQA-84611F-QP-JUN23.PDF'), false);
  assert.equal(matchesGenericNavPath('https://www.aqa.org.uk/about-us-alumni-society'), false, 'must match on a path boundary, not a bare substring');
});

test('isLikelyResourceLink accepts only genuine direct-PDF-looking links, and REJECTS the real false-positive bug report (exam papers and stationery / become an examiner)', () => {
  assert.equal(
    isLikelyResourceLink({ url: 'https://filestore.aqa.org.uk/resources/biology/AQA-84611F-QP-JUN23.PDF', text: 'Question paper' }),
    true
  );
  assert.equal(
    isLikelyResourceLink({ url: 'https://www.aqa.org.uk/about-us', text: 'About us' }),
    false
  );

  // Regression test for the reported bug: a generic admin page whose link
  // text happens to contain a resource keyword must NOT be accepted just
  // because of its text. This must stay false however tempting it is to
  // widen the matcher again.
  assert.equal(
    isLikelyResourceLink({
      url: 'https://www.aqa.org.uk/exams-administration/exams/exam-papers-and-stationery',
      text: 'Question papers and stationery'
    }),
    false,
    'the exact URL/text from the reported false positive must be rejected'
  );
  assert.equal(
    isLikelyResourceLink({
      url: 'https://www.aqa.org.uk/exams-administration/become-an-examiner',
      text: 'Become an examiner'
    }),
    false
  );
  assert.equal(
    isLikelyResourceLink({ url: 'https://www.aqa.org.uk/some-page', text: 'Mark Scheme download' }),
    false,
    'link text alone (with no filestore host, .pdf extension, or AQA file pattern) must never be enough'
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

// --- Full runAqaGcseScan integration tests, with a mocked global.fetch so
// no real network access is used. These exercise the exact same code path
// startPastPaperScan / scanAqa.js call, catching regressions the unit
// tests above could miss (e.g. a bad interaction between the pre-filter
// and the live-validation status mapping).

function withMockedFetch(responses, run) {
  const realFetch = global.fetch;
  global.fetch = async url => {
    const match = responses.find(entry => String(url).includes(entry.match));
    if (!match) throw new Error(`Unexpected fetch in test: ${url}`);
    return match.response(String(url));
  };
  return run().finally(() => {
    global.fetch = realFetch;
  });
}

test('runAqaGcseScan end-to-end: never creates a scannerResult for the "Question papers and stationery" / "Become an examiner" pages', async () => {
  await withMockedFetch([
    {
      match: 'assessment-resources',
      response: url => ({
        ok: true, status: 200, url,
        headers: { get: () => 'text/html; charset=utf-8' },
        text: async () => SAMPLE_AQA_HTML
      })
    },
    {
      match: 'filestore.aqa.org.uk',
      response: url => ({
        ok: true, status: 200, url,
        headers: { get: header => (header.toLowerCase() === 'content-type' ? 'application/pdf' : null) }
      })
    }
  ], async () => {
    const results = await runAqaGcseScan({ subjectKey: 'biology', yearFrom: 2023, yearTo: 2023, assetTypes: [] });

    assert.equal(results.length, 4, 'only the 4 genuine filestore PDFs should be discovered');
    assert.ok(
      results.every(result => !/exams-administration/i.test(result.officialUrl)),
      'no result should come from an /exams-administration/ page'
    );
    assert.ok(
      results.every(result => result.officialUrl.includes('filestore.aqa.org.uk')),
      'every result must be a real filestore.aqa.org.uk direct PDF'
    );
    assert.ok(
      results.every(result => result.paperName !== 'Question papers and stationery' && result.paperName !== 'Become an examiner'),
      'the reported false-positive pages must never appear as a paper name'
    );
  });
});

test('runAqaGcseScan end-to-end: reports 0 results with an explicit reason when raw HTML has no direct PDF links', async () => {
  let capturedPageFetchEvent = null;

  await withMockedFetch([
    {
      match: 'assessment-resources',
      response: url => ({
        ok: true, status: 200, url,
        headers: { get: () => 'text/html; charset=utf-8' },
        text: async () => SAMPLE_AQA_HTML_NO_PDFS
      })
    }
  ], async () => {
    const results = await runAqaGcseScan({
      subjectKey: 'biology',
      yearFrom: 2023,
      yearTo: 2023,
      assetTypes: [],
      onDebug: event => {
        if (event.type === 'PAGE_FETCH') capturedPageFetchEvent = event;
      }
    });

    assert.equal(results.length, 0, 'no genuine PDF candidates exist on this page, so nothing should be discovered');
    assert.ok(capturedPageFetchEvent, 'a PAGE_FETCH debug event should have been emitted');
    assert.equal(capturedPageFetchEvent.pdfLinksFound, 0);
    assert.equal(capturedPageFetchEvent.noDirectPdfLinksFound, true);
    assert.match(
      capturedPageFetchEvent.noDirectPdfLinksReason,
      /No direct PDF links found in raw AQA HTML\./,
      'the debug output must explicitly say this exact phrase'
    );
  });
});

test('runAqaGcseScan end-to-end: never records a candidate that resolves to an HTML page instead of a verified PDF', async () => {
  // A URL that passes the strict pre-filter (matches the AQA filestore
  // filename pattern) but, when actually fetched, turns out to be an HTML
  // error/redirect page rather than a real PDF — must still be dropped.
  const htmlWithStaleFilestoreLink = `
    <html><body>
      <a href="https://filestore.aqa.org.uk/resources/biology/AQA-84611F-QP-JUN23.PDF">Question paper: Paper 1 Foundation - June 2023</a>
    </body></html>
  `;

  await withMockedFetch([
    {
      match: 'assessment-resources',
      response: url => ({
        ok: true, status: 200, url,
        headers: { get: () => 'text/html; charset=utf-8' },
        text: async () => htmlWithStaleFilestoreLink
      })
    },
    {
      match: 'filestore.aqa.org.uk',
      response: url => ({
        // Server-side redirect to a generic AQA "page moved" HTML page —
        // the link looked right but no longer resolves to a real PDF.
        ok: true, status: 200, url: 'https://www.aqa.org.uk/page-not-found',
        headers: { get: header => (header.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) }
      })
    }
  ], async () => {
    const results = await runAqaGcseScan({ subjectKey: 'biology', yearFrom: 2023, yearTo: 2023, assetTypes: [] });
    assert.equal(results.length, 0, 'a candidate that resolves to HTML, not a verified PDF, must never become a scannerResult');
  });
});
