const crypto = require('crypto');
const ClassDoc = require('./classDoc.model');
const env = require('../../config/env');
const meetings = require('../../integrations/meetings');

function publicWeb() {
  return (env.publicWebUrl || 'http://localhost:5173').replace(/\/$/, '');
}

function padUrl(token) {
  return `${publicWeb()}/pad/${token}`;
}

function isPlaceholderDoc(url) {
  const u = String(url || '').trim();
  if (!u) return true;
  return /docs\.google\.com\/document\/?(u\/0\/?)?$/i.test(u.replace(/\/+$/, ''));
}

async function createGoogleDoc(title) {
  const token = env.google?.docsAccessToken || '';
  if (!token) return '';
  try {
    const created = await fetch('https://docs.googleapis.com/v1/documents', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title || 'Class notes' }),
      signal: AbortSignal.timeout(8000),
    });
    if (!created.ok) return '';
    const doc = await created.json();
    const id = doc.documentId;
    if (!id) return '';
    await fetch(`https://www.googleapis.com/drive/v3/files/${id}/permissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'writer', type: 'anyone' }),
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    return `https://docs.google.com/document/d/${id}/edit`;
  } catch {
    return '';
  }
}

async function ensureForBooking(booking, subjectName, tutorDefaultUrl = '') {
  const existing = await ClassDoc.findOne({ bookingId: booking._id });
  if (existing) {
    return {
      url: existing.googleDocUrl || padUrl(existing.token),
      token: existing.token,
      google: Boolean(existing.googleDocUrl),
    };
  }
  const token = crypto.randomBytes(18).toString('hex');
  const title = `${subjectName || 'Class'} notes · ${booking.refCode || ''}`.trim();
  const googleDocUrl = isPlaceholderDoc(tutorDefaultUrl) ? await createGoogleDoc(title) : '';
  await ClassDoc.create({
    bookingId: booking._id,
    token,
    title,
    body: `# ${title}\n\nShared class notes. Both of you can edit this page.\n`,
    googleDocUrl,
  });
  if (!isPlaceholderDoc(tutorDefaultUrl)) {
    return { url: tutorDefaultUrl, token, google: /docs\.google\.com/i.test(tutorDefaultUrl) };
  }
  return { url: googleDocUrl || padUrl(token), token, google: Boolean(googleDocUrl) };
}

async function getByToken(token) {
  return ClassDoc.findOne({ token: String(token || '') });
}

async function saveByToken(token, body) {
  return ClassDoc.findOneAndUpdate(
    { token: String(token || '') },
    { $set: { body: String(body ?? '') } },
    { new: true }
  );
}

function whiteboardFor(booking, tutorDefaultUrl = '') {
  if (tutorDefaultUrl) return tutorDefaultUrl;
  return meetings.excalidrawRoom(booking._id || booking.refCode || Date.now());
}

module.exports = { ensureForBooking, getByToken, saveByToken, whiteboardFor, isPlaceholderDoc, padUrl };
