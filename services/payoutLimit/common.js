// Shared rules for the store HSBC payout limit: who may see, set and approve,
// and how amounts and dates are shown.
import mongoose from 'mongoose'
import { canAccessCompany, companyIdsOf } from '../../utils/companyAccess.js'

export const ROLE = Object.freeze({
  SUPER_ADMIN: 'Super Admin',
  SUB_ADMIN: 'Sub Admin',
  ACCOUNTS_USER: 'Accounts User',
  COMPANY_ADMIN: 'Company Admin',
  ADMIN_MANAGER: 'Admin Manager',
  MANAGER: 'Manager',
  STORE_ADMIN: 'Store Admin',
  TECHNICIAN: 'Technician',
  SALE_USER: 'Sale User',
})

// A Sale User sees only the requests they raised themselves.
export const seesOnlyOwnRequests = (actor) => actor?.role === ROLE.SALE_USER

export const MAX_LIMIT_AMOUNT = 1000000000 // ₹100 crore: guards typos
export const REQUEST_REASON_MIN = 5
export const REQUEST_REASON_MAX = 500
export const COMMENT_MAX = 500

export class PayoutLimitError extends Error {
  constructor(message, statusCode = 400) {
    super(message)
    this.name = 'PayoutLimitError'
    this.statusCode = statusCode
  }
}

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
})
export const formatInr = (amount) => inr.format(Number(amount || 0))

export const formatDate = (date) =>
  date
    ? new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(new Date(date))
    : ''

// A "valid until" day (YYYY-MM-DD) covers the whole day in India.
export const endOfIndiaDay = (day) => new Date(`${day}T23:59:59.999+05:30`)

// List filters shared by the Stores and Requests tabs.
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

// "from" / "to" (YYYY-MM-DD, India days, both included) as a date range, or
// null when neither is given.
export const dateRangeOf = (query = {}) => {
  const range = {}
  if (DAY_PATTERN.test(query.from || '')) {
    range.$gte = new Date(`${query.from}T00:00:00.000+05:30`)
  }
  if (DAY_PATTERN.test(query.to || '')) {
    range.$lte = endOfIndiaDay(query.to)
  }
  return Object.keys(range).length ? range : null
}

// A company filter only narrows the role scope, never widens it.
export const companyFilterOf = (scope, companyId) => {
  if (!isId(companyId)) {
    return null
  }
  const inScope =
    !scope.companyId ||
    (scope.companyId.$in
      ? scope.companyId.$in.some((id) => String(id) === companyId)
      : String(scope.companyId) === companyId)
  return inScope ? toObjectId(companyId) : { $in: [] }
}

export const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const roundMoney = (value) => Math.round(Number(value) * 100) / 100

export const isId = (value) => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value)
export const toObjectId = (value) => new mongoose.Types.ObjectId(String(value))

export const idsOf = (list) => (Array.isArray(list) ? list : []).filter(Boolean).map(String)
export const userStoreIds = (user) => idsOf([user?.storeId, ...(user?.assignedStores || [])])

// Balance figures shown everywhere (never negative "available").
export const balanceOf = (limit, now = new Date()) => {
  const limitAmount = Number(limit?.limitAmount || 0)
  const used = Number(limit?.usedAmount || 0)
  const reserved = Number(limit?.reservedAmount || 0)
  const available = roundMoney(limitAmount - used - reserved)
  const expired = Boolean(limit?.validUntil && new Date(limit.validUntil) < now)
  return {
    enabled: Boolean(limit?.enabled),
    limitAmount,
    usedAmount: used,
    reservedAmount: reserved,
    availableAmount: Math.max(available, 0),
    overUsedAmount: available < 0 ? -available : 0,
    usagePercent: limitAmount > 0 ? Math.min(Math.round(((used + reserved) / limitAmount) * 100), 999) : 0,
    validUntil: limit?.validUntil || null,
    neverExpires: !limit?.validUntil,
    expired,
  }
}

// Stores a user may see limits and requests of (role scope).
export const storeScopeFilter = (actor) => {
  if (actor.role === ROLE.SUPER_ADMIN || actor.role === ROLE.ACCOUNTS_USER) {
    return {}
  }
  if (actor.role === ROLE.SUB_ADMIN) {
    return { companyId: { $in: companyIdsOf(actor).map(toObjectId) } }
  }
  if (actor.role === ROLE.COMPANY_ADMIN) {
    return actor.companyId ? { companyId: toObjectId(actor.companyId) } : null
  }
  const stores = userStoreIds(actor)
  return stores.length ? { storeId: { $in: stores.map(toObjectId) } } : null
}

export const canSeeStore = (actor, store) => {
  if (!store) {
    return false
  }
  if (actor.role === ROLE.SUPER_ADMIN || actor.role === ROLE.ACCOUNTS_USER) {
    return true
  }
  if (actor.role === ROLE.SUB_ADMIN) {
    return canAccessCompany(actor, store.companyId)
  }
  if (actor.role === ROLE.COMPANY_ADMIN) {
    return String(actor.companyId) === String(store.companyId)
  }
  return userStoreIds(actor).includes(String(store._id || store.storeId))
}

// Only Super Admin sets the limit amount, validity and alerts.
export const canSetLimit = (actor) => actor?.role === ROLE.SUPER_ADMIN

// Roles that never raise limit requests: Super Admin (sets the limit
// directly), Accounts User (finance view only) and Technician (no sales).
const NO_REQUEST_ROLES = new Set([ROLE.SUPER_ADMIN, ROLE.ACCOUNTS_USER, ROLE.TECHNICIAN])

// Any user selling for the store may ask for more (sellers included).
export const canRequestFor = (actor, store) =>
  !NO_REQUEST_ROLES.has(actor?.role) && canSeeStore(actor, store)

// Manager / Admin Manager of that store, Sub Admin of its company, Super Admin.
export const canDecideFor = (actor, store) => {
  if (actor?.role === ROLE.SUPER_ADMIN) {
    return true
  }
  if (actor?.role === ROLE.SUB_ADMIN) {
    return canAccessCompany(actor, store.companyId)
  }
  if (actor?.role === ROLE.MANAGER || actor?.role === ROLE.ADMIN_MANAGER) {
    return (
      String(actor.companyId) === String(store.companyId) &&
      userStoreIds(actor).includes(String(store._id || store.storeId))
    )
  }
  return false
}
