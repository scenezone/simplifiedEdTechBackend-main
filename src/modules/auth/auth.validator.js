const Joi = require('joi');
const { ROLES } = require('../../common/constants');

const PHONE = Joi.string().min(8).max(20).required();
const OTP = Joi.string().pattern(/^\d{6}$/).required().messages({ 'string.pattern.base': 'Enter the 6-digit code' });
// bcrypt only uses the first 72 bytes, so cap there.
const PASSWORD = Joi.string().min(8).max(72).required().messages({
  'string.min': 'Password must be at least 8 characters',
  'string.max': 'Password must be at most 72 characters',
});
const SELF_SIGNUP_ROLES = Object.values(ROLES).filter((r) => r !== ROLES.ADMIN);

const sendOtpSchema = Joi.object({
  phone: PHONE,
  purpose: Joi.string().valid('login', 'signup', 'reset').default('login'),
  name: Joi.string().allow('').max(80),
});

const signupSchema = Joi.object({
  phone: PHONE,
  otp: OTP,
  role: Joi.string().valid(...SELF_SIGNUP_ROLES).required(),
  name: Joi.string().min(2).max(80).required(),
  password: PASSWORD,
});

const passwordLoginSchema = Joi.object({
  phone: PHONE,
  password: Joi.string().max(72).required(),
  role: Joi.string().valid(...Object.values(ROLES)).required(),
});

const resetPasswordSchema = Joi.object({
  phone: PHONE,
  otp: OTP,
  password: PASSWORD,
});

const verifyOtpSchema = Joi.object({
  phone: Joi.string().min(8).max(20).required(),
  otp: Joi.string().length(6).required(),
  role: Joi.string().valid(...Object.values(ROLES)).required(),
  name: Joi.string().allow(''),
});

// Real mode sends idToken/credential (verified server-side); demo mode sends email only.
const googleSchema = Joi.object({
  email: Joi.string().email({ tlds: { allow: false } }),
  idToken: Joi.string().max(4096),
  credential: Joi.string().max(4096),
  name: Joi.string().allow(''),
  role: Joi.string().valid(...Object.values(ROLES)).required(),
});

module.exports = {
  sendOtpSchema,
  verifyOtpSchema,
  googleSchema,
  signupSchema,
  passwordLoginSchema,
  resetPasswordSchema,
};
