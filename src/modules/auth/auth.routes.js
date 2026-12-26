const express = require('express');
const controller = require('./auth.controller');
const { validate } = require('../../middleware/validate');
const {
  sendOtpSchema,
  verifyOtpSchema,
  googleSchema,
  signupSchema,
  passwordLoginSchema,
  resetPasswordSchema,
} = require('./auth.validator');
const { authenticate } = require('../../middleware/auth');

const router = express.Router();

router.post('/send-otp', validate(sendOtpSchema), controller.sendOtp);
router.post('/verify-otp', validate(verifyOtpSchema), controller.verifyOtp);
router.post('/signup', validate(signupSchema), controller.signup);
router.post('/login-password', validate(passwordLoginSchema), controller.loginPassword);
router.post('/reset-password', validate(resetPasswordSchema), controller.resetPassword);
router.get('/config', controller.config);
router.post('/google', validate(googleSchema), controller.google);
router.post('/logout', authenticate, controller.logout);
router.get('/me', authenticate, controller.me);

module.exports = router;
