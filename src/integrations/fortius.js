const env = require('../config/env');
const ApiError = require('../common/ApiError');

/**
 * DLT-registered SMS templates (sender SLSCHO). The text must match the registered
 * template character for character (including its spacing), or the operator drops it.
 * Only the {#var#} parts change: the person's name and the code.
 */
const TEMPLATES = {
  login: {
    templateId: () => env.fortius.loginTemplateId,
    text: (name, otp) =>
      `Dear ${name}, your OTP for logging in to Scholaris is ${otp}. The OTP is valid for 5 mins . Do not share it with anyone. - Simplified Learning`,
  },
  reset: {
    templateId: () => env.fortius.resetTemplateId,
    text: (name, otp) =>
      `Dear ${name}, your OTP to reset your Scholaris password is ${otp}. This OTP is valid for 5 minutes. Please do not share it with anyone Simplified Learning.`,
  },
};

/** Minutes a texted code stays valid; matches the "valid for 5 mins" wording in both templates. */
const SMS_OTP_MINUTES = 5;

function fortiusEnabled() {
  const f = env.fortius;
  return Boolean(f.apiKey && f.senderId && f.loginTemplateId && f.resetTemplateId);
}

/** 10-digit Indian mobile number, or null (DLT SMS only reaches Indian numbers). */
function indianMobile(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

/** Template variables are capped at 30 characters; keep the first name, letters only. */
function smsName(name) {
  const first = String(name || '')
    .replace(/[^\p{L}\p{N} .'-]/gu, '')
    .trim()
    .split(/\s+/)[0];
  return (first || 'User').slice(0, 30);
}

/** Texts a one-time code with the login or reset template. Throws ApiError on failure. */
async function sendOtpSms(phone, kind, { name, otp }) {
  const tpl = TEMPLATES[kind];
  if (!tpl) throw new Error(`Unknown SMS template: ${kind}`);
  const number = indianMobile(phone);
  if (!number) {
    throw new ApiError(400, 'SMS codes can only be sent to Indian mobile numbers (+91).');
  }

  const url = new URL(env.fortius.baseUrl);
  url.searchParams.set('apikey', env.fortius.apiKey);
  url.searchParams.set('senderid', env.fortius.senderId);
  url.searchParams.set('templateid', tpl.templateId());
  url.searchParams.set('number', number);
  url.searchParams.set('message', tpl.text(smsName(name), otp));

  let res;
  let body = null;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    body = await res.json().catch(() => null);
  } catch (err) {
    // Never log the URL: it carries the API key.
    console.error('[sms] fortius request failed:', err.message);
    throw new ApiError(502, 'Could not send the SMS code. Please try again in a minute.');
  }
  if (!res.ok || String(body?.status).toLowerCase() !== 'success') {
    console.error('[sms] fortius rejected:', res.status, body?.code, body?.description);
    throw new ApiError(502, 'Could not send the SMS code. Please try again in a minute.');
  }
  return { messageId: body?.data?.messageid ?? null };
}

module.exports = { fortiusEnabled, sendOtpSms, indianMobile, smsName, SMS_OTP_MINUTES, TEMPLATES };
