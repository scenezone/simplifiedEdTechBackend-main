const notificationRepo = require('./notification.repo');
const Notification = require('./notification.model');
const ApiError = require('../../common/ApiError');
const { BOOKING_STATUS, ASSIGNMENT_STATUS, PAYMENT_STATUS } = require('../../common/constants');

async function notify(userId, title, body, type = 'system', meta = {}) {
  return notificationRepo.create({ userId, title, body, type, meta });
}

async function notifyMany(entries) {
  return notificationRepo.createMany(entries);
}

// Dedupe per item (bookingId / assignmentId / paymentId) so each one gets its own alert.
async function once(userId, title, body, type, meta, hours = 24 * 7) {
  const since = new Date(Date.now() - hours * 60 * 60 * 1000);
  const [key, value] = Object.entries(meta).find(([k]) => k !== 'studentUserId') || [];
  const filter = { userId, title, type, createdAt: { $gte: since } };
  if (key) filter[`meta.${key}`] = value;
  const exists = await Notification.findOne(filter);
  if (exists) return null;
  return notify(userId, title, body, type, meta);
}

async function emitDueAlerts(userId, role) {
  const now = new Date();
  const soon = new Date(now.getTime() + 48 * 60 * 60 * 1000);
  try {
    const Booking = require('../booking/booking.model');
    const { Assignment } = require('../homework/homework.model');
    const { Payment } = require('../payment/payment.model');

    let studentIds = [userId];
    if (role === 'parent') {
      const parentRepo = require('../parent/parent.repo');
      studentIds = await parentRepo.listLinkedStudentIds(userId);
    }
    const childMeta = (studentUserId) =>
      role === 'parent' ? { studentUserId: String(studentUserId) } : {};

    const bookingWho =
      role === 'parent'
        ? { studentUserId: { $in: studentIds } }
        : { $or: [{ studentUserId: userId }, { tutorUserId: userId }] };
    const bookings = await Booking.find({
      ...bookingWho,
      status: {
        $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.PENDING, BOOKING_STATUS.RESCHEDULED],
      },
      startAt: { $gte: now, $lte: soon },
    }).populate('subjectId', 'name');
    for (const b of bookings) {
      const when = new Date(b.startAt).toLocaleString();
      await once(
        userId,
        'Class coming up',
        `${b.subjectId?.name || 'Class'} starts ${when}.`,
        'booking',
        { bookingId: b._id, ...childMeta(b.studentUserId) }
      );
    }

    if (studentIds.length && role !== 'tutor') {
      const homework = await Assignment.find({
        studentUserId: { $in: studentIds },
        status: ASSIGNMENT_STATUS.ASSIGNED,
        deadline: { $gte: now, $lte: soon },
      });
      for (const h of homework) {
        await once(
          userId,
          'Homework due soon',
          `${h.title} is due ${new Date(h.deadline).toLocaleString()}.`,
          'homework',
          { assignmentId: h._id, ...childMeta(h.studentUserId) }
        );
      }
    }

    if (role === 'tutor') {
      const toGrade = await Assignment.find({
        tutorUserId: userId,
        status: ASSIGNMENT_STATUS.SUBMITTED,
      })
        .sort({ updatedAt: -1 })
        .limit(20);
      for (const h of toGrade) {
        await once(
          userId,
          'Homework to grade',
          `${h.title} has been submitted and is waiting for grading.`,
          'homework',
          { assignmentId: h._id }
        );
      }
    }

    // Parents also get their children's unpaid invoices.
    const payerIds = role === 'parent' ? [userId, ...studentIds] : [userId];
    const dues = await Payment.find({
      payerUserId: { $in: payerIds },
      status: PAYMENT_STATUS.PENDING,
    })
      .sort({ createdAt: -1 })
      .limit(20);
    for (const p of dues) {
      const childPaid = role === 'parent' && String(p.payerUserId) !== String(userId);
      await once(
        userId,
        'Payment due',
        `${p.description || 'An invoice'} is waiting to be paid.`,
        'payment',
        { paymentId: p._id, ...(childPaid ? { studentUserId: String(p.payerUserId) } : {}) }
      );
    }

    await emitExtraAlerts(userId, role, studentIds, childMeta, now, soon);
  } catch (err) {
    /* alerts are best-effort */
    if (process.env.ALERT_DEBUG) console.error('[alerts]', err.message);
  }
}

const HOUR_MS = 60 * 60 * 1000;
const OVERDUE_LOOKBACK_MS = 14 * 24 * HOUR_MS;
const OPEN_PROJECT = ['accepted', 'in_progress'];

// Decision #11: homework overdue, project due/overdue, plan renewal due, tutor Premium expiring.
async function emitExtraAlerts(userId, role, studentIds, childMeta, now, soon) {
  const { Assignment } = require('../homework/homework.model');
  const Project = require('../project/project.model');
  const since = new Date(now.getTime() - OVERDUE_LOOKBACK_MS);
  const isTutor = role === 'tutor';
  if (!isTutor && !studentIds.length) return;
  const who = isTutor ? { tutorUserId: userId } : { studentUserId: { $in: studentIds } };

  const overdueHw = await Assignment.find({
    ...who,
    status: { $in: [ASSIGNMENT_STATUS.ASSIGNED, ASSIGNMENT_STATUS.OVERDUE] },
    deadline: { $gte: since, $lt: now },
  })
    .sort({ deadline: -1 })
    .limit(20);
  for (const h of overdueHw) {
    await once(
      userId,
      'Homework overdue',
      isTutor
        ? `${h.title} was due ${new Date(h.deadline).toLocaleString()} and has not been submitted.`
        : `${h.title} was due ${new Date(h.deadline).toLocaleString()}. Submit it as soon as you can.`,
      'homework_overdue',
      { assignmentId: h._id, ...(isTutor ? {} : childMeta(h.studentUserId)) },
      24 * 30
    );
  }

  const projects = await Project.find({
    ...who,
    status: { $in: OPEN_PROJECT },
    deliveryDate: { $gte: since, $lte: soon },
  })
    .sort({ deliveryDate: 1 })
    .limit(20);
  for (const p of projects) {
    const overdue = new Date(p.deliveryDate) < now;
    await once(
      userId,
      overdue ? 'Project overdue' : 'Project due soon',
      `${p.name} ${overdue ? 'was due' : 'is due'} ${new Date(p.deliveryDate).toLocaleString()}.`,
      'project_due',
      { projectId: p._id, ...(isTutor ? {} : childMeta(p.studentUserId)) },
      24 * 30
    );
  }

  if (isTutor) {
    const { TutorProfile } = require('../user/profile.model');
    const profile = await TutorProfile.findOne({ userId }).select('isPremium premiumUntil');
    const until = profile?.premiumUntil ? new Date(profile.premiumUntil) : null;
    if (profile?.isPremium && until && until > now && until - now <= 7 * 24 * HOUR_MS) {
      await once(
        userId,
        'Premium expiring',
        `Your Premium listing ends ${until.toLocaleDateString()}. Renew from Payments to keep your search boost.`,
        'subscription',
        { premiumUntil: until.toISOString() },
        24 * 10
      );
    }
    return;
  }

  const StudentSubscription = require('../subscription/subscription.model');
  const subs = await StudentSubscription.find({
    studentUserId: { $in: studentIds },
    status: 'active',
    periodEnd: { $gt: now, $lte: new Date(now.getTime() + 3 * 24 * HOUR_MS) },
    'nextPeriod.classes': { $exists: false },
  })
    .select('studentUserId planName periodEnd autoRenew')
    .limit(10);
  for (const sub of subs) {
    await once(
      userId,
      'Subscription renewal due',
      `${sub.planName || 'Your plan'} ends ${new Date(sub.periodEnd).toLocaleDateString()}.${
        sub.autoRenew ? ' Auto-renew will try the wallet.' : ' Renew to keep booking with credits.'
      }`,
      'subscription',
      { subscriptionId: String(sub._id), ...childMeta(sub.studentUserId) },
      24 * 10
    );
  }
}

// Users the scheduler should run alerts for even if they never log in.
async function alertAudience(now = new Date()) {
  const { Assignment } = require('../homework/homework.model');
  const Project = require('../project/project.model');
  const { Payment } = require('../payment/payment.model');
  const Booking = require('../booking/booking.model');
  const { TutorProfile } = require('../user/profile.model');
  const StudentSubscription = require('../subscription/subscription.model');
  const ParentStudentLink = require('../parent/parent.model');
  const since = new Date(now.getTime() - OVERDUE_LOOKBACK_MS);
  const soon = new Date(now.getTime() + 48 * HOUR_MS);
  const students = new Set();
  const tutors = new Set();
  const payers = new Set();
  const add = (set, v) => v && set.add(String(v));
  const both = (rows) =>
    rows.forEach((r) => {
      add(students, r.studentUserId);
      add(tutors, r.tutorUserId);
    });

  both(
    await Assignment.find({
      status: { $in: [ASSIGNMENT_STATUS.ASSIGNED, ASSIGNMENT_STATUS.OVERDUE] },
      deadline: { $gte: since, $lte: soon },
    })
      .select('studentUserId tutorUserId')
      .limit(2000)
  );
  both(
    await Project.find({ status: { $in: OPEN_PROJECT }, deliveryDate: { $gte: since, $lte: soon } })
      .select('studentUserId tutorUserId')
      .limit(2000)
  );
  both(
    await Booking.find({
      status: { $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.PENDING, BOOKING_STATUS.RESCHEDULED] },
      startAt: { $gte: now, $lte: soon },
    })
      .select('studentUserId tutorUserId')
      .limit(2000)
  );
  (
    await StudentSubscription.find({
      status: 'active',
      periodEnd: { $lte: new Date(now.getTime() + 3 * 24 * HOUR_MS) },
    })
      .select('studentUserId')
      .limit(2000)
  ).forEach((s) => add(students, s.studentUserId));
  (
    await TutorProfile.find({
      isPremium: true,
      premiumUntil: { $gt: now, $lte: new Date(now.getTime() + 7 * 24 * HOUR_MS) },
    })
      .select('userId')
      .limit(2000)
  ).forEach((p) => add(tutors, p.userId));
  (await Payment.find({ status: PAYMENT_STATUS.PENDING }).select('payerUserId').limit(5000)).forEach((p) =>
    add(payers, p.payerUserId)
  );

  const parents = new Set();
  const childIds = [...students, ...payers];
  if (childIds.length) {
    const links = await ParentStudentLink.find({ studentUserId: { $in: childIds }, status: 'active' }).select(
      'parentUserId'
    );
    links.forEach((l) => add(parents, l.parentUserId));
  }
  return [...new Set([...students, ...tutors, ...payers, ...parents])];
}

// One scheduler pass: every affected user gets their due alerts (deduped by `once`).
async function runScheduledAlerts(now = new Date()) {
  const User = require('../user/user.model');
  const ids = await alertAudience(now);
  if (!ids.length) return { users: 0 };
  const users = await User.find({ _id: { $in: ids }, status: 'active' }).select('role');
  let n = 0;
  for (const u of users) {
    if (u.role === 'admin') continue;
    await emitDueAlerts(String(u._id), u.role);
    lastAlertRun.set(String(u._id), Date.now());
    n += 1;
  }
  return { users: n };
}

const ALERT_INTERVAL_MS = 10 * 60 * 1000;
const lastAlertRun = new Map();

// Polling callers (unread badge) re-run due alerts at most every few minutes per user.
async function emitDueAlertsThrottled(userId, role) {
  const key = String(userId);
  const last = lastAlertRun.get(key) || 0;
  if (Date.now() - last < ALERT_INTERVAL_MS) return;
  lastAlertRun.set(key, Date.now());
  if (lastAlertRun.size > 5000) lastAlertRun.clear();
  await emitDueAlerts(userId, role);
}

async function list(userId, query, role) {
  // Throttled: the bell dropdown lists often; the hourly scheduler covers users in between.
  await emitDueAlertsThrottled(userId, role);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 30));
  const [data, unread] = await Promise.all([
    notificationRepo.listByUser(userId, { page, limit }),
    notificationRepo.countUnread(userId),
  ]);
  return { ...data, unread };
}

async function unreadCount(userId, role) {
  await emitDueAlertsThrottled(userId, role);
  return { unread: await notificationRepo.countUnread(userId) };
}

async function markRead(id, userId) {
  const item = await notificationRepo.markRead(id, userId);
  if (!item) throw new ApiError(404, 'Notification not found');
  return item;
}

async function markAllRead(userId) {
  return notificationRepo.markAllRead(userId);
}

module.exports = {
  notify,
  notifyMany,
  once,
  emitDueAlerts,
  runScheduledAlerts,
  list,
  unreadCount,
  markRead,
  markAllRead,
};
