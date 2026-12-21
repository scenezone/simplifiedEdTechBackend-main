const Joi = require('joi');

const autoRenewSchema = Joi.object({
  autoRenew: Joi.boolean().required(),
});

module.exports = { autoRenewSchema };
