const mongoose = require('mongoose');

// Display-only exchange rates: 1 unit of `base` = quotes[CODE] units of CODE.
const fxRateSchema = new mongoose.Schema(
  {
    base: { type: String, default: 'USD', uppercase: true, trim: true, unique: true },
    quotes: { type: Map, of: Number, default: {} },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('FxRate', fxRateSchema);
