# StudyResource Cloud Functions — Official Past Paper Link Scanner (optional, Blaze-only)

> **Not required.** The default, supported way to run the scanner is the
> local CLI in `tools/scanner-cli/` (see the repo root `README.md`), which
> uses the same `scanner/*.js` modules below and needs only the Firebase
> Spark (free) plan. This `functions/` folder is kept as an already-written
> upgrade path for later, **only if** you move the project to the Blaze
> (pay-as-you-go) plan and want the scanner callable from the browser
> instead of your computer. It is not deployed by default and the site's
> admin UI does not call it unless `CLOUD_FUNCTIONS_AVAILABLE` is flipped to
> `true` in `index.html`.

Server-side backend for the admin-only Past Paper Scanner. Runs on Firebase
Cloud Functions (2nd gen), which requires the Blaze plan. It never downloads
or hosts PDFs — it only discovers, validates, and records **official direct
URLs**.

## Files

- `index.js` — callable functions: `startPastPaperScan`, `importScannerResults`,
  `validateExistingPaperLinks`, `reviewScannerResults`, `getSupportedScannerSubjects`.
- `scanner/allowlist.js` — official exam-board domain allowlist + SSRF checks.
- `scanner/urlValidator.js` — HEAD/small-GET URL validation, never downloads a full PDF.
- `scanner/normalizer.js` — subject/session/tier/resource-type normalization and stable slug builders.
- `scanner/assetClassifier.js` — classifies a candidate link (Question Paper / Mark Scheme / etc.) with a confidence score.
- `scanner/aqaScanner.js` — the AQA GCSE adapter (Biology, Chemistry, Physics, Maths, Combined Science). Exposes an optional `onDebug` callback (used by `tools/scanner-cli`'s `--debug` flag) and merges in any entries from `scanner/seeds/aqa-manual-links.json`.
- `scanner/seeds/aqa-manual-links.json` + `scanner/seeds/README.md` — admin-maintained fallback for official links the automated HTML crawl can't see (e.g. a JS-rendered resource page); ships empty, never pre-populated with guessed URLs.
- `scanner/test/aqaScanner.fixture.test.js` — offline fixture test for the parser/classifier logic (`npm run test:scanner` from the repo root), independent of AQA's live site.
- `scanner/otherBoardsAdapters.js` — disabled placeholders for Edexcel/OCR/WJEC-Eduqas.

All five `scanner/*.js` files are framework-agnostic (no `firebase-functions`
or `firebase-admin` imports) and are `require()`'d directly by
`tools/scanner-cli/` as well as by `index.js` here — there is exactly one
copy of the scan/validate/normalize/classify logic, not a fork per backend.

## One-time setup

```bash
npm install -g firebase-tools   # if not already installed
firebase login
firebase use studyresource-a4839   # or: firebase use --add
cd functions
npm install
```

## Deploy

```bash
firebase deploy --only functions
```

Deploy Firestore rules alongside (from the repo root, where `firestore.rules` lives):

```bash
firebase deploy --only firestore:rules
```

If this is the first deploy, make sure `firebase.json` at the repo root points at
`functions` and `firestore.rules`, e.g.:

```json
{
  "functions": { "source": "functions" },
  "firestore": { "rules": "firestore.rules" }
}
```

## Local testing

```bash
cd functions
npm run serve   # firebase emulators:start --only functions,firestore
```

## How the frontend calls these functions

`index.html` uses the Firebase JS SDK's `httpsCallable`, imported in the
Firebase bootstrap `<script type="module">` block alongside the existing
Auth/Firestore imports, and exposed on `window.firebaseFns.httpsCallable` /
`window.firebaseFunctions`. Every call automatically attaches the signed-in
user's ID token; each function independently re-verifies that token and
checks the caller's Firestore `users/{uid}.role === "admin"` before doing
anything — the frontend "Only admins can see this tab" check is a UX nicety,
not the security boundary.

## Re-enabling the browser Scanner buttons after a Blaze upgrade

After `firebase deploy --only functions` succeeds on a Blaze-plan project,
open `studyresource web/index.html`, find `const CLOUD_FUNCTIONS_AVAILABLE
= false;`, and set it to `true`. The Scanner tab's Run/Validate/Import/
Approve/Reject buttons re-enable automatically — no other frontend changes
are needed, since they already call these functions via `callAdminFunction`.

## Notes / limitations

- The AQA adapter parses AQA's public "assessment resources" page HTML. A
  confirmed live scan (`--debug`) showed this page currently exposes zero
  direct PDF links in its raw HTML — only generic nav links — likely
  because the real resource list is rendered client-side. The scanner
  intentionally does not classify a candidate as a paper asset just
  because its link *text* looks relevant (that was a real bug, fixed and
  covered by `scanner/test/aqaScanner.fixture.test.js`); a candidate must
  look like a genuine official file (filestore host, `.pdf`, or the AQA
  filestore filename pattern) and be confirmed `content-type:
  application/pdf` by a live request. See `scanner/seeds/README.md` for
  the manual-seed fallback this currently requires for AQA.
- Edexcel/OCR/WJEC-Eduqas adapters are stubbed and throw until implemented;
  `startPastPaperScan` rejects any `examBoard` other than `AQA` up front.
- Nothing in this backend ever fetches an admin-supplied arbitrary URL — only
  URLs discovered from an official page, or existing `paperAssets.officialUrl`
  values during `validateExistingPaperLinks`, and always after passing
  `assertSafeOfficialUrl`.
