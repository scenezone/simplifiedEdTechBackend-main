// Seed part (Plans & alerts, decisions #2/#11): demo student-plan subscriptions so the
// "My plan" card, plan-credit booking option and renewal alerts have data to show.
// Contract: async seedPart({ models, users, now, rng }). Looks demo users up by phone itself,
// so it only relies on the core demo logins existing.
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'src', 'modules');

async function seedPart({ now = new Date() } = {}) {
  const User = require(path.join(SRC, 'user', 'user.model'));
  const ParentStudentLink = require(path.join(SRC, 'parent', 'parent.model'));
  const { SubscriptionPlan, Payment } = require(path.join(SRC, 'payment', 'payment.model'));
  const StudentSubscription = require(path.join(SRC, 'subscription', 'subscription.model'));
  const day = 24 * 60 * 60 * 1000;

  const student = await User.findOne({ phone: '7777777777' });
  const parent = await User.findOne({ phone: '6666666666' });
  if (!student) return { skipped: 'no demo student' };

  const upsertPlan = async (name, data) =>
    SubscriptionPlan.findOneAndUpdate(
      { name },
      { $setOnInsert: { name, audience: 'student', isActive: true, ...data } },
      { upsert: true, new: true }
    );
  const monthly = await upsertPlan('Weekly Regular · 8 classes / month', {
    description: '2 classes a week with any tutor, renews monthly',
    price: 320,
    currency: 'USD',
    billingCycle: 'monthly',
    planKind: 'regular',
    classCount: 8,
    features: ['8 class credits', 'Any tutor', 'Auto-renew from wallet'],
  });
  const term = await upsertPlan('Term Subscription · 3 months', {
    description: '30 class credits over a 3-month term',
    price: 1050,
    currency: 'USD',
    billingCycle: 'quarterly',
    planKind: 'subscription',
    classCount: 30,
    features: ['30 class credits', 'Any tutor', 'Priority rescheduling'],
  });
  await upsertPlan('Single class credit', {
    description: 'One class with any tutor, valid for a month',
    price: 45,
    currency: 'USD',
    billingCycle: 'one_time',
    planKind: 'single',
    classCount: 1,
    features: ['1 class credit'],
  });

  const make = async ({ studentUserId, payerUserId, plan, used, startAgoDays, endInDays, autoRenew }) => {
    if (await StudentSubscription.exists({ studentUserId, status: 'active' })) return null;
    const paidAt = new Date(now.getTime() - startAgoDays * day);
    const payment = await Payment.create({
      payerUserId,
      forStudentUserId: studentUserId,
      planId: plan._id,
      amount: plan.price,
      currency: plan.currency,
      method: 'manual',
      status: 'paid',
      paidAt,
      settledAt: paidAt,
      settlement: { tutorAmt: 0, platformAmt: plan.price },
      description: `Plan: ${plan.name}`,
      createdAt: paidAt,
    });
    return StudentSubscription.create({
      studentUserId,
      payerUserId,
      planId: plan._id,
      paymentId: payment._id,
      paymentIds: [payment._id],
      planName: plan.name,
      planKind: plan.planKind,
      billingCycle: plan.billingCycle,
      price: plan.price,
      currency: plan.currency,
      classesTotal: plan.classCount,
      classesUsed: used,
      periodStart: paidAt,
      periodEnd: new Date(now.getTime() + endInDays * day),
      autoRenew,
      status: 'active',
    });
  };

  const created = [];
  created.push(
    await make({ studentUserId: student._id, payerUserId: student._id, plan: monthly, used: 3, startAgoDays: 10, endInDays: 20, autoRenew: true })
  );
  if (parent) {
    const links = await ParentStudentLink.find({ parentUserId: parent._id, status: 'active' }).limit(3);
    const child = links.map((l) => l.studentUserId).find((id) => String(id) !== String(student._id));
    if (child) {
      // Ends in 2 days -> the scheduler raises "renewal initiated / due" for the parent and child.
      created.push(
        await make({ studentUserId: child, payerUserId: parent._id, plan: term, used: 26, startAgoDays: 88, endInDays: 2, autoRenew: false })
      );
    }
  }
  return { subscriptions: created.filter(Boolean).length };
}

module.exports = { seedPart };
