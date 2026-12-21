const favoriteService = require('./favorite.service');
const { success, created } = require('../../common/response');
const { asyncHandler } = require('../../utils/asyncHandler');

const list = asyncHandler(async (req, res) => {
  const owner = await favoriteService.resolveOwner(req.user, req.query.studentUserId);
  const data = await favoriteService.list(owner, req.query.kind);
  return success(res, data);
});

const add = asyncHandler(async (req, res) => {
  const owner = await favoriteService.resolveOwner(
    req.user,
    req.body.studentUserId || req.query.studentUserId
  );
  const data = await favoriteService.add(owner, req.body.kind, req.body.targetId);
  return created(res, data, 'Saved to favourites');
});

const remove = asyncHandler(async (req, res) => {
  const owner = await favoriteService.resolveOwner(req.user, req.query.studentUserId);
  const data = await favoriteService.remove(owner, req.params.kind, req.params.targetId);
  return success(res, data, 'Removed from favourites');
});

module.exports = { list, add, remove };
