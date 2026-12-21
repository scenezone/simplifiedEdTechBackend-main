const mongoose = require('mongoose');

// Secret address for a personal ICS feed (decision #6). One per user; rotating replaces it.
const calendarTokenSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    token: { type: String, required: true, unique: true },
    lastFetchedAt: { type: Date },
  },
  { timestamps: true }
);

module.exports = mongoose.model('CalendarToken', calendarTokenSchema);
