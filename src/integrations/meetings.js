const crypto = require('crypto');
const env = require('../config/env');
const zoom = require('./zoom');

function slug(seed) {
  return crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 12);
}

function jitsiRoom(seed, topic) {
  const name = `Scholaris-${String(topic || 'Class').replace(/[^A-Za-z0-9]/g, '').slice(0, 18)}-${slug(seed)}`;
  const joinUrl = `https://meet.jit.si/${name}`;
  return {
    meetingId: name,
    joinUrl,
    startUrl: joinUrl,
    password: '',
    provider: 'jitsi',
    recording: 'upload',
  };
}

function excalidrawRoom(seed) {
  const room = crypto.createHash('sha256').update(`excalidraw-room:${seed}`).digest('hex').slice(0, 20);
  const key = crypto.createHash('sha256').update(`excalidraw-key:${seed}`).digest('base64url').slice(0, 22);
  return `https://excalidraw.com/#room=${room},${key}`;
}

async function createGoogleMeet({ topic, startAt, endAt, seed }) {
  const token = env.google?.docsAccessToken || env.google?.meetAccessToken || '';
  if (!token) return jitsiRoom(seed, topic);
  try {
    const res = await fetch(
      'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          summary: topic || 'Tutoring session',
          start: { dateTime: new Date(startAt).toISOString() },
          end: { dateTime: new Date(endAt).toISOString() },
          conferenceData: {
            createRequest: { requestId: slug(seed), conferenceSolutionKey: { type: 'hangoutsMeet' } },
          },
        }),
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!res.ok) return jitsiRoom(seed, topic);
    const json = await res.json();
    const joinUrl = json.hangoutLink || json.conferenceData?.entryPoints?.[0]?.uri || '';
    if (!joinUrl) return jitsiRoom(seed, topic);
    return { meetingId: json.id, joinUrl, startUrl: joinUrl, password: '', provider: 'meet', recording: 'google' };
  } catch {
    return jitsiRoom(seed, topic);
  }
}

async function createTeams({ topic, startAt, endAt, seed }) {
  const token = env.microsoft?.graphToken || '';
  if (!token) return jitsiRoom(seed, topic);
  try {
    const res = await fetch('https://graph.microsoft.com/v1.0/me/onlineMeetings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: topic || 'Tutoring session',
        startDateTime: new Date(startAt).toISOString(),
        endDateTime: new Date(endAt).toISOString(),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return jitsiRoom(seed, topic);
    const json = await res.json();
    const joinUrl = json.joinWebUrl || json.joinUrl || '';
    if (!joinUrl) return jitsiRoom(seed, topic);
    return { meetingId: json.id, joinUrl, startUrl: joinUrl, password: '', provider: 'teams', recording: 'teams' };
  } catch {
    return jitsiRoom(seed, topic);
  }
}

/**
 * Provision a live classroom. Zoom / Meet / Teams use their APIs when credentials exist;
 * otherwise a real Jitsi room is created (never a fake zoom.us/j link).
 */
async function createMeeting({ provider = 'zoom', topic, startAt, endAt, timezone, seed }) {
  const kind = String(provider || 'zoom').toLowerCase();
  if (kind === 'meet') return createGoogleMeet({ topic, startAt, endAt, seed });
  if (kind === 'teams') return createTeams({ topic, startAt, endAt, seed });
  if (zoom.zoomEnabled()) {
    try {
      const meeting = await zoom.createMeeting({ topic, startAt, endAt, timezone, seed, cloudRecording: true });
      return { ...meeting, provider: 'zoom', recording: 'zoom' };
    } catch (err) {
      console.error('[meetings] Zoom failed, using Jitsi:', err.message);
    }
  }
  return jitsiRoom(seed, topic);
}

module.exports = { createMeeting, jitsiRoom, excalidrawRoom };
