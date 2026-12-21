const Joi = require('joi');
const { PAYMENT_STATUS } = require('../../common/constants');

const paySchema = Joi.object({
  method: Joi.string().valid('manual', 'wallet').default('manual'),
});

const payStatusSchema = Joi.object({
  status: Joi.string()
    .valid(
      PAYMENT_STATUS.PAID,
      PAYMENT_STATUS.FAILED,
      PAYMENT_STATUS.REFUNDED,
      PAYMENT_STATUS.PENDING
    )
    .required(),
  adminNote: Joi.string().allow(''),
});

const planSchema = Joi.object({
  name: Joi.string().required(),
  description: Joi.string().allow(''),
  price: Joi.number().min(0).required(),
  currency: Joi.string().default('USD'),
  billingCycle: Joi.string().valid('one_time', 'monthly', 'quarterly', 'half_yearly', 'yearly'),
  features: Joi.array().items(Joi.string()),
  audience: Joi.string(),
  planKind: Joi.string().valid('single', 'regular', 'subscription', 'premium'),
  classCount: Joi.number().integer().min(1).max(500),
  rankBoost: Joi.number().min(0).max(100),
  isActive: Joi.boolean(),
});

const subscribeSchema = Joi.object({
  planId: Joi.string().hex().length(24).required(),
  // Parent buying a plan for a linked child.
  studentUserId: Joi.string().hex().length(24),
});

module.exports = { paySchema, payStatusSchema, planSchema, subscribeSchema };
