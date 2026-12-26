const authService = require('./auth.service');
const userService = require('../user/user.service');
const { success } = require('../../common/response');
const { asyncHandler } = require('../../utils/asyncHandler');

const sendOtp = asyncHandler(async (req, res) => {
  const data = await authService.sendOtp({ ...req.body, ip: req.ip });
  return success(res, data, 'OTP sent');
});

const signup = asyncHandler(async (req, res) => {
  const data = await authService.signup(req.body);
  return success(res, data, 'Account created', 201);
});

const loginPassword = asyncHandler(async (req, res) => {
  const data = await authService.loginWithPassword({ ...req.body, ip: req.ip });
  return success(res, data, 'Authenticated');
});

const resetPassword = asyncHandler(async (req, res) => {
  const data = await authService.resetPassword(req.body);
  return success(res, data, 'Password updated');
});

const verifyOtp = asyncHandler(async (req, res) => {
  const data = await authService.verifyOtp(req.body);
  return success(res, data, 'Authenticated');
});

const logout = asyncHandler(async (_req, res) => {
  const data = await authService.logout();
  return success(res, data);
});

const me = asyncHandler(async (req, res) => {
  const data = await userService.getMe(req.user.id, req.user.role);
  return success(res, data);
});

const google = asyncHandler(async (req, res) => {
  const data = await authService.googleLogin(req.body);
  return success(res, data, 'Authenticated');
});

const config = asyncHandler(async (_req, res) => success(res, authService.authConfig()));

module.exports = { sendOtp, verifyOtp, signup, loginPassword, resetPassword, logout, me, google, config };
