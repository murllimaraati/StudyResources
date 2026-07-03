// Initializes firebase-admin from a local service account key. This runs
// on the operator's own machine with full Admin SDK access (bypasses
// Firestore security rules by design, the same way the Firebase Console
// or any trusted server does) — there is no ID-token/role check here
// because possession of the service account key file *is* the
// authorization boundary. Keep that file out of git (see .gitignore) and
// off shared machines.

'use strict';

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');

function resolveServiceAccountPath() {
  const envPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  if (envPath) {
    const resolvedEnvPath = path.resolve(envPath);
    if (!fs.existsSync(resolvedEnvPath)) {
      throw new Error(
        `FIREBASE_SERVICE_ACCOUNT_PATH is set to "${envPath}" but that file does not exist.`
      );
    }
    return resolvedEnvPath;
  }

  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const defaultPath = path.join(repoRoot, '.secrets', 'firebase-service-account.json');
  if (fs.existsSync(defaultPath)) return defaultPath;

  throw new Error(
    'Could not find a Firebase service account key.\n' +
    '  Set FIREBASE_SERVICE_ACCOUNT_PATH to your key file, e.g. (PowerShell):\n' +
    '    $env:FIREBASE_SERVICE_ACCOUNT_PATH = "C:\\path\\to\\firebase-service-account.json"\n' +
    '  ...or save the key at:\n' +
    `    ${defaultPath}\n` +
    '  See the repo README for how to create this key in the Firebase Console.'
  );
}

let cachedDb = null;

function getDb() {
  if (cachedDb) return cachedDb;

  const serviceAccountPath = resolveServiceAccountPath();
  const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: serviceAccount.project_id
  });

  cachedDb = admin.firestore();
  return cachedDb;
}

module.exports = { admin, getDb };
