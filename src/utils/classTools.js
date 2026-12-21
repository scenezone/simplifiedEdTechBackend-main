const crypto = require('crypto');

// Decision #7: no made-up Google Docs / Meet / Teams links. Tutors set those per booking (or as
// profile defaults). Only a real, shareable Excalidraw room is still offered as a whiteboard fallback
// (used by the seed scripts); booking creation itself no longer calls this.
function classToolsFor(_bookingId, _subjectName = 'Class', _provider = 'zoom') {
  const room = crypto.randomBytes(10).toString('hex');
  const key = crypto.randomBytes(11).toString('hex');
  return {
    docsUrl: '',
    whiteboardUrl: `https://excalidraw.com/#room=${room},${key}`,
    meetUrl: '',
    teamsUrl: '',
  };
}

function providerName(provider) {
  if (provider === 'meet') return 'Google Meet';
  if (provider === 'teams') return 'Microsoft Teams';
  if (provider === 'jitsi') return 'Class room';
  return 'Zoom';
}

function classToolsMessage({ subjectName, startLabel, zoomJoin, docsUrl, whiteboardUrl, meetUrl, teamsUrl, provider }) {
  const link = provider === 'meet' ? meetUrl || zoomJoin : provider === 'teams' ? teamsUrl || zoomJoin : zoomJoin;
  const meeting = link
    ? `${providerName(provider)}: ${link}`
    : `${providerName(provider)}: your tutor will add the meeting link before class.`;
  const docLabel = /docs\.google\.com/i.test(docsUrl || '') ? 'Google Docs' : 'Class notes';
  const lines = [
    `Class tools for ${subjectName || 'your lesson'}${startLabel ? ` · ${startLabel}` : ''}.`,
    meeting,
    docsUrl ? `${docLabel}: ${docsUrl}` : '',
    whiteboardUrl ? `Whiteboard: ${whiteboardUrl}` : '',
    'Links are always in Bookings → Class tools.',
  ];
  return lines.filter(Boolean).join('\n');
}

module.exports = { classToolsFor, classToolsMessage };
