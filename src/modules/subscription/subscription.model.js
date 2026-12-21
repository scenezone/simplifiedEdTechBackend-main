const mongoose = require('mongoose');

// One row per credit spent on a booking: reserved at booking time, then returned (cancel/void)
// or completed (class held / late cancel -> tutor paid). State changes are atomic and one-way.
const usageSchema = new mongoose.Schema(
  {
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true },
    state: { type: String, enum: ['reserved', 'returned', 'completed'], default: 'reserved' },
    usedAt: { type: Date, default: Date.now },
    returnedAt: { type: Date },
    completedAt: { type: Date },
    periodEnd: { type: Date },
  },
  { _id: false }
);

const studentSubscriptionSchema = new mongoose.Schema(
  {
    studentUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    // Who paid (the student, or a linked parent buying for the child).
    payerUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    planId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPlan', required: true },
    paymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment' },
    paymentIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Payment' }],
    planName: { type: String, default: '' },
    planKind: { type: String, default: 'single' },
    billingCycle: { type: String, default: 'one_time' },
    price: { type: Number, default: 0 },
    currency: { type: String, default: 'USD' },
    classesTotal: { type: Number, default: 0 },
    classesUsed: { type: Number, default: 0 },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true, index: true },
    autoRenew: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ['active', 'expired', 'cancelled'],
      default: 'active',
      index: true,
    },
    // Renewal paid before periodEnd: applied when the current period ends.
    nextPeriod: {
      planId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPlan' },
      paymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment' },
      classes: { type: Number },
      months: { type: Number },
    },
    // Renewal bookkeeping for the current period (forPeriodEnd pins it to one period).
    renewal: {
      forPeriodEnd: { type: Date },
      paymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment' },
      initiatedAt: { type: Date },
      failedAt: { type: Date },
      failReason: { type: String, default: '' },
    },
    expiredAt: { type: Date },
    usage: { type: [usageSchema], default: [] },
  },
  { timestamps: true }
);

studentSubscriptionSchema.index({ studentUserId: 1, status: 1 });
studentSubscriptionSchema.index({ 'usage.bookingId': 1 });

module.exports = mongoose.model('StudentSubscription', studentSubscriptionSchema);
