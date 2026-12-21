import mongoose from 'mongoose'

const { Schema } = mongoose

export const CEILING_REQUEST_STATUS = Object.freeze({
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
})

const messageSchema = new Schema(
  {
    by: { type: Schema.Types.ObjectId, ref: 'users' },
    byName: String,
    byRole: String,
    kind: {
      type: String,
      enum: ['REQUEST', 'APPROVE', 'REJECT', 'CANCEL'],
    },
    text: { type: String, default: '' },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
)

// A seller's request to raise a store's payout ceiling (payoutSettings.
// payoutCeiling, the cap on ONE payout) after Sell Now was blocked by it.
// It is separate from the store payout limit and its requests. An admin
// approves it by saving a high enough ceiling on the store, or rejects it.
const payoutCeilingRequestSchema = new Schema(
  {
    storeId: { type: Schema.Types.ObjectId, ref: 'store', required: true },
    companyId: { type: Schema.Types.ObjectId, ref: 'company', required: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'leads' },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'users', required: true },
    // The payout the blocked sale needs.
    amount: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true },
    status: {
      type: String,
      enum: Object.values(CEILING_REQUEST_STATUS),
      default: CEILING_REQUEST_STATUS.PENDING,
    },
    // The store ceiling saved when the request was approved (0 = no ceiling).
    approvedCeiling: { type: Number, default: 0 },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'users' },
    decidedAt: Date,
    messages: { type: [messageSchema], default: [] },
  },
  { timestamps: true },
)

payoutCeilingRequestSchema.index({ storeId: 1, status: 1, createdAt: -1 })
// At most one open request per store, even if two sellers ask at once.
payoutCeilingRequestSchema.index(
  { storeId: 1 },
  { unique: true, partialFilterExpression: { status: CEILING_REQUEST_STATUS.PENDING } },
)
payoutCeilingRequestSchema.index({ requestedBy: 1, createdAt: -1 })

const PayoutCeilingRequest = mongoose.model(
  'payoutceilingrequests',
  payoutCeilingRequestSchema,
)

export default PayoutCeilingRequest
