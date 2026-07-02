// Placeholder adapters for exam boards planned for a later release.
// These are intentionally disabled (see allowlist.ENABLED_EXAM_BOARDS) so
// the scanner never silently scrapes a board it hasn't been built/tested
// for yet. Each adapter should follow the same shape as aqaScanner.js:
// export runXxxGcseScan({ subjectKey, yearFrom, yearTo, assetTypes }) that
// returns an array of scannerResults-shaped objects.

'use strict';

async function runEdexcelGcseScan() {
  throw new Error('The Pearson Edexcel scanner adapter is not implemented yet.');
}

async function runOcrGcseScan() {
  throw new Error('The OCR scanner adapter is not implemented yet.');
}

async function runWjecEduqasGcseScan() {
  throw new Error('The WJEC/Eduqas scanner adapter is not implemented yet.');
}

module.exports = { runEdexcelGcseScan, runOcrGcseScan, runWjecEduqasGcseScan };
