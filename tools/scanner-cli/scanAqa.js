#!/usr/bin/env node
// Local admin CLI: scans official AQA GCSE resource pages and writes
// scannerJobs + scannerResults to Firestore. Never writes to
// subjects/papers/paperAssets — that only happens via import-results.js,
// so a scan (dry or not) can never publish anything on its own.
//
// Usage (PowerShell or cmd, run from the repo root):
//   npm run scan:aqa -- --subject biology --from 2023 --to 2023 --dryRun
//
// Add --debug to see exactly what the AQA page returned (HTTP status,
// content-type, link counts, a raw HTML dump, and an accept/reject reason
// for every candidate link) — use this first if a scan reports 0 results:
//   npm run scan:aqa -- --subject biology --from 2023 --to 2023 --dryRun --debug

'use strict';

const { parseArgs, parseBooleanFlag } = require('./lib/args');
const { getDb, admin } = require('./lib/firebaseAdmin');
const { getLocalActor, writeAuditLog } = require('./lib/auditLog');
const { createDebugHandler } = require('./lib/debugPrinter');
const { runAqaGcseScan, isSupportedSubject } = require('../../functions/scanner/aqaScanner');
const { isExamBoardEnabled } = require('../../functions/scanner/allowlist');

const WRITE_CHUNK_SIZE = 450; // stay well under Firestore's 500-write batch cap

async function commitInChunks(db, docs) {
  for (let offset = 0; offset < docs.length; offset += WRITE_CHUNK_SIZE) {
    const batch = db.batch();
    docs.slice(offset, offset + WRITE_CHUNK_SIZE).forEach(({ ref, data }) => batch.set(ref, data));
    await batch.commit();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const subjectKey = args.subject;
  if (!subjectKey) {
    console.error('Usage: npm run scan:aqa -- --subject biology --from 2023 --to 2023 --dryRun');
    process.exitCode = 1;
    return;
  }

  const examBoard = String(args.examBoard || 'AQA').toUpperCase();
  const qualification = args.qualification || 'GCSE';
  const yearFrom = args.from ? Number(args.from) : null;
  const yearTo = args.to ? Number(args.to) : null;
  const assetTypes = args.assetTypes
    ? String(args.assetTypes).split(',').map(value => value.trim()).filter(Boolean)
    : [];
  const dryRun = parseBooleanFlag(args.dryRun, true);
  const debug = parseBooleanFlag(args.debug, false);

  if (qualification !== 'GCSE') {
    console.error('Only GCSE is supported in this release.');
    process.exitCode = 1;
    return;
  }

  if (!isExamBoardEnabled(examBoard)) {
    console.error(`${examBoard} does not have an enabled scanner adapter yet. Supported: AQA.`);
    process.exitCode = 1;
    return;
  }

  if (!isSupportedSubject(subjectKey)) {
    console.error(`Subject "${subjectKey}" is not yet supported by the AQA GCSE scanner.`);
    process.exitCode = 1;
    return;
  }

  const db = getDb();
  const actor = getLocalActor();

  const jobRef = db.collection('scannerJobs').doc();
  await jobRef.set({
    id: jobRef.id,
    requestedByUid: actor.uid,
    requestedByEmail: actor.email,
    examBoard,
    qualification,
    subjectKey,
    yearFrom,
    yearTo,
    assetTypes,
    dryRun,
    status: 'RUNNING',
    discoveredCount: 0,
    importedCount: 0,
    rejectedCount: 0,
    source: 'local-cli',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    completedAt: null,
    error: null
  });

  console.log(`Started scan job ${jobRef.id} (${examBoard} ${qualification} ${subjectKey}, dryRun=${dryRun})`);

  await writeAuditLog(db, admin, 'PAST_PAPER_SCAN_STARTED', actor, `${examBoard} ${qualification} ${subjectKey}`, {
    jobId: jobRef.id,
    dryRun,
    yearFrom,
    yearTo,
    assetTypes
  });

  try {
    console.log('Scanning official AQA resources…');

    // Capture page-fetch stats even without --debug, so a 0-result scan can
    // still point at --debug instead of just silently reporting nothing.
    let pageStats = null;
    const printingHandler = debug ? createDebugHandler(subjectKey) : null;
    const onDebug = event => {
      if (event.type === 'PAGE_FETCH') pageStats = event;
      if (printingHandler) printingHandler(event);
    };

    const results = await runAqaGcseScan({ subjectKey, yearFrom, yearTo, assetTypes, onDebug });

    if (debug) {
      console.log('');
    }

    const rejectedCount = results.filter(result => (
      result.status === 'BROKEN_LINK' || result.status === 'RESTRICTED'
    )).length;
    const pendingReviewCount = results.filter(result => result.status === 'PENDING_REVIEW').length;

    const docs = results.map(result => ({
      ref: db.collection('scannerResults').doc(),
      data: { ...result, jobId: jobRef.id, createdAt: admin.firestore.FieldValue.serverTimestamp() }
    }));
    await commitInChunks(db, docs);

    await jobRef.update({
      status: 'COMPLETED',
      discoveredCount: results.length,
      rejectedCount,
      completedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await writeAuditLog(db, admin, 'PAST_PAPER_SCAN_COMPLETED', actor, `${examBoard} ${qualification} ${subjectKey}`, {
      jobId: jobRef.id,
      discoveredCount: results.length,
      rejectedCount
    });

    console.log('');
    console.log('Scan complete. Nothing has been published yet.');
    console.log(`  Job ID:                        ${jobRef.id}`);
    console.log(`  Discovered:                    ${results.length}`);
    console.log(`  Pending review (likely valid): ${pendingReviewCount}`);
    console.log(`  Rejected (broken/restricted):  ${rejectedCount}`);

    if (results.length === 0 && pageStats && pageStats.noDirectPdfLinksFound) {
      console.log('');
      console.log('No direct PDF links found in raw AQA HTML.');
      console.log(pageStats.noDirectPdfLinksReason);
      if (!debug) {
        console.log('');
        console.log('Re-run with --debug to see the full breakdown (link counts, samples, per-candidate reasons):');
        console.log(`  npm run scan:aqa -- --subject ${subjectKey} --from ${yearFrom || ''} --to ${yearTo || ''} --dryRun --debug`.replace(/\s+/g, ' '));
      }
    } else if (results.length === 0 && !debug) {
      console.log('');
      console.log('No candidates were found. Re-run with --debug to see exactly what the');
      console.log('AQA page returned (HTTP status, link counts, a raw HTML dump, and why):');
      console.log(`  npm run scan:aqa -- --subject ${subjectKey} --from ${yearFrom || ''} --to ${yearTo || ''} --dryRun --debug`.replace(/\s+/g, ' '));
    }

    if (results.length === 0 && pageStats && pageStats.possiblyJsRendered) {
      console.log('');
      console.log('The AQA page may be JavaScript-rendered (see the --debug output above).');
      console.log('If confirmed, add manually-verified links to');
      console.log('functions/scanner/seeds/aqa-manual-links.json (see that folder\'s README).');
    }

    console.log('');
    console.log('Review the results in the admin "Scanner Results" tab, then import with:');
    console.log(`  npm run import-results -- --jobId ${jobRef.id}`);
  } catch (error) {
    await jobRef.update({
      status: 'FAILED',
      error: error.message || String(error),
      completedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await writeAuditLog(db, admin, 'PAST_PAPER_SCAN_FAILED', actor, `${examBoard} ${qualification} ${subjectKey}`, {
      jobId: jobRef.id,
      error: error.message || String(error)
    });

    console.error('Scan failed:', error.message || error);
    process.exitCode = 1;
  }
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
