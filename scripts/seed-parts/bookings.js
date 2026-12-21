// Seed part (Bookings, decisions #1/#6/#7): class-code proof on demo bookings, no fake class links,
// one class in its START-code window for the demo student, and a few "Missing proof" rows for admin.
// Contract: async seedPart({ models, users, now, rng }). Looks demo users up by phone itself.
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'src', 'modules');
const MIN = 60 * 1000;

async function seedPart({ now = new Date() } = {}) {
  const User = require(path.join(SRC, 'user', 'user.model'));
  const Booking = require(path.join(SRC, 'booking', 'booking.model'));
  const { TutorProfile } = require(path.join(SRC, 'user', 'profile.model'));

  const out = { proofed: 0, missing: 0, overridden: 0, linksCleaned: 0, codeWindow: null };

  // 1) Decision #7: strip generated (fake) Docs/Meet/Teams links left by older seeds.
  const fake = await Booking.updateMany(
    {
      $or: [
        { 'classTools.docsUrl': /docs\.google\.com\/document\/create/ },
        { 'classTools.meetUrl': { $nin: ['', null] } },
        { 'classTools.teamsUrl': { $nin: ['', null] } },
      ],
    },
    { $set: { 'classTools.docsUrl': '', 'classTools.meetUrl': '', 'classTools.teamsUrl': '' } }
  );
  out.linksCleaned = fake.modifiedCount;
  await Booking.updateMany(
    { meetingUrl: /meet\.google\.com\/[a-f0-9]{8}$|teams\.microsoft\.com\/l\/meetup-join\/[a-f0-9]{8}$/ },
    { $set: { meetingUrl: '' } }
  );
  await Booking.updateMany(
    { 'classHistory.url': /docs\.google\.com\/document\/create|meet\.google\.com\/[a-f0-9]{8}$|teams\.microsoft\.com\/l\/meetup-join/ },
    {
      $pull: {
        classHistory: {
          url: /docs\.google\.com\/document\/create|meet\.google\.com\/[a-f0-9]{8}$|teams\.microsoft\.com\/l\/meetup-join/,
        },
      },
    }
  );

  // 2) Completed demo classes carry both verified codes (a couple keep an admin override instead).
  const completed = await Booking.find({ status: 'completed', 'classProof.startVerifiedAt': null })
    .select('_id startAt endAt tutorUserId')
    .sort({ startAt: -1 })
    .lean();
  const admin = await User.findOne({ role: 'admin' }).select('_id').lean();
  for (let i = 0; i < completed.length; i += 1) {
    const b = completed[i];
    const start = new Date(b.startAt);
    const end = new Date(b.endAt || b.startAt);
    if (i % 17 === 5 && admin) {
      await Booking.updateOne(
        { _id: b._id },
        {
          $set: {
            'classProof.override': { reason: 'Student’s phone was off; parent confirmed by call', adminId: admin._id, at: new Date(+end + 30 * MIN) },
            'classProof.startVerifiedAt': new Date(+start + 2 * MIN),
            'classProof.startVerifiedBy': b.tutorUserId,
          },
        }
      );
      out.overridden += 1;
      continue;
    }
    await Booking.updateOne(
      { _id: b._id },
      {
        $set: {
          'classProof.startVerifiedAt': new Date(+start + 2 * MIN),
          'classProof.startVerifiedBy': b.tutorUserId,
          'classProof.endVerifiedAt': new Date(+end - 3 * MIN),
          'classProof.endVerifiedBy': b.tutorUserId,
          'classProof.codeNotifiedAt': new Date(+start - 15 * MIN),
        },
      }
    );
    out.proofed += 1;
  }
  // Started-but-open classes from the past stay unproven → admin "Missing proof" filter has rows.
  out.missing = await Booking.countDocuments({
    status: { $in: ['confirmed', 'rescheduled'] },
    consumed: { $ne: true },
    startAt: { $lte: now },
    'classProof.startVerifiedAt': null,
    'classProof.override.at': null,
  });

  // 3) One class for the demo student whose START code window is open at seed time.
  const student = await User.findOne({ phone: '7777777777' }).select('_id timezone').lean();
  const tutor = await User.findOne({ phone: '8888888888' }).select('_id').lean();
  if (student && tutor) {
    // First free hour among a few near offsets (the rich seed may already have a "live now" class).
    let startAt = null;
    let endAt = null;
    let clash = null;
    // A seeded class of the demo student already in its START window is good enough.
    const ownOpen = await Booking.findOne({
      studentUserId: student._id,
      status: { $in: ['confirmed', 'rescheduled'] },
      startAt: { $gte: new Date(+now - 25 * MIN), $lte: new Date(+now + 14 * MIN) },
    }).lean();
    if (ownOpen) out.codeWindow = String(ownOpen._id);
    for (const offset of ownOpen ? [] : [10, 5, -5, 75, 140, 200, 260]) {
      startAt = new Date(+now + offset * MIN);
      endAt = new Date(+startAt + 60 * MIN);
      clash = await Booking.findOne({
        tutorUserId: tutor._id,
        status: { $ne: 'cancelled' },
        startAt: { $lt: endAt },
        endAt: { $gt: startAt },
      });
      if (!clash) break;
    }
    const any = await Booking.findOne({ tutorUserId: tutor._id, studentUserId: student._id }).lean();
    const profile = await TutorProfile.findOne({ userId: tutor._id }).lean();
    if (!ownOpen && !clash && any) {
      const doc = await Booking.create({
        studentUserId: student._id,
        tutorUserId: tutor._id,
        subjectId: any.subjectId,
        level: any.level || 'HL',
        startAt,
        endAt,
        timezone: student.timezone || 'Asia/Kolkata',
        status: 'confirmed',
        meetingStatus: 'scheduled',
        deliveryMode: 'online',
        planType: 'single',
        bookedByUserId: student._id,
        amount: any.amount || 0,
        currency: any.currency || 'USD',
        meetingProvider: 'zoom',
        meetingUrl: any.zoom?.joinUrl || any.meetingUrl || '',
        zoom: any.zoom || {},
        classTools: {
          docsUrl: profile?.defaultDocUrl || '',
          whiteboardUrl: profile?.defaultWhiteboardUrl || '',
          meetUrl: '',
          teamsUrl: '',
        },
      });
      await Booking.updateOne({ _id: doc._id }, { $set: { refCode: `CLS-${String(doc._id).slice(-6).toUpperCase()}` } });
      out.codeWindow = String(doc._id);
    }
  }
  return out;
}

module.exports = { seedPart };
