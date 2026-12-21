const express = require('express');
const controller = require('./user.controller');
const { authenticate, authorize } = require('../../middleware/auth');
const { validate } = require('../../middleware/validate');
const {
  updateMeSchema,
  adminStatusSchema,
  adminListQuerySchema,
  blockSchema,
  mediaSchema,
} = require('./user.validator');
const { profileMediaUpload } = require('../../middleware/upload');
const { ROLES } = require('../../common/constants');

const router = express.Router();

router.get('/me', authenticate, controller.getMe);
router.patch('/me', authenticate, validate(updateMeSchema), controller.updateMe);
router.post(
  '/me/media',
  authenticate,
  profileMediaUpload.single('file'),
  validate(mediaSchema),
  controller.uploadMedia
);
router.get('/blocks', authenticate, controller.myBlocks);
router.post('/blocks', authenticate, validate(blockSchema), controller.block);
router.delete('/blocks/:id', authenticate, controller.unblock);

router.get(
  '/',
  authenticate,
  authorize(ROLES.ADMIN),
  validate(adminListQuerySchema, 'query'),
  controller.adminList
);
router.patch(
  '/:id/status',
  authenticate,
  authorize(ROLES.ADMIN),
  validate(adminStatusSchema),
  controller.adminSetStatus
);

module.exports = router;
