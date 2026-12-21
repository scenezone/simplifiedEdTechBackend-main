const FxRate = require('./fx.model');
const ApiError = require('../../common/ApiError');

// Seeded the first time anyone reads rates; admins maintain them afterwards.
const DEFAULT_QUOTES = {
  USD: 1,
  INR: 83.2,
  AED: 3.6725,
  GBP: 0.79,
  SGD: 1.35,
  EUR: 0.92,
  CHF: 0.88,
  HKD: 7.82,
};

function shape(doc) {
  const quotes = {};
  const raw = doc.quotes instanceof Map ? Object.fromEntries(doc.quotes) : doc.quotes || {};
  Object.keys(raw)
    .sort()
    .forEach((k) => {
      quotes[k] = Number(raw[k]);
    });
  quotes[doc.base] = 1;
  return { base: doc.base, quotes, updatedAt: doc.updatedAt };
}

async function getRates() {
  let doc = await FxRate.findOne({ base: 'USD' });
  if (!doc) {
    doc = await FxRate.findOneAndUpdate(
      { base: 'USD' },
      { $setOnInsert: { base: 'USD', quotes: DEFAULT_QUOTES } },
      { upsert: true, returnDocument: 'after' }
    );
  }
  return shape(doc);
}

async function setRates(quotes, adminId) {
  const clean = {};
  Object.entries(quotes || {}).forEach(([code, value]) => {
    const key = String(code).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(key)) throw new ApiError(400, `Invalid currency code: ${code}`);
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) throw new ApiError(400, `Rate for ${key} must be above 0`);
    clean[key] = n;
  });
  clean.USD = 1;
  const doc = await FxRate.findOneAndUpdate(
    { base: 'USD' },
    { base: 'USD', quotes: clean, updatedBy: adminId },
    { upsert: true, returnDocument: 'after' }
  );
  return shape(doc);
}

/** Convert using USD-based quotes; returns null when either side is unknown. */
function convert(amount, from, to, rates) {
  const q = rates?.quotes || {};
  const a = q[String(from || '').toUpperCase()];
  const b = q[String(to || '').toUpperCase()];
  if (!a || !b) return null;
  return (Number(amount) / a) * b;
}

module.exports = { DEFAULT_QUOTES, getRates, setRates, convert };
