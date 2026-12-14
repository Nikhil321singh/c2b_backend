// Hourly housekeeping for the store HSBC payout limit.
import BuybackPayout, { PAYOUT_STATUS } from '../../models/buybackPayoutModel.js'
import { expireAwaitingPayoutIfNeeded } from '../buybackPayout/customer.js'
import { safeLog } from '../../utils/piiMasking.js'
import { alertExpiryForAll } from './alerts.js'

const BATCH = 200

// A customer link that expired unopened would keep its amount put aside for
// ever (links are otherwise marked expired only when someone opens them).
// Only older payouts that still hold a reservation (RESERVED) are touched;
// new payouts take nothing from the limit until the payment succeeds.
export const releaseExpiredLinkReservations = async (now = new Date()) => {
  const payouts = await BuybackPayout.find({
    status: PAYOUT_STATUS.AWAITING_VPA,
    customerLinkExpiresAt: { $lte: now },
    'limitReservation.state': 'RESERVED',
  })
    .sort({ customerLinkExpiresAt: 1 })
    .limit(BATCH)
  for (const payout of payouts) {
    try {
      await expireAwaitingPayoutIfNeeded(payout)
    } catch (error) {
      safeLog.error('Payout limit: expiring an old link failed', {
        payoutId: String(payout._id),
        message: error?.message,
      })
    }
  }
  return payouts.length
}

export const runPayoutLimitJob = async () => {
  const released = await releaseExpiredLinkReservations()
  const alerts = await alertExpiryForAll()
  return { released, alerts }
}
