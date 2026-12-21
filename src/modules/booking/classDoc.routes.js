const express = require('express');
const classDocService = require('./classDoc.service');
const { asyncHandler } = require('../../utils/asyncHandler');
const ApiError = require('../../common/ApiError');
const { success } = require('../../common/response');

const router = express.Router();

router.get(
  '/:token',
  asyncHandler(async (req, res) => {
    const doc = await classDocService.getByToken(req.params.token);
    if (!doc) throw new ApiError(404, 'Class notes not found');
    return success(res, {
      token: doc.token,
      title: doc.title,
      body: doc.body,
      googleDocUrl: doc.googleDocUrl || '',
      updatedAt: doc.updatedAt,
    });
  })
);

router.put(
  '/:token',
  asyncHandler(async (req, res) => {
    const doc = await classDocService.saveByToken(req.params.token, req.body?.body);
    if (!doc) throw new ApiError(404, 'Class notes not found');
    return success(res, { token: doc.token, title: doc.title, body: doc.body, updatedAt: doc.updatedAt });
  })
);

module.exports = router;
