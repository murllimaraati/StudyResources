// StudyResource Cloud Functions
//
// Server-side home for the admin-only "Official Past Paper Link Scanner".
// The browser app (index.html) never talks to exam-board sites directly —
// it calls these callable functions, which verify the caller is an admin,
// perform the scan/validation server-side, and write results to Firestore.
//
// Deploy with: firebase deploy --only functions
// (see functions/README.md for full setup + deploy instructions)

'use strict';

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');

const { runAqaGcseScan, getSupportedSubjectKeys } = require('./scanner/aqaScanner');
const { validateOfficialUrl } = require('./scanner/urlValidator');
const { isExamBoardEnabled } = require('./scanner/allowlist');
const { buildSubjectId, buildPaperId, buildAssetId, assetTypeForResourceType } = require('./scanner/normalizer');

admin.initializeApp();
setGlobalOptions({ region: 'us-central1', maxInstances: 10 });

const db = admin.firestore();

// ---------------------------------------------------------------------------
// Admin authorization
// ---------------------------------------------------------------------------

/**
 * Verifies the caller's Firebase ID token (done automatically by onCall)
 * AND that their Firestore users/{uid} profile has role === "admin".
 * Frontend admin checks are cosmetic only; this is the real gate.
 */
async function requireAdmin(request) {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError('unauthenticated', 'You must be signed in.');
  }

  const userSnap = await db.collection('users').doc(request.auth.uid).get();
  const profile = userSnap.exists ? userSnap.data() : null;

  if (!profile || profile.role !== 'admin') {
    throw new HttpsError('permission-denied', 'Admin access is required for this action.');
  }

  return {
    uid: request.auth.uid,
    email: profile.email || request.auth.token?.email || '',
    username: profile.username || ''
  };
}

async function writeAuditLog(action, actor, target, metadata = {}) {
  await db.collection('adminAuditLogs').add({
    action,
    actorUid: actor.uid,
    actorEmail: actor.email,
    target,
    metadata,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
}

// ---------------------------------------------------------------------------
// startPastPaperScan
// ---------------------------------------------------------------------------

exports.startPastPaperScan = onCall({ timeoutSeconds: 300, memory: '512MiB' }, async request => {
  const actor = await requireAdmin(request);

  const {
    examBoard = 'AQA',
    qualification = 'GCSE',
    subjectKey,
    yearFrom,
    yearTo,
    assetTypes = [],
    dryRun = true
  } = request.data || {};

  if (!subjectKey) {
    throw new HttpsError('invalid-argument', 'subjectKey is required.');
  }

  if (qualification !== 'GCSE') {
    throw new HttpsError('invalid-argument', 'Only GCSE is supported in this release.');
  }

  if (!isExamBoardEnabled(examBoard)) {
    throw new HttpsError(
      'failed-precondition',
      `${examBoard} does not have an enabled scanner adapter yet. Supported: AQA.`
    );
  }

  const jobRef = db.collection('scannerJobs').doc();
  await jobRef.set({
    id: jobRef.id,
    requestedByUid: actor.uid,
    requestedByEmail: actor.email,
    examBoard,
    qualification,
    subjectKey,
    yearFrom: yearFrom || null,
    yearTo: yearTo || null,
    assetTypes,
    dryRun: Boolean(dryRun),
    status: 'RUNNING',
    discoveredCount: 0,
    importedCount: 0,
    rejectedCount: 0,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    completedAt: null,
    error: null
  });

  await writeAuditLog('PAST_PAPER_SCAN_STARTED', actor, `${examBoard} ${qualification} ${subjectKey}`, {
    jobId: jobRef.id,
    dryRun: Boolean(dryRun),
    yearFrom,
    yearTo,
    assetTypes
  });

  try {
    const results = await runAqaGcseScan({ subjectKey, yearFrom, yearTo, assetTypes });

    let rejectedCount = 0;
    results.forEach(result => {
      if (result.status === 'BROKEN_LINK' || result.status === 'RESTRICTED') rejectedCount += 1;
    });

    // Firestore caps a batch at 500 writes; chunk well under that so large
    // multi-year scans never fail the commit.
    const WRITE_CHUNK_SIZE = 450;
    for (let offset = 0; offset < results.length; offset += WRITE_CHUNK_SIZE) {
      const batch = db.batch();
      results.slice(offset, offset + WRITE_CHUNK_SIZE).forEach(result => {
        const resultRef = db.collection('scannerResults').doc();
        batch.set(resultRef, {
          ...result,
          jobId: jobRef.id,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
      });
      await batch.commit();
    }

    await jobRef.update({
      status: 'COMPLETED',
      discoveredCount: results.length,
      rejectedCount,
      completedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await writeAuditLog('PAST_PAPER_SCAN_COMPLETED', actor, `${examBoard} ${qualification} ${subjectKey}`, {
      jobId: jobRef.id,
      discoveredCount: results.length,
      rejectedCount
    });

    return {
      jobId: jobRef.id,
      discoveredCount: results.length,
      rejectedCount,
      dryRun: Boolean(dryRun)
    };
  } catch (error) {
    await jobRef.update({
      status: 'FAILED',
      error: error.message || String(error),
      completedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await writeAuditLog('PAST_PAPER_SCAN_FAILED', actor, `${examBoard} ${qualification} ${subjectKey}`, {
      jobId: jobRef.id,
      error: error.message || String(error)
    });

    throw new HttpsError('internal', error.message || 'The scan failed.');
  }
});

// ---------------------------------------------------------------------------
// importScannerResults
// ---------------------------------------------------------------------------

exports.importScannerResults = onCall({ timeoutSeconds: 120 }, async request => {
  const actor = await requireAdmin(request);
  const { resultIds = [] } = request.data || {};

  if (!Array.isArray(resultIds) || !resultIds.length) {
    throw new HttpsError('invalid-argument', 'resultIds must be a non-empty array.');
  }

  let importedCount = 0;
  let skippedCount = 0;
  const now = admin.firestore.FieldValue.serverTimestamp();

  for (const resultId of resultIds) {
    const resultRef = db.collection('scannerResults').doc(resultId);
    const resultSnap = await resultRef.get();
    if (!resultSnap.exists) {
      skippedCount += 1;
      continue;
    }

    const result = resultSnap.data();

    // Refuse to publish low-confidence or unresolved links, no matter what
    // the admin selected — quality gate lives server-side, not just in UI.
    const isPublishable = (
      result.confidenceScore >= 0.9 &&
      (result.status === 'PENDING_REVIEW' || result.status === 'APPROVED') &&
      result.linkType === 'OFFICIAL_DIRECT_PDF'
    );

    if (!isPublishable) {
      await resultRef.update({ status: 'REJECTED', notes: admin.firestore.FieldValue.arrayUnion('Auto-rejected on import: confidence or link type below threshold.') });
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

    const assetRef = db.collection('paperAssets').doc(assetId);
    const existingAssetSnap = await assetRef.get();
    const previousUrl = existingAssetSnap.exists ? existingAssetSnap.data().officialUrl : null;

    batch.set(assetRef, {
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
      previousUrl: previousUrl && previousUrl !== result.officialUrl ? previousUrl : (existingAssetSnap.exists ? existingAssetSnap.data().previousUrl || null : null),
      linkType: result.linkType,
      sourceType: 'official_exam_board',
      sourceDomain: result.sourceDomain,
      contentType: result.contentType || '',
      httpStatus: result.httpStatus || null,
      status: 'APPROVED',
      confidenceScore: result.confidenceScore,
      lastCheckedAt: now,
      updatedAt: now,
      createdAt: existingAssetSnap.exists ? existingAssetSnap.data().createdAt || now : now
    }, { merge: true });

    batch.update(resultRef, {
      status: 'IMPORTED',
      importedAssetId: assetId
    });

    await batch.commit();
    importedCount += 1;
  }

  await writeAuditLog('PAST_PAPER_RESULTS_IMPORTED', actor, `${importedCount} asset(s)`, {
    resultIds,
    importedCount,
    skippedCount
  });

  return { importedCount, skippedCount };
});

// ---------------------------------------------------------------------------
// validateExistingPaperLinks
// ---------------------------------------------------------------------------

exports.validateExistingPaperLinks = onCall({ timeoutSeconds: 300 }, async request => {
  const actor = await requireAdmin(request);
  const { examBoard = 'AQA', qualification = 'GCSE', subjectKey } = request.data || {};

  let assetsQuery = db.collection('paperAssets')
    .where('examBoard', '==', examBoard)
    .where('qualification', '==', qualification);

  if (subjectKey) {
    assetsQuery = assetsQuery.where('subjectKey', '==', subjectKey);
  }

  const assetsSnap = await assetsQuery.get();

  let checkedCount = 0;
  let brokenCount = 0;
  let restrictedCount = 0;
  let okCount = 0;

  for (const assetDoc of assetsSnap.docs) {
    const asset = assetDoc.data();
    let validation;
    try {
      validation = await validateOfficialUrl(asset.officialUrl);
    } catch (error) {
      validation = { status: 'NEEDS_REVIEW', httpStatus: null, contentType: '', reason: error.message };
    }

    checkedCount += 1;
    let nextStatus = asset.status;
    if (validation.status === 'BROKEN_LINK') {
      nextStatus = 'BROKEN_LINK';
      brokenCount += 1;
    } else if (validation.status === 'RESTRICTED') {
      nextStatus = 'RESTRICTED';
      restrictedCount += 1;
    } else if (validation.status === 'VALID_PDF') {
      nextStatus = 'APPROVED';
      okCount += 1;
    } else {
      nextStatus = 'NEEDS_REVIEW';
    }

    await assetDoc.ref.update({
      status: nextStatus,
      httpStatus: validation.httpStatus,
      contentType: validation.contentType || asset.contentType || '',
      lastCheckedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  }

  await writeAuditLog('PAST_PAPER_LINKS_VALIDATED', actor, `${examBoard} ${qualification} ${subjectKey || 'all subjects'}`, {
    checkedCount,
    brokenCount,
    restrictedCount,
    okCount
  });

  return { checkedCount, brokenCount, restrictedCount, okCount };
});

// ---------------------------------------------------------------------------
// setUserAdminRole — small helper so role changes are always audited
// server-side too (the frontend already writes role directly via Firestore
// rules that only admins can satisfy; this optional callable adds an audit
// trail entry point for future use).
// ---------------------------------------------------------------------------

exports.reviewScannerResults = onCall({ timeoutSeconds: 60 }, async request => {
  const actor = await requireAdmin(request);
  const { resultIds = [], status } = request.data || {};

  if (!['APPROVED', 'REJECTED'].includes(status)) {
    throw new HttpsError('invalid-argument', 'status must be APPROVED or REJECTED.');
  }

  const batch = db.batch();
  resultIds.forEach(resultId => {
    batch.update(db.collection('scannerResults').doc(resultId), { status });
  });
  await batch.commit();

  await writeAuditLog(`PAST_PAPER_RESULTS_${status}`, actor, `${resultIds.length} result(s)`, { resultIds });

  return { updatedCount: resultIds.length };
});

exports.getSupportedScannerSubjects = onCall({ timeoutSeconds: 30 }, async request => {
  await requireAdmin(request);
  return { subjectKeys: getSupportedSubjectKeys() };
});
