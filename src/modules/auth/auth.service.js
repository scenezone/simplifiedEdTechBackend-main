const jwt = require('jsonwebtoken');
const env = require('../../config/env');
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
  return googleConfig();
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

async function sendOtp({ phone }) {
  const expiresAt = new Date(Date.now() + env.otpExpiryMinutes * 60 * 1000);
  await authRepo.upsertOtp(phone, env.demoOtp, expiresAt);
  return {
    phone,
    message: 'OTP sent successfully',
    demoOtp: env.nodeEnv === 'development' ? env.demoOtp : undefined,
    expiresAt,
  };
}

async function verifyOtp({ phone, otp, role, name }) {
  if (!Object.values(ROLES).includes(role)) {
    throw new ApiError(400, 'Invalid role');
  }

  const session = await authRepo.findOtp(phone);
  if (!session) throw new ApiError(400, 'OTP not requested or expired');
  if (session.expiresAt.getTime() < Date.now()) {
    throw new ApiError(400, 'OTP expired');
  }
  if (otp !== env.demoOtp && otp !== session.code) {
    throw new ApiError(400, 'Invalid OTP');
  }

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
  await authRepo.deleteOtp(phone);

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

module.exports = { sendOtp, verifyOtp, logout, googleLogin, signToken, authConfig, googleConfig };
