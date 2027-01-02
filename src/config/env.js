require('dotenv').config();

module.exports = {
  port: Number(process.env.PORT) || 5000,
  mongoUri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/ibdp_tutoring',
  jwtSecret: process.env.JWT_SECRET || 'ibdp_dev_jwt_secret_change_me',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  demoOtp: process.env.DEMO_OTP || '123456',
  otpExpiryMinutes: Number(process.env.OTP_EXPIRY_MINUTES) || 10,
  nodeEnv: process.env.NODE_ENV || 'development',
  uploadDir: process.env.UPLOAD_DIR || 'uploads',
  privateUploadDir: process.env.PRIVATE_UPLOAD_DIR || 'private-uploads',
  s3: {
    region: process.env.AWS_REGION || process.env.S3_REGION || '',
    bucket: process.env.S3_BUCKET || process.env.AWS_S3_BUCKET_NAME || '',
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
    publicBaseUrl:
      process.env.S3_PUBLIC_BASE_URL || process.env.CLOUDFRONT_DOMAIN || '',
    keyPrefix: process.env.S3_KEY_PREFIX || 'ibdp',
  },
  zoom: {
    accountId: process.env.ZOOM_ACCOUNT_ID || '',
    clientId: process.env.ZOOM_CLIENT_ID || '',
    clientSecret: process.env.ZOOM_CLIENT_SECRET || '',
  },
  google: {
    docsAccessToken: process.env.GOOGLE_DOCS_ACCESS_TOKEN || process.env.GOOGLE_ACCESS_TOKEN || '',
    meetAccessToken: process.env.GOOGLE_MEET_ACCESS_TOKEN || process.env.GOOGLE_ACCESS_TOKEN || '',
  },
  microsoft: {
    graphToken: process.env.MS_GRAPH_TOKEN || '',
  },
  gst: {
    lookupUrl: process.env.GST_LOOKUP_URL || '',
    lookupKey: process.env.GST_LOOKUP_KEY || '',
  },
  publicWebUrl: process.env.PUBLIC_WEB_URL || process.env.FRONTEND_URL || 'http://localhost:5173',
  publicApiUrl: process.env.PUBLIC_API_URL || '',
  sms: {
    provider: (process.env.SMS_PROVIDER || '').toLowerCase(),
    msg91AuthKey: process.env.MSG91_AUTH_KEY || '',
    msg91TemplateId: process.env.MSG91_TEMPLATE_ID || '',
    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || '',
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || '',
    twilioFrom: process.env.TWILIO_FROM || '',
  },
  // DLT SMS (India) via smsfortius: login/sign-up and password-reset OTPs.
  // All four values set = real SMS; otherwise every phone uses DEMO_OTP.
  fortius: {
    apiKey: process.env.FORTIUS_API_KEY || '',
    senderId: process.env.FORTIUS_SENDER_ID || '',
    loginTemplateId: process.env.FORTIUS_LOGIN_TEMPLATE_ID || '',
    resetTemplateId: process.env.FORTIUS_RESET_TEMPLATE_ID || '',
    baseUrl: process.env.FORTIUS_BASE_URL || 'https://smsfortius.work/V2/apikey.php',
  },
  // Seeded demo accounts: never texted, always accept DEMO_OTP (even when real SMS is on).
  demoPhones: (process.env.DEMO_PHONES ?? '9999999999,8888888888,7777777777,6666666666')
    .split(',')
    .map((p) => p.replace(/\D/g, ''))
    .filter(Boolean),
  otpLimits: {
    perPhonePerHour: Number(process.env.OTP_PHONE_LIMIT_PER_HOUR) || 5,
    perIpPerHour: Number(process.env.OTP_IP_LIMIT_PER_HOUR) || 30,
    resendSeconds: Number(process.env.OTP_RESEND_SECONDS) || 30,
  },
  payouts: {
    provider: (process.env.PAYOUT_PROVIDER || '').toLowerCase(),
    razorpayKeyId: process.env.RAZORPAY_KEY_ID || '',
    razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET || '',
    razorpayAccountNumber: process.env.RAZORPAYX_ACCOUNT_NUMBER || '',
    cashfreeClientId: process.env.CASHFREE_CLIENT_ID || '',
    cashfreeClientSecret: process.env.CASHFREE_CLIENT_SECRET || '',
    cashfreeBaseUrl: process.env.CASHFREE_BASE_URL || 'https://payout-gamma.cashfree.com',
  },
  bankEncryptionKey: process.env.BANK_ENCRYPTION_KEY || process.env.JWT_SECRET || 'ibdp_dev_bank_key',
};
