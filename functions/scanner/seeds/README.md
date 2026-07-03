# Manual AQA link seed file

`aqaScanner.js` normally discovers links by fetching AQA's public
"assessment resources" page and parsing the raw HTML. **A confirmed live
scan showed this currently returns zero direct PDF links for AQA's GCSE
subject pages** — the page loads (HTTP 200, real content) but its raw
HTML only contains generic navigation links (e.g. "Question papers and
stationery", "Become an examiner"), not links to actual papers. The real
resource list is most likely injected by client-side JavaScript, which a
plain server-side fetch can't see. Run
`npm run scan:aqa -- --subject <key> --dryRun --debug` to confirm this for
yourself (see the root README) — as of now, **you should expect to need
manual seed entries for AQA** rather than relying on the automated crawl.

This file is the safe fallback for that case: **you** add official URLs
you have personally verified, one entry per resource, and the scanner
treats them exactly like automatically discovered links — same
`classifyCandidateLink` classification, same live `validateOfficialUrl`
HEAD/GET check, same `assertSafeOfficialUrl` allowlist/SSRF gate, same
>=0.9 confidence threshold before anything can be imported. Nothing here
bypasses a safety check; it only supplies a starting URL.

**Only add a URL after opening it yourself in a browser on aqa.org.uk (or
filestore.aqa.org.uk) and confirming it is the official PDF you expect.**
Never add third-party mirrors, shortened links, search-engine cache links,
or anything you have not personally verified — the scanner will still
reject non-allowlisted domains, but a broken or wrong official-looking URL
you paste in here would not be caught by that check.

## Format

Edit `aqa-manual-links.json`. Each subject key (`biology`, `chemistry`,
`physics`, `maths`, `combinedScience`) holds an array of entries:

```json
{
  "biology": [
    {
      "url": "https://filestore.aqa.org.uk/resources/biology/AQA-84611F-QP-JUN23.PDF",
      "resourceType": "Question Paper",
      "seriesTitle": "June 2023",
      "paperName": "Paper 1 Foundation",
      "notes": "Verified manually on 2026-07-10 from aqa.org.uk"
    }
  ]
}
```

Only `url` is required — `resourceType`/`seriesTitle`/`paperName` help the
classifier and filename parser pick better metadata, but AQA's filestore
filenames (e.g. `AQA-84611F-QP-JUN23.PDF`) are usually parsed automatically
anyway. `notes` is for your own reference and is not read by the scanner.

Leave a subject's array empty (`[]`) if you have nothing to add for it —
this file ships as an empty template and is never pre-populated with
guessed or unverified URLs.
