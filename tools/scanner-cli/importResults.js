#!/usr/bin/env node
// Local admin CLI: imports scannerResults for one job into the published
// subjects/papers/paperAssets collections. Deterministic IDs (see
// functions/scanner/normalizer.js) make this safe to re-run — it upserts
// rather than duplicating. Only official, validated, high-confidence
// direct-PDF links are ever published; everything else is auto-rejected.
//
// Usage (PowerShell or cmd, run from the repo root):
//   npm run import-results -- --jobId <jobId>
//   npm run import-results -- --jobId <jobId> --resultIds id1,id2 --minConfidence 0.9

'use strict';

const { parseArgs } = require('./lib/args');
const { getDb, admin } = require('./lib/firebaseAdmin');
const { getLocalActor, writeAuditLog } = require('./lib/auditLog');
const {
  buildSubjectId,
  buildPaperId,
  buildAssetId,
  assetTypeForResourceType
} = require('../../functions/scanner/normalizer');

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const jobId = args.jobId;
  if (!jobId) {
    console.error('Usage: npm run import-results -- --jobId <jobId> [--resultIds id1,id2] [--minConfidence 0.9]');
    process.exitCode = 1;
    return;
  }

  const resultIdFilter = args.resultIds
    ? new Set(String(args.resultIds).split(',').map(value => value.trim()).filter(Boolean))
    : null;
  const minConfidence = args.minConfidence !== undefined ? Number(args.minConfidence) : 0.9;

  const db = getDb();
  const actor = getLocalActor();

  const snapshot = await db.collection('scannerResults').where('jobId', '==', jobId).get();
  if (snapshot.empty) {
    console.error(`No scannerResults found for jobId "${jobId}".`);
    process.exitCode = 1;
    return;
  }

  let importedCount = 0;
  let skippedCount = 0;
  const importedResultIds = [];
  const now = admin.firestore.FieldValue.serverTimestamp();

  for (const resultDoc of snapshot.docs) {
    if (resultIdFilter && !resultIdFilter.has(resultDoc.id)) continue;

    const result = resultDoc.data();

    // Quality gate lives here, not just in the UI: refuse to publish
    // low-confidence or unresolved links no matter what was selected.
    const isPublishable = (
      typeof result.confidenceScore === 'number' &&
      result.confidenceScore >= minConfidence &&
      (result.status === 'PENDING_REVIEW' || result.status === 'APPROVED') &&
      result.linkType === 'OFFICIAL_DIRECT_PDF'
    );

    if (!isPublishable) {
      await resultDoc.ref.update({
        status: 'REJECTED',
        notes: admin.firestore.FieldValue.arrayUnion('Auto-rejected on import: confidence or link type below threshold.')
      });
      skippedCount += 1;
      continue;
    }

    const subjectId = buildSubjectId({
      qualification: result.qualification,
      examBoardSlug: result.examBoardSlug,
      subjectKey: result.subjectKey
    });
    const paperId = result.paperId || buildPaperId(result);
    const assetId = result.assetId || buildAssetId({ paperId, resourceType: result.resourceType });

    const existingAssetSnap = await db.collection('paperAssets').doc(assetId).get();
    const existingAsset = existingAssetSnap.exists ? existingAssetSnap.data() : null;
    const previousUrl = existingAsset ? existingAsset.officialUrl : null;

    const batch = db.batch();

    batch.set(db.collection('subjects').doc(subjectId), {
      id: subjectId,
      qualification: result.qualification,
      examBoard: result.examBoard,
      examBoardSlug: result.examBoardSlug,
      subjectKey: result.subjectKey,
      subjectName: result.subjectName,
      title: `${result.examBoard} ${result.qualification} ${result.subjectName} Past Papers`,
      description: `Browse ${result.examBoard} ${result.qualification} ${result.subjectName} question papers, mark schemes, and other official exam-board resources.`,
      enabled: true,
      updatedAt: now
    }, { merge: true });

    batch.set(db.collection('papers').doc(paperId), {
      id: paperId,
      qualification: result.qualification,
      examBoard: result.examBoard,
      examBoardSlug: result.examBoardSlug,
      subjectKey: result.subjectKey,
      subjectName: result.subjectName,
      specificationCode: result.specificationCode || '',
      seriesTitle: result.seriesTitle,
      year: result.year,
      session: result.session,
      paperName: result.paperName,
      paperNumber: result.paperNumber || '',
      tier: result.tier || 'Not tiered',
      status: 'PUBLISHED',
      updatedAt: now
    }, { merge: true });

    batch.set(db.collection('paperAssets').doc(assetId), {
      id: assetId,
      paperId,
      qualification: result.qualification,
      examBoard: result.examBoard,
      examBoardSlug: result.examBoardSlug,
      subjectKey: result.subjectKey,
      subjectName: result.subjectName,
      specificationCode: result.specificationCode || '',
      seriesTitle: result.seriesTitle,
      year: result.year,
      session: result.session,
      paperName: result.paperName,
      assetType: result.assetType || assetTypeForResourceType(result.resourceType),
      resourceType: result.resourceType,
      label: result.resourceType,
      officialUrl: result.officialUrl,
      previousUrl: previousUrl && previousUrl !== result.officialUrl ? previousUrl : (existingAsset ? existingAsset.previousUrl || null : null),
      linkType: result.linkType,
      sourceType: 'official_exam_board',
      sourceDomain: result.sourceDomain,
      contentType: result.contentType || '',
      httpStatus: result.httpStatus || null,
      status: 'APPROVED',
      confidenceScore: result.confidenceScore,
      lastCheckedAt: now,
      updatedAt: now,
      createdAt: existingAsset ? existingAsset.createdAt || now : now
    }, { merge: true });

    batch.update(resultDoc.ref, { status: 'IMPORTED', importedAssetId: assetId });

    await batch.commit();
    importedCount += 1;
    importedResultIds.push(resultDoc.id);

    console.log(`  [IMPORTED] ${result.subjectName} ${result.seriesTitle} ${result.paperName} - ${result.resourceType}`);
  }

  await db.collection('scannerJobs').doc(jobId).update({
    importedCount: admin.firestore.FieldValue.increment(importedCount)
  }).catch(() => {
    // Job doc may not exist if resultIds were imported from an ad-hoc write; non-fatal.
  });

  await writeAuditLog(db, admin, 'PAST_PAPER_RESULTS_IMPORTED', actor, `${importedCount} asset(s)`, {
    jobId,
    resultIds: importedResultIds,
    importedCount,
    skippedCount
  });

  console.log('');
  console.log('Import complete.');
  console.log(`  Imported: ${importedCount}`);
  console.log(`  Skipped:  ${skippedCount}`);
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
