import mongoose from 'mongoose'

const { Schema } = mongoose

export const LIMIT_REQUEST_STATUS = Object.freeze({
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
})

export const OPEN_REQUEST_STATUSES = [LIMIT_REQUEST_STATUS.PENDING]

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

// A store's request for more HSBC payout limit (maker-checker): raised by a
// user of the store, decided by someone else.
const payoutLimitRequestSchema = new Schema(
  {
    storeId: { type: Schema.Types.ObjectId, ref: 'store', required: true },
    companyId: { type: Schema.Types.ObjectId, ref: 'company', required: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'users', required: true },
    amount: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true },
    status: {
      type: String,
      enum: Object.values(LIMIT_REQUEST_STATUS),
      default: LIMIT_REQUEST_STATUS.PENDING,
    },
    approvedAmount: { type: Number, default: 0 },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'users' },
    decidedAt: Date,
    messages: { type: [messageSchema], default: [] },
  },
  { timestamps: true },
)

payoutLimitRequestSchema.index({ storeId: 1, status: 1, createdAt: -1 })
payoutLimitRequestSchema.index({ companyId: 1, status: 1, createdAt: -1 })

const PayoutLimitRequest = mongoose.model('payoutlimitrequests', payoutLimitRequestSchema)

export default PayoutLimitRequest
