const mongoose = require('mongoose');
const dayjs = require('../../utils/time').dayjs;
const bookingRepo = require('./booking.repo');
const SessionReport = require('./sessionReport.model');
const tutorRepo = require('../tutor/tutor.repo');
const paymentRepo = require('../payment/payment.repo');
const userRepo = require('../user/user.repo');
const parentRepo = require('../parent/parent.repo');
const homeworkRepo = require('../homework/homework.repo');
const homeworkService = require('../homework/homework.service');
const { Assignment, Submission } = require('../homework/homework.model');
const { LessonPlan } = require('../tutor/tutor.model');
const Subject = require('../subject/subject.model');
const notificationService = require('../notification/notification.service');
const zoom = require('../../integrations/zoom');
const meetings = require('../../integrations/meetings');
const classDocService = require('./classDoc.service');
const { createPayerInvoice } = require('../payment/charge');
const { classToolsMessage } = require('../../utils/classTools');
const classProofService = require('./classProof.service');
const messageService = require('../message/message.service');
const { notifyParentsOfStudent } = require('../../utils/parentNotify');
const { sanitizeBookingItems, stripContact } = require('../../utils/tutorPrivacy');
const ApiError = require('../../common/ApiError');
const {
  BOOKING_STATUS,
  BOOKING_MIN_LEAD_HOURS,
  MEETING_STATUS,
  ROLES,
} = require('../../common/constants');

const JOIN_EARLY_MINUTES = 15;

function assertLeadTime(startAt) {
  const minStart = dayjs().add(BOOKING_MIN_LEAD_HOURS, 'hour');
  if (dayjs(startAt).isBefore(minStart)) {
    throw new ApiError(
      400,
      `Booking must be at least ${BOOKING_MIN_LEAD_HOURS} hours before the slot start`
    );
  }
}

function idOf(ref) {
  return (ref?._id || ref)?.toString();
}

function toPlain(doc) {
  return typeof doc?.toObject === 'function' ? doc.toObject() : { ...doc };
}

function defaultClassTools(tutorProfile) {
  return {
    docsUrl: classDocService.isPlaceholderDoc(tutorProfile?.defaultDocUrl) ? '' : tutorProfile?.defaultDocUrl || '',
    whiteboardUrl: tutorProfile?.defaultWhiteboardUrl || '',
    meetUrl: '',
    teamsUrl: '',
  };
}

// Only the tutor may see the Zoom host link; private notes never leave the tutor.
function shapeBooking(booking, user) {
  if (!booking) return booking;
  const row = toPlain(booking);
  const isTutor = user.role === ROLES.TUTOR && idOf(row.tutorUserId) === user.id;
  if (!isTutor && user.role !== ROLES.ADMIN && row.zoom) {
    row.zoom = { ...row.zoom, startUrl: '' };
  }
  if (row.startAt) {
    row.classProof = classProofService.publicProof(row);
    row.proofStatus = row.classProof.status;
  }
  return row;
}

function shapeReport(report, user) {
  if (!report) return report;
  if (user.role === ROLES.PARENT && report.sharedWithParent === false) return null;
  const row = toPlain(report);
  const isTutor = user.role === ROLES.TUTOR && idOf(row.tutorUserId) === user.id;
  if (!isTutor && user.role !== ROLES.ADMIN) delete row.privateNotes;
  return row;
}

function shapeBookingPage(page, user) {
  if (!page?.items) return page;
  const items = sanitizeBookingItems(page.items, user.role).map((b) => shapeBooking(b, user));
  return { ...page, items };
}

async function canManageStudentBooking(user, booking) {
  const studentId = idOf(booking.studentUserId);
  if (user.role === 'admin' || user.id === studentId) return true;
  if (user.role === ROLES.PARENT) {
    const link = await parentRepo.findLink(user.id, studentId);
    return Boolean(link);
  }
  return false;
}

async function canViewBooking(user, booking) {
  if (user.role === ROLES.TUTOR) return idOf(booking.tutorUserId) === user.id;
  return canManageStudentBooking(user, booking);
}

async function loadViewableBooking(user, id) {
  const booking = await bookingRepo.findById(id);
  if (!booking) throw new ApiError(404, 'Booking not found');
  if (!(await canViewBooking(user, booking))) throw new ApiError(403, 'Not allowed');
  return booking;
}

async function loadTutorBooking(tutorUserId, id) {
  const booking = await bookingRepo.findById(id);
  if (!booking) throw new ApiError(404, 'Booking not found');
  if (idOf(booking.tutorUserId) !== tutorUserId) throw new ApiError(403, 'Not allowed');
  return booking;
}

async function resolveStudentId(actor, body) {
  if (actor.role === ROLES.STUDENT) return actor.id;
  if (actor.role === ROLES.PARENT) {
    const studentUserId = body.studentUserId;
    if (!studentUserId) throw new ApiError(400, 'studentUserId is required when a parent books');
    const link = await parentRepo.findLink(actor.id, studentUserId);
    if (!link) throw new ApiError(403, 'Student not linked to this parent');
    return studentUserId;
  }
  throw new ApiError(403, 'Not allowed to create bookings');
}

async function provisionMeeting(booking, subjectName) {
  try {
    return await meetings.createMeeting({
      provider: booking.meetingProvider || 'zoom',
      topic: `${subjectName || 'Tutoring'} session`,
      startAt: booking.startAt,
      endAt: booking.endAt,
      timezone: booking.timezone,
      seed: booking._id,
    });
  } catch (err) {
    console.error('[meetings] createMeeting failed, using Jitsi:', err.message);
    return meetings.jitsiRoom(booking._id, subjectName);
  }
}

function historyHasUrl(history, url) {
  return Boolean(url && (history || []).some((row) => row.url === url));
}

async function provisionWorkspace(booking, tutorProfile, subjectName) {
  const existingDocs = classDocService.isPlaceholderDoc(booking.classTools?.docsUrl)
    ? ''
    : booking.classTools?.docsUrl || '';
  const existingBoard = booking.classTools?.whiteboardUrl || '';
  const existingMeeting = booking.meetingUrl || booking.zoom?.joinUrl || '';

  const doc = existingDocs
    ? { url: existingDocs }
    : await classDocService.ensureForBooking(booking, subjectName, tutorProfile?.defaultDocUrl);
  const whiteboardUrl = existingBoard || classDocService.whiteboardFor(booking, tutorProfile?.defaultWhiteboardUrl);
  const tools = {
    docsUrl: doc.url,
    whiteboardUrl,
    meetUrl: booking.classTools?.meetUrl || '',
    teamsUrl: booking.classTools?.teamsUrl || '',
  };

  const at = new Date();
  const history = [...(booking.classHistory || [])];
  const pushLink = (kind, label, url) => {
    if (!url || historyHasUrl(history, url)) return;
    history.push({ kind, label, url, at });
  };
  pushLink('docs', 'Class notes', tools.docsUrl);
  pushLink('whiteboard', 'Whiteboard', tools.whiteboardUrl);

  const patch = { classTools: tools, classHistory: history };
  if (booking.deliveryMode === 'online' && !existingMeeting) {
    const meeting = await provisionMeeting(booking, subjectName);
    const provider = meeting.provider || booking.meetingProvider || 'zoom';
    patch.zoom = { ...meeting, provider };
    patch.meetingProvider = provider === 'jitsi' ? booking.meetingProvider || 'zoom' : provider;
    patch.meetingUrl = meeting.joinUrl || '';
    patch.meetingPasscode = meeting.password || '';
    if (patch.meetingUrl) {
      history.unshift({
        kind: 'meeting',
        label: provider === 'jitsi' ? 'Class room' : provider,
        url: patch.meetingUrl,
        at,
      });
      patch.classHistory = history;
    }
    if (provider === 'meet') tools.meetUrl = meeting.joinUrl;
    if (provider === 'teams') tools.teamsUrl = meeting.joinUrl;
    patch.classTools = tools;
  }
  return patch;
}

async function createBooking(actor, body) {
  const studentUserId = await resolveStudentId(actor, body);
  const tutorProfile = await userRepo.getTutorProfile(body.tutorUserId);
  if (!tutorProfile || tutorProfile.verificationStatus !== 'approved') {
    throw new ApiError(400, 'Tutor is not available for booking');
  }
  const userService = require('../user/user.service');
  const blocked =
    (await userService.isBlocked(studentUserId, body.tutorUserId)) ||
    (actor.id !== studentUserId && (await userService.isBlocked(actor.id, body.tutorUserId)));
  if (blocked) {
    throw new ApiError(403, 'This tutor or student is blocked');
  }
  // [Plans] useCredits without an explicit planType books as a subscription class.
  const planType =
    body.planType || (body.useCredits === true ? 'subscription' : body.isRecurring ? 'regular' : 'single');
  if (planType === 'single' && tutorProfile.needBasedClasses === false) {
    throw new ApiError(400, 'This tutor takes regular or subscription students only');
  }

  let startAt;
  let endAt;
  let slot = null;
  const slotId = body.slotId;

  if (slotId) {
    slot = await tutorRepo.findSlotById(slotId);
    if (!slot || slot.isBooked) throw new ApiError(400, 'Slot unavailable');
    if (slot.tutorUserId.toString() !== body.tutorUserId) {
      throw new ApiError(400, 'Slot does not belong to tutor');
    }
    if (slot.deliveryMode && body.deliveryMode && body.deliveryMode !== slot.deliveryMode) {
      throw new ApiError(400, `This slot is for ${slot.deliveryMode} classes`);
    }
    startAt = slot.startAt;
    endAt = slot.endAt;
  } else {
    startAt = new Date(body.startAt);
    endAt = new Date(body.endAt);
  }

  assertLeadTime(startAt);

  const deliveryMode = body.deliveryMode || slot?.deliveryMode || 'online';
  if (deliveryMode === 'offline' && tutorProfile.teachingMode === 'online') {
    throw new ApiError(400, 'Tutor does not offer offline classes');
  }
  if (deliveryMode === 'online' && tutorProfile.teachingMode === 'offline') {
    throw new ApiError(400, 'Tutor does not offer online classes');
  }

  const offering =
    (await tutorRepo.findOffering(body.tutorUserId, body.subjectId, body.level)) ||
    (await tutorRepo.findOffering(body.tutorUserId, body.subjectId));
  const offeringRate =
    offering &&
    (deliveryMode === 'offline'
      ? offering.offlineRate || offering.hourlyRate
      : offering.onlineRate || offering.hourlyRate);
  const profileRate =
    deliveryMode === 'offline'
      ? tutorProfile.hourlyRateOffline || tutorProfile.hourlyRate
      : tutorProfile.hourlyRateOnline || tutorProfile.hourlyRate;
  const hours = Math.max(0.25, (new Date(endAt) - new Date(startAt)) / 3600000);
  const rate = offeringRate || profileRate || 0;

  const overlap = await bookingRepo.findOverlap(body.tutorUserId, startAt, endAt);
  if (overlap) throw new ApiError(409, 'Tutor has a conflicting booking');

  const amount = Math.round(rate * hours * 100) / 100;
  const currency = (offeringRate && offering.currency) || tutorProfile.currency || 'USD';
  const timezone = body.timezone || slot?.timezone || 'UTC';
  const count = body.isRecurring ? Number(body.recurrenceCount || 1) : 1;
  const seriesId = count > 1 ? new mongoose.Types.ObjectId() : undefined;
  // Credit-paid and free classes are confirmed now; invoiced classes stay pending until the
  // invoice is paid (payment.service fulfillPaidPayment promotes them).
  const paysWithCredits = body.useCredits === true || planType === 'subscription';
  const initialStatus = paysWithCredits || amount <= 0 ? BOOKING_STATUS.CONFIRMED : BOOKING_STATUS.PENDING;

  const bookings = [];
  for (let i = 0; i < count; i += 1) {
    const s = dayjs(startAt).tz(timezone).add(i, 'week').toDate();
    const e = dayjs(endAt).tz(timezone).add(i, 'week').toDate();
    const overlapI = await bookingRepo.findOverlap(body.tutorUserId, s, e);
    if (overlapI) continue;
    bookings.push({
      studentUserId,
      tutorUserId: body.tutorUserId,
      subjectId: body.subjectId,
      level: body.level || 'HL',
      slotId: i === 0 ? slotId : undefined,
      startAt: s,
      endAt: e,
      timezone,
      status: initialStatus,
      meetingStatus: MEETING_STATUS.SCHEDULED,
      isRecurring: Boolean(body.isRecurring),
      recurrenceRule: {
        frequency: body.isRecurring ? 'weekly' : 'none',
        count,
      },
      seriesId,
      notes: body.notes || '',
      amount,
      currency,
      bookedByUserId: actor.id,
      deliveryMode,
      planType,
      meetingProvider: body.meetingProvider || tutorProfile.meetingProvider || 'zoom',
      studentAddress: deliveryMode === 'offline' ? body.studentAddress || null : null,
    });
  }

  if (!bookings.length) throw new ApiError(409, 'No available slots for booking');

  // [Plans] Pay with plan credits: reserve 1 credit per class atomically (400 before anything is
  // created when the plan cannot cover them); these classes get no per-class invoice below.
  const subscriptionService = require('../subscription/subscription.service');
  let creditSub = null;
  if (body.useCredits === true || planType === 'subscription') {
    creditSub = await subscriptionService.consumeCredits(studentUserId, bookings.length);
    bookings.forEach((b) => Object.assign(b, { paidBy: 'subscription', subscriptionId: creditSub._id }));
  }

  if (slotId && !(await tutorRepo.claimSlot(slotId))) {
    if (creditSub) await subscriptionService.releaseCredits(creditSub._id, bookings.length); // [Plans]
    throw new ApiError(409, 'Slot was just booked by someone else');
  }
  let created;
  try {
    created = await bookingRepo.createMany(bookings);
  } catch (err) {
    if (slotId) await tutorRepo.markSlotBooked(slotId, false);
    if (creditSub) await subscriptionService.releaseCredits(creditSub._id, bookings.length); // [Plans]
    throw err;
  }
  if (creditSub) await subscriptionService.attachUsage(creditSub._id, created); // [Plans]
  const awaitingPayment = created.some((b) => b.status === BOOKING_STATUS.PENDING);

  const subject = await Subject.findById(body.subjectId).select('name');
  for (let i = 0; i < created.length; i += 1) {
    const b = created[i];
    const patch = {};
    if (i > 0) patch.parentBookingId = created[0]._id;
    patch.refCode = `CLS-${String(b._id).slice(-6).toUpperCase()}`;
    const workspace = await provisionWorkspace(b, tutorProfile, subject?.name);
    Object.assign(patch, workspace);
    if (b.deliveryMode === 'online') {
      const text = classToolsMessage({
        subjectName: subject?.name,
        zoomJoin: patch.meetingUrl,
        docsUrl: patch.classTools?.docsUrl,
        whiteboardUrl: patch.classTools?.whiteboardUrl,
        provider: patch.zoom?.provider || patch.meetingProvider || b.meetingProvider || 'zoom',
      });
      await messageService
        .sendOfficial(body.tutorUserId, studentUserId, text, 'class_links')
        .catch((err) => console.error('[class-tools] message failed:', err.message));
    }
    if (Object.keys(patch).length) {
      await bookingRepo.updateById(b._id, patch);
      Object.assign(b, patch);
    }
  }

  const payments = [];
  for (const b of created) {
    if (b.paidBy === 'subscription') continue; // [Plans] credit-paid: no per-class invoice
    const payment = await createPayerInvoice(paymentRepo, {
      payerUserId: studentUserId,
      beneficiaryUserId: body.tutorUserId,
      bookingId: b._id,
      amount: b.amount,
      currency: b.currency,
      method: 'manual',
      status: 'pending',
      description: `Class: ${subject?.name || 'Lesson'} · ${dayjs(b.startAt).tz(b.timezone || 'UTC').format('D MMM YYYY, HH:mm')} (${b.timezone || 'UTC'})`,
    });
    payments.push(payment);
  }

  await notificationService.notifyMany([
    {
      userId: body.tutorUserId,
      title: 'New booking',
      body: 'You have a new lesson booking',
      type: 'booking',
    },
    {
      userId: studentUserId,
      title: awaitingPayment ? 'Class booked — payment due' : 'Booking confirmed',
      body: creditSub
        ? `Your lesson booking was created and paid with plan credits (${created.length} used).` // [Plans]
        : awaitingPayment
          ? 'Your slot is held. Pay the invoice to confirm the class.'
          : 'Your lesson booking is confirmed.',
      type: 'booking',
    },
  ]);
  await notifyParentsOfStudent(
    studentUserId,
    'Class booked',
    'Your child has a new upcoming class booking.',
    'booking'
  );

  return { bookings: created.map((b) => shapeBooking(b, actor)), payments };
}

async function listBookings(user, query) {
  const filter = {};
  if (user.role === 'student') filter.studentUserId = user.id;
  if (user.role === 'tutor') filter.tutorUserId = user.id;
  if (user.role === 'parent') {
    const linked = await parentRepo.listLinkedStudentIds(user.id);
    filter.studentUserId = { $in: linked };
  }
  // status accepts one value or a comma list; excludeStatus hides e.g. cancelled classes.
  if (query.status) {
    const list = String(query.status).split(',').map((s) => s.trim()).filter(Boolean);
    filter.status = list.length > 1 ? { $in: list } : list[0];
  }
  if (query.excludeStatus && !query.status) {
    filter.status = { $nin: String(query.excludeStatus).split(',').map((s) => s.trim()).filter(Boolean) };
  }
  if (query.meetingStatus) filter.meetingStatus = query.meetingStatus;
  if (query.studentUserId && ['admin', 'tutor'].includes(user.role)) {
    filter.studentUserId = query.studentUserId;
  }
  if (query.studentUserId && user.role === 'parent') {
    const linked = (filter.studentUserId.$in || []).map(String);
    if (!linked.includes(String(query.studentUserId))) throw new ApiError(403, 'Student not linked to this parent');
    filter.studentUserId = query.studentUserId;
  }
  if (query.tutorUserId && user.role === 'admin') filter.tutorUserId = query.tutorUserId;
  if (query.from || query.to) {
    filter.startAt = {};
    if (query.from) filter.startAt.$gte = new Date(query.from);
    if (query.to) filter.startAt.$lte = new Date(query.to);
  }

  // Admin "Missing proof": started classes without both codes and without an override.
  if (query.proof === 'missing' && ['admin', 'tutor'].includes(user.role)) {
    filter.$and = [...(filter.$and || []), classProofService.missingProofFilter()];
  }
  classProofService.sweepSoon();

  // Upcoming lists want soonest first; history wants newest first (`sort=-startAt`).
  const sort = query.sort === '-startAt' ? { startAt: -1 } : { startAt: 1 };
  const page = await bookingRepo.list(filter, {
    page: Math.max(1, Number(query.page) || 1),
    limit: Math.min(Math.max(1, Number(query.limit) || 50), 500),
    sort,
    includeStudentPhone: user.role === ROLES.ADMIN,
  });
  const shaped = shapeBookingPage(page, user);
  return attachPaymentStatus(shaped);
}

// Each booking card shows whether its invoice is paid, so the UI can offer Pay in place.
async function attachPaymentStatus(page) {
  if (!page?.items?.length) return page;
  const { Payment } = require('../payment/payment.model');
  const ids = page.items.map((b) => b._id);
  const payments = await Payment.find({ bookingId: { $in: ids } })
    .select('bookingId status amount currency method refundRequest.status')
    .sort({ createdAt: -1 })
    .lean();
  const byBooking = new Map();
  for (const p of payments) {
    const key = String(p.bookingId);
    if (!byBooking.has(key)) byBooking.set(key, p);
  }
  const items = page.items.map((b) => {
    const p = byBooking.get(String(b._id));
    return {
      ...b,
      payment: p
        ? {
            _id: p._id,
            status: p.status,
            amount: p.amount,
            currency: p.currency,
            method: p.method,
            // Lets a cancelled, paid class show "Refund requested" instead of offering a second request.
            refundStatus: p.refundRequest?.status || '',
          }
        : null,
    };
  });
  return { ...page, items };
}

async function cancelBooking(user, id) {
  const booking = await bookingRepo.findById(id);
  if (!booking) throw new ApiError(404, 'Booking not found');

  const isTutor = idOf(booking.tutorUserId) === user.id;
  const isOwner = isTutor || (await canManageStudentBooking(user, booking));
  if (!isOwner) throw new ApiError(403, 'Not allowed');
  if (booking.status === BOOKING_STATUS.COMPLETED) {
    throw new ApiError(400, 'Completed bookings cannot be cancelled');
  }

  const updated = await bookingRepo.updateById(id, {
    status: BOOKING_STATUS.CANCELLED,
    meetingStatus: MEETING_STATUS.CANCELLED,
  });
  if (booking.slotId) await tutorRepo.markSlotBooked(booking.slotId, false);
  if (booking.zoom?.meetingId) {
    await zoom.deleteMeeting(booking.zoom.meetingId).catch((err) =>
      console.error('[zoom] deleteMeeting failed:', err.message)
    );
  }

  await notificationService.notifyMany([
    {
      userId: booking.studentUserId._id,
      title: 'Booking cancelled',
      body: 'A lesson was cancelled',
      type: 'booking',
    },
    {
      userId: booking.tutorUserId._id,
      title: 'Booking cancelled',
      body: 'A lesson was cancelled',
      type: 'booking',
    },
  ]);
  await notifyParentsOfStudent(
    booking.studentUserId._id,
    'Class cancelled',
    'A lesson for your child was cancelled.',
    'booking'
  );

  return shapeBooking(updated, user);
}

async function rescheduleBooking(user, id, body) {
  const booking = await bookingRepo.findById(id);
  if (!booking) throw new ApiError(404, 'Booking not found');

  const isTutor = idOf(booking.tutorUserId) === user.id;
  if (!isTutor && !(await canManageStudentBooking(user, booking))) {
    throw new ApiError(403, 'Not allowed');
  }
  if (booking.status === BOOKING_STATUS.COMPLETED) {
    throw new ApiError(400, 'Completed bookings cannot be rescheduled');
  }
  if (booking.status === BOOKING_STATUS.CANCELLED) {
    throw new ApiError(400, 'Cancelled bookings cannot be rescheduled');
  }

  const startAt = new Date(body.startAt);
  const endAt = new Date(body.endAt);
  if (endAt <= startAt) throw new ApiError(400, 'endAt must be after startAt');
  assertLeadTime(startAt);
  const overlap = await bookingRepo.findOverlap(idOf(booking.tutorUserId), startAt, endAt, id);
  if (overlap) throw new ApiError(409, 'Tutor has a conflicting booking');

  const timezone = body.timezone || booking.timezone;
  // The class leaves its original slot, so free it and drop the stale doorstep check-in.
  if (booking.slotId) await tutorRepo.markSlotBooked(booking.slotId, false);
  const updated = await bookingRepo.updateById(id, {
    $set: {
      startAt,
      endAt,
      timezone,
      status: BOOKING_STATUS.RESCHEDULED,
      meetingStatus: MEETING_STATUS.SCHEDULED,
    },
    $unset: { slotId: 1, doorstep: 1 },
  });
  if (booking.zoom?.meetingId) {
    await zoom
      .updateMeeting(booking.zoom.meetingId, { startAt, endAt, timezone })
      .catch((err) => console.error('[zoom] updateMeeting failed:', err.message));
  }

  if (isTutor) {
    await notificationService.notify(
      idOf(booking.studentUserId),
      'Booking rescheduled',
      'Your tutor rescheduled a lesson',
      'booking'
    );
  } else {
    await notificationService.notify(
      idOf(booking.tutorUserId),
      'Booking rescheduled',
      'A student rescheduled a lesson',
      'booking'
    );
  }
  await notifyParentsOfStudent(
    idOf(booking.studentUserId),
    'Class rescheduled',
    'A lesson for your child was rescheduled.',
    'booking'
  );

  return shapeBooking(updated, user);
}

async function setAttendance(tutorUserId, id, attendance) {
  const booking = await loadTutorBooking(tutorUserId, id);
  if (booking.status === BOOKING_STATUS.CANCELLED) {
    throw new ApiError(400, 'Booking is cancelled');
  }
  if (attendance !== 'pending' && new Date(booking.startAt) > new Date()) {
    throw new ApiError(400, 'Attendance can be marked once the class has started');
  }
  const patch = { attendance };
  if (attendance === 'absent') patch.meetingStatus = MEETING_STATUS.NO_SHOW;
  else if (booking.meetingStatus === MEETING_STATUS.NO_SHOW) patch.meetingStatus = MEETING_STATUS.SCHEDULED;
  const updated = await bookingRepo.updateById(id, patch);
  if (attendance === 'absent') {
    await notifyParentsOfStudent(
      idOf(booking.studentUserId),
      'Attendance alert',
      'Your child was marked absent for a class.',
      'attendance',
      { bookingId: id }
    );
  }
  return updated;
}

async function setMeetingStatus(tutorUserId, id, meetingStatus) {
  const booking = await loadTutorBooking(tutorUserId, id);
  if (booking.status === BOOKING_STATUS.CANCELLED) {
    throw new ApiError(400, 'Booking is cancelled');
  }
  const opensAt = new Date(booking.startAt).getTime() - JOIN_EARLY_MINUTES * 60000;
  if (meetingStatus === MEETING_STATUS.NO_SHOW && new Date(booking.startAt) > new Date()) {
    throw new ApiError(400, 'A no-show can be recorded once the class has started');
  }
  if (meetingStatus === MEETING_STATUS.LIVE && Date.now() < opensAt) {
    throw new ApiError(400, `The class can go live ${JOIN_EARLY_MINUTES} minutes before start`);
  }
  const patch = { meetingStatus };
  if (meetingStatus === MEETING_STATUS.LIVE && !booking.startedAt) patch.startedAt = new Date();
  if (meetingStatus === MEETING_STATUS.NO_SHOW) patch.attendance = 'absent';
  return bookingRepo.updateById(id, patch);
}

function cleanReport(report = {}) {
  const topics = Array.isArray(report.topicsCovered)
    ? report.topicsCovered
    : String(report.topicsCovered || '')
        .split(',')
        .map((t) => t.trim());
  return {
    summary: report.summary || '',
    topicsCovered: topics.filter(Boolean),
    strengths: report.strengths || '',
    weaknesses: report.weaknesses || '',
    studentMood: report.studentMood || '',
    understandingRating: report.understandingRating || undefined,
    homeworkCompletion: report.homeworkCompletion || '',
    nextSteps: report.nextSteps || '',
    privateNotes: report.privateNotes || '',
    sharedWithParent: report.sharedWithParent !== false,
  };
}

async function upsertReport(booking, report) {
  const doc = await SessionReport.findOneAndUpdate(
    { bookingId: booking._id },
    {
      ...cleanReport(report),
      bookingId: booking._id,
      tutorUserId: idOf(booking.tutorUserId),
      studentUserId: idOf(booking.studentUserId),
      subjectId: idOf(booking.subjectId),
    },
    { upsert: true, returnDocument: 'after', runValidators: true }
  );
  await bookingRepo.updateById(booking._id, { sessionReportId: doc._id });
  return doc;
}

async function completeBooking(tutorUserId, id, body = {}, files = []) {
  const booking = await loadTutorBooking(tutorUserId, id);
  if (booking.status === BOOKING_STATUS.CANCELLED) {
    throw new ApiError(400, 'Cancelled bookings cannot be completed');
  }
  if (booking.status === BOOKING_STATUS.COMPLETED) {
    throw new ApiError(400, 'This class is already completed');
  }
  if (booking.deliveryMode === 'offline' && !booking.doorstep?.checkedInAt) {
    throw new ApiError(400, 'Check in at the doorstep with a photo before completing this class');
  }
  if (new Date(booking.startAt) > new Date()) {
    throw new ApiError(400, 'You can complete a session only after it has started');
  }
  // Decision #1: both class codes verified, or an admin override. Join / "mark live" are not proof.
  if (!classProofService.isProofComplete(booking.classProof)) {
    throw new ApiError(
      400,
      booking.classProof?.startVerifiedAt
        ? 'Enter the end code from the student before completing this class'
        : 'Enter the start and end codes from the student before completing this class (or ask admin for an override)'
    );
  }

  if (body.assignment?.gradingScheme === 'marks' && !(Number(body.assignment.maxScore) > 0)) {
    throw new ApiError(400, 'Set total marks for a marks-based assignment');
  }

  // Homework first: if it fails, the class stays open and the tutor can retry the whole step.
  let assignment = null;
  if (body.assignment) {
    assignment = await homeworkService.create(
      tutorUserId,
      {
        ...body.assignment,
        studentUserId: idOf(booking.studentUserId),
        subjectId: idOf(booking.subjectId),
        level: body.assignment.level || booking.level,
        bookingId: booking._id.toString(),
      },
      files
    );
  }

  const patch = {
    status: BOOKING_STATUS.COMPLETED,
    meetingStatus: MEETING_STATUS.ENDED,
    completedAt: new Date(),
  };
  if (booking.attendance === 'pending') patch.attendance = 'present';
  const updated = await bookingRepo.updateById(id, patch);
  await require('./scheduleChange.service').closeOpenChanges(id);
  await require('../subscription/subscription.service').onClassCompleted(booking); // [Plans] tutor 75% payout

  let report = null;
  if (body.report && Object.values(body.report).some((v) => (Array.isArray(v) ? v.length : v))) {
    report = await upsertReport(booking, body.report);
  }

  await notificationService.notify(
    idOf(booking.studentUserId),
    'Session completed',
    report?.summary ? `Summary: ${report.summary.slice(0, 120)}` : 'Your tutor marked the session as completed.',
    'booking',
    { bookingId: id }
  );
  if (report?.sharedWithParent) {
    await notifyParentsOfStudent(
      idOf(booking.studentUserId),
      'Session summary',
      report.summary ? report.summary.slice(0, 160) : 'A class summary is available.',
      'booking',
      { bookingId: id }
    );
  }

  return { booking: updated, report, assignment };
}

async function saveReport(tutorUserId, id, report) {
  const booking = await loadTutorBooking(tutorUserId, id);
  return upsertReport(booking, report);
}

async function joinBooking(user, id) {
  const booking = await bookingRepo.findById(id);
  if (!booking) throw new ApiError(404, 'Booking not found');
  const studentId = idOf(booking.studentUserId);
  const tutorId = idOf(booking.tutorUserId);
  let allowed = user.id === studentId || user.id === tutorId || user.role === 'admin';
  if (!allowed && user.role === ROLES.PARENT) {
    const link = await parentRepo.findLink(user.id, studentId);
    allowed = Boolean(link);
  }
  if (!allowed) throw new ApiError(403, 'Not allowed');
  if (booking.status === BOOKING_STATUS.CANCELLED) throw new ApiError(400, 'This class was cancelled');

  if (booking.deliveryMode === 'offline') {
    const docsMissing = classDocService.isPlaceholderDoc(booking.classTools?.docsUrl);
    const boardMissing = !booking.classTools?.whiteboardUrl;
    if (docsMissing || boardMissing) {
      const tutorProfile = await userRepo.getTutorProfile(tutorId);
      const workspace = await provisionWorkspace(booking, tutorProfile, booking.subjectId?.name);
      await bookingRepo.updateById(id, workspace);
      Object.assign(booking, workspace);
    }
    const slot = booking.slotId ? await tutorRepo.findSlotById(booking.slotId) : null;
    const profile = slot?.location ? null : await userRepo.getTutorProfile(tutorId);
    return {
      deliveryMode: 'offline',
      location: booking.studentAddress || slot?.location || profile?.location || {},
      doorstep: booking.doorstep || {},
      meetingUrl: '',
      classTools: {
        docsUrl: booking.classTools?.docsUrl || '',
        whiteboardUrl: booking.classTools?.whiteboardUrl || '',
      },
      classHistory: booking.classHistory || [],
    };
  }

  const now = Date.now();
  const opensAt = new Date(booking.startAt).getTime() - JOIN_EARLY_MINUTES * 60000;
  const isTutor = user.id === tutorId;
  if (isTutor && now >= opensAt && booking.meetingStatus === MEETING_STATUS.SCHEDULED) {
    await bookingRepo.updateById(id, { meetingStatus: MEETING_STATUS.LIVE, startedAt: new Date() });
  }

  const docsMissing = classDocService.isPlaceholderDoc(booking.classTools?.docsUrl);
  const boardMissing = !booking.classTools?.whiteboardUrl;
  const meetingMissing = booking.deliveryMode === 'online' && !booking.meetingUrl && !booking.zoom?.joinUrl;
  if (docsMissing || boardMissing || meetingMissing) {
    const profile = await userRepo.getTutorProfile(tutorId);
    const workspace = await provisionWorkspace(booking, profile, booking.subjectId?.name);
    await bookingRepo.updateById(id, workspace);
    Object.assign(booking, workspace);
  }

  const tools = {
    docsUrl: booking.classTools?.docsUrl || '',
    whiteboardUrl: booking.classTools?.whiteboardUrl || '',
  };

  const liveProvider = booking.zoom?.provider || booking.meetingProvider || 'zoom';
  const joinUrl = booking.meetingUrl || booking.zoom?.joinUrl || '';
  const tutorSetLink = Boolean(booking.meetingUrl && booking.meetingUrl !== booking.zoom?.joinUrl);
  return {
    deliveryMode: 'online',
    meetingUrl: isTutor && !tutorSetLink ? booking.zoom?.startUrl || joinUrl : joinUrl,
    joinUrl,
    password: booking.meetingPasscode || booking.zoom?.password || '',
    meetingPasscode: booking.meetingPasscode || '',
    provider: liveProvider,
    opensAt: new Date(opensAt),
    location: null,
    classTools: tools,
    classHistory: booking.classHistory || [],
    meetingProvider: liveProvider,
  };
}

// Decision #7: the assigned tutor sets the meeting / doc / whiteboard links per booking.
async function updateClassLinks(user, id, body = {}) {
  const booking = await loadTutorBooking(user.id, id);
  if (booking.status === BOOKING_STATUS.CANCELLED) throw new ApiError(400, 'Booking is cancelled');
  const set = {};
  const history = [...(booking.classHistory || [])];
  const at = new Date();
  const changed = [];
  const track = (kind, label, url, prev) => {
    if (url && url !== prev) history.push({ kind, label, url, at });
    if (url !== prev) changed.push(label);
  };
  if (body.meetingUrl !== undefined) {
    set.meetingUrl = body.meetingUrl;
    track('meeting', 'Meeting link', body.meetingUrl, booking.meetingUrl || '');
  }
  if (body.meetingPasscode !== undefined) {
    set.meetingPasscode = body.meetingPasscode;
    if (body.meetingPasscode !== (booking.meetingPasscode || '')) changed.push('Passcode');
  }
  if (body.docsUrl !== undefined) {
    set['classTools.docsUrl'] = body.docsUrl;
    track('docs', 'Class doc', body.docsUrl, booking.classTools?.docsUrl || '');
  }
  if (body.whiteboardUrl !== undefined) {
    set['classTools.whiteboardUrl'] = body.whiteboardUrl;
    track('whiteboard', 'Whiteboard', body.whiteboardUrl, booking.classTools?.whiteboardUrl || '');
  }
  set.classHistory = history;
  await bookingRepo.updateById(id, { $set: set });
  if (changed.length) {
    await notificationService
      .notify(
        idOf(booking.studentUserId),
        'Class links updated',
        `Your tutor updated: ${changed.join(', ')}.`,
        'booking',
        { bookingId: String(id) }
      )
      .catch(() => null);
  }
  const fresh = await bookingRepo.findById(id);
  return shapeBooking(fresh, user);
}

async function doorstepCheckIn(user, id, body = {}) {
  const booking = await loadTutorBooking(user.id, id);
  if (booking.deliveryMode !== 'offline') throw new ApiError(400, 'Doorstep check-in is for offline classes');
  if (!body.photoUrl) throw new ApiError(400, 'Upload a live photo at the doorstep');
  const doorstep = {
    photoUrl: body.photoUrl,
    placePhotoUrl: body.placePhotoUrl || '',
    checkedInAt: new Date(),
    lat: body.lat,
    lng: body.lng,
  };
  const updated = await bookingRepo.updateById(id, { doorstep });
  await notificationService.notify(
    idOf(booking.studentUserId),
    'Tutor at your address',
    'Your tutor checked in at the class address. Confirm if this is correct.',
    'booking',
    { bookingId: id }
  );
  return updated;
}

async function confirmDoorstep(user, id) {
  const booking = await loadViewableBooking(user, id);
  if (!(await canManageStudentBooking(user, booking))) throw new ApiError(403, 'Not allowed');
  if (!booking.doorstep?.checkedInAt) throw new ApiError(400, 'Tutor has not checked in yet');
  return bookingRepo.updateById(id, { 'doorstep.confirmedAt': new Date() });
}

async function addClassFile(user, id, file) {
  if (!file) throw new ApiError(400, 'Attach a file');
  const booking = await loadTutorBooking(user.id, id);
  const history = [...(booking.classHistory || []), {
    kind: 'download',
    label: file.originalname || 'Class file',
    url: require('../../utils/mediaUrl').storedFileUrl(file),
    at: new Date(),
  }];
  return bookingRepo.updateById(id, { classHistory: history });
}

async function sendFeedback(user, bookingId, body = {}) {
  const booking = await loadViewableBooking(user, bookingId);
  if (!(await canManageStudentBooking(user, booking))) throw new ApiError(403, 'Only the student or parent can send feedback');
  if (booking.status !== BOOKING_STATUS.COMPLETED && new Date(booking.endAt) > new Date()) {
    throw new ApiError(400, 'Feedback is available after the class');
  }
  const rating = Number(body.rating);
  const comment = String(body.comment || '').trim();
  if (!rating || rating < 1 || rating > 5) throw new ApiError(400, 'Give a rating from 1 to 5');
  const text = `Class feedback ${rating}/5${comment ? `: ${comment}` : ''}`;
  await messageService.sendOfficial(user.id, idOf(booking.tutorUserId), text, 'feedback');
  try {
    const tutorService = require('../tutor/tutor.service');
    await tutorService.addReview(idOf(booking.studentUserId), idOf(booking.tutorUserId), {
      rating,
      comment,
    });
  } catch {
    /* review may already exist or require a paid session */
  }
  return { ok: true, rating };
}

async function reportsForBookings(bookingIds) {
  const reports = await SessionReport.find({ bookingId: { $in: bookingIds } });
  return new Map(reports.map((r) => [r.bookingId.toString(), r]));
}

async function bookingSummary(user, id) {
  const booking = await loadViewableBooking(user, id);
  const [report, assignments, payments, lessonPlans] = await Promise.all([
    SessionReport.findOne({ bookingId: booking._id }),
    homeworkRepo.listByBookingIds([booking._id]),
    paymentRepo.listPayments({ bookingId: booking._id }),
    LessonPlan.find({ bookingId: booking._id }).select('title status'),
  ]);
  const shaped = shapeBooking(booking, user);
  if (user.role !== ROLES.TUTOR && user.role !== ROLES.ADMIN) {
    shaped.tutorUserId = stripContact(shaped.tutorUserId);
  }
  return {
    booking: shaped,
    report: shapeReport(report, user),
    assignments,
    payment: payments.items?.[0] || null,
    lessonPlans,
  };
}

async function bookingChain(user, id) {
  const booking = await loadViewableBooking(user, id);
  const filter = booking.seriesId
    ? { seriesId: booking.seriesId }
    : {
        tutorUserId: idOf(booking.tutorUserId),
        studentUserId: idOf(booking.studentUserId),
        subjectId: idOf(booking.subjectId),
      };
  const page = await bookingRepo.list(filter, { page: 1, limit: 100 });
  const ids = page.items.map((b) => b._id);
  const [reports, assignments] = await Promise.all([
    reportsForBookings(ids),
    homeworkRepo.listByBookingIds(ids),
  ]);
  const items = page.items.map((b, index) => {
    const key = b._id.toString();
    return {
      index: index + 1,
      booking: shapeBooking(b, user),
      report: shapeReport(reports.get(key), user) || null,
      assignments: assignments.filter((a) => a.bookingId?.toString() === key),
      isCurrent: key === booking._id.toString(),
    };
  });
  return {
    seriesId: booking.seriesId || null,
    total: items.length,
    completed: items.filter((i) => i.booking.status === BOOKING_STATUS.COMPLETED).length,
    items,
  };
}

async function studentInsights(tutorUserId, studentUserId) {
  const reports = await SessionReport.find({ tutorUserId, studentUserId })
    .populate('subjectId', 'name')
    .sort({ createdAt: -1 })
    .limit(10);
  const rated = reports.filter((r) => r.understandingRating);
  const avg = rated.length
    ? Math.round((rated.reduce((s, r) => s + r.understandingRating, 0) / rated.length) * 10) / 10
    : null;
  const recentAvg = rated.slice(0, 3).length
    ? rated.slice(0, 3).reduce((s, r) => s + r.understandingRating, 0) / rated.slice(0, 3).length
    : null;
  const olderAvg = rated.slice(3).length
    ? rated.slice(3).reduce((s, r) => s + r.understandingRating, 0) / rated.slice(3).length
    : null;
  let trend = 'steady';
  if (recentAvg != null && olderAvg != null) {
    if (recentAvg - olderAvg >= 0.5) trend = 'improving';
    else if (olderAvg - recentAvg >= 0.5) trend = 'declining';
  }
  const topicCounts = {};
  reports.forEach((r) => (r.topicsCovered || []).forEach((t) => (topicCounts[t] = (topicCounts[t] || 0) + 1)));
  const assignments = await Assignment.find({ tutorUserId, studentUserId }).select('_id status');
  const submissions = await Submission.find({
    assignmentId: { $in: assignments.map((a) => a._id) },
    gradedAt: { $exists: true },
  })
    .sort({ gradedAt: -1 })
    .limit(5);
  const pendingHomework = assignments.filter((a) => a.status === 'assigned').length;

  return {
    lastReport: reports[0] || null,
    recentReports: reports,
    averageUnderstanding: avg,
    trend,
    topTopics: Object.entries(topicCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([topic, count]) => ({ topic, count })),
    recentGrades: submissions.map((s) => ({
      assignmentId: s.assignmentId,
      grade: s.grade,
      gradedAt: s.gradedAt,
    })),
    pendingHomework,
  };
}

async function pullCloudRecordings() {
  const Booking = require('./booking.model');
  const since = new Date(Date.now() - 2 * 86400000);
  const rows = await Booking.find({
    deliveryMode: 'online',
    'zoom.provider': 'zoom',
    'zoom.meetingId': { $ne: '' },
    $or: [{ completedAt: { $gte: since } }, { endAt: { $gte: since, $lte: new Date() } }],
    classHistory: { $not: { $elemMatch: { kind: 'recording' } } },
  })
    .select('zoom classHistory')
    .limit(25);
  let attached = 0;
  for (const b of rows) {
    const files = await zoom.listRecordings(b.zoom?.meetingId);
    if (!files.length) continue;
    await Booking.updateOne({ _id: b._id }, { $push: { classHistory: { $each: files } } });
    attached += files.length;
  }
  return { checked: rows.length, attached };
}

module.exports = {
  pullCloudRecordings,
  createBooking,
  listBookings,
  cancelBooking,
  rescheduleBooking,
  setAttendance,
  setMeetingStatus,
  completeBooking,
  saveReport,
  joinBooking,
  sendFeedback,
  bookingSummary,
  bookingChain,
  studentInsights,
  doorstepCheckIn,
  confirmDoorstep,
  addClassFile,
  updateClassLinks,
};
