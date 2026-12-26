const OtpSession = require('./auth.model');

/* ── Legacy helpers (tutor reference checks): one plain code per key ── */

async function upsertOtp(phone, code, expiresAt) {
  return OtpSession.findOneAndUpdate(
    { phone },
    { phone, code, expiresAt },
    { upsert: true, new: true }
  );
}

async function findOtp(phone) {
  return OtpSession.findOne({ phone });
}

async function deleteOtp(phone) {
  return OtpSession.deleteMany({ phone });
}

/* ── Account codes (login / signup / reset): hashed code per phone + purpose ── */

async function upsertAccountOtp(phone, purpose, codeHash, expiresAt) {
  return OtpSession.findOneAndUpdate(
    { phone, purpose },
    { phone, purpose, code: codeHash, expiresAt, attempts: 0 },
    { upsert: true, returnDocument: 'after' }
  );
}

async function findAccountOtp(phone, purpose) {
  return OtpSession.findOne({ phone, purpose });
}

async function addAttempt(id) {
  return OtpSession.findByIdAndUpdate(id, { $inc: { attempts: 1 } }, { returnDocument: 'after' });
}

async function deleteAccountOtp(phone, purpose) {
  return OtpSession.deleteMany({ phone, purpose });
}

module.exports = {
  upsertOtp,
  findOtp,
  deleteOtp,
  upsertAccountOtp,
  findAccountOtp,
  addAttempt,
  deleteAccountOtp,
};
