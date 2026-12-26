const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const env = require('../../config/env');
const fortius = require('../../integrations/fortius');
const ApiError = require('../../common/ApiError');
const { ROLES } = require('../../common/constants');
const authRepo = require('./auth.repo');
const userRepo = require('../user/user.repo');
const userService = require('../user/user.service');

const GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

/**
 * How Google sign-in works in this process:
 * - GOOGLE_CLIENT_ID set  -> real mode: a Google ID token is required and verified.
 * - no client id + production -> disabled.
 * - no client id + non-production -> demo email-only mode, unless DEMO_GOOGLE_LOGIN=false.
 */
function googleConfig() {
  const clientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  const isProd = env.nodeEnv === 'production';
  const demo = !clientId && !isProd && process.env.DEMO_GOOGLE_LOGIN !== 'false';
  return { googleEnabled: Boolean(clientId) || demo, googleClientId: clientId, demo };
}

function authConfig() {
  // smsEnabled tells the login page whether codes arrive by SMS or the demo code is in use.
  return { ...googleConfig(), smsEnabled: fortius.fortiusEnabled() };
}

// New accounts may not reuse a blacklisted phone / email.
async function assertNotBlacklisted({ phone, email }) {
  const hit = await userService.findBlacklistEntry({ phone, email });
  if (hit) {
    throw new ApiError(403, `This ${hit.kind === 'email' ? 'email' : 'phone'} is not allowed`);
  }
}

async function verifyGoogleIdToken(idToken, clientId) {
  let res;
  try {
    res = await fetch(`${GOOGLE_TOKENINFO_URL}?id_token=${encodeURIComponent(idToken)}`, {
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new ApiError(502, 'Could not reach Google to verify sign-in');
  }
  if (!res.ok) throw new ApiError(401, 'Invalid Google sign-in token');
  const info = await res.json().catch(() => ({}));
  if (info.aud !== clientId) throw new ApiError(401, 'Google token was issued for another app');
  if (info.iss && !GOOGLE_ISSUERS.includes(info.iss)) {
    throw new ApiError(401, 'Invalid Google token issuer');
  }
  if (info.exp && Number(info.exp) * 1000 < Date.now()) {
    throw new ApiError(401, 'Google sign-in token expired');
  }
  if (!(info.email_verified === true || info.email_verified === 'true')) {
    throw new ApiError(401, 'Your Google email is not verified');
  }
  if (!info.email) throw new ApiError(401, 'Google did not share an email address');
  return { email: String(info.email).toLowerCase(), name: info.name || '', sub: info.sub || '' };
}

// Admin accounts are provisioned (seed / existing admin), never self-registered.
function assertCanSelfRegister(role) {
  if (role === ROLES.ADMIN) {
    throw new ApiError(403, 'Admin accounts cannot be self-registered');
  }
}

function assertCanLogin(user) {
  if (user.status === 'blacklisted') {
    throw new ApiError(403, 'This account is blocked from the platform');
  }
  if (user.status === 'suspended') {
    throw new ApiError(403, 'This account is suspended');
  }
  if (user.status === 'inactive') {
    throw new ApiError(403, 'This account is inactive. Contact support to reactivate it.');
  }
}

function signToken(user) {
  return jwt.sign(
    { userId: user._id.toString(), role: user.role, phone: user.phone },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn }
  );
}

/* ── One-time codes ─────────────────────────────────────────────── */

const MAX_CODE_ATTEMPTS = 5;
const BCRYPT_ROUNDS = 10;

/** Demo phones (and every phone while real SMS is off) use DEMO_OTP and are never texted. */
function usesDemoCode(phone) {
  if (!fortius.fortiusEnabled()) return true;
  const digits = String(phone || '').replace(/\D/g, '');
  return env.demoPhones.some((p) => digits === p || digits.endsWith(p));
}

function hashCode(phone, purpose, code) {
  return crypto.createHmac('sha256', env.jwtSecret).update(`${purpose}:${phone}:${code}`).digest('hex');
}

function sameHash(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// In-memory send limits (one API process): stops SMS-credit abuse and code flooding.
const sendLog = new Map();
function limitSends(key, max, windowMs, now) {
  const recent = (sendLog.get(key) || []).filter((t) => now - t < windowMs);
  sendLog.set(key, recent);
  return recent.length >= max;
}
function assertCanSend(phone, ip, now = Date.now()) {
  const { perPhonePerHour, perIpPerHour, resendSeconds } = env.otpLimits;
  const phoneLog = (sendLog.get(`p:${phone}`) || []).filter((t) => now - t < 3600000);
  const last = phoneLog[phoneLog.length - 1];
  if (last && now - last < resendSeconds * 1000) {
    const wait = Math.ceil((resendSeconds * 1000 - (now - last)) / 1000);
    throw new ApiError(429, `Please wait ${wait} seconds before asking for another code.`);
  }
  if (limitSends(`p:${phone}`, perPhonePerHour, 3600000, now)) {
    throw new ApiError(429, 'Too many codes requested for this number. Try again in an hour.');
  }
  if (ip && limitSends(`i:${ip}`, perIpPerHour, 3600000, now)) {
    throw new ApiError(429, 'Too many codes requested. Try again later.');
  }
  if (sendLog.size > 10000) {
    for (const [k, v] of sendLog) if (!v.some((t) => now - t < 3600000)) sendLog.delete(k);
  }
}
function recordSend(phone, ip, now = Date.now()) {
  for (const key of [`p:${phone}`, ip ? `i:${ip}` : null].filter(Boolean)) {
    sendLog.set(key, [...(sendLog.get(key) || []), now]);
  }
}

// Wrong-password limit per phone and per IP (15 minutes).
const passwordFails = new Map();
function assertPasswordTries(keys, now = Date.now()) {
  for (const key of keys) {
    const recent = (passwordFails.get(key) || []).filter((t) => now - t < 15 * 60000);
    passwordFails.set(key, recent);
    if (recent.length >= 10) {
      throw new ApiError(429, 'Too many wrong passwords. Wait 15 minutes, or sign in with OTP.');
    }
  }
}
function recordPasswordFail(keys, now = Date.now()) {
  for (const key of keys) passwordFails.set(key, [...(passwordFails.get(key) || []), now]);
}

/**
 * Sends a code for `purpose`: 'login' (OTP sign-in; creates the account if new, as before),
 * 'signup' (new account with a password) or 'reset' (forgot password).
 */
async function sendOtp({ phone, purpose = 'login', name, ip }) {
  const user = await userRepo.findByPhone(phone);
  if (purpose === 'signup' && user) {
    throw new ApiError(409, 'This phone number already has an account. Please sign in instead.');
  }
  if (purpose === 'reset' && !user) {
    throw new ApiError(404, 'No account found with this phone number.');
  }
  if (user) assertCanLogin(user);
  if (!user) await assertNotBlacklisted({ phone });

  const demo = usesDemoCode(phone);
  if (!demo) {
    if (!fortius.indianMobile(phone)) {
      throw new ApiError(400, 'SMS codes can only be sent to Indian mobile numbers (+91).');
    }
    assertCanSend(phone, ip);
  }
  const code = demo ? env.demoOtp : String(crypto.randomInt(100000, 1000000));
  const minutes = demo ? env.otpExpiryMinutes : fortius.SMS_OTP_MINUTES;
  const expiresAt = new Date(Date.now() + minutes * 60 * 1000);

  await authRepo.upsertAccountOtp(phone, purpose, hashCode(phone, purpose, code), expiresAt);
  if (!demo) {
    try {
      await fortius.sendOtpSms(phone, purpose === 'reset' ? 'reset' : 'login', {
        name: user?.name || name,
        otp: code,
      });
    } catch (err) {
      await authRepo.deleteAccountOtp(phone, purpose);
      throw err;
    }
    recordSend(phone, ip);
  }

  return {
    phone,
    purpose,
    sms: !demo,
    message: demo ? 'Use the demo code to continue' : 'We sent a 6-digit code by SMS',
    demoOtp: demo && env.nodeEnv === 'development' ? env.demoOtp : undefined,
    expiresAt,
  };
}

/** Checks and uses up a code. 5 wrong tries cancel it. */
async function consumeOtp(phone, purpose, otp) {
  const session = await authRepo.findAccountOtp(phone, purpose);
  if (!session) throw new ApiError(400, 'Code not requested or expired. Please ask for a new code.');
  if (session.expiresAt.getTime() < Date.now()) {
    await authRepo.deleteAccountOtp(phone, purpose);
    throw new ApiError(400, 'This code has expired. Please ask for a new code.');
  }
  if (!sameHash(session.code, hashCode(phone, purpose, String(otp)))) {
    const updated = await authRepo.addAttempt(session._id);
    if ((updated?.attempts || 0) >= MAX_CODE_ATTEMPTS) {
      await authRepo.deleteAccountOtp(phone, purpose);
      throw new ApiError(400, 'Too many wrong codes. Please ask for a new code.');
    }
    throw new ApiError(400, 'Incorrect code. Please check the SMS and try again.');
  }
  await authRepo.deleteAccountOtp(phone, purpose);
}

function assertRoleMatches(user, role) {
  if (user.role !== role && user.role !== ROLES.ADMIN) {
    throw new ApiError(409, `Phone already registered as ${user.role}`);
  }
}

async function finishLogin(user, extra = {}) {
  const updated = await userRepo.updateById(user._id, { lastLoginAt: new Date(), ...extra });
  await userRepo.ensureRoleProfile(updated._id, updated.role);
  return { token: signToken(updated), user: updated };
}

/* ── Sign up / password login / forgot password ─────────────────── */

async function signup({ phone, otp, role, name, password }) {
  assertCanSelfRegister(role);
  await assertNotBlacklisted({ phone });
  if (await userRepo.findByPhone(phone)) {
    throw new ApiError(409, 'This phone number already has an account. Please sign in instead.');
  }
  await consumeOtp(phone, 'signup', otp);
  const user = await userRepo.create({
    phone,
    role,
    name,
    passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS),
    passwordSetAt: new Date(),
    lastLoginAt: new Date(),
  });
  await userRepo.ensureRoleProfile(user._id, user.role);
  const fresh = await userRepo.findById(user._id);
  return { token: signToken(fresh), user: fresh };
}

async function loginWithPassword({ phone, password, role, ip }) {
  const keys = [`p:${phone}`, ip ? `i:${ip}` : null].filter(Boolean);
  assertPasswordTries(keys);
  const user = await userRepo.findByPhoneWithPassword(phone);
  if (user && !user.passwordHash) {
    throw new ApiError(
      400,
      'This account has no password yet. Sign in with OTP, or use "Forgot password" to set one.'
    );
  }
  const ok = user ? await bcrypt.compare(password, user.passwordHash) : false;
  if (!ok) {
    recordPasswordFail(keys);
    throw new ApiError(401, 'Incorrect phone number or password.');
  }
  assertCanLogin(user);
  assertRoleMatches(user, role);
  return finishLogin(user);
}

async function resetPassword({ phone, otp, password }) {
  const user = await userRepo.findByPhone(phone);
  if (!user) throw new ApiError(404, 'No account found with this phone number.');
  assertCanLogin(user);
  await consumeOtp(phone, 'reset', otp);
  return finishLogin(user, {
    passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS),
    passwordSetAt: new Date(),
  });
}

async function verifyOtp({ phone, otp, role, name }) {
  if (!Object.values(ROLES).includes(role)) {
    throw new ApiError(400, 'Invalid role');
  }

  await consumeOtp(phone, 'login', otp);

  let user = await userRepo.findByPhone(phone);
  if (!user) {
    assertCanSelfRegister(role);
    await assertNotBlacklisted({ phone });
    user = await userRepo.create({
      phone,
      role,
      name: name || '',
      lastLoginAt: new Date(),
    });
  } else {
    assertCanLogin(user);
    if (user.role !== role && user.role !== ROLES.ADMIN) {
      throw new ApiError(409, `Phone already registered as ${user.role}`);
    }
    user = await userRepo.updateById(user._id, { lastLoginAt: new Date(), ...(name && { name }) });
  }

  await userRepo.ensureRoleProfile(user._id, user.role);

  const token = signToken(user);
  return { token, user };
}

async function logout() {
  return { message: 'Logged out. Discard the client token.' };
}

async function googleLogin({ email: demoEmail, name: demoName, role, idToken, credential }) {
  if (!Object.values(ROLES).includes(role)) {
    throw new ApiError(400, 'Invalid role');
  }
  const cfg = googleConfig();
  if (!cfg.googleEnabled) throw new ApiError(403, 'Google sign-in is not enabled');

  let email = demoEmail;
  let name = demoName;
  let googleSub = '';
  if (cfg.googleClientId) {
    const token = idToken || credential;
    if (!token) throw new ApiError(400, 'A Google ID token is required');
    const verified = await verifyGoogleIdToken(token, cfg.googleClientId);
    email = verified.email;
    name = demoName || verified.name;
    googleSub = verified.sub;
  }
  if (!email) throw new ApiError(400, 'Email is required');

  let user = await userRepo.findByEmail(email);
  if (!user) {
    assertCanSelfRegister(role);
    await assertNotBlacklisted({ email });
    const slug = String(email)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 12);
    user = await userRepo.create({
      phone: `g${slug}${Date.now().toString().slice(-5)}`.slice(0, 20),
      email,
      googleId: googleSub || email,
      role,
      name: name || '',
      lastLoginAt: new Date(),
    });
  } else {
    assertCanLogin(user);
    if (user.role !== role && user.role !== ROLES.ADMIN) {
      throw new ApiError(409, `Email already registered as ${user.role}`);
    }
    user = await userRepo.updateById(user._id, {
      lastLoginAt: new Date(),
      ...(name && { name }),
    });
  }

  await userRepo.ensureRoleProfile(user._id, user.role);
  const token = signToken(user);
  return { token, user, provider: 'google' };
}

module.exports = {
  sendOtp,
  verifyOtp,
  signup,
  loginWithPassword,
  resetPassword,
  logout,
  googleLogin,
  signToken,
  authConfig,
  googleConfig,
};
