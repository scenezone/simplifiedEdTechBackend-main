const mongoose = require('mongoose');

const classDocSchema = new mongoose.Schema(
  {
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', index: true },
    token: { type: String, required: true, unique: true, index: true },
    title: { type: String, default: 'Class notes' },
    body: { type: String, default: '' },
    googleDocUrl: { type: String, default: '' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('ClassDoc', classDocSchema);
