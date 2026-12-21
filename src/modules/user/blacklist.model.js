const mongoose = require('mongoose');

// Phone numbers / emails that may not create a NEW account (checked at OTP verify + Google sign-up).
// Rows are written when an admin blacklists a user and removed when that user is reactivated.
const blacklistEntrySchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['phone', 'email'], required: true },
    value: { type: String, required: true, trim: true, lowercase: true },
    reason: { type: String, default: '' },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    byAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

blacklistEntrySchema.index({ kind: 1, value: 1 }, { unique: true });

module.exports = mongoose.model('BlacklistEntry', blacklistEntrySchema);
