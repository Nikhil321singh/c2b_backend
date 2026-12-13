// Shared constants and small helpers for store payment requests.
import { ROLES } from '../../middlewares/rbac.js'

export const STORE_PAYMENT_MODES = {
  COMPANY_ACCOUNTS: 'COMPANY_ACCOUNTS',
  MANAGER_FUNDS: 'MANAGER_FUNDS',
  PREPAID_DEFERRED: 'PREPAID_DEFERRED',
}

export const STORE_PAYMENT_STATUSES = {
  REQUESTED: 'PAYMENT_REQUESTED',
  FLAGGED: 'FLAGGED',
  DONE: 'PAYMENT_DONE',
}

export const LOT_STATUS = {
  REQUESTED: 'Payment Requested',
  FLAGGED: 'Flagged',
  DONE: 'Payment Done',
}

// A lead whose store payment is done is "Completed", as in the original
// pickup flow (reports and the Pickup & Cancel list rely on it). The lot
// itself keeps "Payment Done".
export const LEAD_COMPLETED_STATUS = 'Completed'

export const CLAIM_STATUS = 'PROCESSING'

// Roles that work on store payments of every company and store (no company
// limit): Super Admin and, by business decision, Accounts User.
export const ALL_COMPANY_ROLES = new Set([ROLES.SUPER_ADMIN, ROLES.ACCOUNTS_USER])

// Roles limited to their own (or assigned) stores.
export const STORE_SCOPED_ROLES = [ROLES.STORE_ADMIN, ROLES.MANAGER, 'Admin']

export class StorePaymentError extends Error {
  constructor(message, statusCode = 400) {
    super(message)
    this.statusCode = statusCode
  }
}

export const toId = (value) => String(value?._id || value || '')
export const uniqueIds = (values) => [...new Set((values || []).map(String))]
export const escapeHtml = (value) =>
  String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')

export const actorStoreIds = (actor) =>
  uniqueIds([actor.storeId, ...(actor.assignedStores || [])].filter(Boolean))

export const createHistory = (action, actorId, fromStatus, toStatus, remarks = '') => ({
  action,
  performedBy: actorId,
  fromStatus,
  toStatus,
  remarks,
  timestamp: new Date(),
})
