// The store HSBC payout limit inside the payout flow:
//   Sell Now            -> reserveForSale (blocks the sale if not enough)
//   payment succeeded   -> settleForStatus: USE
//   failed / expired /
//   rejected            -> settleForStatus: RELEASE (amount back to the limit)
//   link sent again     -> reReserveForRetry
//   Make Payment        -> assertLimitStillValid (not expired meanwhile)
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

// Puts the amount aside in one atomic step, so two sales at the same moment
// can never both use the last part of the limit. Throws a clear message when
// the limit is expired or too low.
const takeFromLimit = async (limit, amount, now = new Date()) => {
  if (limit.validUntil && new Date(limit.validUntil) < now) {
    throw expiredError(limit)
  }
  const updated = await StorePayoutLimit.findOneAndUpdate(
    {
      _id: limit._id,
      enabled: true,
      $and: [
        { $or: [{ validUntil: null }, { validUntil: { $gte: now } }] },
        {
          $expr: {
            $lte: [
              { $add: ['$usedAmount', '$reservedAmount', amount] },
              { $add: ['$limitAmount', MONEY_TOLERANCE] },
            ],
          },
        },
      ],
    },
    { $inc: { reservedAmount: amount } },
    { new: true },
  ).lean()
  if (updated) {
    return updated
  }
  // Explain with the latest figures.
  const fresh = (await StorePayoutLimit.findById(limit._id).lean()) || limit
  if (fresh.validUntil && new Date(fresh.validUntil) < now) {
    throw expiredError(fresh)
  }
  alertBlockedSale(fresh._id, amount)
  throw tooLowError(fresh, amount)
}

// Sell Now. Returns null when the store has no limit turned on.
export const reserveForSale = async ({ storeId, amount }) => {
  if (!storeId) {
    return null
  }
  const limit = await StorePayoutLimit.findOne({ storeId }).lean()
  if (!limit?.enabled) {
    return null
  }
  const value = roundMoney(amount)
  const updated = await takeFromLimit(limit, value)
  return { limitId: updated._id, amount: value, limit: updated }
}

// The payout could not be created after the amount was put aside.
export const undoReservation = async (reservation) => {
  if (!reservation) {
    return
  }
  try {
    await StorePayoutLimit.updateOne(
      { _id: reservation.limitId },
      { $inc: { reservedAmount: -reservation.amount } },
    )
  } catch (error) {
    safeLog.error('Payout limit undo failed', { message: error?.message })
  }
}

export const reservationFields = (reservation) =>
  reservation
    ? {
        limitReservation: {
          limitId: reservation.limitId,
          amount: reservation.amount,
          state: 'RESERVED',
          at: new Date(),
        },
      }
    : {}

export const recordSaleReservation = async (reservation, payout, actorId) => {
  if (!reservation) {
    return
  }
  await writeHistory(reservation.limit, {
    type: HISTORY_TYPES.RESERVE,
    amount: reservation.amount,
    payoutId: payout._id,
    leadId: payout.leadId,
    actorId,
    note: 'Sell Now: amount put aside for this payout',
  })
  alertUsageIfNeeded(reservation.limitId)
}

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

const useReservation = async (payout) => {
  const before = await switchState(payout._id, ['RESERVED', 'RELEASED'], 'USED')
  if (!before) {
    return
  }
  const { limitId, amount, state } = before.limitReservation
  // Paid after it had been given back (late success): count it as used.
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

// A failed or expired payout gets a new link: take its amount from the limit
// again (blocked with a clear message if the limit no longer allows it).
export const reReserveForRetry = async (payout, actorId) => {
  const reservation = payout?.limitReservation
  if (!reservation?.limitId) {
    return
  }
  // The state is read from the database, not the loaded copy: expiring the
  // link just before may have given the amount back already.
  const flipped = await switchState(payout._id, ['RELEASED'], 'RESERVED')
  if (!flipped) {
    return
  }
  try {
    const limit = await StorePayoutLimit.findById(reservation.limitId).lean()
    let updated = null
    if (limit?.enabled) {
      updated = await takeFromLimit(limit, reservation.amount)
    } else if (limit) {
      // Limit turned off since: keep the figures right, no check.
      updated = await StorePayoutLimit.findByIdAndUpdate(
        limit._id,
        { $inc: { reservedAmount: reservation.amount } },
        { new: true },
      ).lean()
    }
    payout.limitReservation.state = 'RESERVED'
    if (updated) {
      await writeHistory(updated, {
        type: HISTORY_TYPES.RESERVE,
        amount: reservation.amount,
        payoutId: payout._id,
        leadId: payout.leadId,
        actorId,
        note: 'Payment link sent again: amount put aside again',
      })
      alertUsageIfNeeded(updated._id)
    }
  } catch (error) {
    await BuybackPayout.updateOne(
      { _id: payout._id, 'limitReservation.state': 'RESERVED' },
      { $set: { 'limitReservation.state': 'RELEASED' } },
    )
    throw error
  }
}

// Make Payment: the limit must not have expired since Sell Now.
export const assertLimitStillValid = async (payout, now = new Date()) => {
  const reservation = payout?.limitReservation
  if (!reservation?.limitId || reservation.state !== 'RESERVED') {
    return
  }
  const limit = await StorePayoutLimit.findById(reservation.limitId).lean()
  if (limit?.enabled && limit.validUntil && new Date(limit.validUntil) < now) {
    throw new PayoutBusinessError(
      `Payment on hold: the store's payout limit expired on ${formatDate(limit.validUntil)}. ` +
        'Ask Super Admin to set a new date, then try again. The amount stays put aside for this customer.',
      409,
    )
  }
}
