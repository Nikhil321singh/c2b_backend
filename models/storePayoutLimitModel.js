import mongoose from 'mongoose'
import { lastChangeSchema } from './auditLogModel.js'

const { Schema } = mongoose

// HSBC payout limit of one store: a total budget for customer payouts. It is
// separate from payoutSettings.payoutCeiling (the cap on ONE payout) and from
// payout approval; turning it off (the default) leaves payouts exactly as
// before.
//
//   available = limitAmount - usedAmount - reservedAmount
//
// usedAmount: payouts HSBC confirmed as paid. A payout's amount is added
//   here only when its payment succeeds, never at Sell Now.
// reservedAmount: only payouts started before that rule, put aside at Sell
//   Now and not finished yet; it drops to 0 as they finish.
// validUntil: last moment the limit can be used; null = never expires. When it
// passes the balance is kept, and works again once a new date is set.
const storePayoutLimitSchema = new Schema(
  {
    storeId: { type: Schema.Types.ObjectId, ref: 'store', required: true, unique: true },
    companyId: { type: Schema.Types.ObjectId, ref: 'company', required: true, index: true },
    enabled: { type: Boolean, default: false },
    limitAmount: { type: Number, default: 0, min: 0 },
    usedAmount: { type: Number, default: 0 },
    reservedAmount: { type: Number, default: 0 },
    validUntil: { type: Date, default: null },
    alerts: {
      at80: { type: Boolean, default: true },
      at90: { type: Boolean, default: true },
      // Days before validUntil to warn; 0 = no warning.
      nearExpiryDays: { type: Number, default: 2, min: 0, max: 60 },
    },
    // Which alerts were already sent, so each goes out once.
    alertState: {
      level: { type: Number, default: 0 }, // 0, 80, 90 or 100 (used up)
      nearExpiryFor: { type: Date, default: null },
      expiredFor: { type: Date, default: null },
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'users' },
    lastChange: { type: lastChangeSchema },
  },
  { timestamps: true },
)

storePayoutLimitSchema.index({ enabled: 1, validUntil: 1 })

const storePayoutLimitModel = mongoose.model('storepayoutlimits', storePayoutLimitSchema)

export default storePayoutLimitModel
