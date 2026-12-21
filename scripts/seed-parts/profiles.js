// Seed part (Profiles & safety, decisions #4/#5/#7/#10): tutor postal codes, areas served,
// public profile links and default class doc/whiteboard; DOB/sex/emergency contact on the demo
// student; one parent->tutor block so "parent blocks apply to children" is visible.
// Contract: async seedPart({ models, users, now, rng }). Looks demo users up by phone itself.
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'src', 'modules');

// city (lower-case) -> [postal code, nearby areas]
const AREAS = {
  bengaluru: ['560038', ['Indiranagar', 'Domlur', 'HAL 2nd Stage', '560008']],
  mumbai: ['400050', ['Bandra West', 'Khar', 'Santacruz', '400052']],
  delhi: ['110017', ['Saket', 'Malviya Nagar', 'Hauz Khas', '110016']],
  'new delhi': ['110017', ['Saket', 'Malviya Nagar', 'Hauz Khas', '110016']],
  pune: ['411001', ['Camp', 'Koregaon Park', 'Kalyani Nagar', '411006']],
  hyderabad: ['500033', ['Jubilee Hills', 'Banjara Hills', '500034']],
  chennai: ['600017', ['T. Nagar', 'Nungambakkam', '600034']],
  dubai: ['00000', ['Jumeirah', 'Al Barsha', 'Dubai Marina']],
  london: ['SW7 2AZ', ['South Kensington', 'Chelsea', 'Knightsbridge']],
  singapore: ['238859', ['Orchard', 'River Valley', 'Tanglin']],
};

async function seedPart({ rng = Math.random } = {}) {
  const User = require(path.join(SRC, 'user', 'user.model'));
  const UserBlock = require(path.join(SRC, 'user', 'block.model'));
  const { TutorProfile, StudentProfile } = require(path.join(SRC, 'user', 'profile.model'));
  const out = { tutors: 0, student: false, parentBlock: false };

  const tutors = await TutorProfile.find({}).select('userId location areasServed profileLinks').lean();
  for (const t of tutors) {
    const city = String(t.location?.city || '').trim().toLowerCase();
    const [postalCode, areas] = AREAS[city] || ['', []];
    const set = {
      defaultDocUrl: 'https://docs.google.com/document/u/0/',
      defaultWhiteboardUrl: 'https://excalidraw.com/',
    };
    if (postalCode && !t.location?.postalCode) set['location.postalCode'] = postalCode;
    if (!t.areasServed?.length && areas.length) {
      set.areasServed = areas.filter(() => rng() > 0.25).slice(0, 3);
      if (!set.areasServed.length) set.areasServed = [areas[0]];
    }
    if (!t.profileLinks?.length) {
      set.profileLinks = [
        { label: 'Google Drive', url: 'https://drive.google.com/drive/folders/' },
        { label: 'LinkedIn', url: 'https://www.linkedin.com/' },
        ...(rng() > 0.5 ? [{ label: 'YouTube', url: 'https://www.youtube.com/' }] : []),
      ];
    }
    await TutorProfile.updateOne({ _id: t._id }, { $set: set });
    out.tutors += 1;
  }

  const [student, parent, tutor] = await Promise.all([
    User.findOne({ phone: '7777777777' }),
    User.findOne({ phone: '6666666666' }),
    User.findOne({ phone: '8888888888' }),
  ]);
  if (student) {
    if (!student.dateOfBirth || !student.sex) {
      await User.updateOne(
        { _id: student._id },
        { $set: { dateOfBirth: student.dateOfBirth || new Date('2008-05-14T00:00:00Z'), sex: student.sex || 'female' } }
      );
    }
    const sp = await StudentProfile.findOne({ userId: student._id }).lean();
    if (sp && !sp.emergencyContact?.phone) {
      await StudentProfile.updateOne(
        { _id: sp._id },
        {
          $set: {
            emergencyContact: {
              name: parent?.name || 'Demo Parent',
              relationship: 'mother',
              phone: parent?.phone || '6666666666',
              email: parent?.email || '',
            },
          },
        }
      );
    }
    out.student = true;
  }

  // Parent blocks one non-demo tutor (never the main demo tutor, so demo flows keep working).
  if (parent) {
    const other = await TutorProfile.findOne({ userId: { $ne: tutor?._id } })
      .sort({ ratingAvg: 1 })
      .select('userId')
      .lean();
    if (other) {
      await UserBlock.updateOne(
        { byUserId: parent._id, targetUserId: other.userId },
        { $setOnInsert: { reason: 'Prefer a different teaching style for my child.' } },
        { upsert: true }
      );
      out.parentBlock = true;
    }
  }
  return out;
}

module.exports = { seedPart };
