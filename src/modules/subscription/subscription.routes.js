const express = require('express');
const controller = require('./subscription.controller');
const { authenticate, authorize } = require('../../middleware/auth');
const { validate } = require('../../middleware/validate');
const { autoRenewSchema } = require('./subscription.validator');
const { ROLES } = require('../../common/constants');

const router = express.Router();

router.get('/me', authenticate, authorize(ROLES.STUDENT, ROLES.PARENT), controller.me);
router.get('/admin', authenticate, authorize(ROLES.ADMIN), controller.adminList);
router.post(
  '/:id/auto-renew',
  authenticate,
  authorize(ROLES.STUDENT, ROLES.PARENT, ROLES.ADMIN),
  validate(autoRenewSchema),
  controller.autoRenew
);

module.exports = router;
