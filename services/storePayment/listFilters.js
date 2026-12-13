// Filters for the store payment list: role scope, query filters and the
// store / company options shown in the list filters.
import mongoose from 'mongoose'
import devicesLotModel from '../../models/devicesLotModel.js'
import storeModel from '../../models/storeModel.js'
import companyModel from '../../models/companyModel.js'
import { ROLES } from '../../middlewares/rbac.js'
import { canAccessCompany, companyFilterValue } from '../../utils/companyAccess.js'
import {
  ALL_COMPANY_ROLES,
  CLAIM_STATUS,
  STORE_PAYMENT_MODES,
  STORE_PAYMENT_STATUSES,
  STORE_SCOPED_ROLES,
  StorePaymentError,
  actorStoreIds,
} from './common.js'

const LIST_STATUS_VALUES = [
  ...Object.values(STORE_PAYMENT_STATUSES),
  CLAIM_STATUS,
]
const OBJECT_ID_TEXT = /^[a-f\d]{24}$/i
const DATE_ONLY_TEXT = /^\d{4}-\d{2}-\d{2}$/

const knownValue = (value, allowed) =>
  typeof value === 'string' && allowed.includes(value) ? value : null

const plainId = (value) =>
  typeof value === 'string' && OBJECT_ID_TEXT.test(value.trim())
    ? value.trim()
    : null

const applyRoleScope = (filter, actor) => {
  // Super Admin and Accounts User see every company's store payments.
  if (actor.role === ROLES.SUB_ADMIN) {
    filter.companyId = companyFilterValue(actor)
  } else if (!ALL_COMPANY_ROLES.has(actor.role)) {
    filter.companyId = actor.companyId
  }
  if (STORE_SCOPED_ROLES.includes(actor.role)) {
    filter.storeId = { $in: actorStoreIds(actor) }
  }
}

const applyKnownValueFilters = (filter, query) => {
  // Only known values are used; anything else (including query operators
  // such as status[$ne]=) is ignored.
  const status = knownValue(query.status, LIST_STATUS_VALUES)
  if (status) {
    filter.paymentStatus = status
  }
  const mode = knownValue(query.paymentMode, Object.values(STORE_PAYMENT_MODES))
  if (mode) {
    filter.paymentMode = mode
  }
}

// Company: Super Admin / Accounts User may pick any company. Other roles
// stay on their own company; picking another one shows nothing.
const applyPickedCompany = (filter, actor, query) => {
  const pickedCompany = plainId(query.companyId)
  if (!pickedCompany) {
    return
  }
  const isSubAdmin = actor.role === ROLES.SUB_ADMIN
  if (
    ALL_COMPANY_ROLES.has(actor.role) ||
    (isSubAdmin && canAccessCompany(actor, pickedCompany))
  ) {
    filter.companyId = new mongoose.Types.ObjectId(pickedCompany)
  } else if (isSubAdmin || String(actor.companyId) !== pickedCompany) {
    filter.companyId = { $in: [] }
  }
}

const applyStoreFilter = (filter, actor, query) => {
  if (!query.storeId) {
    return
  }
  if (!mongoose.Types.ObjectId.isValid(query.storeId)) {
    throw new StorePaymentError('Invalid store ID')
  }
  if (
    STORE_SCOPED_ROLES.includes(actor.role) &&
    !actorStoreIds(actor).includes(String(query.storeId))
  ) {
    throw new StorePaymentError('Cannot filter another store', 403)
  }
  filter.storeId = query.storeId
}

export const buildListScope = (actor, query) => {
  // Lots handed to logistics from Customer Payouts are already settled with
  // the customer; they are not store payment requests.
  const filter = { source: { $ne: 'PAYOUT' } }
  applyRoleScope(filter, actor)
  applyKnownValueFilters(filter, query)
  applyPickedCompany(filter, actor, query)
  applyStoreFilter(filter, actor, query)
  return filter
}

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A YYYY-MM-DD day from the date picker is a day in India time (the server
// clock may be UTC). Other date texts keep the server-clock behaviour.
const isDayText = (value) => typeof value === 'string' && DATE_ONLY_TEXT.test(value)

const startOfDay = (value) => {
  if (isDayText(value)) {
    return new Date(`${value}T00:00:00.000+05:30`)
  }
  const date = new Date(value)
  date.setHours(0, 0, 0, 0)
  return date
}

const endOfDay = (value) => {
  if (isDayText(value)) {
    return new Date(`${value}T23:59:59.999+05:30`)
  }
  const date = new Date(value)
  date.setHours(23, 59, 59, 999)
  return date
}

// Only text dates count; days that do not exist (2026-02-30) are refused.
const isValidDate = (value) => {
  if (typeof value !== 'string' || !value.trim()) {
    return false
  }
  if (isDayText(value)) {
    const check = new Date(`${value}T00:00:00.000Z`)
    return !Number.isNaN(check.getTime()) && check.toISOString().slice(0, 10) === value
  }
  return !Number.isNaN(new Date(value).getTime())
}

const applyDateRange = (filter, field, fromValue, toValue, label) => {
  if (!fromValue && !toValue) {
    return
  }
  if (!isValidDate(fromValue) || !isValidDate(toValue)) {
    throw new StorePaymentError(`${label}: choose both a valid from and to date`)
  }
  if (startOfDay(fromValue) > endOfDay(toValue) || new Date(fromValue) > new Date(toValue)) {
    throw new StorePaymentError(`${label}: from date must be before to date`)
  }
  filter[field] = { $gte: startOfDay(fromValue), $lte: endOfDay(toValue) }
}

// Optional filters used by the Store Requests tab on Customer Payouts: only
// real payment requests (older pickup lots have no paymentMode), lot number
// search, request date range and store region.
export const applyRequestFilters = async (filter, query) => {
  if (query.requestsOnly === 'true') {
    filter.paymentMode = { $exists: true }
  }
  // Lot code, store name or exact amount, over every request the user may see.
  const search = typeof query.search === 'string' ? query.search.trim() : ''
  if (search) {
    const pattern = { $regex: escapeRegex(search.slice(0, 50)), $options: 'i' }
    const matchedStores = await storeModel
      .find({ storeName: pattern })
      .select('_id')
      .limit(500)
      .lean()
    // "₹1,500" or "1500" also finds requests of exactly that amount.
    const amountText = search.replace(/[₹,\s]/g, '')
    const amount = Number(amountText)
    filter.$or = [
      { uniqueCode: pattern },
      ...(amountText && Number.isFinite(amount) ? [{ totalAmount: amount }] : []),
      ...(matchedStores.length
        ? [{ storeId: { $in: matchedStores.map((store) => store._id) } }]
        : []),
    ]
  }
  applyDateRange(filter, 'createdAt', query.fromDate, query.toDate, 'Request date')
  applyDateRange(filter, 'paidAt', query.paidFrom, query.paidTo, 'Paid-on date')
  const region = typeof query.region === 'string' ? query.region.trim() : ''
  if (region) {
    const regionStores = await storeModel
      .find({ region: { $regex: `^${escapeRegex(region)}$`, $options: 'i' } })
      .select('_id')
      .lean()
    const regionIds = regionStores.map((store) => String(store._id))
    // Keep any store restriction already applied (role scope or store filter).
    const current = filter.storeId
    let allowed = regionIds
    if (current?.$in) {
      const scoped = new Set(current.$in.map(String))
      allowed = regionIds.filter((id) => scoped.has(id))
    } else if (current) {
      allowed = regionIds.filter((id) => id === String(current))
    }
    filter.storeId = { $in: allowed.map((id) => new mongoose.Types.ObjectId(id)) }
  }
}

// Stores (with region) that have requests the user may see, for the filters.
export const listStoreOptions = async (actor) => {
  const scope = buildListScope(actor, {})
  scope.paymentMode = { $exists: true }
  const storeIds = await devicesLotModel.distinct('storeId', scope)
  if (storeIds.length === 0) {
    return []
  }
  return storeModel
    .find({ _id: { $in: storeIds } })
    .select('storeName region companyId')
    .sort({ storeName: 1 })
    .lean()
}

// Companies that have requests, for the Company filter. Only Super Admin and
// Accounts User see every company, so only they get the list.
export const canPickCompany = (actor) =>
  ALL_COMPANY_ROLES.has(actor.role) || actor.role === ROLES.SUB_ADMIN

export const listCompanyOptions = async (actor) => {
  if (!canPickCompany(actor)) {
    return []
  }
  const scope = buildListScope(actor, {})
  scope.paymentMode = { $exists: true }
  const companyIds = (await devicesLotModel.distinct('companyId', scope)).filter(Boolean)
  if (companyIds.length === 0) {
    return []
  }
  return companyModel
    .find({ _id: { $in: companyIds } })
    .select('name')
    .sort({ name: 1 })
    .lean()
}
