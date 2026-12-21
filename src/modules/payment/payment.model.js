const mongoose = require('mongoose');
const { PAYMENT_STATUS } = require('../../common/constants');

const subscriptionPlanSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    description: { type: String, default: '' },
    price: { type: Number, required: true },
    currency: { type: String, default: 'USD' },
    billingCycle: { type: String, default: 'one_time' },
    features: [{ type: String }],
    audience: { type: String, default: 'student' },
    planKind: { type: String, default: 'single' },
    classCount: { type: Number, default: 1 },
    rankBoost: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

const paymentSchema = new mongoose.Schema(
  {
    payerUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    beneficiaryUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
    planId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPlan' },
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Course' },
    resourceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Resource' },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
    // Student plan bought for this student (a parent may be the payer).
    forStudentUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    // Renewal invoice of this StudentSubscription.
    subscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: 'StudentSubscription' },
    amount: { type: Number, required: true },
    currency: { type: String, default: 'USD' },
    // Listed price before converting into the payer's preferred currency.
    listAmount: { type: Number, default: 0 },
    listCurrency: { type: String, default: '' },
    fxRate: { type: Number, default: 1 },
    fxAt: { type: Date },
    method: { type: String, default: 'manual' },
    status: {
      type: String,
      enum: Object.values(PAYMENT_STATUS),
      default: PAYMENT_STATUS.PENDING,
    },
    description: { type: String, default: '' },
    paidAt: { type: Date },
    // Set once when wallets are credited; guards against double settlement.
    settledAt: { type: Date },
    settlement: {
      tutorUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      tutorAmt: { type: Number, default: 0 },
      platformAmt: { type: Number, default: 0 },
    },
    refundedAt: { type: Date },
    adminNote: { type: String, default: '' },
    refundRequest: {
      status: { type: String, default: '' },
      reason: { type: String, default: '' },
      note: { type: String, default: '' },
      requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      tutorNote: { type: String, default: '' },
      requestedAt: { type: Date },
    },
  },
  { timestamps: true }
);

module.exports = {
  SubscriptionPlan: mongoose.model('SubscriptionPlan', subscriptionPlanSchema),
  Payment: mongoose.model('Payment', paymentSchema),
};
