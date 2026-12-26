/** FR-29 — one Stripe PaymentIntent for featuring a property. The server is the only one that marks it paid. */
const mongoose = require('mongoose');
const { PAYMENT_STATUS } = require('../config/constants');
const { toJSONPlugin } = require('./plugins');

const paymentSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    property: { type: mongoose.Schema.Types.ObjectId, ref: 'Property', required: true, index: true },
    purpose: { type: String, enum: ['featured_listing'], default: 'featured_listing' },
    planId: { type: String, required: true },
    days: { type: Number, required: true, min: 1 },
    amount: { type: Number, required: true, min: 0 },
    amountCents: { type: Number, required: true, min: 1 },
    currency: { type: String, required: true, lowercase: true },
    stripePaymentIntentId: { type: String, index: { unique: true, sparse: true } },
    status: { type: String, enum: Object.values(PAYMENT_STATUS), default: PAYMENT_STATUS.PENDING, index: true },
    failureReason: String,
    paidAt: Date,
    featuredUntil: Date,
  },
  { timestamps: true }
);
paymentSchema.plugin(toJSONPlugin);

module.exports = mongoose.model('Payment', paymentSchema);
