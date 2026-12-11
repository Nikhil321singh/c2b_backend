import mongoose from 'mongoose'

const { Schema } = mongoose

export const HISTORY_TYPES = Object.freeze({
  SET: 'SET', // Super Admin set or changed the limit
  TOP_UP: 'TOP_UP', // a limit request was approved
  RESERVE: 'RESERVE', // Sell Now put the payout amount aside
  RELEASE: 'RELEASE', // the payout did not go ahead; amount back to the limit
  USE: 'USE', // HSBC confirmed the payment
})

// Every movement of a store's payout limit, so the balance can always be
// explained. Entries are only ever added.
const payoutLimitHistorySchema = new Schema(
  {
    storeId: { type: Schema.Types.ObjectId, ref: 'store', required: true },
    companyId: { type: Schema.Types.ObjectId, ref: 'company' },
    limitId: { type: Schema.Types.ObjectId, ref: 'storepayoutlimits', required: true },
    type: { type: String, enum: Object.values(HISTORY_TYPES), required: true },
    amount: { type: Number, default: 0 },
    payoutId: { type: Schema.Types.ObjectId, ref: 'buybackPayout' },
    leadId: { type: Schema.Types.ObjectId, ref: 'leads' },
    requestId: { type: Schema.Types.ObjectId, ref: 'payoutlimitrequests' },
    actorId: { type: Schema.Types.ObjectId, ref: 'users' },
    note: { type: String, default: '' },
    // Balance right after this entry.
    after: {
      limitAmount: Number,
      usedAmount: Number,
      reservedAmount: Number,
      validUntil: Date,
      enabled: Boolean,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

payoutLimitHistorySchema.index({ storeId: 1, createdAt: -1 })
payoutLimitHistorySchema.index({ payoutId: 1 })

const READ_ONLY = 'Payout limit history cannot be changed or deleted'
payoutLimitHistorySchema.pre(
  ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete'],
  function refuseChange(next) {
    next(new Error(READ_ONLY))
  },
)

const PayoutLimitHistory = mongoose.model('payoutlimithistory', payoutLimitHistorySchema)

export default PayoutLimitHistory
