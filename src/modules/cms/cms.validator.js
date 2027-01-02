const Joi = require('joi');

const TICKET_STATUSES = ['open', 'in_progress', 'resolved', 'closed'];

const updateTicketSchema = Joi.object({
  status: Joi.string().valid(...TICKET_STATUSES),
  adminNote: Joi.string().allow('').max(5000),
});

const contactSchema = Joi.object({
  name: Joi.string().trim().min(2).max(80).required(),
  phone: Joi.string()
    .allow('')
    .max(20)
    .pattern(/^\+?[\d\s()-]{8,20}$/)
    .message('Enter a valid phone number'),
  email: Joi.string().allow('').max(120).email({ tlds: false }),
  topic: Joi.string().valid('general', 'booking', 'payment', 'tutor_application', 'complaint').default('general'),
  message: Joi.string().trim().min(10).max(3000).required(),
  website: Joi.string().allow('').max(200), // hidden field that only bots fill in
}).custom((v, helpers) =>
  v.phone || v.email ? v : helpers.message('Give a phone number or an email so we can reply')
);

module.exports = { TICKET_STATUSES, updateTicketSchema, contactSchema };
