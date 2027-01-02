const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const env = require('../config/env');

/**
 * Identity papers, degrees, certificates and CVs. They live outside the public /uploads folder and are
 * opened only through GET /api/files/:userId/:name, by their owner or an admin.
 * Always on this server's disk, even when S3 is on: that bucket is public.
 */
const PRIVATE_URL = '/api/files';
const privateRoot = path.resolve(process.cwd(), env.privateUploadDir);

const USER_ID = /^[a-f0-9]{24}$/;
const FILE_NAME = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/;

function privateFolder(userId) {
  const id = String(userId);
  if (!USER_ID.test(id)) throw new Error('Invalid user id');
  return path.join(privateRoot, id);
}

function newName(original) {
  const safe = path.basename(String(original || 'file')).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
  return `${crypto.randomBytes(8).toString('hex')}-${safe}`;
}

async function savePrivateFile(userId, original, buffer) {
  const folder = privateFolder(userId);
  const name = newName(original);
  await fs.promises.mkdir(folder, { recursive: true });
  await fs.promises.writeFile(path.join(folder, name), buffer);
  return `${PRIVATE_URL}/${userId}/${name}`;
}

/** Deletes the file behind a stored URL, but only when it belongs to that user. */
async function removePrivateFile(userId, url) {
  const [, id, name] = /^\/api\/files\/([^/]+)\/([^/]+)$/.exec(String(url || '')) || [];
  if (id !== String(userId) || !FILE_NAME.test(name || '')) return;
  await fs.promises.rm(path.join(privateFolder(id), name), { force: true });
}

module.exports = { PRIVATE_URL, USER_ID, FILE_NAME, privateFolder, savePrivateFile, removePrivateFile };
