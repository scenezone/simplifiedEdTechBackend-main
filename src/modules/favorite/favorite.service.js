const FavoriteItem = require('./favorite.model');
const { FavoriteTutor } = require('../tutor/tutor.model');
const ApiError = require('../../common/ApiError');
const { KINDS } = require('./favorite.validator');

/**
 * Whose favourites are we reading/writing? Students: their own. Parents: the linked child
 * passed as studentUserId (403 when not linked), else the parent's own list.
 */
async function resolveOwner(user, studentUserId) {
  if (!user?.id) return null;
  if (user.role === 'parent' && studentUserId) {
    const parentRepo = require('../parent/parent.repo');
    const link = await parentRepo.findLink(user.id, studentUserId);
    if (!link) throw new ApiError(403, 'Student not linked to this parent');
    return String(studentUserId);
  }
  return String(user.id);
}

// Legacy resource bookmarks become FavoriteItem rows the first time the owner's list is read.
async function migrateResourceBookmarks(userId) {
  const { ResourceBookmark } = require('../resource/resource.model');
  const legacy = await ResourceBookmark.find({ userId }).select('resourceId');
  if (!legacy.length) return;
  await FavoriteItem.bulkWrite(
    legacy.map((b) => ({
      updateOne: {
        filter: { userId, kind: 'resource', targetId: b.resourceId },
        update: { $setOnInsert: { userId, kind: 'resource', targetId: b.resourceId } },
        upsert: true,
      },
    }))
  );
  await ResourceBookmark.deleteMany({ userId, _id: { $in: legacy.map((b) => b._id) } });
}

async function list(userId, kind) {
  const filter = { userId };
  if (kind) {
    if (!KINDS.includes(kind)) throw new ApiError(400, 'Unknown favourite kind');
    filter.kind = kind;
  }
  if (!kind || kind === 'resource') await migrateResourceBookmarks(userId);
  return FavoriteItem.find(filter).sort({ createdAt: -1 });
}

async function idsFor(userId, kind) {
  if (!userId) return [];
  if (kind === 'resource') await migrateResourceBookmarks(userId);
  const rows = await FavoriteItem.find({ userId, kind }).select('targetId');
  return rows.map((r) => r.targetId);
}

async function idSet(userId, kind) {
  return new Set((await idsFor(userId, kind)).map(String));
}

async function add(userId, kind, targetId) {
  if (!KINDS.includes(kind)) throw new ApiError(400, 'Unknown favourite kind');
  const row = await FavoriteItem.findOneAndUpdate(
    { userId, kind, targetId },
    { userId, kind, targetId },
    { upsert: true, returnDocument: 'after' }
  );
  if (kind === 'tutor') {
    await FavoriteTutor.findOneAndUpdate(
      { studentUserId: userId, tutorUserId: targetId },
      { studentUserId: userId, tutorUserId: targetId },
      { upsert: true }
    );
  }
  return row;
}

async function remove(userId, kind, targetId) {
  const row = await FavoriteItem.findOneAndDelete({ userId, kind, targetId });
  if (kind === 'tutor') {
    await FavoriteTutor.findOneAndDelete({ studentUserId: userId, tutorUserId: targetId });
  }
  if (kind === 'resource') {
    const { ResourceBookmark } = require('../resource/resource.model');
    await ResourceBookmark.deleteMany({ userId, resourceId: targetId });
  }
  return row;
}

module.exports = { resolveOwner, migrateResourceBookmarks, list, idsFor, idSet, add, remove };
