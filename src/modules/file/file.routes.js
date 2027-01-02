const express = require('express');
const path = require('path');
const { authenticate } = require('../../middleware/auth');
const ApiError = require('../../common/ApiError');
const { ROLES } = require('../../common/constants');
const { USER_ID, FILE_NAME, privateFolder } = require('../../utils/privateFiles');

const router = express.Router();

// Shown in the browser. Anything else (Word files, or a page pretending to be a document) is download only.
const VIEWABLE = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** Identity and qualification documents: only the person who uploaded them, or an admin. */
router.get('/:userId/:name', authenticate, (req, res, next) => {
  const { userId, name } = req.params;
  const allowed = req.user.role === ROLES.ADMIN || req.user.id === userId;
  // Same answer for "not yours" and "not there", so links cannot be probed.
  if (!allowed || !USER_ID.test(userId) || !FILE_NAME.test(name)) {
    return next(new ApiError(404, 'File not found'));
  }
  const type = VIEWABLE[path.extname(name).toLowerCase()];
  return res.sendFile(
    name,
    {
      root: privateFolder(userId),
      cacheControl: false,
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Type': type || 'application/octet-stream',
        'Content-Disposition': type ? 'inline' : 'attachment',
      },
    },
    (err) => {
      if (!err) return;
      if (res.headersSent) res.destroy();
      else next(new ApiError(404, 'File not found'));
    }
  );
});

module.exports = router;
