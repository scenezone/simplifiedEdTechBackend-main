const crypto = require('crypto');
const Booking = require('./booking.model');
const parentRepo = require('../parent/parent.repo');
const notificationService = require('../notification/notification.service');
const { notifyParentsOfStudent } = require('../../utils/parentNotify');
const env = require('../../config/env');
const ApiError = require('../../common/ApiError');
const { BOOKING_STATUS, MEETING_STATUS, ROLES } = require('../../common/constants');

// Decision #1: START code from 15 min before start to 30 min after; END code from the
// class midpoint to 2 h after the end. 5 wrong tries lock the booking for 15 min.
const START_OPEN_BEFORE_MIN = 15;
const START_CLOSE_AFTER_MIN = 30;
const END_CLOSE_AFTER_MIN = 120;
const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const PHASES = ['start', 'end'];

function idOf(ref) {
  return (ref?._id || ref)?.toString();
}

function windowFor(booking, phase) {
  const start = new Date(booking.startAt).getTime();
  const end = new Date(booking.endAt || booking.startAt).getTime();
  if (phase === 'start') {
    return {
      opensAt: new Date(start - START_OPEN_BEFORE_MIN * 60000),
      closesAt: new Date(start + START_CLOSE_AFTER_MIN * 60000),
    };
  }
  return {
    opensAt: new Date(start + Math.max(0, end - start) / 2),
    closesAt: new Date(end + END_CLOSE_AFTER_MIN * 60000),
  };
}

// Keyed hash: a leaked hash cannot be brute-forced over the 1M code space without the server secret.
function hashCode(bookingId, phase, code) {
  return crypto
    .createHmac('sha256', env.jwtSecret)
    .update(`${bookingId}:${phase}:${code}`)
    .digest('hex');
}

/**
 * The code for a booking/phase/sequence, derived from the server secret. Re-fetching returns the same
 * code (so a student and a linked parent see the same digits); "New code" bumps the sequence, which
 * replaces the stored hash and invalidates the previous code.
 */
function deriveCode(bookingId, phase, seq) {
  const digest = crypto.createHmac('sha256', env.jwtSecret).update(`class-code:${bookingId}:${phase}:${seq}`).digest();
  return String(digest.readUInt32BE(0) % 1000000).padStart(6, '0');
}

function safeEqualHex(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function assertPhase(phase) {
  if (!PHASES.includes(phase)) throw new ApiError(400, 'phase must be start or end');
}

function hasOverride(proof) {
  return Boolean(proof?.override?.at);
}

function isProofComplete(proof) {
  return Boolean((proof?.startVerifiedAt && proof?.endVerifiedAt) || hasOverride(proof));
}

/** Short status used by lists: verified | overridden | start_due | start_only | missing | upcoming | n/a */
function proofStatus(booking) {
  const proof = booking?.classProof || {};
  if (hasOverride(proof)) return 'overridden';
  if (proof.startVerifiedAt && proof.endVerifiedAt) return 'verified';
  if (booking.status === BOOKING_STATUS.CANCELLED || booking.consumed) return 'n/a';
  const now = Date.now();
  if (proof.startVerifiedAt) return now <= windowFor(booking, 'end').closesAt.getTime() ? 'start_only' : 'missing';
  if (new Date(booking.startAt).getTime() > now) return 'upcoming';
  return now <= windowFor(booking, 'start').closesAt.getTime() ? 'start_due' : 'missing';
}

/** Public view of the proof (no hashes, no attempt counters for non-staff). */
function publicProof(booking) {
  const proof = booking?.classProof || {};
  return {
    startVerifiedAt: proof.startVerifiedAt || null,
    endVerifiedAt: proof.endVerifiedAt || null,
    override: hasOverride(proof)
      ? { reason: proof.override.reason || '', at: proof.override.at, adminId: proof.override.adminId || null }
      : null,
    lockedUntil: proof.lockedUntil && new Date(proof.lockedUntil) > new Date() ? proof.lockedUntil : null,
    start: windowFor(booking, 'start'),
    end: windowFor(booking, 'end'),
    status: proofStatus(booking),
  };
}

/** Mongo filter for classes whose code window closed without proof (and no admin override). */
function missingProofFilter(now = new Date()) {
  return {
    status: { $ne: BOOKING_STATUS.CANCELLED },
    consumed: { $ne: true },
    'classProof.override.at': null,
    $or: [
      { 'classProof.startVerifiedAt': null, startAt: { $lte: new Date(now.getTime() - START_CLOSE_AFTER_MIN * 60000) } },
      { 'classProof.endVerifiedAt': null, endAt: { $lte: new Date(now.getTime() - END_CLOSE_AFTER_MIN * 60000) } },
    ],
  };
}

async function loadBooking(id) {
  const booking = await Booking.findById(id).select(
    '+classProof.startCodeHash +classProof.endCodeHash'
  );
  if (!booking) throw new ApiError(404, 'Booking not found');
  return booking;
}

async function canSeeCode(user, booking) {
  const studentId = idOf(booking.studentUserId);
  if (user.role === ROLES.STUDENT) return user.id === studentId;
  if (user.role === ROLES.PARENT) return Boolean(await parentRepo.findLink(user.id, studentId));
  return false;
}

function assertBookable(booking) {
  if (booking.status === BOOKING_STATUS.CANCELLED) throw new ApiError(400, 'This class was cancelled');
  if (booking.status === BOOKING_STATUS.COMPLETED) throw new ApiError(400, 'This class is already completed');
}

function assertInWindow(booking, phase, now = Date.now()) {
  const w = windowFor(booking, phase);
  const label = phase === 'start' ? 'Start' : 'End';
  if (now < w.opensAt.getTime()) {
    const err = new ApiError(400, `${label} code opens at ${w.opensAt.toISOString()}`);
    err.errors = [{ field: 'phase', opensAt: w.opensAt, closesAt: w.closesAt }];
    throw err;
  }
  if (now > w.closesAt.getTime()) {
    throw new ApiError(400, `The ${phase} code window has closed. Ask admin for an override.`);
  }
  return w;
}

/** Student / linked parent: issue a fresh 6-digit code for the phase (replaces any earlier one). */
async function issueCode(user, id, phase, { fresh = false } = {}) {
  assertPhase(phase);
  const booking = await loadBooking(id);
  if (!(await canSeeCode(user, booking))) throw new ApiError(403, 'Only the student or a linked parent can see this code');
  assertBookable(booking);
  const proof = booking.classProof || {};
  const verifiedAt = phase === 'start' ? proof.startVerifiedAt : proof.endVerifiedAt;
  const w = windowFor(booking, phase);
  if (verifiedAt) {
    return { phase, verified: true, verifiedAt, code: null, opensAt: w.opensAt, expiresAt: w.closesAt };
  }
  if (phase === 'end' && !proof.startVerifiedAt && !hasOverride(proof)) {
    throw new ApiError(400, 'The tutor has not entered the start code yet');
  }
  assertInWindow(booking, phase);
  const seqKey = phase === 'start' ? 'startCodeSeq' : 'endCodeSeq';
  const seq = Number(proof[seqKey] || 0) + (fresh ? 1 : 0);
  const code = deriveCode(booking._id, phase, seq);
  const prefix = phase === 'start' ? 'classProof.startCode' : 'classProof.endCode';
  await Booking.updateOne(
    { _id: booking._id },
    {
      $set: {
        [`${prefix}Hash`]: hashCode(booking._id, phase, code),
        [`${prefix}ExpiresAt`]: w.closesAt,
        [`classProof.${seqKey}`]: seq,
      },
    }
  );
  return {
    phase,
    verified: false,
    code,
    opensAt: w.opensAt,
    expiresAt: w.closesAt,
    issuedAt: new Date(),
    deliveryMode: booking.deliveryMode,
  };
}

/** Assigned tutor: check the code the student shows. */
async function verifyCode(user, id, phase, rawCode) {
  assertPhase(phase);
  const code = String(rawCode || '').replace(/\D/g, '');
  if (code.length !== 6) throw new ApiError(400, 'Enter the 6-digit code');
  const booking = await loadBooking(id);
  if (idOf(booking.tutorUserId) !== user.id) throw new ApiError(403, 'Only the assigned tutor can enter this code');
  assertBookable(booking);
  const proof = booking.classProof || {};
  if (proof.lockedUntil && new Date(proof.lockedUntil) > new Date()) {
    throw new ApiError(429, `Too many wrong codes. Try again after ${new Date(proof.lockedUntil).toISOString()}`);
  }
  if (phase === 'start' && proof.startVerifiedAt) throw new ApiError(409, 'Start code already verified');
  if (phase === 'end' && proof.endVerifiedAt) throw new ApiError(409, 'End code already verified');
  if (phase === 'end' && !proof.startVerifiedAt && !hasOverride(proof)) {
    throw new ApiError(400, 'Enter the start code first');
  }
  if (phase === 'start' && booking.deliveryMode === 'offline' && !booking.doorstep?.checkedInAt) {
    throw new ApiError(400, 'Upload the doorstep photo before entering the start code');
  }
  assertInWindow(booking, phase);

  const stored = phase === 'start' ? proof.startCodeHash : proof.endCodeHash;
  const expires = phase === 'start' ? proof.startCodeExpiresAt : proof.endCodeExpiresAt;
  const fresh = stored && (!expires || new Date(expires) > new Date());
  const ok = fresh && safeEqualHex(stored, hashCode(booking._id, phase, code));

  if (!ok) {
    const attempts = Number(proof.failedAttempts || 0) + 1;
    const set = { 'classProof.failedAttempts': attempts >= MAX_ATTEMPTS ? 0 : attempts };
    if (attempts >= MAX_ATTEMPTS) set['classProof.lockedUntil'] = new Date(Date.now() + LOCK_MINUTES * 60000);
    await Booking.updateOne({ _id: booking._id }, { $set: set });
    if (attempts >= MAX_ATTEMPTS) {
      throw new ApiError(429, `Too many wrong codes. Code entry is locked for ${LOCK_MINUTES} minutes.`);
    }
    throw new ApiError(400, stored ? `Wrong code. ${MAX_ATTEMPTS - attempts} tries left.` : 'Ask the student to open their class code first');
  }

  const now = new Date();
  const set = { 'classProof.failedAttempts': 0 };
  const unset = { 'classProof.lockedUntil': 1 };
  if (phase === 'start') {
    set['classProof.startVerifiedAt'] = now;
    set['classProof.startVerifiedBy'] = user.id;
    set.meetingStatus = MEETING_STATUS.LIVE;
    if (!booking.startedAt) set.startedAt = now;
    unset['classProof.startCodeHash'] = 1;
  } else {
    set['classProof.endVerifiedAt'] = now;
    set['classProof.endVerifiedBy'] = user.id;
    unset['classProof.endCodeHash'] = 1;
  }
  // Single use: only the request that still sees the hash wins.
  const guard = { _id: booking._id, [`classProof.${phase}CodeHash`]: stored };
  const updated = await Booking.findOneAndUpdate(guard, { $set: set, $unset: unset }, { returnDocument: 'after' });
  if (!updated) throw new ApiError(409, 'This code was already used');

  const title = phase === 'start' ? 'Class started' : 'Class end confirmed';
  const body =
    phase === 'start'
      ? 'Your tutor entered the start code. The class is live.'
      : 'Your tutor entered the end code for this class.';
  await notificationService
    .notify(idOf(booking.studentUserId), title, body, 'booking', { bookingId: String(booking._id) })
    .catch(() => null);
  return { phase, verifiedAt: now, proof: publicProof(updated) };
}

async function overrideProof(admin, id, reason) {
  const text = String(reason || '').trim();
  if (text.length < 3) throw new ApiError(400, 'Give a reason for the override');
  const booking = await Booking.findById(id);
  if (!booking) throw new ApiError(404, 'Booking not found');
  if (booking.status === BOOKING_STATUS.CANCELLED) throw new ApiError(400, 'This class was cancelled');
  const updated = await Booking.findByIdAndUpdate(
    id,
    {
      $set: {
        'classProof.override': { reason: text.slice(0, 500), adminId: admin.id, at: new Date() },
        'classProof.failedAttempts': 0,
      },
      $unset: { 'classProof.lockedUntil': 1 },
    },
    { returnDocument: 'after' }
  );
  await notificationService
    .notify(
      idOf(booking.tutorUserId),
      'Class proof overridden',
      'Admin approved this class without codes. You can complete it now.',
      'booking',
      { bookingId: String(id) }
    )
    .catch(() => null);
  return { proof: publicProof(updated) };
}

/**
 * Tell the student (and linked parents) that a code will be needed: classes starting within
 * 15 minutes that have not been announced yet. Safe to call often; each booking is claimed once.
 */
async function sendDueCodeNotifications(now = new Date()) {
  const soon = new Date(now.getTime() + START_OPEN_BEFORE_MIN * 60000);
  const rows = await Booking.find({
    status: { $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.RESCHEDULED, BOOKING_STATUS.PENDING] },
    startAt: { $lte: soon, $gte: new Date(now.getTime() - START_CLOSE_AFTER_MIN * 60000) },
    'classProof.codeNotifiedAt': null,
    'classProof.startVerifiedAt': null,
  })
    .select('_id studentUserId refCode startAt')
    .limit(200)
    .lean();
  let sent = 0;
  for (const b of rows) {
    const claimed = await Booking.updateOne(
      { _id: b._id, 'classProof.codeNotifiedAt': null },
      { $set: { 'classProof.codeNotifiedAt': now } }
    );
    if (!claimed.modifiedCount) continue;
    const body = `Open Bookings and show the start code to your tutor${b.refCode ? ` (${b.refCode})` : ''}.`;
    const meta = { bookingId: String(b._id), link: '/student/bookings' };
    await notificationService.notify(b.studentUserId, 'Your class code is ready', body, 'booking', meta).catch(() => null);
    await notifyParentsOfStudent(b.studentUserId, 'Your class code is ready', body, 'booking', {
      bookingId: String(b._id),
      link: '/parent/bookings',
    }).catch(() => null);
    sent += 1;
  }
  return sent;
}

let lastSweep = 0;
/** Cheap lazy trigger for request paths: at most one sweep per minute per process. */
function sweepSoon() {
  if (process.env.NODE_ENV === 'test') return;
  const now = Date.now();
  if (now - lastSweep < 60000) return;
  lastSweep = now;
  sendDueCodeNotifications().catch((err) => console.error('[class-code] notify sweep failed:', err.message));
}

// In-memory limiter for code verification (express-rate-limit is not a dependency).
const hits = new Map();
function verifyRateLimit(req, _res, next) {
  const key = `${req.user?.id || req.ip}`;
  const now = Date.now();
  const windowMs = 60000;
  const limit = 20;
  const row = hits.get(key);
  if (!row || now - row.start > windowMs) {
    hits.set(key, { start: now, count: 1 });
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
    }
    return next();
  }
  row.count += 1;
  if (row.count > limit) return next(new ApiError(429, 'Too many code attempts. Wait a minute and try again.'));
  return next();
}

module.exports = {
  windowFor,
  proofStatus,
  publicProof,
  isProofComplete,
  missingProofFilter,
  issueCode,
  verifyCode,
  overrideProof,
  sendDueCodeNotifications,
  sweepSoon,
  verifyRateLimit,
};
