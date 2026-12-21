const Joi = require('joi');

const KINDS = ['tutor', 'course', 'project', 'resource', 'subject', 'homework'];

const addFavoriteSchema = Joi.object({
  kind: Joi.string().valid(...KINDS).required(),
  targetId: Joi.string().hex().length(24).required(),
  // Parents save favourites against a linked child.
  studentUserId: Joi.string().hex().length(24).allow(''),
});

module.exports = { KINDS, addFavoriteSchema };
