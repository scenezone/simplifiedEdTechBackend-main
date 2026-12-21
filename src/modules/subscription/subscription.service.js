const mongoose = require('mongoose');
const StudentSubscription = require('./subscription.model');
const parentRepo = require('../parent/parent.repo');
const ParentStudentLink = require('../parent/parent.model');
const notificationService = require('../notification/notification.service');
const ApiError = require('../../common/ApiError');
const { dayjs } = require('../../utils/time');
const {
  ROLES,
  PLAN_CYCLE_MONTHS,
  SUBSCRIPTION_RENEWAL_DAYS,
  PAYMENT_STATUS,
} = require('../../common/constants');

const DAY_MS = 24 * 60 * 60 * 1000;

function idOf(ref) {
  return (ref?._id || ref)?.toString();
}

function monthsFor(billingCycle) {
  return PLAN_CYCLE_MONTHS[billingCycle] || 1;
}

function addMonths(date, months) {
  return dayjs(date).add(months, 'month').toDate();
}

function fmtDate(d) {
  return dayjs(d).format('D MMM YYYY');
}

function creditsLeft(sub) {
  if (!sub || sub.status !== 'active') return 0;
  return Math.max(0, Number(sub.classesTotal || 0) - Number(sub.classesUsed || 0));
}

function shape(sub) {
  if (!sub) return null;
  const row = typeof sub.toObject === 'function' ? sub.toObject() : { ...sub };
  const usage = row.usage || [];
  row.usageSummary = {
    reserved: usage.filter((u) => u.state === 'reserved').length,
    completed: usage.filter((u) => u.state === 'completed').length,
    returned: usage.filter((u) => u.state === 'returned').length,
  };
  delete row.usage;
  row.creditsLeft = creditsLeft(row);
  row.renewsSoon =
    row.status === 'active' && new Date(row.periodEnd).getTime() - Date.now() <= SUBSCRIPTION_RENEWAL_DAYS * DAY_MS;
  return row;
}

// Student + every linked parent. `periodic` alerts are deduped (scheduler re-runs hourly).
async function notifyParties(sub, title, body, meta = {}, { periodic = false } = {}) {
  const studentId = idOf(sub.studentUserId);
  const fullMeta = { subscriptionId: String(sub._id), ...meta };
  const links = await ParentStudentLink.find({ studentUserId: studentId, status: 'active' }).select(
    'parentUserId'
  );
  const targets = [
    { userId: studentId, meta: fullMeta },
    ...links.map((l) => ({
      userId: idOf(l.parentUserId),
      meta: { ...fullMeta, studentUserId: studentId },
    })),
  ];
  const payerId = idOf(sub.payerUserId);
  if (payerId && !targets.some((t) => t.userId === payerId)) {
    targets.push({ userId: payerId, meta: { ...fullMeta, studentUserId: studentId } });
  }
  for (const t of targets) {
    if (periodic) await notificationService.once(t.userId, title, body, 'subscription', t.meta);
    else await notificationService.notify(t.userId, title, body, 'subscription', t.meta);
  }
}

/* ------------------------------------------------------------------ period roll / expiry */

// Apply what is due for a subscription whose period has ended: start the paid next period,
// or expire it (unused credits lapse). Atomic on (status, periodEnd) so it runs once.
async function refresh(sub, now = new Date()) {
  if (!sub || sub.status !== 'active' || new Date(sub.periodEnd) > now) return sub;
  if (sub.nextPeriod?.classes) {
    const months = sub.nextPeriod.months || monthsFor(sub.billingCycle);
    const start = new Date(sub.periodEnd);
    let end = addMonths(start, months);
    if (end <= now) end = addMonths(now, months);
    const { SubscriptionPlan } = require('../payment/payment.model');
    const plan = sub.nextPeriod.planId ? await SubscriptionPlan.findById(sub.nextPeriod.planId) : null;
    const rolled = await StudentSubscription.findOneAndUpdate(
      { _id: sub._id, status: 'active', periodEnd: sub.periodEnd },
      {
        $set: {
          periodStart: start,
          periodEnd: end,
          classesTotal: sub.nextPeriod.classes,
          classesUsed: 0,
          planId: sub.nextPeriod.planId || sub.planId,
          paymentId: sub.nextPeriod.paymentId || sub.paymentId,
          ...(plan
            ? { planName: plan.name, planKind: plan.planKind, billingCycle: plan.billingCycle, price: plan.price, currency: plan.currency }
            : {}),
        },
        $unset: { nextPeriod: 1, renewal: 1 },
      },
      { new: true }
    );
    if (rolled) {
      await notifyParties(
        rolled,
        'Subscription renewed',
        `${rolled.planName || 'Your plan'}: ${rolled.classesTotal} class credits, valid until ${fmtDate(rolled.periodEnd)}.`,
        { periodEnd: rolled.periodEnd }
      );
      return rolled;
    }
    return StudentSubscription.findById(sub._id);
  }
  const expired = await StudentSubscription.findOneAndUpdate(
    { _id: sub._id, status: 'active', periodEnd: sub.periodEnd },
    { $set: { status: 'expired', expiredAt: now } },
    { new: true }
  );
  if (expired) {
    const left = Math.max(0, expired.classesTotal - expired.classesUsed);
    await notifyParties(
      expired,
      'Subscription expired',
      `${expired.planName || 'Your plan'} ended on ${fmtDate(expired.periodEnd)}${
        left ? `; ${left} unused credit${left === 1 ? '' : 's'} expired` : ''
      }. Buy or renew a plan to keep booking with credits.`,
      {},
      { periodic: true }
    );
    return expired;
  }
  return StudentSubscription.findById(sub._id);
}

async function findActive(studentUserId, now = new Date()) {
  const subs = await StudentSubscription.find({ studentUserId, status: 'active' }).sort({ periodEnd: -1 });
  let active = null;
  for (const s of subs) {
    const fresh = await refresh(s, now);
    if (!active && fresh?.status === 'active' && new Date(fresh.periodEnd) > now) active = fresh;
  }
  return active;
}

/* ------------------------------------------------------------------ activation from payment */

// A paid student-plan invoice creates the subscription, tops it up, or queues the next period.
async function activateFromPayment(payment, plan) {
  if (!payment || !plan) return null;
  const paymentId = payment._id;
  if (await StudentSubscription.exists({ paymentIds: paymentId })) return null; // idempotent
  const studentId = idOf(payment.forStudentUserId) || idOf(payment.payerUserId);
  const payerId = idOf(payment.payerUserId);
  const months = monthsFor(plan.billingCycle);
  const classes = Math.max(1, Number(plan.classCount) || 1);
  const now = new Date();
  const planFields = {
    planId: plan._id,
    planName: plan.name,
    planKind: plan.planKind || 'single',
    billingCycle: plan.billingCycle || 'one_time',
    price: plan.price,
    currency: plan.currency || 'USD',
  };

  const renewOf = idOf(payment.subscriptionId);
  if (renewOf) {
    let sub = await StudentSubscription.findById(renewOf);
    if (sub) {
      sub = await refresh(sub, now);
      if (sub.status === 'active' && new Date(sub.periodEnd) > now) {
        const queued = await StudentSubscription.findOneAndUpdate(
          { _id: sub._id, paymentIds: { $ne: paymentId } },
          {
            $set: { nextPeriod: { planId: plan._id, paymentId, classes, months } },
            $push: { paymentIds: paymentId },
          },
          { new: true }
        );
        if (queued) {
          await notifyParties(
            queued,
            'Subscription renewed',
            `Renewal paid. ${classes} new class credits start on ${fmtDate(queued.periodEnd)}.`,
            { paymentId: String(paymentId) }
          );
        }
        return queued;
      }
      // Renewal paid after the plan lapsed: restart the same subscription now.
      const restarted = await StudentSubscription.findOneAndUpdate(
        { _id: sub._id, paymentIds: { $ne: paymentId } },
        {
          $set: {
            ...planFields,
            paymentId,
            status: 'active',
            periodStart: now,
            periodEnd: addMonths(now, months),
            classesTotal: classes,
            classesUsed: 0,
          },
          $unset: { nextPeriod: 1, renewal: 1, expiredAt: 1 },
          $push: { paymentIds: paymentId },
        },
        { new: true }
      );
      if (restarted) {
        await notifyParties(
          restarted,
          'Plan activated',
          `${plan.name}: ${classes} class credits, valid until ${fmtDate(restarted.periodEnd)}.`,
          { paymentId: String(paymentId) }
        );
      }
      return restarted;
    }
  }

  const active = await findActive(studentId, now);
  if (active) {
    // Buying while active (top-up / upgrade): add the credits now and extend the period if longer.
    const nextEnd = addMonths(now, months);
    const updated = await StudentSubscription.findOneAndUpdate(
      { _id: active._id, paymentIds: { $ne: paymentId } },
      {
        $set: {
          ...planFields,
          paymentId,
          periodEnd: nextEnd > active.periodEnd ? nextEnd : active.periodEnd,
          ...(payerId ? { payerUserId: payerId } : {}),
        },
        $inc: { classesTotal: classes },
        $push: { paymentIds: paymentId },
      },
      { new: true }
    );
    if (updated) {
      await notifyParties(
        updated,
        'Plan credits added',
        `${plan.name}: +${classes} class credits. ${creditsLeft(updated)} left, valid until ${fmtDate(updated.periodEnd)}.`,
        { paymentId: String(paymentId) }
      );
    }
    return updated;
  }

  const created = await StudentSubscription.create({
    studentUserId: studentId,
    payerUserId: payerId,
    ...planFields,
    paymentId,
    paymentIds: [paymentId],
    classesTotal: classes,
    classesUsed: 0,
    periodStart: now,
    periodEnd: addMonths(now, months),
    autoRenew: (plan.billingCycle || 'one_time') !== 'one_time',
    status: 'active',
  });
  await notifyParties(
    created,
    'Plan activated',
    `${plan.name}: ${classes} class credits, valid until ${fmtDate(created.periodEnd)}. Use them with any tutor.`,
    { paymentId: String(paymentId) }
  );
  return created;
}

// Refunded plan invoice: take its credits back (never below what is already used).
async function onPlanRefunded(payment, plan) {
  const sub = await StudentSubscription.findOne({ paymentIds: payment._id });
  if (!sub) return null;
  const pid = String(payment._id);
  if (idOf(sub.nextPeriod?.paymentId) === pid) {
    return StudentSubscription.findByIdAndUpdate(sub._id, { $unset: { nextPeriod: 1 } }, { new: true });
  }
  const classes = Math.max(1, Number(plan?.classCount) || 1);
  const total = Math.max(sub.classesUsed, sub.classesTotal - classes);
  const patch = { classesTotal: total };
  if (sub.paymentIds.length <= 1 || total <= sub.classesUsed) patch.status = 'cancelled';
  return StudentSubscription.findByIdAndUpdate(sub._id, { $set: patch }, { new: true });
}

/* ------------------------------------------------------------------ booking credits */

// Reserve n credits atomically; throws 400 (nothing booked yet) when the plan cannot cover them.
async function consumeCredits(studentUserId, n = 1) {
  const now = new Date();
  await findActive(studentUserId, now);
  const sub = await StudentSubscription.findOneAndUpdate(
    {
      studentUserId,
      status: 'active',
      periodEnd: { $gt: now },
      $expr: { $lte: [{ $add: ['$classesUsed', n] }, '$classesTotal'] },
    },
    { $inc: { classesUsed: n } },
    { new: true, sort: { periodEnd: 1 } }
  );
  if (sub) return sub;
  const active = await StudentSubscription.findOne({ studentUserId, status: 'active', periodEnd: { $gt: now } });
  if (!active) throw new ApiError(400, 'No active plan with class credits. Buy a plan or book without credits.');
  const left = creditsLeft(active);
  throw new ApiError(
    400,
    `Not enough plan credits: ${left} left, ${n} needed. Book fewer classes or top up your plan.`
  );
}

async function releaseCredits(subscriptionId, n = 1) {
  if (!subscriptionId || !n) return null;
  return StudentSubscription.findOneAndUpdate(
    { _id: subscriptionId, classesUsed: { $gte: n } },
    { $inc: { classesUsed: -n } },
    { new: true }
  );
}

async function attachUsage(subscriptionId, bookings = []) {
  if (!subscriptionId || !bookings.length) return null;
  const sub = await StudentSubscription.findById(subscriptionId).select('periodEnd');
  return StudentSubscription.updateOne(
    { _id: subscriptionId },
    {
      $push: {
        usage: {
          $each: bookings.map((b) => ({
            bookingId: b._id,
            state: 'reserved',
            usedAt: new Date(),
            periodEnd: sub?.periodEnd,
          })),
        },
      },
    }
  );
}

// On-time / tutor cancel / admin void of a credit-paid class: give the credit back once.
async function returnCredit(bookingOrId) {
  const bookingId = idOf(bookingOrId);
  if (!bookingId || !mongoose.isValidObjectId(bookingId)) return false;
  const oid = new mongoose.Types.ObjectId(bookingId);
  const sub = await StudentSubscription.findOneAndUpdate(
    { usage: { $elemMatch: { bookingId: oid, state: 'reserved' } } },
    { $set: { 'usage.$.state': 'returned', 'usage.$.returnedAt': new Date() } },
    { new: true }
  );
  if (!sub) return false;
  const entry = sub.usage.find((u) => String(u.bookingId) === bookingId);
  // The credit goes back to the period it came from; a lapsed period's credits stay expired.
  const samePeriod =
    !entry?.periodEnd || new Date(entry.periodEnd).getTime() === new Date(sub.periodEnd).getTime();
  if (sub.status === 'active' && samePeriod) {
    await StudentSubscription.updateOne(
      { _id: sub._id, classesUsed: { $gt: 0 } },
      { $inc: { classesUsed: -1 } }
    );
  }
  return true;
}

// A credit-paid class was held (or consumed by late cancel / no-show): pay the tutor 75% once.
async function onClassCompleted(booking) {
  if (!booking || booking.paidBy !== 'subscription') return null;
  const bookingId = idOf(booking._id);
  const oid = new mongoose.Types.ObjectId(bookingId);
  const sub = await StudentSubscription.findOneAndUpdate(
    { usage: { $elemMatch: { bookingId: oid, state: 'reserved' } } },
    { $set: { 'usage.$.state': 'completed', 'usage.$.completedAt': new Date() } },
    { new: true }
  );
  if (!sub) return null;
  const walletService = require('../wallet/wallet.service');
  try {
    return await walletService.paySubscriptionClass({
      bookingId,
      tutorUserId: idOf(booking.tutorUserId),
      amount: booking.amount,
      currency: booking.currency,
      description: `Plan class payout (75%)${booking.refCode ? ` · ${booking.refCode}` : ''}`,
    });
  } catch (err) {
    // Payout failed: re-open the usage entry so a later completion/retry can pay it.
    await StudentSubscription.updateOne(
      { _id: sub._id, 'usage.bookingId': oid },
      { $set: { 'usage.$.state': 'reserved' } }
    );
    console.error('[subscription] tutor payout failed:', err.message);
    return null;
  }
}

/* ------------------------------------------------------------------ renewals (scheduler) */

async function initiateRenewal(sub, now = new Date()) {
  const periodEnd = new Date(sub.periodEnd);
  if (sub.renewal?.forPeriodEnd && new Date(sub.renewal.forPeriodEnd).getTime() === periodEnd.getTime()) {
    return null; // already handled for this period
  }
  const claimed = await StudentSubscription.findOneAndUpdate(
    {
      _id: sub._id,
      status: 'active',
      periodEnd,
      'renewal.forPeriodEnd': { $ne: periodEnd },
    },
    { $set: { renewal: { forPeriodEnd: periodEnd, initiatedAt: now } } },
    { new: true }
  );
  if (!claimed) return null;

  const { SubscriptionPlan } = require('../payment/payment.model');
  const plan = await SubscriptionPlan.findById(claimed.planId);
  const recurring = (claimed.billingCycle || 'one_time') !== 'one_time';
  if (!claimed.autoRenew || !recurring || !plan || !plan.isActive) {
    const left = creditsLeft(claimed);
    await notifyParties(
      claimed,
      'Subscription renewal due',
      `${claimed.planName || 'Your plan'} ends on ${fmtDate(periodEnd)}${
        left ? ` with ${left} credit${left === 1 ? '' : 's'} left` : ''
      }. Renew from Plans to keep booking with credits.`,
      {},
      { periodic: true }
    );
    return claimed;
  }

  const paymentRepo = require('../payment/payment.repo');
  const studentId = idOf(claimed.studentUserId);
  const payerId = idOf(claimed.payerUserId) || studentId;
  const { createPayerInvoice } = require('../payment/charge');
  const payment = await createPayerInvoice(paymentRepo, {
    payerUserId: payerId,
    forStudentUserId: studentId,
    planId: plan._id,
    subscriptionId: claimed._id,
    amount: plan.price,
    currency: plan.currency,
    method: 'manual',
    status: PAYMENT_STATUS.PENDING,
    description: `Plan renewal: ${plan.name}`,
  });
  await StudentSubscription.updateOne({ _id: claimed._id }, { $set: { 'renewal.paymentId': payment._id } });
  await notifyParties(
    claimed,
    'Subscription renewal initiated',
    `Renewal invoice for ${plan.name} created (plan ends ${fmtDate(periodEnd)}).`,
    { paymentId: String(payment._id) },
    { periodic: true }
  );

  try {
    const paymentService = require('../payment/payment.service');
    await paymentService.pay({ id: payerId, role: ROLES.STUDENT }, payment._id, 'wallet');
  } catch (err) {
    await StudentSubscription.updateOne(
      { _id: claimed._id },
      { $set: { 'renewal.failedAt': new Date(), 'renewal.failReason': err.message || 'Payment failed' } }
    );
    await notifyParties(
      claimed,
      'Auto-renew failed',
      `${err.message || 'Wallet payment failed'}. Pay the renewal invoice before ${fmtDate(periodEnd)} to keep your plan.`,
      { paymentId: String(payment._id) },
      { periodic: true }
    );
  }
  return StudentSubscription.findById(claimed._id);
}

// Hourly: roll/expire ended periods, then start renewals for periods ending within 3 days.
async function runRenewals(now = new Date()) {
  const summary = { refreshed: 0, renewals: 0 };
  const ended = await StudentSubscription.find({ status: 'active', periodEnd: { $lte: now } }).limit(500);
  for (const s of ended) {
    await refresh(s, now);
    summary.refreshed += 1;
  }
  const soon = new Date(now.getTime() + SUBSCRIPTION_RENEWAL_DAYS * DAY_MS);
  const due = await StudentSubscription.find({
    status: 'active',
    periodEnd: { $gt: now, $lte: soon },
    'nextPeriod.classes': { $exists: false },
  }).limit(500);
  for (const s of due) {
    if (await initiateRenewal(s, now)) summary.renewals += 1;
  }
  return summary;
}

/* ------------------------------------------------------------------ API */

async function resolveStudentFor(user, studentUserId) {
  if (user.role === ROLES.STUDENT) return user.id;
  if (user.role === ROLES.PARENT) {
    let target = studentUserId;
    if (!target) {
      const ids = await parentRepo.listLinkedStudentIds(user.id);
      if (!ids.length) throw new ApiError(400, 'Link a child first');
      target = String(ids[0]);
    }
    if (!mongoose.isValidObjectId(target)) throw new ApiError(400, 'Invalid studentUserId');
    const link = await parentRepo.findLink(user.id, target);
    if (!link) throw new ApiError(403, 'Student not linked to this parent');
    return String(target);
  }
  if (user.role === ROLES.ADMIN && studentUserId && mongoose.isValidObjectId(studentUserId)) {
    return String(studentUserId);
  }
  throw new ApiError(403, 'Plans are for students and parents');
}

async function getMine(user, query = {}) {
  const studentUserId = await resolveStudentFor(user, query.studentUserId);
  const active = await findActive(studentUserId);
  const history = await StudentSubscription.find({ studentUserId })
    .sort({ createdAt: -1 })
    .limit(10)
    .select('-usage');
  const current = active || history[0] || null;
  let renewalInvoice = null;
  if (current?.renewal?.paymentId) {
    const { Payment } = require('../payment/payment.model');
    const inv = await Payment.findById(current.renewal.paymentId).select(
      'amount currency status description createdAt payerUserId'
    );
    if (inv) {
      const payer = idOf(inv.payerUserId);
      renewalInvoice = {
        ...inv.toObject(),
        // The viewer can pay it from their own Payments page (payer is them, or their child).
        canPay: payer === user.id || (user.role === ROLES.PARENT && payer === studentUserId),
      };
    }
  }
  return {
    studentUserId,
    subscription: shape(current),
    active: Boolean(active),
    creditsLeft: creditsLeft(active),
    renewalInvoice,
    history: history.map((h) => shape(h)),
  };
}

async function assertCanManage(user, sub) {
  if (user.role === ROLES.ADMIN) return;
  const studentId = idOf(sub.studentUserId);
  if (user.id === studentId || user.id === idOf(sub.payerUserId)) return;
  if (user.role === ROLES.PARENT && (await parentRepo.findLink(user.id, studentId))) return;
  throw new ApiError(403, 'Not allowed');
}

async function setAutoRenew(user, id, autoRenew) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Subscription not found');
  const sub = await StudentSubscription.findById(id);
  if (!sub) throw new ApiError(404, 'Subscription not found');
  await assertCanManage(user, sub);
  if (sub.status !== 'active') throw new ApiError(400, 'Only an active plan can change auto-renew');
  if (autoRenew && (sub.billingCycle || 'one_time') === 'one_time') {
    throw new ApiError(400, 'One-time plans do not renew; buy a new plan when credits run out');
  }
  const updated = await StudentSubscription.findByIdAndUpdate(
    id,
    { $set: { autoRenew: Boolean(autoRenew) } },
    { new: true }
  );
  return shape(updated);
}

async function adminList(query = {}) {
  const filter = {};
  if (query.status) filter.status = String(query.status);
  if (query.studentUserId && mongoose.isValidObjectId(query.studentUserId)) {
    filter.studentUserId = query.studentUserId;
  }
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(Math.max(1, Number(query.limit) || 20), 200);
  const [items, total] = await Promise.all([
    StudentSubscription.find(filter)
      .select('-usage')
      .populate('studentUserId', 'name phone refCode')
      .populate('payerUserId', 'name phone role')
      .populate('planId', 'name planKind classCount billingCycle price currency')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    StudentSubscription.countDocuments(filter),
  ]);
  return { items: items.map((s) => shape(s)), total, page, limit };
}

module.exports = {
  monthsFor,
  creditsLeft,
  activateFromPayment,
  onPlanRefunded,
  consumeCredits,
  releaseCredits,
  attachUsage,
  returnCredit,
  onClassCompleted,
  runRenewals,
  initiateRenewal,
  refresh,
  findActive,
  getMine,
  setAutoRenew,
  adminList,
};
