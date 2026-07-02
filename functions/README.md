# StudyResource Cloud Functions — Official Past Paper Link Scanner

Server-side backend for the admin-only Past Paper Scanner. Runs on Firebase
Cloud Functions (2nd gen). It never downloads or hosts PDFs — it only
discovers, validates, and records **official direct URLs**.

## Files

- `index.js` — callable functions: `startPastPaperScan`, `importScannerResults`,
  `validateExistingPaperLinks`, `reviewScannerResults`, `getSupportedScannerSubjects`.
- `scanner/allowlist.js` — official exam-board domain allowlist + SSRF checks.
- `scanner/urlValidator.js` — HEAD/small-GET URL validation, never downloads a full PDF.
- `scanner/normalizer.js` — subject/session/tier/resource-type normalization and stable slug builders.
- `scanner/assetClassifier.js` — classifies a candidate link (Question Paper / Mark Scheme / etc.) with a confidence score.
- `scanner/aqaScanner.js` — the AQA GCSE adapter (Biology, Chemistry, Physics, Maths, Combined Science).
- `scanner/otherBoardsAdapters.js` — disabled placeholders for Edexcel/OCR/WJEC-Eduqas.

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

## Notes / limitations

- The AQA adapter parses AQA's public "assessment resources" page HTML. AQA
  occasionally restructures that page; if a scan returns 0 results, check
  `scanner/aqaScanner.js`'s `AQA_GCSE_SUBJECTS` resource URLs and the link
  extraction logic in `extractCandidateLinks`/`parseAqaFilename` first.
- Edexcel/OCR/WJEC-Eduqas adapters are stubbed and throw until implemented;
  `startPastPaperScan` rejects any `examBoard` other than `AQA` up front.
- Nothing in this backend ever fetches an admin-supplied arbitrary URL — only
  URLs discovered from an official page, or existing `paperAssets.officialUrl`
  values during `validateExistingPaperLinks`, and always after passing
  `assertSafeOfficialUrl`.
