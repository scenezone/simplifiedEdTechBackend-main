const cmsRepo = require('./cms.repo');
const notificationService = require('../notification/notification.service');
const User = require('../user/user.model');
const ApiError = require('../../common/ApiError');
const { ROLES, USER_STATUS } = require('../../common/constants');

async function createAnnouncement(userId, body) {
  return cmsRepo.createAnnouncement({ ...body, createdBy: userId });
}

async function updateAnnouncement(id, body) {
  const item = await cmsRepo.updateAnnouncement(id, body);
  if (!item) throw new ApiError(404, 'Announcement not found');
  return item;
}

async function listAnnouncements(query, role) {
  const filter = {};
  if (query.activeOnly !== 'false' || role !== 'admin') filter.isActive = true;
  if (role && role !== 'admin') {
    filter.audience = { $in: ['all', role] };
  }
  return cmsRepo.listAnnouncements(filter);
}

async function setConfig(body) {
  return cmsRepo.setConfig(body.key, body.value, body.description || '');
}

async function listConfigs() {
  return cmsRepo.listConfigs();
}

async function deleteConfig(key) {
  const item = await cmsRepo.deleteConfig(key);
  if (!item) throw new ApiError(404, 'Config not found');
  return item;
}

async function createCampaign(userId, body) {
  return cmsRepo.createCampaign({ ...body, createdBy: userId });
}

async function updateCampaign(id, body) {
  const item = await cmsRepo.updateCampaign(id, body);
  if (!item) throw new ApiError(404, 'Campaign metric not found');
  return item;
}

async function listCampaigns() {
  return cmsRepo.listCampaigns();
}

async function createTicket(userId, body = {}) {
  const subject = String(body.subject || '').trim();
  const description = String(body.description || '').trim();
  if (!subject || !description) {
    throw new ApiError(400, 'Subject and description are required');
  }
  const data = { userId, subject, description };
  if (body.category) data.category = String(body.category).trim();
  return cmsRepo.createTicket(data);
}

const CONTACT_TOPICS = {
  general: 'General question',
  booking: 'Booking a class',
  payment: 'Fees and payments',
  tutor_application: 'Becoming a tutor',
  complaint: 'Complaint',
};
const CONTACT_MAX_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
const contactLog = new Map(); // visitor address -> times; one API process, so memory is enough

function assertCanContact(ip, now = Date.now()) {
  for (const [key, times] of contactLog) {
    const recent = times.filter((t) => now - t < HOUR_MS);
    if (recent.length) contactLog.set(key, recent);
    else contactLog.delete(key);
  }
  const mine = contactLog.get(ip) || [];
  if (mine.length >= CONTACT_MAX_PER_HOUR) {
    throw new ApiError(429, 'Too many messages sent. Please try again in an hour, or call us.');
  }
  contactLog.set(ip, [...mine, now]);
}

/** Message from the public contact form: becomes a support ticket and alerts every admin. */
async function createContactMessage({ name, phone = '', email = '', topic, message, website }, ip) {
  if (website) return; // a bot filled in the hidden field: pretend it worked
  assertCanContact(ip);
  const ticket = await cmsRepo.createTicket({
    contact: { name, phone, email },
    subject: CONTACT_TOPICS[topic],
    description: message,
    category: topic,
  });
  const admins = await User.find({ role: ROLES.ADMIN, status: USER_STATUS.ACTIVE }).distinct('_id');
  await notificationService.notifyMany(
    admins.map((userId) => ({
      userId,
      title: 'New message from the website',
      body: `${name}: ${CONTACT_TOPICS[topic]}`,
      type: 'support',
      meta: { ticketId: ticket._id },
    }))
  );
}

async function updateTicket(id, body = {}) {
  const existing = await cmsRepo.findTicketById(id);
  if (!existing) throw new ApiError(404, 'Ticket not found');
  const patch = {};
  if (body.status !== undefined) patch.status = body.status;
  if (body.adminNote !== undefined) patch.adminNote = String(body.adminNote);
  const item = await cmsRepo.updateTicket(id, patch);
  if (!item) throw new ApiError(404, 'Ticket not found');
  if (existing.userId && patch.status && patch.status !== existing.status) {
    await notificationService.notify(
      existing.userId,
      'Support ticket updated',
      `Your ticket is now ${item.status}`,
      'support',
      { ticketId: item._id }
    );
  }
  return item;
}

async function listTickets(query) {
  const filter = {};
  if (query.status) filter.status = query.status;
  return cmsRepo.listTickets(filter);
}

async function listMyTickets(userId, query = {}) {
  const filter = { userId };
  if (query.status) filter.status = query.status;
  return cmsRepo.listTickets(filter);
}

module.exports = {
  createAnnouncement,
  updateAnnouncement,
  listAnnouncements,
  setConfig,
  listConfigs,
  deleteConfig,
  createCampaign,
  updateCampaign,
  listCampaigns,
  createTicket,
  createContactMessage,
  updateTicket,
  listTickets,
  listMyTickets,
};
