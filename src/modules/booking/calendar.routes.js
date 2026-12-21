const express = require('express');
const calendarService = require('./calendar.service');
const { asyncHandler } = require('../../utils/asyncHandler');

// Public, token-addressed ICS feed (mounted at /api/calendar). No bearer auth: calendar apps cannot send one.
const router = express.Router();

router.get(
  '/feed.ics',
  asyncHandler(async (req, res) => {
    const body = await calendarService.feedForToken(req.query.token);
    res.set('Content-Type', 'text/calendar; charset=utf-8');
    res.set('Content-Disposition', 'inline; filename="scholaris.ics"');
    res.set('Cache-Control', 'private, max-age=300');
    res.send(body);
  })
);

module.exports = router;
