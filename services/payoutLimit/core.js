// The store HSBC payout limit inside the payout flow. The amount is taken
// from the limit only when the payment succeeds, never earlier:
//   Sell Now            -> checkLimitForSale (blocks the sale if not enough;
//                          nothing is taken)
//   link sent again     -> checkLimitForRetry (same check; nothing is taken)
//   Make Payment        -> assertLimitStillValid (not expired, still enough)
//   payment succeeded   -> settleForStatus: USE (the amount is taken now)
//   failed / expired /
//   rejected / unknown  -> nothing to give back: nothing was taken
// Payouts created before this rule may still hold a reservation
// (state RESERVED); those finish the old way (USE on success, RELEASE on
// failure), so the figures stay right.
// A store without a limit turned on is never touched: every function returns
// straight away, so the payout flow is exactly as before.
import BuybackPayout, { PAYOUT_STATUS } from '../../models/buybackPayoutModel.js'
import StorePayoutLimit from '../../models/storePayoutLimitModel.js'
import PayoutLimitHistory, { HISTORY_TYPES } from '../../models/payoutLimitHistoryModel.js'
import { PayoutBusinessError } from '../buybackPayout/validation.js'
import { safeLog } from '../../utils/piiMasking.js'
import { balanceOf, formatDate, formatInr, roundMoney } from './common.js'
import { alertBlockedSale, alertUsageIfNeeded } from './alerts.js'

const MONEY_TOLERANCE = 0.005
const RELEASE_STATUSES = [PAYOUT_STATUS.FAILED, PAYOUT_STATUS.EXPIRED, PAYOUT_STATUS.REJECTED]
const HOW_TO_GET_MORE = 'Tap "Request more limit" to ask for more, or open "Payout Limit" from your menu.'

const validityText = (limit) =>
  limit.validUntil ? `valid until ${formatDate(limit.validUntil)}` : 'no expiry date'

export const expiredSaleMessage = (limit) => {
  const { availableAmount } = balanceOf(limit)
  return (
    `Cannot complete this sale: the store's payout limit expired on ${formatDate(limit.validUntil)}. ` +
    `The unused ${formatInr(availableAmount)} is kept and works again once Super Admin sets a new date. ` +
    'Please contact Super Admin.'
  )
}

export const notEnoughSaleMessage = (limit, amount) => {
  const { availableAmount, limitAmount } = balanceOf(limit)
  return (
    `Cannot complete this sale: the store's payout limit is too low. This sale needs ${formatInr(amount)}, ` +
    `but only ${formatInr(availableAmount)} is available ` +
    `(limit ${formatInr(limitAmount)}, ${validityText(limit)}). ${HOW_TO_GET_MORE}`
  )
}

// Codes the Sell Now screen reads to offer "Request more limit" right away.
export const LIMIT_ERROR_CODES = { TOO_LOW: 'PAYOUT_LIMIT_TOO_LOW', EXPIRED: 'PAYOUT_LIMIT_EXPIRED' }

const expiredError = (limit) => {
  const error = new PayoutBusinessError(expiredSaleMessage(limit), 409)
  error.errorCode = LIMIT_ERROR_CODES.EXPIRED
  error.payoutLimit = { storeId: String(limit.storeId) }
  return error
}

const tooLowError = (limit, amount) => {
  const { availableAmount, limitAmount } = balanceOf(limit)
  const error = new PayoutBusinessError(notEnoughSaleMessage(limit, amount), 409)
  error.errorCode = LIMIT_ERROR_CODES.TOO_LOW
  error.payoutLimit = {
    storeId: String(limit.storeId),
    neededAmount: roundMoney(amount),
    availableAmount,
    limitAmount,
    shortfallAmount: roundMoney(Math.max(amount - availableAmount, 0)),
  }
  return error
}

export const writeHistory = async (limit, entry) => {
  try {
    await PayoutLimitHistory.create({
      storeId: limit.storeId,
      companyId: limit.companyId,
      limitId: limit._id,
      ...entry,
      after: {
        limitAmount: limit.limitAmount,
        usedAmount: limit.usedAmount,
        reservedAmount: limit.reservedAmount,
        validUntil: limit.validUntil,
        enabled: limit.enabled,
      },
    })
  } catch (error) {
    safeLog.error('Payout limit history write failed', { message: error?.message })
  }
}

// Whether the limit can still pay this amount: not expired, and what is used
// (plus any amount still held by an older payout) leaves room for it. Reads
// only; nothing is taken. Throws a clear message when it cannot.
const assertLimitAllows = (limit, amount, now = new Date()) => {
  if (limit.validUntil && new Date(limit.validUntil) < now) {
    throw expiredError(limit)
  }
  const committed = Number(limit.usedAmount || 0) + Number(limit.reservedAmount || 0)
  if (committed + amount > Number(limit.limitAmount || 0) + MONEY_TOLERANCE) {
    alertBlockedSale(limit._id, amount)
    throw tooLowError(limit, amount)
  }
}

// Sell Now: blocks the sale when the limit is expired or too low. Nothing is
// taken from the limit here; that happens when the payment succeeds. Returns
// null when the store has no limit turned on.
export const checkLimitForSale = async ({ storeId, amount }) => {
  if (!storeId) {
    return null
  }
  const limit = await StorePayoutLimit.findOne({ storeId }).lean()
  if (!limit?.enabled) {
    return null
  }
  const value = roundMoney(amount)
  assertLimitAllows(limit, value)
  return { limitId: limit._id, amount: value }
}

// Links the payout to the limit. PENDING: nothing taken yet; the amount is
// taken when the payment succeeds.
export const limitLinkFields = (check) =>
  check
    ? {
        limitReservation: {
          limitId: check.limitId,
          amount: check.amount,
          state: 'PENDING',
          at: new Date(),
        },
      }
    : {}

// Moves the payout's reservation from one state to another exactly once,
// whichever path (button, status check, webhook, job) gets there first.
const switchState = (payoutId, fromStates, toState) =>
  BuybackPayout.findOneAndUpdate(
    { _id: payoutId, 'limitReservation.state': { $in: fromStates } },
    { $set: { 'limitReservation.state': toState, 'limitReservation.at': new Date() } },
    { new: false },
  )
    .select('limitReservation leadId')
    .lean()

// Payment succeeded: the amount is taken from the limit now, exactly once.
// PENDING (normal case) and RELEASED (paid after an older reservation was
// given back) add it to used; an older RESERVED payout moves it from
// reserved to used. The money has already gone out, so this never blocks;
// if it takes the limit past its amount, the page shows the overrun.
const useReservation = async (payout) => {
  const before = await switchState(payout._id, ['PENDING', 'RESERVED', 'RELEASED'], 'USED')
  if (!before) {
    return
  }
  const { limitId, amount, state } = before.limitReservation
  const inc = state === 'RESERVED' ? { reservedAmount: -amount, usedAmount: amount } : { usedAmount: amount }
  const limit = await StorePayoutLimit.findByIdAndUpdate(limitId, { $inc: inc }, { new: true }).lean()
  if (limit) {
    await writeHistory(limit, {
      type: HISTORY_TYPES.USE,
      amount,
      payoutId: payout._id,
      leadId: before.leadId,
      note: 'Payment completed',
    })
    alertUsageIfNeeded(limitId)
  }
}

const RELEASE_NOTES = {
  [PAYOUT_STATUS.FAILED]: 'Payment failed: amount back to the limit',
  [PAYOUT_STATUS.EXPIRED]: 'Customer link expired: amount back to the limit',
  [PAYOUT_STATUS.REJECTED]: 'Payout rejected: amount back to the limit',
}

// Only an older payout that still holds a reservation has anything to give
// back; a PENDING payout took nothing, so it is left as it is.
const releaseReservation = async (payout) => {
  const before = await switchState(payout._id, ['RESERVED'], 'RELEASED')
  if (!before) {
    return
  }
  const { limitId, amount } = before.limitReservation
  const limit = await StorePayoutLimit.findByIdAndUpdate(
    limitId,
    { $inc: { reservedAmount: -amount } },
    { new: true },
  ).lean()
  if (limit) {
    await writeHistory(limit, {
      type: HISTORY_TYPES.RELEASE,
      amount,
      payoutId: payout._id,
      leadId: before.leadId,
      note: RELEASE_NOTES[payout.status] || 'Amount back to the limit',
    })
  }
}

// Called whenever a payout's status changes. Never throws.
export const settleForStatus = async (payout) => {
  if (!payout?.limitReservation?.limitId) {
    return
  }
  try {
    if (payout.status === PAYOUT_STATUS.SUCCESS) {
      await useReservation(payout)
    } else if (RELEASE_STATUSES.includes(payout.status)) {
      await releaseReservation(payout)
    }
  } catch (error) {
    safeLog.error('Payout limit update failed', {
      payoutId: String(payout._id),
      message: error?.message,
    })
  }
}

// A failed or expired payout gets a new link: check the limit still allows
// it (blocked with a clear message if not). Nothing is taken. An older payout
// whose reservation was given back (RELEASED) moves to the new rule (PENDING).
export const checkLimitForRetry = async (payout) => {
  const link = payout?.limitReservation
  if (!link?.limitId || !['PENDING', 'RELEASED'].includes(link.state)) {
    return
  }
  const limit = await StorePayoutLimit.findById(link.limitId).lean()
  if (limit?.enabled) {
    assertLimitAllows(limit, Number(link.amount || 0))
  }
  if (link.state === 'RELEASED') {
    await switchState(payout._id, ['RELEASED'], 'PENDING')
    payout.limitReservation.state = 'PENDING'
  }
}

// Make Payment: the limit must not have expired since Sell Now, and must
// still have room for this payment (other payments may have used it since).
// An older RESERVED payout already holds its amount, so only the date is
// checked for it.
export const assertLimitStillValid = async (payout, now = new Date()) => {
  const link = payout?.limitReservation
  if (!link?.limitId || !['PENDING', 'RESERVED'].includes(link.state)) {
    return
  }
  const limit = await StorePayoutLimit.findById(link.limitId).lean()
  if (!limit?.enabled) {
    return
  }
  if (limit.validUntil && new Date(limit.validUntil) < now) {
    throw new PayoutBusinessError(
      `Payment on hold: the store's payout limit expired on ${formatDate(limit.validUntil)}. ` +
        'Ask Super Admin to set a new date, then try again.',
      409,
    )
  }
  if (link.state !== 'PENDING') {
    return
  }
  const amount = Number(link.amount || 0)
  const { availableAmount } = balanceOf(limit, now)
  const committed = Number(limit.usedAmount || 0) + Number(limit.reservedAmount || 0)
  if (committed + amount > Number(limit.limitAmount || 0) + MONEY_TOLERANCE) {
    const error = new PayoutBusinessError(
      `Payment on hold: the store's payout limit has only ${formatInr(availableAmount)} left, ` +
        `but this payment needs ${formatInr(amount)}. ${HOW_TO_GET_MORE}`,
      409,
    )
    error.errorCode = LIMIT_ERROR_CODES.TOO_LOW
    error.payoutLimit = {
      storeId: String(limit.storeId),
      neededAmount: roundMoney(amount),
      availableAmount,
      limitAmount: Number(limit.limitAmount || 0),
      shortfallAmount: roundMoney(Math.max(amount - availableAmount, 0)),
    }
    throw error
  }
}
