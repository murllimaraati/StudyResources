# StudyResource

A GCSE past-paper study site with an admin-only **Official Past Paper Link
Scanner**. The scanner discovers, validates, and records **official direct
PDF URLs** from exam-board sites (AQA first) — StudyResource never
downloads, hosts, mirrors, or proxies a PDF. Approved links open the
official exam-board PDF directly in a new tab.

Runs entirely on the **Firebase Spark (free) plan** — scanning and
publishing happen from a local Node.js CLI on your own computer, using the
Firebase Admin SDK. **Cloud Functions and the Blaze plan are not required.**

## Project layout

```
studyresource web/        the site itself (index.html, static assets)
tools/scanner-cli/        local admin CLI: scan / import / validate
functions/                optional Cloud Functions (Blaze-only, not required — see functions/README.md)
firestore.rules           Firestore security rules
firestore.indexes.json    Firestore composite indexes
firebase.json             Firebase project config (hosting + rules + indexes)
```

## 1. Create a Firebase service account key

1. Open the [Firebase Console](https://console.firebase.google.com/) for
   the `studyresource-a4839` project.
2. Go to **Project settings → Service accounts**.
3. Click **Generate new private key** and confirm. A `.json` file downloads.

This key grants full Admin SDK access to your Firestore database — treat it
like a password.

## 2. Save the key somewhere safe (never in the repo)

Either of these works:

- **Recommended:** save it as `.secrets/firebase-service-account.json` in
  the repo root. This path is already in `.gitignore` and will never be
  committed.
- **Or:** save it anywhere else on your machine and point the
  `FIREBASE_SERVICE_ACCOUNT_PATH` environment variable at it (step 3).

## 3. Windows PowerShell setup

Open PowerShell in the repo root (`StudyResources\`):

```powershell
# Install CLI dependencies (firebase-admin, cheerio)
npm install

# Only needed if you did NOT save the key at .secrets\firebase-service-account.json —
# set this once per terminal session:
$env:FIREBASE_SERVICE_ACCOUNT_PATH = "C:\path\to\firebase-service-account.json"

# To make it persist across terminal sessions (current user only):
setx FIREBASE_SERVICE_ACCOUNT_PATH "C:\path\to\firebase-service-account.json"
```

`setx` writes the variable permanently but won't affect your *current*
PowerShell window — open a new one, or also run the `$env:...` line above
for the current session.

## 4. Run an AQA Biology 2023 dry scan

```powershell
npm run scan:aqa -- --subject biology --from 2023 --to 2023 --dryRun
```

This scans AQA's public GCSE Biology resources page, validates each
candidate PDF link against the official-domain allowlist and an
SSRF-safe HEAD/small-ranged-GET check, and writes the results to the
`scannerJobs` and `scannerResults` Firestore collections. **Nothing is
published to the site yet.** The command prints a `jobId` and a summary —
copy the `jobId` for the next step.

Run more subjects the same way:

```powershell
npm run scan:aqa -- --subject chemistry --from 2023 --to 2023 --dryRun
npm run scan:aqa -- --subject physics --from 2023 --to 2023 --dryRun
npm run scan:aqa -- --subject maths --from 2023 --to 2023 --dryRun
npm run scan:aqa -- --subject combinedScience --from 2023 --to 2023 --dryRun
```

### If a scan reports 0 discovered results

Add `--debug` to see exactly what happened:

```powershell
npm run scan:aqa -- --subject biology --from 2023 --to 2023 --dryRun --debug
```

This prints the exact AQA URL fetched, HTTP status, content-type, response
length, how many links/PDF-looking links/allowlisted-domain links were
found, the first 20 hrefs and first 20 PDF candidates, and an
accept/reject reason for every candidate the scanner actually considered.
It also saves the raw HTML to `tools/scanner-cli/.debug/` (gitignored) so
you can open it in a text editor and compare it with what your browser
shows at the same URL.

If the debug output says the page "may be JavaScript-rendered" (AQA's
resource list loads via client-side JavaScript rather than being present
in the server-rendered HTML), the automated crawl genuinely cannot see
those links — that's not a bug, it's a real limitation of fetching raw
HTML. In that case, add manually-verified official URLs to
`functions/scanner/seeds/aqa-manual-links.json` (see the README in that
folder). Every seed entry still goes through the exact same
allowlist/SSRF check and live validation as an automatically discovered
link before anything can be imported — you're only supplying the starting
URL, never bypassing a safety check.

To confirm the scanner's parsing/classification logic itself is correct
(independent of AQA's live page), run the fixture test:

```powershell
npm run test:scanner
```

You can review what was found in the site's **Admin → Scanner Results**
tab (sign in as an admin first) before importing anything.

## 5. Import results

```powershell
npm run import-results -- --jobId <jobId from step 4>
```

Only official, validated, high-confidence
(`confidenceScore >= 0.9` by default) direct-PDF links (`linkType ==
OFFICIAL_DIRECT_PDF`) are published. This upserts `subjects`, `papers`,
and `paperAssets` using deterministic IDs, so re-running import is safe —
it updates existing records instead of duplicating them. Optional flags:

```powershell
# Import only specific results from a job
npm run import-results -- --jobId <jobId> --resultIds resultId1,resultId2

# Lower (or raise) the confidence bar for this run
npm run import-results -- --jobId <jobId> --minConfidence 0.85
```

## 6. Re-validate published links later

```powershell
npm run validate-links -- --subject biology
npm run validate-links -- --examBoard AQA --qualification GCSE
```

Re-checks existing `paperAssets.officialUrl` values with HEAD / small
ranged-GET requests only — it never downloads a full PDF — and updates
`status`/`httpStatus`/`contentType`/`lastCheckedAt`.

## 7. Deploy only what Spark plan supports

You do **not** need to deploy Cloud Functions. Deploy the rest with the
[Firebase CLI](https://firebase.google.com/docs/cli) (`npm install -g
firebase-tools`, then `firebase login`, then `firebase use
studyresource-a4839` or `firebase use --add`):

```powershell
firebase deploy --only firestore:rules
firebase deploy --only firestore:indexes
firebase deploy --only hosting
```

**Cloud Functions are not required.** `functions/` is kept as an optional,
already-written upgrade path for later if you move to the Blaze plan — see
`functions/README.md`. Until then, the admin Scanner tab's action buttons
are disabled in the site UI and a notice points admins at these CLI
commands instead.

## Everyday admin workflow

1. `npm run scan:aqa -- --subject <subject> --from <year> --to <year> --dryRun`
2. Open the site, sign in as an admin, go to **Admin → Scanner Results**,
   and review what was found (all reads there are direct, rules-gated
   Firestore queries — no Cloud Functions involved).
3. `npm run import-results -- --jobId <jobId>` to publish the ones you
   approve of.
4. Check **Admin → Paper Assets** and the AQA subject pages — imported
   papers and their official PDF buttons appear immediately.
5. Periodically: `npm run validate-links -- --subject <subject>` to catch
   broken or restricted links.

## Security notes

- The service account key is never read by `index.html` and never leaves
  your machine — the CLI runs locally and talks to Firestore directly via
  the Admin SDK.
- `.gitignore` excludes `.secrets/`, any `*firebase-service-account*.json`,
  and `serviceAccountKey.json` — double check `git status` before
  committing if you ever save a key inside the repo by mistake.
- The scanner only ever fetches URLs from the official exam-board
  allowlist (`functions/scanner/allowlist.js`) after SSRF/private-IP/
  protocol checks — see that file for the full list.
- Firestore rules (`firestore.rules`) keep published paper data
  public-read / admin-write, and scanner internals
  (`scannerJobs`/`scannerResults`/`adminAuditLogs`) admin-read/write only,
  regardless of which path (CLI or a future Cloud Functions deploy) wrote
  them.
