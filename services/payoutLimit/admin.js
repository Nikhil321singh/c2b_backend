// View and set a store's HSBC payout limit, list stores' limits, and show a
// store's limit history.
import StorePayoutLimit from '../../models/storePayoutLimitModel.js'
import PayoutLimitHistory, { HISTORY_TYPES } from '../../models/payoutLimitHistoryModel.js'
import PayoutLimitRequest, { OPEN_REQUEST_STATUSES } from '../../models/payoutLimitRequestModel.js'
import UsersModel from '../../models/UsersModel.js'
import storeModel from '../../models/storeModel.js'
import companyModel from '../../models/companyModel.js'
import { diffRecord, lastChangeOf, readChangeMeta, recordChange, todayInIndia } from '../../utils/changeAudit.js'
import {
  MAX_LIMIT_AMOUNT,
  PayoutLimitError,
  balanceOf,
  canDecideFor,
  canRequestFor,
  canSeeStore,
  canSetLimit,
  companyFilterOf,
  dateRangeOf,
  endOfIndiaDay,
  escapeRegex,
  formatInr,
  isId,
  roundMoney,
  seesOnlyOwnRequests,
  storeScopeFilter,
  userStoreIds,
} from './common.js'
import { getPayoutModeForStore } from '../buybackPayout/settings.js'
import { writeHistory } from './core.js'
import { currentAlertLevel } from './alerts.js'

const HSBC_MODES = ['HSBC_UPI', 'HSBC_IMPS', 'HSBC_NEFT']
const DEFAULT_ALERTS = { at80: true, at90: true, nearExpiryDays: 2 }
const PAGE_MAX = 100

export const loadActor = async (actorId) => {
  const actor = await UsersModel.findById(actorId)
    .select('name role companyId storeId assignedStores assignedCompanies')
    .lean()
  if (!actor) {
    throw new PayoutLimitError('User not found', 401)
  }
  return actor
}

export const storeForActor = async (actor, storeId) => {
  if (!isId(storeId)) {
    throw new PayoutLimitError('Valid storeId is required', 422)
  }
  const store = await storeModel
    .findById(storeId)
    .select('storeName region companyId payoutSettings')
    .lean()
  if (!store) {
    throw new PayoutLimitError('Store not found', 404)
  }
  if (!canSeeStore(actor, store)) {
    throw new PayoutLimitError('You cannot view this store', 403)
  }
  return store
}

// The store's open request. A Sale User only gets the details of their own;
// for someone else's they only learn that one is waiting.
const openRequestSummary = (request, actor) => {
  if (!request) {
    return null
  }
  const mine = String(request.requestedBy) === String(actor?._id)
  if (!mine && seesOnlyOwnRequests(actor)) {
    return { mine: false, status: request.status }
  }
  return {
    _id: request._id,
    amount: request.amount,
    status: request.status,
    createdAt: request.createdAt,
    mine,
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

// Why a limit does not allow new sales (null = active).
const inactiveReasonOf = (limit, balance) => {
  if (!limit) {
    return 'NOT_SET'
  }
  if (!balance.enabled) {
    return 'OFF'
  }
  if (balance.expired) {
    return 'EXPIRED'
  }
  if (balance.availableAmount <= 0) {
    return 'USED_UP'
  }
  return null
}

// What the screens show: active or not, limit left and expiry. The per-sale
// figures (paid / waiting) stay on the server, where Sell Now uses them.
export const limitView = (store, limit, actor, openRequest = null, companyName = '', now = new Date()) => {
  const balance = balanceOf(limit, now)
  const inactiveReason = inactiveReasonOf(limit, balance)
  return {
  storeId: store._id,
  storeName: store.storeName || '',
  region: store.region || '',
  companyId: store.companyId,
  companyName,
  configured: Boolean(limit),
  enabled: balance.enabled,
  active: !inactiveReason,
  inactiveReason,
  limitAmount: balance.limitAmount,
  // Everything taken from the limit so far (paid and sold-not-yet-paid).
  totalUsedAmount: roundMoney(balance.usedAmount + balance.reservedAmount),
  availableAmount: balance.availableAmount,
  validUntil: balance.validUntil,
  neverExpires: balance.neverExpires,
  expired: balance.expired,
  daysLeft:
    balance.validUntil && !balance.expired
      ? Math.max(Math.ceil((new Date(balance.validUntil) - now) / DAY_MS) - 1, 0)
      : null,
  alerts: { ...DEFAULT_ALERTS, ...(limit?.alerts || {}) },
  hsbcPayoutOn:
    store.payoutSettings?.enabled === true && HSBC_MODES.includes(store.payoutSettings?.mode),
  lastChange: limit?.lastChange || null,
  updatedAt: limit?.updatedAt || null,
  openRequest: openRequestSummary(openRequest, actor),
  canSet: canSetLimit(actor),
  canRequest: Boolean(limit?.enabled) && canRequestFor(actor, store) && !openRequest,
  canDecide: canDecideFor(actor, store),
  }
}

// Company names for the given ids: { id: name }.
export const companyNamesOf = async (ids) => {
  const companies = await companyModel
    .find({ _id: { $in: [...new Set(ids.filter(Boolean).map(String))] } })
    .select('name')
    .lean()
  return Object.fromEntries(companies.map((company) => [String(company._id), company.name || '']))
}
const companyNameOf = async (companyId) => (await companyNamesOf([companyId]))[String(companyId)] || ''

export const getStoreLimit = async ({ actorId, storeId }) => {
  const actor = await loadActor(actorId)
  const store = await storeForActor(actor, storeId)
  const [limit, openRequest] = await Promise.all([
    StorePayoutLimit.findOne({ storeId: store._id }).lean(),
    PayoutLimitRequest.findOne({ storeId: store._id, status: { $in: OPEN_REQUEST_STATUSES } }).lean(),
  ])
  return limitView(store, limit, actor, openRequest, await companyNameOf(store.companyId))
}

const pageOf = (query) => {
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), PAGE_MAX)
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1)
  return { limit, page, skip: (page - 1) * limit }
}

// Used + reserved amount of a limit, as a query expression.
const USED_FIELD = '$usedAmount'
const RESERVED_FIELD = '$reservedAmount'
const committedExpr = () => ({ $add: [USED_FIELD, RESERVED_FIELD] })

const STATUS_FILTERS = {
  // used up, low (80%+), expired, turned off
  low: (now) => ({
    enabled: true,
    $expr: {
      $gte: [committedExpr(), { $multiply: ['$limitAmount', 0.8] }],
    },
    $or: [{ validUntil: null }, { validUntil: { $gte: now } }],
  }),
  expired: (now) => ({ enabled: true, validUntil: { $lt: now } }),
  active: (now) => ({ enabled: true, $or: [{ validUntil: null }, { validUntil: { $gte: now } }] }),
  // Not active: turned off, expired or nothing left.
  inactive: (now) => ({
    $or: [
      { enabled: false },
      { validUntil: { $lt: now } },
      { $expr: { $gte: [committedExpr(), '$limitAmount'] } },
    ],
  }),
  off: () => ({ enabled: false }),
}

// The Sale User's stores where customer payout is off (for the store or its
// company, the same rule Sell Now uses), whether or not a limit was saved.
const payoutOffStoresOf = async (actor) => {
  const stores = await storeModel
    .find({ _id: { $in: userStoreIds(actor) } })
    .select('storeName')
    .lean()
  const modes = await Promise.all(stores.map((store) => getPayoutModeForStore(store._id)))
  return stores
    .filter((_, index) => modes[index].mode === 'MANUAL')
    .map((store) => ({ storeId: store._id, storeName: store.storeName || '' }))
}

export const listStoreLimits = async ({ actorId, query = {} }) => {
  const actor = await loadActor(actorId)
  const scope = storeScopeFilter(actor)
  if (!scope) {
    return { items: [], total: 0, page: 1, limit: 20 }
  }
  const filter = { ...scope }
  const now = new Date()
  if (typeof query.status === 'string' && STATUS_FILTERS[query.status]) {
    Object.assign(filter, STATUS_FILTERS[query.status](now))
  }
  const company = companyFilterOf(scope, query.companyId)
  if (company) {
    filter.companyId = company
  }
  // Date filter: when the store's limit last changed (set, sale, payment...).
  const updated = dateRangeOf(query)
  if (updated) {
    filter.updatedAt = updated
  }
  if (typeof query.search === 'string' && query.search.trim()) {
    const matchedStores = await storeModel
      .find({ storeName: { $regex: escapeRegex(query.search.trim().slice(0, 50)), $options: 'i' } })
      .select('_id')
      .limit(500)
      .lean()
    filter.storeId = scope.storeId
      ? { $in: scope.storeId.$in.filter((id) => matchedStores.some((s) => String(s._id) === String(id))) }
      : { $in: matchedStores.map((s) => s._id) }
  }
  const { limit, page, skip } = pageOf(query)
  const [rows, total] = await Promise.all([
    StorePayoutLimit.find(filter).sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(),
    StorePayoutLimit.countDocuments(filter),
  ])
  const storeIds = rows.map((row) => row.storeId)
  const [stores, openRequests] = await Promise.all([
    storeModel.find({ _id: { $in: storeIds } }).select('storeName region companyId payoutSettings').lean(),
    PayoutLimitRequest.find({ storeId: { $in: storeIds }, status: { $in: OPEN_REQUEST_STATUSES } }).lean(),
  ])
  const names = await companyNamesOf(stores.map((s) => s.companyId))
  // Companies for the filter: those with a limit the user may see.
  const companyIds = await StorePayoutLimit.distinct('companyId', scope)
  const companyOptions = await companyNamesOf(companyIds)
  const companies = Object.entries(companyOptions)
    .map(([_id, name]) => ({ _id, name }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const items = rows
    .map((row) => {
      const store = stores.find((s) => String(s._id) === String(row.storeId))
      const open = openRequests.find((r) => String(r.storeId) === String(row.storeId))
      return store ? limitView(store, row, actor, open, names[String(store.companyId)] || '') : null
    })
    .filter(Boolean)
  // Only the Sale User page shows this, so other roles skip the lookups.
  const payoutOffStores = seesOnlyOwnRequests(actor) ? await payoutOffStoresOf(actor) : []
  return { items, total, page, limit, companies, payoutOffStores }
}

const asBoolean = (value, fallback) => {
  if (value === true || value === 'true') {
    return true
  }
  if (value === false || value === 'false') {
    return false
  }
  return fallback
}

// "2026-12-14" -> 20261214, so days compare as numbers.
const dayNumber = (day) => Number(day.replaceAll('-', ''))

// The "valid until" date from the form; the saved one when not sent.
const readValidUntil = (value, existing) => {
  if (value === undefined) {
    return existing?.validUntil ?? null
  }
  if (value === null || value === '') {
    return null
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new PayoutLimitError('Valid until must be a date (YYYY-MM-DD), or empty for no expiry', 422)
  }
  if (dayNumber(value) < dayNumber(todayInIndia())) {
    throw new PayoutLimitError('Valid until must be today or a later date. Leave it empty for no expiry.', 422)
  }
  return endOfIndiaDay(value)
}

// Checks the form values. Returns the new settings.
const readLimitInput = (body, existing) => {
  const enabled = asBoolean(body.enabled, existing?.enabled ?? false)
  const limitAmount = roundMoney(body.limitAmount ?? existing?.limitAmount ?? 0)
  if (!Number.isFinite(limitAmount) || limitAmount < 0 || limitAmount > MAX_LIMIT_AMOUNT) {
    throw new PayoutLimitError(`Limit amount must be between ₹0 and ${formatInr(MAX_LIMIT_AMOUNT)}`, 422)
  }
  if (enabled && limitAmount <= 0) {
    throw new PayoutLimitError('Enter a limit amount greater than ₹0 to turn the limit on', 422)
  }
  const validUntil = readValidUntil(body.validUntil, existing)
  const alertsIn = body.alerts || {}
  const days = Number(alertsIn.nearExpiryDays ?? existing?.alerts?.nearExpiryDays ?? DEFAULT_ALERTS.nearExpiryDays)
  if (!Number.isInteger(days) || days < 0 || days > 60) {
    throw new PayoutLimitError('Expiry reminder must be 0 to 60 days before the date', 422)
  }
  return {
    enabled,
    limitAmount,
    validUntil,
    alerts: {
      at80: asBoolean(alertsIn.at80, existing?.alerts?.at80 ?? DEFAULT_ALERTS.at80),
      at90: asBoolean(alertsIn.at90, existing?.alerts?.at90 ?? DEFAULT_ALERTS.at90),
      nearExpiryDays: days,
    },
  }
}

const auditShape = (limit) => ({
  enabled: Boolean(limit?.enabled),
  limitAmount: Number(limit?.limitAmount || 0),
  validUntil: limit?.validUntil ? todayInIndia(new Date(limit.validUntil)) : 'No expiry',
  alertAt80: limit?.alerts?.at80 ?? DEFAULT_ALERTS.at80,
  alertAt90: limit?.alerts?.at90 ?? DEFAULT_ALERTS.at90,
  nearExpiryDays: limit?.alerts?.nearExpiryDays ?? DEFAULT_ALERTS.nearExpiryDays,
})

const createLimit = async ({ store, next, alertLevel, actor, lastChange }) => {
  try {
    return (
      await StorePayoutLimit.create({
        storeId: store._id,
        companyId: store.companyId,
        ...next,
        alertState: { level: alertLevel },
        updatedBy: actor._id,
        lastChange,
      })
    ).toObject()
  } catch (error) {
    if (error?.code === 11000) {
      throw new PayoutLimitError('This limit was just saved by someone else. Please reload and try again.', 409)
    }
    throw error
  }
}

// Saved only if usage has not grown past the new amount meanwhile.
const updateLimit = async (existing, { store, next, alertLevel, actor, lastChange }) => {
  const saved = await StorePayoutLimit.findOneAndUpdate(
    {
      _id: existing._id,
      $expr: { $gte: [next.limitAmount, committedExpr()] },
    },
    {
      $set: {
        ...next,
        companyId: store.companyId,
        'alertState.level': alertLevel,
        updatedBy: actor._id,
        lastChange,
      },
    },
    { new: true },
  ).lean()
  if (!saved) {
    throw new PayoutLimitError(
      'Usage changed while saving and is now higher than the new limit. Please reload and try again.',
      409,
    )
  }
  return saved
}

export const setStoreLimit = async ({ actorId, storeId, body = {}, req }) => {
  const actor = await loadActor(actorId)
  if (!canSetLimit(actor)) {
    throw new PayoutLimitError("Only Super Admin can set a store's payout limit", 403)
  }
  const store = await storeForActor(actor, storeId)
  // Saved from the store form, which asks no reason.
  const meta = readChangeMeta(body, new Date(), { defaultReason: 'Payout limit updated' })
  if (meta.error) {
    throw new PayoutLimitError(meta.error, 422)
  }
  const existing = await StorePayoutLimit.findOne({ storeId: store._id }).lean()
  const next = readLimitInput(body, existing)

  const committed = roundMoney(Number(existing?.usedAmount || 0) + Number(existing?.reservedAmount || 0))
  if (next.limitAmount < committed) {
    throw new PayoutLimitError(
      `The limit can't be lower than what sales have already used (${formatInr(committed)}).`,
      422,
    )
  }

  const changes = (await diffRecord(auditShape(existing), auditShape(next), Object.keys(auditShape(next)))).map(
    (change) => ({ ...change, field: `payoutLimit.${change.field}` }),
  )
  if (!changes.length && existing) {
    return { view: limitView(store, existing, actor, null, await companyNameOf(store.companyId)), changed: false }
  }

  const lastChange = lastChangeOf(meta, actor, changes)
  const alertLevel = currentAlertLevel({ ...existing, ...next })
  const saveArgs = { store, next, alertLevel, actor, lastChange }
  const saved = existing
    ? await updateLimit(existing, saveArgs)
    : await createLimit(saveArgs)

  await writeHistory(saved, {
    type: HISTORY_TYPES.SET,
    amount: next.limitAmount,
    actorId: actor._id,
    note: `Set by Super Admin: ${meta.reason}`,
  })
  await recordChange({
    entityType: 'store',
    entityId: store._id,
    changes,
    meta,
    actor,
    companyIds: [store.companyId],
    req,
  })
  return { view: limitView(store, saved, actor, null, await companyNameOf(store.companyId)), changed: true }
}

// Rows saved before the wording change still say "HSBC"; history is never
// edited, so the text is cleaned when it is shown.
const plainNote = (note) =>
  typeof note === 'string'
    ? note.replace('Payment confirmed by HSBC', 'Payment completed').replace(/HSBC payout limit/g, 'Payout limit')
    : note

export const listHistory = async ({ actorId, storeId, query = {} }) => {
  const actor = await loadActor(actorId)
  const store = await storeForActor(actor, storeId)
  const { limit, page, skip } = pageOf(query)
  const filter = { storeId: store._id }
  const [items, total] = await Promise.all([
    PayoutLimitHistory.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('actorId', 'name')
      .populate('leadId', 'uniqueCode')
      .lean(),
    PayoutLimitHistory.countDocuments(filter),
  ])
  // Each row shows the limit and what was left after it.
  const rows = items.map(({ after, note, ...row }) => ({
    ...row,
    note: plainNote(note),
    after: after
      ? {
          limitAmount: Number(after.limitAmount || 0),
          availableAmount: Math.max(
            roundMoney(Number(after.limitAmount || 0) - Number(after.usedAmount || 0) - Number(after.reservedAmount || 0)),
            0,
          ),
        }
      : null,
  }))
  return { items: rows, total, page, limit, storeName: store.storeName || '' }
}
