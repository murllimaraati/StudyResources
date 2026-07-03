#!/usr/bin/env node
// Local admin CLI: re-checks existing paperAssets.officialUrl values with
// HEAD/small-ranged-GET requests only (see functions/scanner/urlValidator.js)
// — never downloads a full PDF — and updates status/httpStatus/contentType.
//
// Usage (PowerShell or cmd, run from the repo root):
//   npm run validate-links -- --subject biology
//   npm run validate-links -- --examBoard AQA --qualification GCSE

'use strict';

const { parseArgs } = require('./lib/args');
const { getDb, admin } = require('./lib/firebaseAdmin');
const { getLocalActor, writeAuditLog } = require('./lib/auditLog');
const { validateOfficialUrl } = require('../../functions/scanner/urlValidator');

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const examBoard = String(args.examBoard || 'AQA').toUpperCase();
  const qualification = args.qualification || 'GCSE';
  const subjectKey = args.subject || null;

  const db = getDb();
  const actor = getLocalActor();

  let query = db.collection('paperAssets')
    .where('examBoard', '==', examBoard)
    .where('qualification', '==', qualification);

  if (subjectKey) {
    query = query.where('subjectKey', '==', subjectKey);
  }

  const snapshot = await query.get();
  if (snapshot.empty) {
    console.log('No matching paperAssets found.');
    return;
  }

  console.log(`Validating ${snapshot.size} official link(s)…`);

  let checkedCount = 0;
  let brokenCount = 0;
  let restrictedCount = 0;
  let okCount = 0;

  for (const assetDoc of snapshot.docs) {
    const asset = assetDoc.data();
    let validation;
    try {
      validation = await validateOfficialUrl(asset.officialUrl);
    } catch (error) {
      validation = { status: 'NEEDS_REVIEW', httpStatus: null, contentType: '', reason: error.message };
    }

    checkedCount += 1;

    let nextStatus;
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

    console.log(`  [${nextStatus}] ${asset.subjectName} ${asset.seriesTitle} ${asset.paperName} - ${asset.resourceType}`);
  }

  await writeAuditLog(db, admin, 'PAST_PAPER_LINKS_VALIDATED', actor, `${examBoard} ${qualification} ${subjectKey || 'all subjects'}`, {
    checkedCount,
    brokenCount,
    restrictedCount,
    okCount
  });

  console.log('');
  console.log('Validation complete.');
  console.log(`  Checked:    ${checkedCount}`);
  console.log(`  OK:         ${okCount}`);
  console.log(`  Broken:     ${brokenCount}`);
  console.log(`  Restricted: ${restrictedCount}`);
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
