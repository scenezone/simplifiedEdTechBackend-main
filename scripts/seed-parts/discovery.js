// Seed part (Discovery, decisions #3/#4 + favourites): display FX rates, a few demo favourites
// (subjects for the student, a subject + resource for a parent's first child), and a sex /
// pincode / areas-served spread on demo tutors so the gender and pincode filters return rows.
// Contract: async seedPart({ models, users, now, rng }). Looks demo users up by phone itself.
// Idempotent: only fills blanks and upserts.
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'src', 'modules');

async function seedPart() {
  const User = require(path.join(SRC, 'user', 'user.model'));
  const { TutorProfile } = require(path.join(SRC, 'user', 'profile.model'));
  const ParentStudentLink = require(path.join(SRC, 'parent', 'parent.model'));
  const Subject = require(path.join(SRC, 'subject', 'subject.model'));
  const { Resource } = require(path.join(SRC, 'resource', 'resource.model'));
  const FavoriteItem = require(path.join(SRC, 'favorite', 'favorite.model'));
  const fxService = require(path.join(SRC, 'catalog', 'fx.service'));
  const favoriteService = require(path.join(SRC, 'favorite', 'favorite.service'));

  const out = { fx: 0, favourites: 0, tutorsTagged: 0 };

  // 1) FX: getRates() seeds the defaults when the collection is empty.
  const fx = await fxService.getRates();
  out.fx = Object.keys(fx.quotes || {}).length;

  // 2) Favourites.
  const student = await User.findOne({ phone: '7777777777' });
  const parent = await User.findOne({ phone: '6666666666' });
  const subjects = await Subject.find({ isActive: true }).sort({ name: 1 }).limit(3);
  const fav = async (userId, kind, targetId) => {
    if (!userId || !targetId) return;
    await FavoriteItem.findOneAndUpdate(
      { userId, kind, targetId },
      { $setOnInsert: { userId, kind, targetId } },
      { upsert: true }
    );
    out.favourites += 1;
  };
  for (const s of subjects.slice(0, 2)) await fav(student?._id, 'subject', s._id);
  if (parent) {
    const link = await ParentStudentLink.findOne({ parentUserId: parent._id, status: 'active' });
    const childId = link?.studentUserId;
    if (childId) {
      await fav(childId, 'subject', subjects[2]?._id || subjects[0]?._id);
      const res = await Resource.findOne({ isActive: true }).sort({ createdAt: 1 });
      await fav(childId, 'resource', res?._id);
    }
  }
  // Fold any legacy resource bookmarks into favourites.
  if (student) await favoriteService.migrateResourceBookmarks(student._id);

  // 3) Tutors: fill blank sex / pincode / areas served so the new filters have data.
  const PINS = { bengaluru: '5600', mumbai: '4000', pune: '4110', delhi: '1100', dubai: '', london: 'SW1' };
  const tutors = await TutorProfile.find({ verificationStatus: 'approved' }).sort({ createdAt: 1 });
  let i = 0;
  for (const p of tutors) {
    const patch = {};
    if (!p.sex) patch.sex = i % 2 ? 'female' : 'male';
    const city = String(p.location?.city || '').toLowerCase();
    if (!p.location?.postalCode && PINS[city]) {
      patch['location.postalCode'] = `${PINS[city]}${String(10 + (i % 80)).padStart(2, '0')}`;
    }
    if ((!p.areasServed || !p.areasServed.length) && p.location?.area) {
      patch.areasServed = [p.location.area];
    }
    if (Object.keys(patch).length) {
      await TutorProfile.updateOne({ _id: p._id }, { $set: patch });
      out.tutorsTagged += 1;
    }
    i += 1;
  }
  return out;
}

module.exports = { seedPart };
