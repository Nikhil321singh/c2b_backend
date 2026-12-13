// Bell notifications for the store HSBC payout limit. Every function here is
// best-effort: a failure is logged and never breaks a sale or a payment.
import StorePayoutLimit from '../../models/storePayoutLimitModel.js'
import UsersModel from '../../models/UsersModel.js'
import storeModel from '../../models/storeModel.js'
import { emitNotifications, NOTIFICATION_TYPES } from '../notificationService.js'
import { safeLog } from '../../utils/piiMasking.js'
import { ROLE, balanceOf, formatDate, formatInr } from './common.js'

const ENTITY_LIMIT = 'payoutLimit'
export const ENTITY_REQUEST = 'payoutLimitRequest'

const storeOf = async (storeId) =>
  storeModel.findById(storeId).select('storeName companyId').lean()

// Who decides requests for this store.
const approverQuery = (store) => ({
  status: true,
  $or: [
    { role: ROLE.SUPER_ADMIN },
    { role: ROLE.SUB_ADMIN, assignedCompanies: store.companyId },
    {
      role: { $in: [ROLE.MANAGER, ROLE.ADMIN_MANAGER] },
      companyId: store.companyId,
      $or: [{ storeId: store._id }, { assignedStores: store._id }],
    },
  ],
})

// Who is told about usage and expiry: approvers, plus the company's admin
// and the store's admin.
const watcherQuery = (store) => ({
  status: true,
  $or: [
    ...approverQuery(store).$or,
    { role: ROLE.COMPANY_ADMIN, companyId: store.companyId },
    { role: ROLE.STORE_ADMIN, $or: [{ storeId: store._id }, { assignedStores: store._id }] },
  ],
})

const userIds = async (query, exclude = []) => {
  const skip = new Set(exclude.filter(Boolean).map(String))
  const users = await UsersModel.find(query).select('_id').lean()
  return [...new Set(users.map((user) => String(user._id)))].filter((id) => !skip.has(id))
}

const send = (ids, base) =>
  emitNotifications(ids.map((userId) => ({ ...base, userId })))

const guard = (label, work) =>
  work().catch((error) => {
    safeLog.error(`Payout limit alert failed: ${label}`, { message: error?.message })
    return null
  })

const levelFor = (limit) => {
  const { usagePercent, availableAmount, limitAmount } = balanceOf(limit)
  if (limitAmount > 0 && availableAmount <= 0) {
    return 100
  }
  if (limit.alerts?.at90 !== false && usagePercent >= 90) {
    return 90
  }
  if (limit.alerts?.at80 !== false && usagePercent >= 80) {
    return 80
  }
  return 0
}

// Current usage level without alerting (used after a top-up or a new limit,
// so the next alert fires only when usage crosses a level again).
export const currentAlertLevel = levelFor

// Sends the 80% / 90% / used-up alert once per level (a top-up or a new
// limit resets the level).
export const alertUsageIfNeeded = (limitId) =>
  guard('usage', async () => {
    const limit = await StorePayoutLimit.findById(limitId).lean()
    if (!limit?.enabled) {
      return
    }
    const level = levelFor(limit)
    if (!level) {
      return
    }
    const claimed = await StorePayoutLimit.findOneAndUpdate(
      { _id: limit._id, 'alertState.level': { $lt: level } },
      { $set: { 'alertState.level': level } },
    )
    if (!claimed) {
      return
    }
    const store = await storeOf(limit.storeId)
    if (!store) {
      return
    }
    const balance = balanceOf(limit)
    const exhausted = level === 100
    await send(await userIds(watcherQuery(store)), {
      companyId: store.companyId,
      type: exhausted ? NOTIFICATION_TYPES.PAYOUT_LIMIT_EXHAUSTED : NOTIFICATION_TYPES.PAYOUT_LIMIT_USAGE,
      title: exhausted
        ? `Payout limit used up: ${store.storeName}`
        : `Payout limit ${level}% used: ${store.storeName}`,
      body: exhausted
        ? `New payouts at this store are blocked: the ${formatInr(balance.limitAmount)} limit is used up. Approve a limit request to continue.`
        : `${formatInr(balance.availableAmount)} left of ${formatInr(balance.limitAmount)}.`,
      entityType: ENTITY_LIMIT,
      entityId: store._id,
    })
  })

// A sale was blocked for lack of limit: tell the approvers once (same level
// as "used up").
export const alertBlockedSale = (limitId, amount) =>
  guard('blocked sale', async () => {
    const claimed = await StorePayoutLimit.findOneAndUpdate(
      { _id: limitId, 'alertState.level': { $lt: 100 } },
      { $set: { 'alertState.level': 100 } },
      { new: true },
    ).lean()
    if (!claimed) {
      return
    }
    const store = await storeOf(claimed.storeId)
    if (!store) {
      return
    }
    const balance = balanceOf(claimed)
    await send(await userIds(watcherQuery(store)), {
      companyId: store.companyId,
      type: NOTIFICATION_TYPES.PAYOUT_LIMIT_EXHAUSTED,
      title: `Sale blocked, payout limit too low: ${store.storeName}`,
      body: `A sale of ${formatInr(amount)} was blocked; only ${formatInr(balance.availableAmount)} is available. Approve a limit request to continue.`,
      entityType: ENTITY_LIMIT,
      entityId: store._id,
    })
  })

// Near-expiry and expired alerts, once per validity date. Run by the job.
// Whether a limit's date has passed or is near. Null when no alert is due.
const expiryStateOf = (limit, now) => {
  const until = new Date(limit.validUntil)
  const days = Number(limit.alerts?.nearExpiryDays || 0)
  const expired = until < now
  const soon = !expired && days > 0 && until - now <= days * 24 * 60 * 60 * 1000
  if (!expired && !soon) {
    return null
  }
  const stateKey = expired ? 'alertState.expiredFor' : 'alertState.nearExpiryFor'
  return { until, expired, stateKey }
}

// Sends the expiry alert for one limit. Resolves true when it was sent.
const sendExpiryAlert = (limit, { until, expired }, now) =>
  guard('expiry', async () => {
    const store = await storeOf(limit.storeId)
    if (!store) {
      return false
    }
    const balance = balanceOf(limit, now)
    await send(await userIds(watcherQuery(store)), {
      companyId: store.companyId,
      type: NOTIFICATION_TYPES.PAYOUT_LIMIT_EXPIRY,
      title: expired
        ? `Payout limit expired: ${store.storeName}`
        : `Payout limit expires on ${formatDate(until)}: ${store.storeName}`,
      body: expired
        ? `New payouts are blocked. The unused ${formatInr(balance.availableAmount)} is kept and works again when Super Admin sets a new date.`
        : `${formatInr(balance.availableAmount)} still available. Ask Super Admin to extend the date if the store needs it longer.`,
      entityType: ENTITY_LIMIT,
      entityId: store._id,
    })
    return true
  })

export const alertExpiryForAll = async (now = new Date()) => {
  let sent = 0
  const limits = await StorePayoutLimit.find({ enabled: true, validUntil: { $ne: null } }).lean()
  for (const limit of limits) {
    const state = expiryStateOf(limit, now)
    if (!state) {
      continue
    }
    // Once per validity date: a new date makes the alert due again.
    const claimed = await StorePayoutLimit.findOneAndUpdate(
      { _id: limit._id, validUntil: limit.validUntil, [state.stateKey]: { $ne: limit.validUntil } },
      { $set: { [state.stateKey]: limit.validUntil } },
    )
    if (claimed && (await sendExpiryAlert(limit, state, now))) {
      sent += 1
    }
  }
  return sent
}

// Limit request events.
export const notifyRequestRaised = (request, store, requester) =>
  guard('request raised', async () => {
    const ids = await userIds(approverQuery(store), [requester._id])
    await send(ids, {
      companyId: store.companyId,
      type: NOTIFICATION_TYPES.PAYOUT_LIMIT_REQUEST_RAISED,
      title: `Payout limit request: ${store.storeName}`,
      body: `${requester.name || 'A store user'} asks for ${formatInr(request.amount)} more. Reason: ${request.reason}`,
      entityType: ENTITY_REQUEST,
      entityId: request._id,
      createdBy: requester._id,
    })
  })

export const notifyRequestUpdated = (request, store, actor, recipientIds, title, body) =>
  guard('request updated', async () => {
    const ids = [...new Set(recipientIds.filter(Boolean).map(String))].filter(
      (id) => id !== String(actor._id),
    )
    await send(ids, {
      companyId: store.companyId,
      type: NOTIFICATION_TYPES.PAYOUT_LIMIT_REQUEST_UPDATED,
      title,
      body,
      entityType: ENTITY_REQUEST,
      entityId: request._id,
      createdBy: actor._id,
    })
  })

export const approverIdsFor = (store, exclude = []) => userIds(approverQuery(store), exclude)
