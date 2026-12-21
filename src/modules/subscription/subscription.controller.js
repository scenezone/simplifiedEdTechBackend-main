const subscriptionService = require('./subscription.service');
const { success } = require('../../common/response');
const { asyncHandler } = require('../../utils/asyncHandler');

const me = asyncHandler(async (req, res) => {
  const data = await subscriptionService.getMine(req.user, req.query);
  return success(res, data);
});

const autoRenew = asyncHandler(async (req, res) => {
  const data = await subscriptionService.setAutoRenew(req.user, req.params.id, req.body.autoRenew);
  return success(res, data, data.autoRenew ? 'Auto-renew turned on' : 'Auto-renew turned off');
});

const adminList = asyncHandler(async (req, res) => {
  const data = await subscriptionService.adminList(req.query);
  return success(res, data);
});

module.exports = { me, autoRenew, adminList };
