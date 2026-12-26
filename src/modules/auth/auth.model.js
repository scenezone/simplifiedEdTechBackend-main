const mongoose = require('mongoose');

// One pending code per phone and purpose. `code` holds an HMAC of the code, never the code itself.
const otpSessionSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, index: true },
    purpose: { type: String, enum: ['login', 'signup', 'reset'], default: 'login' },
    code: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

otpSessionSchema.index({ phone: 1, purpose: 1 });
otpSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('OtpSession', otpSessionSchema);
