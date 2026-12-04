// Which companies a user may see and act on.
//
//   Super Admin, Accounts User -> every company
//   Sub Admin                  -> only the companies Super Admin assigned
//                                 (user.assignedCompanies)
//   everyone else              -> their own company (user.companyId)
//
// A Sub Admin has Super Admin's powers, but only inside the assigned
// companies. Settings shared by every company (brands, models, base / grade
// pricing, bonus slabs, data erasure, creating companies, creating Super
// Admin / Sub Admin / Accounts User) stay Super Admin only.
import mongoose from 'mongoose'

export const SUPER_ADMIN = 'Super Admin'
export const SUB_ADMIN = 'Sub Admin'
export const ACCOUNTS_USER = 'Accounts User'

// Roles that see every company.
export const ALL_COMPANY_ROLES = new Set([SUPER_ADMIN, ACCOUNTS_USER])

// Roles only Super Admin may create, assign, edit, enable / disable or delete.
export const SUPER_ADMIN_MANAGED_ROLES = new Set([SUPER_ADMIN, SUB_ADMIN, ACCOUNTS_USER])

export const isSubAdmin = (user) => user?.role === SUB_ADMIN
export const seesAllCompanies = (user) => ALL_COMPANY_ROLES.has(user?.role)

const asId = (value) => {
  const id = value && value._id ? value._id : value
  return id ? String(id) : ''
}
const isObjectId = (value) => mongoose.Types.ObjectId.isValid(value) && /^[a-f\d]{24}$/i.test(value)

// Company ids (strings) the user is limited to; null means "every company".
export const companyIdsOf = (user) => {
  if (!user || seesAllCompanies(user)) {
    return null
  }
  if (isSubAdmin(user)) {
    const ids = (user.assignedCompanies || []).map(asId).filter(Boolean)
    return [...new Set(ids)]
  }
  const own = asId(user.companyId)
  return own ? [own] : []
}

export const canAccessCompany = (user, companyId) => {
  const allowed = companyIdsOf(user)
  if (allowed === null) {
    return true
  }
  return allowed.includes(asId(companyId))
}

// Value for a `companyId` field in a MongoDB filter, or undefined for "no
// limit". An empty list matches nothing.
export const companyFilterValue = (user) => {
  const allowed = companyIdsOf(user)
  if (allowed === null) {
    return undefined
  }
  const ids = allowed.filter(isObjectId).map((id) => new mongoose.Types.ObjectId(id))
  return ids.length === 1 && !isSubAdmin(user) ? ids[0] : { $in: ids }
}

// Narrows a requested company to what the user may see:
//   nothing requested -> the user's limit (undefined when unlimited)
//   allowed company   -> that company
//   other company     -> { $in: [] } (matches nothing)
export const narrowCompany = (user, requestedId) => {
  if (!requestedId) {
    return companyFilterValue(user)
  }
  if (typeof requestedId !== 'string' || !isObjectId(requestedId)) {
    return { $in: [] }
  }
  return canAccessCompany(user, requestedId)
    ? new mongoose.Types.ObjectId(requestedId)
    : { $in: [] }
}

// Super Admin, or a Sub Admin acting inside an assigned company.
export const actsAsSuperAdminFor = (user, companyId) =>
  user?.role === SUPER_ADMIN || (isSubAdmin(user) && canAccessCompany(user, companyId))
