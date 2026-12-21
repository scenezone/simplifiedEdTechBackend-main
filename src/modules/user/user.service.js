const userRepo = require('./user.repo');
const UserBlock = require('./block.model');
const BlacklistEntry = require('./blacklist.model');
const User = require('./user.model');
const { StudentProfile, TutorProfile, ParentProfile } = require('./profile.model');
const ParentStudentLink = require('../parent/parent.model');
const { TutorSubject } = require('../tutor/tutor.model');
const { storedFileUrl } = require('../../utils/mediaUrl');
const Booking = require('../booking/booking.model');
const { Payment } = require('../payment/payment.model');
const paymentRepo = require('../payment/payment.repo');
const tutorRepo = require('../tutor/tutor.repo');
const notificationService = require('../notification/notification.service');
const { notifyParentsOfStudent } = require('../../utils/parentNotify');
const { escapeRegex } = require('../../utils/regex');
const ApiError = require('../../common/ApiError');
const { USER_STATUS, BOOKING_STATUS, PAYMENT_STATUS } = require('../../common/constants');

const idVerify = require('../../integrations/idVerify');

function gstStatus(gst = {}) {
  if (!gst.hasGst) return { ...gst, status: 'unverified' };
  const number = String(gst.number || '').replace(/\s/g, '').toUpperCase();
  if (!number) return { ...gst, number, status: 'unverified' };
  if (gst.type === 'GSTIN' || !gst.type) {
    return { ...gst, number, status: idVerify.gstinChecksumOk(number) ? 'format_ok' : 'rejected' };
  }
  return { ...gst, number, status: number.length >= 5 ? 'format_ok' : 'rejected' };
}

// Fields only admins / the platform may set; never accepted from PATCH /users/me.
const PROTECTED_PROFILE_FIELDS = [
  '_id',
  'userId',
  'verificationStatus',
  'ratingAvg',
  'ratingCount',
  'isPremium',
  'premiumUntil',
  'premiumRank',
  'createdAt',
  'updatedAt',
  '__v',
];

// Users never set identity status themselves: a new/changed number goes back to review.
function withIdentityStatus(identity, current = {}) {
  const { status: _s, ...rest } = identity;
  const number = String(rest.number ?? current.number ?? '').trim();
  const type = rest.type ?? current.type ?? '';
  const sameNumber = number === String(current.number || '').trim();
  if (!number) return { ...rest, number, status: 'unverified' };
  const check = idVerify.identityCheck(type, number);
  if (!check.ok) return { ...rest, number, status: 'rejected', portalNote: check.note };
  if (sameNumber && ['verified', 'approved'].includes(current.status)) {
    return { ...rest, number, status: current.status, portalNote: current.portalNote || check.note };
  }
  return { ...rest, number, status: check.code === 'checksum_ok' ? 'checksum_ok' : 'pending', portalNote: check.note };
}

async function withGstStatus(gst, current = {}) {
  const { status: _s, checkedAt: _c, portalNote: _p, ...rest } = gst;
  const prevNumber = String(current.number || '').replace(/\s/g, '').toUpperCase();
  const nextNumber = String(rest.number || '').replace(/\s/g, '').toUpperCase();
  if (current.status && nextNumber === prevNumber && rest.hasGst && ['portal_verified', 'verified', 'approved'].includes(current.status)) {
    return { ...rest, number: nextNumber, status: current.status, checkedAt: current.checkedAt, portalNote: current.portalNote || '' };
  }
  return idVerify.verifyGst(rest);
}

function maskIdentity(identity = {}) {
  const number = String(identity.number || '');
  if (!number) return identity;
  return {
    ...identity,
    number: number.length <= 4 ? number : `${'*'.repeat(number.length - 4)}${number.slice(-4)}`,
  };
}

async function getMe(userId, role) {
  const user = await userRepo.findById(userId);
  if (!user) throw new ApiError(404, 'User not found');

  let profile = null;
  if (role === 'student') profile = await userRepo.getStudentProfile(userId);
  if (role === 'tutor') profile = await userRepo.getTutorProfile(userId);
  if (role === 'parent') profile = await userRepo.getParentProfile(userId);

  return { user, profile };
}

async function updateMe(userId, role, payload) {
  const {
    name,
    email,
    avatar,
    timezone,
    country,
    countryId,
    preferredCurrency,
    dateOfBirth,
    sex,
    applyCurrencyToOfferings,
    ...profileData
  } = payload;
  if (email) {
    const owner = await userRepo.findByEmail(email);
    if (owner && String(owner._id) !== String(userId)) {
      throw new ApiError(409, 'Email is already in use');
    }
  }
  PROTECTED_PROFILE_FIELDS.forEach((k) => delete profileData[k]);
  Object.keys(profileData).forEach((k) => {
    if (k.startsWith('$') || k.includes('.')) delete profileData[k];
  });

  const user = await userRepo.updateById(userId, {
    ...(name !== undefined && { name }),
    ...(email !== undefined && { email }),
    ...(avatar !== undefined && { avatar }),
    ...(timezone !== undefined && { timezone }),
    ...(country !== undefined && { country }),
    ...(countryId !== undefined && { countryId: countryId || null }),
    ...(preferredCurrency !== undefined && { preferredCurrency }),
    ...(dateOfBirth !== undefined && { dateOfBirth: dateOfBirth || null }),
    ...(sex !== undefined && { sex }),
  });

  let profile = null;
  if (profileData.boardId === '') profileData.boardId = null;
  if (profileData.classLevelId === '') profileData.classLevelId = null;
  if (profileData.identity || profileData.gst) {
    let current = null;
    if (role === 'student') current = await userRepo.getStudentProfile(userId);
    if (role === 'tutor') current = await userRepo.getTutorProfile(userId);
    if (role === 'parent') current = await userRepo.getParentProfile(userId);
    if (profileData.identity) {
      profileData.identity = withIdentityStatus(profileData.identity, current?.identity || {});
    }
    if (profileData.gst) profileData.gst = await withGstStatus(profileData.gst, current?.gst || {});
  }
  if (role === 'student' && Object.keys(profileData).length) {
    const allowed = [
      'school',
      'gradeYear',
      'boardId',
      'classLevelId',
      'dateOfBirth',
      'sex',
      'preferredCurrency',
      'introPageUrl',
      'whatsappNumber',
      'addresses',
      'emergencyContact',
      'identity',
    ];
    const patch = {};
    allowed.forEach((k) => {
      if (profileData[k] !== undefined) patch[k] = profileData[k];
    });
    if (Object.keys(patch).length) profile = await userRepo.updateStudentProfile(userId, patch);
    else profile = await userRepo.getStudentProfile(userId);
  }
  if (role === 'tutor' && Object.keys(profileData).length) {
    if (Array.isArray(profileData.areasServed)) {
      profileData.areasServed = [
        ...new Set(profileData.areasServed.map((a) => String(a).trim()).filter(Boolean)),
      ];
    }
    if (Array.isArray(profileData.profileLinks)) {
      profileData.profileLinks = profileData.profileLinks
        .filter((l) => l && l.url)
        .map((l) => ({ label: String(l.label || '').trim(), url: String(l.url).trim() }));
    }
    profile = await userRepo.updateTutorProfile(userId, profileData);
  }
  if (role === 'tutor' && applyCurrencyToOfferings && profileData.currency) {
    await updateOfferingCurrency(userId, profileData.currency);
  }
  if (role === 'parent' && Object.keys(profileData).length) {
    const allowed = ['introPageUrl', 'whatsappNumber', 'emergencyContact', 'identity'];
    const patch = {};
    allowed.forEach((k) => {
      if (profileData[k] !== undefined) patch[k] = profileData[k];
    });
    if (Object.keys(patch).length) profile = await userRepo.updateParentProfile(userId, patch);
    else profile = await userRepo.getParentProfile(userId);
  }

  return { user, profile };
}

async function adminListUsers(query) {
  const filter = {};
  if (query.role) filter.role = query.role;
  if (query.status) filter.status = query.status;
  if (query.search) {
    const re = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [{ phone: re }, { name: re }];
  }
  return userRepo.list(filter, {
    page: Number(query.page) || 1,
    limit: Number(query.limit) || 20,
  });
}

async function assertAdminStatusChange(actorId, userId, status) {
  if (actorId && String(actorId) === String(userId)) {
    throw new ApiError(400, 'You cannot change your own account status');
  }
  if (status === USER_STATUS.ACTIVE) return;
  const target = await userRepo.findById(userId);
  if (!target) throw new ApiError(404, 'User not found');
  if (target.role !== 'admin') return;
  const otherActiveAdmins = await User.countDocuments({
    role: 'admin',
    status: USER_STATUS.ACTIVE,
    _id: { $ne: target._id },
  });
  if (!otherActiveAdmins) throw new ApiError(400, 'Cannot deactivate the last active admin');
}

async function adminSetStatus(userId, status, reason = '', actorId = null) {
  if (status === USER_STATUS.BLACKLISTED) return adminVoidUser(userId, reason, status, actorId);
  return applyStatus(userId, status, reason, actorId);
}

// Google-only accounts get a generated placeholder phone (g + slug + digits); never register those.
function isRealPhone(phone) {
  return /^\+?[0-9][0-9 -]{6,}$/.test(String(phone || '').trim());
}

function normalizePhone(phone) {
  return String(phone || '')
    .replace(/[\s-]/g, '')
    .trim()
    .toLowerCase();
}

async function syncBlacklistEntries(user, status, reason, actorId) {
  if (status === USER_STATUS.BLACKLISTED) {
    const rows = [];
    if (isRealPhone(user.phone)) rows.push({ kind: 'phone', value: normalizePhone(user.phone) });
    if (user.email) rows.push({ kind: 'email', value: String(user.email).trim().toLowerCase() });
    for (const row of rows) {
      await BlacklistEntry.findOneAndUpdate(
        { kind: row.kind, value: row.value },
        { ...row, reason: reason || '', userId: user._id, ...(actorId && { byAdminId: actorId }) },
        { upsert: true, new: true }
      );
    }
    return;
  }
  if (status === USER_STATUS.ACTIVE) await BlacklistEntry.deleteMany({ userId: user._id });
}

/** The registry row that forbids a NEW account with this phone / email, if any. */
async function findBlacklistEntry({ phone, email } = {}) {
  const or = [];
  if (phone) or.push({ kind: 'phone', value: normalizePhone(phone) });
  if (email) or.push({ kind: 'email', value: String(email).trim().toLowerCase() });
  if (!or.length) return null;
  return BlacklistEntry.findOne({ $or: or });
}

async function applyStatus(userId, status, reason = '', actorId = null) {
  const user = await userRepo.updateById(userId, {
    status,
    blacklistReason: status === USER_STATUS.BLACKLISTED ? reason : '',
  });
  if (!user) throw new ApiError(404, 'User not found');
  await syncBlacklistEntries(user, status, reason, actorId);
  if (status === USER_STATUS.BLACKLISTED || status === USER_STATUS.SUSPENDED) {
    await notificationService.notify(
      userId,
      status === USER_STATUS.BLACKLISTED ? 'Account blocked' : 'Account suspended',
      reason || 'An admin updated your account status.',
      'system'
    );
  }
  return user;
}

async function adminVoidUser(userId, reason = '', status = USER_STATUS.SUSPENDED, actorId = null) {
  await voidOpenItems(userId, reason);
  return applyStatus(userId, status || USER_STATUS.SUSPENDED, reason, actorId);
}

// Cancel the user's upcoming open bookings and fail their open invoices. No status change.
async function voidOpenItems(userId, reason = '') {
  const user = await userRepo.findById(userId);
  if (!user) throw new ApiError(404, 'User not found');
  const consumedReason = reason || 'Voided by admin';
  const bookings = await Booking.find({
    $or: [{ studentUserId: userId }, { tutorUserId: userId }, { bookedByUserId: userId }],
    status: { $in: [BOOKING_STATUS.PENDING, BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.RESCHEDULED] },
    startAt: { $gte: new Date() },
  }).populate('subjectId', 'name');
  for (const b of bookings) {
    await Booking.updateOne({ _id: b._id }, { status: BOOKING_STATUS.CANCELLED, consumedReason });
    if (b.slotId) await tutorRepo.markSlotBooked(b.slotId, false);
    await paymentRepo.voidBookingPayments(b._id);

    const title = 'Class cancelled';
    const body = `${b.subjectId?.name || 'A class'} on ${new Date(b.startAt).toLocaleString()} was cancelled by the platform.`;
    const meta = { bookingId: b._id };
    const counterparts = [b.studentUserId, b.tutorUserId, b.bookedByUserId]
      .filter(Boolean)
      .map(String)
      .filter((id, i, all) => id !== String(userId) && all.indexOf(id) === i);
    await notificationService.notifyMany(
      counterparts.map((id) => ({ userId: id, title, body, type: 'booking', meta }))
    );
    if (String(b.studentUserId) !== String(userId)) {
      await notifyParentsOfStudent(b.studentUserId, title, body, 'booking', meta);
    }
  }
  const payments = await Payment.updateMany(
    {
      $or: [{ payerUserId: userId }, { beneficiaryUserId: userId }],
      status: { $in: [PAYMENT_STATUS.PENDING, PAYMENT_STATUS.AWAITING_CONFIRMATION] },
    },
    { status: PAYMENT_STATUS.FAILED, adminNote: reason || 'Voided by admin' }
  );
  return {
    userId: user._id,
    cancelledBookings: bookings.length,
    failedPayments: payments.modifiedCount || 0,
  };
}

async function blockUser(byUserId, targetUserId, reason = '') {
  if (String(byUserId) === String(targetUserId)) throw new ApiError(400, 'You cannot block yourself');
  const target = await userRepo.findById(targetUserId);
  if (!target) throw new ApiError(404, 'User not found');
  return UserBlock.findOneAndUpdate(
    { byUserId, targetUserId },
    { byUserId, targetUserId, reason },
    { upsert: true, new: true }
  );
}

async function unblockUser(byUserId, targetUserId) {
  return UserBlock.findOneAndDelete({ byUserId, targetUserId });
}

async function listMyBlocks(byUserId, role) {
  // Nobody sees phone numbers here; students/parents see tutors by reference code only.
  const rows = await UserBlock.find({ byUserId })
    .populate('targetUserId', 'name role refCode avatar')
    .sort({ createdAt: -1 });
  if (role !== 'student' && role !== 'parent') return rows;
  return rows.map((r) => {
    const row = r.toObject();
    if (row.targetUserId && row.targetUserId.role === 'tutor') {
      row.targetUserId = { ...row.targetUserId, name: '', avatar: '' };
    }
    return row;
  });
}

async function activeParentIds(studentUserId) {
  if (!studentUserId) return [];
  return ParentStudentLink.distinct('parentUserId', { studentUserId, status: 'active' });
}

// A block between a and b in either direction. Blocks made by a student's linked parents
// count as the student's own blocks (a parent blocking a tutor hides that tutor for the child).
async function isBlocked(a, b) {
  if (!a || !b) return false;
  const [parentsA, parentsB] = await Promise.all([activeParentIds(a), activeParentIds(b)]);
  const hit = await UserBlock.exists({
    $or: [
      { byUserId: { $in: [a, ...parentsA] }, targetUserId: b },
      { byUserId: { $in: [b, ...parentsB] }, targetUserId: a },
    ],
  });
  return Boolean(hit);
}

/**
 * Every user id that should be hidden from `userId`: users they blocked, users who blocked
 * them, and users blocked by any of their active linked parents. Returns string ids.
 * Used by tutor search (Discovery) and anywhere a list must drop blocked people.
 */
async function blockedIdsFor(userId) {
  if (!userId) return [];
  const parents = await activeParentIds(userId);
  const rows = await UserBlock.find({
    $or: [{ byUserId: { $in: [userId, ...parents] } }, { targetUserId: userId }],
  })
    .select('byUserId targetUserId')
    .lean();
  const self = String(userId);
  const ids = new Set();
  rows.forEach((r) => {
    if (String(r.targetUserId) === self) ids.add(String(r.byUserId));
    else ids.add(String(r.targetUserId));
  });
  ids.delete(self);
  return [...ids];
}

async function adminUserBlocks(userId) {
  const user = await userRepo.findById(userId);
  if (!user) throw new ApiError(404, 'User not found');
  const fields = 'name role refCode phone status';
  const [byUser, againstUser] = await Promise.all([
    UserBlock.find({ byUserId: userId }).populate('targetUserId', fields).sort({ createdAt: -1 }),
    UserBlock.find({ targetUserId: userId }).populate('byUserId', fields).sort({ createdAt: -1 }),
  ]);
  return { byUser, againstUser };
}

function ageFrom(dob, now = new Date()) {
  if (!dob) return null;
  const d = new Date(dob);
  if (Number.isNaN(d.getTime())) return null;
  let age = now.getUTCFullYear() - d.getUTCFullYear();
  const m = now.getUTCMonth() - d.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < d.getUTCDate())) age -= 1;
  return age >= 0 ? age : null;
}

async function adminVerifyTax(userId) {
  const user = await userRepo.findById(userId);
  if (!user) throw new ApiError(404, 'User not found');
  const profile = user.role === 'tutor' ? await TutorProfile.findOne({ userId }) : await StudentProfile.findOne({ userId });
  if (!profile) throw new ApiError(404, 'Profile not found');
  if (profile.gst) {
    profile.gst = await idVerify.verifyGst(profile.gst.toObject ? profile.gst.toObject() : profile.gst);
    await profile.save();
  }
  if (profile.identity?.number) {
    const ident = profile.identity.toObject ? profile.identity.toObject() : { ...profile.identity };
    profile.identity = withIdentityStatus(ident, ident);
    await profile.save();
  }
  return { gst: profile.gst, identity: maskIdentity(profile.identity || {}) };
}

async function adminGetUser(userId) {
  const user = await userRepo.findById(userId);
  if (!user) throw new ApiError(404, 'User not found');
  let profile = null;
  if (user.role === 'student') profile = await StudentProfile.findOne({ userId }).lean();
  if (user.role === 'tutor') profile = await TutorProfile.findOne({ userId }).lean();
  if (user.role === 'parent') profile = await ParentProfile.findOne({ userId }).lean();
  if (profile?.identity) profile.identity = maskIdentity(profile.identity);
  const dateOfBirth = user.dateOfBirth || profile?.dateOfBirth || null;
  let links = [];
  if (user.role === 'student') {
    links = await ParentStudentLink.find({ studentUserId: userId, status: 'active' })
      .populate('parentUserId', 'name phone email refCode')
      .lean();
  } else if (user.role === 'parent') {
    links = await ParentStudentLink.find({ parentUserId: userId, status: 'active' })
      .populate('studentUserId', 'name phone email refCode')
      .lean();
  }
  const [blocksBy, blocksAgainst, blacklist] = await Promise.all([
    UserBlock.countDocuments({ byUserId: userId }),
    UserBlock.countDocuments({ targetUserId: userId }),
    BlacklistEntry.find({ userId }).lean(),
  ]);
  return {
    user,
    profile,
    details: {
      dateOfBirth,
      age: ageFrom(dateOfBirth),
      sex: user.sex || profile?.sex || '',
      preferredCurrency: user.preferredCurrency || profile?.preferredCurrency || '',
      emergencyContact: profile?.emergencyContact || null,
      introPageUrl: profile?.introPageUrl || '',
      avatar: user.avatar || '',
    },
    links,
    blockCounts: { byUser: blocksBy, againstUser: blocksAgainst },
    blacklist,
  };
}

/** Tutor "teaching currency": optionally re-label all existing offerings (TutorSubject rows). */
async function updateOfferingCurrency(tutorUserId, currency) {
  const code = String(currency || '')
    .trim()
    .toUpperCase();
  if (!code) return { modified: 0 };
  const res = await TutorSubject.updateMany({ tutorUserId }, { $set: { currency: code } });
  return { modified: res.modifiedCount || 0 };
}

const MEDIA_TARGET = {
  avatar: { imageOnly: true },
  introPage: { imageOnly: false },
  identityDoc: { imageOnly: false },
};

/** POST /users/me/media: store the uploaded file and write its URL into the right field. */
async function uploadMyMedia(userId, role, kind, file) {
  if (!MEDIA_TARGET[kind]) throw new ApiError(400, 'Unknown media kind');
  if (!file) throw new ApiError(400, 'A file is required');
  if (MEDIA_TARGET[kind].imageOnly && !/^image\//i.test(file.mimetype || '')) {
    throw new ApiError(400, 'Profile picture must be an image');
  }
  const url = storedFileUrl(file);
  if (!url) throw new ApiError(502, 'File upload failed');

  if (kind === 'avatar') {
    const user = await userRepo.updateById(userId, { avatar: url });
    return { kind, url, user };
  }
  const models = { student: StudentProfile, tutor: TutorProfile, parent: ParentProfile };
  const Model = models[role];
  if (!Model) throw new ApiError(400, 'This account has no profile for that upload');
  const field = kind === 'introPage' ? 'introPageUrl' : 'identity.documentUrl';
  const profile = await Model.findOneAndUpdate(
    { userId },
    { $set: { [field]: url } },
    { new: true, upsert: true }
  );
  return { kind, url, profile };
}

module.exports = {
  getMe,
  updateMe,
  adminListUsers,
  adminSetStatus,
  adminVoidUser,
  voidOpenItems,
  adminGetUser,
  adminVerifyTax,
  adminUserBlocks,
  assertAdminStatusChange,
  findBlacklistEntry,
  blockedIdsFor,
  ageFrom,
  uploadMyMedia,
  updateOfferingCurrency,
  blockUser,
  unblockUser,
  listMyBlocks,
  isBlocked,
  maskIdentity,
};
