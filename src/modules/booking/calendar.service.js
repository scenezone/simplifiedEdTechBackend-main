const crypto = require('crypto');
const Booking = require('./booking.model');
const CalendarToken = require('./calendarToken.model');
const parentRepo = require('../parent/parent.repo');
const { publicRef } = require('../../utils/refCode');
const ApiError = require('../../common/ApiError');
const { BOOKING_STATUS, ROLES } = require('../../common/constants');

const PRODID = '-//Scholaris//IBDP Tutoring//EN';
const FEED_PAST_DAYS = 60;
const FEED_FUTURE_DAYS = 365;

function idOf(ref) {
  return (ref?._id || ref)?.toString();
}

function esc(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

// RFC 5545: lines longer than 75 octets are folded with CRLF + space.
function fold(line) {
  const out = [];
  let rest = line;
  while (Buffer.byteLength(rest, 'utf8') > 75) {
    let cut = 74;
    while (Buffer.byteLength(rest.slice(0, cut), 'utf8') > 74) cut -= 1;
    out.push(rest.slice(0, cut));
    rest = ` ${rest.slice(cut)}`;
  }
  out.push(rest);
  return out.join('\r\n');
}

function stamp(date) {
  return new Date(date).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function addressText(loc) {
  if (!loc || typeof loc !== 'object') return '';
  return [loc.label, loc.line1, loc.line2, loc.address, loc.area, loc.city, loc.state, loc.postalCode || loc.pincode]
    .filter(Boolean)
    .join(', ');
}

function counterpartLabel(booking, viewer) {
  if (viewer.role === ROLES.STUDENT || viewer.role === ROLES.PARENT) {
    return `Tutor ${publicRef(booking.tutorUserId)}`;
  }
  const student = booking.studentUserId?.name || 'Student';
  return viewer.role === ROLES.ADMIN ? `${student} with ${booking.tutorUserId?.name || publicRef(booking.tutorUserId)}` : student;
}

function eventLines(booking, viewer) {
  const subject = booking.subjectId?.name || 'Class';
  const who = counterpartLabel(booking, viewer);
  const ref = booking.refCode || `CLS-${String(booking._id).slice(-6).toUpperCase()}`;
  const online = booking.deliveryMode !== 'offline';
  const meeting = booking.meetingUrl || booking.zoom?.joinUrl || '';
  const passcode = booking.meetingPasscode || booking.zoom?.password || '';
  const tools = booking.classTools || {};
  const desc = [
    `${subject} (${booking.level || 'IB'}) · ${who}`,
    `Booking ${ref} · ${online ? 'Online' : 'Offline'}`,
    online && meeting ? `Join: ${meeting}${passcode ? ` (passcode ${passcode})` : ''}` : '',
    tools.docsUrl ? `Class doc: ${tools.docsUrl}` : '',
    tools.whiteboardUrl ? `Whiteboard: ${tools.whiteboardUrl}` : '',
    'Class start and end codes are shown in the Scholaris app.',
  ].filter(Boolean);
  const cancelled = booking.status === BOOKING_STATUS.CANCELLED;
  const lines = [
    'BEGIN:VEVENT',
    `UID:${booking._id}@scholaris`,
    `DTSTAMP:${stamp(booking.updatedAt || new Date())}`,
    `DTSTART:${stamp(booking.startAt)}`,
    `DTEND:${stamp(booking.endAt || booking.startAt)}`,
    `SUMMARY:${esc(`${cancelled ? 'Cancelled: ' : ''}${subject} · ${who}`)}`,
    `DESCRIPTION:${esc(desc.join('\n'))}`,
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    `SEQUENCE:${Math.floor(new Date(booking.updatedAt || booking.createdAt || Date.now()).getTime() / 1000)}`,
  ];
  if (online && meeting) lines.push(`URL:${esc(meeting)}`, `LOCATION:${esc(meeting)}`);
  if (!online) {
    const place = addressText(booking.studentAddress);
    lines.push(`LOCATION:${esc(place || 'Offline class (address in the app)')}`);
  }
  if (!cancelled) {
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(`${subject} starts in 15 minutes`)}`, 'TRIGGER:-PT15M', 'END:VALARM');
  }
  lines.push('END:VEVENT');
  return lines;
}

function calendarText(bookings, viewer, name = 'Scholaris classes') {
  const zone = viewer?.timezone || '';
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${PRODID}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${esc(name)}`,
    ...(zone ? [`X-WR-TIMEZONE:${esc(zone)}`] : []),
    'X-PUBLISHED-TTL:PT1H',
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
  ];
  bookings.forEach((b) => lines.push(...eventLines(b, viewer)));
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

function populated(query) {
  return query
    .populate('subjectId', 'name')
    .populate('studentUserId', 'name timezone')
    .populate('tutorUserId', 'name timezone refCode');
}

async function canView(user, booking) {
  if (user.role === ROLES.ADMIN) return true;
  if (user.role === ROLES.TUTOR) return idOf(booking.tutorUserId) === user.id;
  const studentId = idOf(booking.studentUserId);
  if (user.role === ROLES.STUDENT) return studentId === user.id;
  if (user.role === ROLES.PARENT) return Boolean(await parentRepo.findLink(user.id, studentId));
  return false;
}

async function bookingIcs(user, id) {
  const booking = await populated(Booking.findById(id));
  if (!booking) throw new ApiError(404, 'Booking not found');
  if (!(await canView(user, booking))) throw new ApiError(403, 'Not allowed');
  const viewer = { id: user.id, role: user.role, timezone: user.timezone };
  return {
    filename: `${booking.refCode || 'class'}.ics`,
    body: calendarText([booking.toObject()], viewer, 'Scholaris class'),
  };
}

function feedUrls(req, token) {
  const base = (process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const url = `${base}/api/calendar/feed.ics?token=${token}`;
  return { url, webcalUrl: url.replace(/^https?:/, 'webcal:') };
}

function shapeToken(req, doc) {
  if (!doc) return { active: false, url: '', webcalUrl: '', createdAt: null, lastFetchedAt: null };
  return {
    active: true,
    ...feedUrls(req, doc.token),
    createdAt: doc.updatedAt || doc.createdAt,
    lastFetchedAt: doc.lastFetchedAt || null,
  };
}

async function getFeedToken(req) {
  const doc = await CalendarToken.findOne({ userId: req.user.id }).lean();
  return shapeToken(req, doc);
}

async function rotateFeedToken(req) {
  const token = crypto.randomBytes(24).toString('hex');
  const doc = await CalendarToken.findOneAndUpdate(
    { userId: req.user.id },
    { $set: { token }, $unset: { lastFetchedAt: 1 } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  ).lean();
  return shapeToken(req, doc);
}

async function revokeFeedToken(req) {
  await CalendarToken.deleteOne({ userId: req.user.id });
  return shapeToken(req, null);
}

async function feedForToken(token) {
  if (!token || !/^[a-f0-9]{48}$/.test(String(token))) throw new ApiError(404, 'Calendar not found');
  const doc = await CalendarToken.findOne({ token: String(token) });
  if (!doc) throw new ApiError(404, 'Calendar not found');
  const User = require('../user/user.model');
  const user = await User.findById(doc.userId).select('role status name timezone country').lean();
  if (!user || user.status !== 'active') throw new ApiError(404, 'Calendar not found');
  const viewer = { id: String(user._id), role: user.role, timezone: user.timezone, country: user.country };

  const filter = {
    startAt: {
      $gte: new Date(Date.now() - FEED_PAST_DAYS * 86400000),
      $lte: new Date(Date.now() + FEED_FUTURE_DAYS * 86400000),
    },
  };
  if (user.role === ROLES.STUDENT) filter.studentUserId = user._id;
  else if (user.role === ROLES.TUTOR) filter.tutorUserId = user._id;
  else if (user.role === ROLES.PARENT) filter.studentUserId = { $in: await parentRepo.listLinkedStudentIds(user._id) };
  else if (user.role !== ROLES.ADMIN) filter._id = null;

  const rows = await populated(Booking.find(filter)).sort({ startAt: 1 }).limit(1000).lean();
  CalendarToken.updateOne({ _id: doc._id }, { $set: { lastFetchedAt: new Date() } }).catch(() => null);
  return calendarText(rows, viewer, 'Scholaris classes');
}

module.exports = {
  bookingIcs,
  getFeedToken,
  rotateFeedToken,
  revokeFeedToken,
  feedForToken,
  calendarText,
};
