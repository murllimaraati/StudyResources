// Attributes local CLI actions in adminAuditLogs the same way the (now
// optional) Cloud Functions did, so the audit trail stays consistent
// regardless of which path performed the scan/import.

'use strict';

const os = require('os');

function getLocalActor() {
  const email = process.env.STUDYRESOURCE_ADMIN_EMAIL || `${os.userInfo().username}@local-cli`;
  return {
    uid: `local-cli:${os.userInfo().username}`,
    email
  };
}

async function writeAuditLog(db, admin, action, actor, target, metadata = {}) {
  await db.collection('adminAuditLogs').add({
    action,
    actorUid: actor.uid,
    actorEmail: actor.email,
    target,
    metadata,
    source: 'local-cli',
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
}

module.exports = { getLocalActor, writeAuditLog };
