/*
 * Moves identity papers, degrees, certificates and CVs from the public /uploads folder into private storage
 * and updates the saved links. Run from the API folder. Safe to run again.
 *   node scripts/move-private-documents.js          shows what would change
 *   node scripts/move-private-documents.js --apply  does it
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const ROOT = process.cwd();
const env = require(path.join(ROOT, 'src/config/env'));
const { savePrivateFile } = require(path.join(ROOT, 'src/utils/privateFiles'));
const { VERIFICATION_DOC_FIELDS } = require(path.join(ROOT, 'src/common/constants'));

const apply = process.argv.includes('--apply');
const uploads = path.resolve(ROOT, env.uploadDir);
const publicName = (url) => /^\/uploads\/([^/]+)$/.exec(String(url || ''))?.[1];

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const moved = new Set();
  const count = { links: 0, missing: 0 };

  const move = async (userId, url, save) => {
    const name = publicName(url);
    if (!name) return;
    const file = path.join(uploads, name);
    if (!fs.existsSync(file)) {
      count.missing += 1;
      return;
    }
    count.links += 1;
    moved.add(name);
    if (apply) await save(await savePrivateFile(userId, name, await fs.promises.readFile(file)));
  };

  const verifications = db.collection('tutorverifications');
  for (const v of await verifications.find().toArray()) {
    for (const field of VERIFICATION_DOC_FIELDS) {
      for (const doc of v.documents?.[field] || []) {
        await move(v.tutorUserId, doc.url, (url) =>
          verifications.updateOne(
            { _id: v._id, [`documents.${field}._id`]: doc._id },
            { $set: { [`documents.${field}.$.url`]: url } }
          )
        );
      }
      await move(v.tutorUserId, v[`${field}Doc`], (url) =>
        verifications.updateOne({ _id: v._id }, { $set: { [`${field}Doc`]: url } })
      );
    }
  }
  for (const name of ['tutorprofiles', 'studentprofiles', 'parentprofiles']) {
    const profiles = db.collection(name);
    for (const p of await profiles.find().toArray()) {
      for (const [group, key] of [
        ['identity', 'documentUrl'],
        ['gst', 'certificateUrl'],
      ]) {
        await move(p.userId, p[group]?.[key], (url) =>
          profiles.updateOne({ _id: p._id }, { $set: { [`${group}.${key}`]: url } })
        );
      }
    }
  }

  // Delete the public copies, unless another record (a chat, a resource) still links to the same file.
  let deleted = 0;
  const kept = [];
  if (apply && moved.size) {
    const all = [];
    for (const c of await db.listCollections().toArray()) {
      for (const d of await db.collection(c.name).find().toArray()) all.push(JSON.stringify(d));
    }
    const text = all.join('\n');
    for (const name of moved) {
      if (text.includes(`/uploads/${name}"`)) kept.push(name);
      else {
        await fs.promises.rm(path.join(uploads, name), { force: true });
        deleted += 1;
      }
    }
  }
  console.log(apply ? 'Done.' : 'Check only, nothing changed.', {
    linksToMove: count.links,
    files: moved.size,
    missingFiles: count.missing,
    publicCopiesDeleted: deleted,
    stillLinkedElsewhere: kept,
  });
  await mongoose.disconnect();
})().catch((err) => {
  console.error('FAILED', err.message);
  process.exit(1);
});
