const env = require('../config/env');

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Official GSTN checksum (last character of a GSTIN). */
function gstinChecksumOk(gstin) {
  const s = String(gstin || '')
    .replace(/\s/g, '')
    .toUpperCase();
  if (!GSTIN_RE.test(s)) return false;
  let factor = 2;
  let sum = 0;
  for (let i = 13; i >= 0; i -= 1) {
    let code = factor * CHARS.indexOf(s[i]);
    factor = factor === 2 ? 1 : 2;
    code = Math.floor(code / CHARS.length) + (code % CHARS.length);
    sum += code;
  }
  const check = (CHARS.length - (sum % CHARS.length)) % CHARS.length;
  return CHARS[check] === s[14];
}

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

/** UIDAI Verhoeff checksum used by Aadhaar. */
function aadhaarChecksumOk(number) {
  const d = String(number || '').replace(/\D/g, '');
  if (d.length !== 12 || /^0+$/.test(d)) return false;
  let c = 0;
  const reversed = d.split('').reverse();
  for (let i = 0; i < reversed.length; i += 1) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][Number(reversed[i])]];
  }
  return c === 0;
}

function ssnOk(number) {
  const d = String(number || '').replace(/\D/g, '');
  if (d.length !== 9) return false;
  const area = Number(d.slice(0, 3));
  const group = Number(d.slice(3, 5));
  const serial = Number(d.slice(5));
  if (!area || area === 666 || area >= 900) return false;
  if (!group || !serial) return false;
  return true;
}

function ninoOk(number) {
  return /^[A-CEGHJ-PR-TW-Z]{2}\d{6}[A-D]$/i.test(String(number || '').replace(/\s/g, ''));
}

function emiratesOk(number) {
  const d = String(number || '').replace(/\D/g, '');
  return d.length === 15 && d.startsWith('784');
}

function identityCheck(type, number) {
  const t = String(type || '').toLowerCase();
  const n = String(number || '').trim();
  if (!n) return { ok: false, code: 'empty', note: 'No number entered' };
  if (t.includes('aadhaar') || t === 'aadhaar') {
    return aadhaarChecksumOk(n)
      ? { ok: true, code: 'checksum_ok', note: 'Aadhaar checksum valid (UIDAI Verhoeff algorithm).' }
      : { ok: false, code: 'rejected', note: 'Aadhaar number failed the UIDAI checksum.' };
  }
  if (t.includes('ssn') || t === 'ssn') {
    return ssnOk(n)
      ? { ok: true, code: 'checksum_ok', note: 'SSN matches SSA issuance rules (area/group/serial).' }
      : { ok: false, code: 'rejected', note: 'SSN is not a valid SSA number.' };
  }
  if (t.includes('nino') || t.includes('national insurance')) {
    return ninoOk(n)
      ? { ok: true, code: 'checksum_ok', note: 'National Insurance number format is valid.' }
      : { ok: false, code: 'rejected', note: 'National Insurance number format is invalid.' };
  }
  if (t.includes('emirates')) {
    return emiratesOk(n)
      ? { ok: true, code: 'checksum_ok', note: 'Emirates ID format is valid.' }
      : { ok: false, code: 'rejected', note: 'Emirates ID must be 15 digits starting 784.' };
  }
  if (n.replace(/\s/g, '').length < 5) {
    return { ok: false, code: 'rejected', note: 'Identity number is too short.' };
  }
  return { ok: true, code: 'pending', note: 'Number stored. Admin reviews the document.' };
}

async function lookupGstin(gstin) {
  const number = String(gstin || '')
    .replace(/\s/g, '')
    .toUpperCase();
  const urlTpl = env.gst?.lookupUrl || '';
  const key = env.gst?.lookupKey || '';
  const urls = [];
  if (urlTpl) urls.push(urlTpl.includes('{gstin}') ? urlTpl.replace('{gstin}', number) : `${urlTpl}${number}`);
  // Public GSTN taxpayer search (no key). Fails closed if the portal is unreachable.
  urls.push(`https://blog-search.services.gst.gov.in/search?gstin=${encodeURIComponent(number)}`);

  for (const url of urls) {
    try {
      const headers = { Accept: 'application/json' };
      if (key) headers.Authorization = key.startsWith('Bearer') ? key : `Bearer ${key}`;
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const json = await res.json().catch(() => null);
      if (!json || typeof json !== 'object') continue;
      const legalName =
        json.lgnm || json.legalName || json.tradeNam || json.tradeName || json.name || json.data?.lgnm || '';
      const status = json.sts || json.status || json.data?.sts || '';
      if (legalName || status) {
        return {
          ok: true,
          legalName: String(legalName || ''),
          taxpayerStatus: String(status || ''),
          raw: json,
        };
      }
    } catch {
      /* try next source */
    }
  }
  return null;
}

async function verifyGst(gst = {}) {
  if (!gst.hasGst) return { ...gst, status: 'unverified', portalNote: '', checkedAt: new Date() };
  const number = String(gst.number || '').replace(/\s/g, '').toUpperCase();
  const type = gst.type || 'GSTIN';
  if (!number) return { ...gst, number, status: 'unverified', portalNote: '', checkedAt: new Date() };

  if (type === 'GSTIN' || !type) {
    if (!gstinChecksumOk(number)) {
      return {
        ...gst,
        number,
        status: 'rejected',
        portalNote: 'GSTIN failed the official GSTN checksum.',
        checkedAt: new Date(),
      };
    }
    const portal = await lookupGstin(number);
    if (portal?.ok) {
      return {
        ...gst,
        number,
        legalName: gst.legalName || portal.legalName,
        status: 'portal_verified',
        portalNote: `GSTN portal: ${portal.legalName || 'registered'}${
          portal.taxpayerStatus ? ` · ${portal.taxpayerStatus}` : ''
        }`,
        checkedAt: new Date(),
      };
    }
    return {
      ...gst,
      number,
      status: 'format_ok',
      portalNote: 'GSTIN checksum valid (GSTN algorithm). Taxpayer portal did not return a live record.',
      checkedAt: new Date(),
    };
  }

  if (number.length < 5) {
    return { ...gst, number, status: 'rejected', portalNote: 'Tax number is too short.', checkedAt: new Date() };
  }
  return {
    ...gst,
    number,
    status: 'format_ok',
    portalNote: 'Format looks valid. Admin can confirm against the named tax portal.',
    checkedAt: new Date(),
  };
}

module.exports = {
  gstinChecksumOk,
  aadhaarChecksumOk,
  ssnOk,
  identityCheck,
  lookupGstin,
  verifyGst,
};
