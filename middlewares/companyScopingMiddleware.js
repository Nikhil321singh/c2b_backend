import UsersModel from '../models/UsersModel.js'
import storeModel from '../models/storeModel.js'
import { ROLES } from './rbac.js'
import { safeLog } from '../utils/piiMasking.js'
import { canAccessCompany, companyIdsOf, isSubAdmin } from '../utils/companyAccess.js'

// Helper to check cross-company access
const checkCrossCompanyAccess = (user, targetCompanyId) => {
  if (!targetCompanyId) {
    return true
  }
  if (user.role === ROLES.SUPER_ADMIN) {
    return true
  }
  // Sub Admin: only the assigned companies (never "any" if none assigned).
  if (isSubAdmin(user)) {
    return canAccessCompany(user, targetCompanyId)
  }
  if (!user.companyId) {
    return true
  }
  return targetCompanyId.toString() === user.companyId.toString()
}

// Helper to apply company filter for non-super-admins
const applyCompanyFilter = async (req, user) => {
  // Super Admin: no filter. Sub Admin: see applySubAdminScope.
  if (user.role === ROLES.SUPER_ADMIN || isSubAdmin(user)) {
    return
  }

  if (user.role === ROLES.COMPANY_ADMIN) {
    req.isCompanyAdminScope = true
    req.query.companyId = user.companyId.toString()
    const companyStores = await storeModel
      .find({ companyId: user.companyId })
      .select('_id')
      .lean()
    req.companyStoreIds = companyStores.map((store) => store._id)
  } else {
    req.query.companyId = user.companyId.toString()
  }
}

// Sub Admin: the companies this request covers (the picked one, already
// checked, or every assigned company) and their stores. Controllers read
// req.subAdminCompanyIds / req.companyStoreIds like for Company Admin.
const applySubAdminScope = async (req, user) => {
  const picked = typeof req.query.companyId === 'string' ? req.query.companyId : ''
  const companyIds = picked ? [picked] : companyIdsOf(user)
  req.subAdminCompanyIds = companyIds
  const companyStores = await storeModel
    .find({ companyId: { $in: companyIds } })
    .select('_id')
    .lean()
  req.companyStoreIds = companyStores.map((store) => store._id)
}

/**
 * Middleware to enforce company-level data scoping
 * Ensures users can only access data belonging to their company
 */
const companyScopingMiddleware = async (req, res, next) => {
  try {
    const userId = req.userId

    if (!userId) {
      return res
        .status(401)
        .json({ message: 'Unauthorized: User not authenticated' })
    }

    const user = await UsersModel.findById(userId)
      .select('companyId role assignedStores assignedCompanies')
      .lean()

    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    if (isSubAdmin(user) && companyIdsOf(user).length === 0) {
      return res
        .status(403)
        .json({ message: 'No company is assigned to this Sub Admin' })
    }

    if (!user.companyId && user.role !== ROLES.SUPER_ADMIN) {
      return res
        .status(403)
        .json({ message: 'User not associated with any company' })
    }

    req.userCompanyId = user.companyId
    req.userRole = user.role
    req.scopeUser = user
    req.assignedStores = user.assignedStores || []

    // Check body companyId
    if (!checkCrossCompanyAccess(user, req.body.companyId)) {
      return res.status(403).json({
        message: 'Forbidden: Cannot access data from another company',
      })
    }

    // Check query companyId
    if (req.query.companyId) {
      if (!checkCrossCompanyAccess(user, req.query.companyId)) {
        return res.status(403).json({
          message: 'Forbidden: Cannot filter by another company',
        })
      }
    } else {
      await applyCompanyFilter(req, user)
    }

    if (isSubAdmin(user)) {
      await applySubAdminScope(req, user)
    }

    return next()
  } catch (error) {
    safeLog.error('Company scoping error:', error)
    return res
      .status(500)
      .json({ message: 'Internal server error in company scoping' })
  }
}

const STORE_FORBIDDEN_MESSAGE = 'Forbidden: You do not have access to this store'

// True when a Sub Admin asks for a store of a company they are not assigned.
const subAdminDeniedStore = async (scopeUser, requestedStoreId) => {
  if (!requestedStoreId || !/^[a-f\d]{24}$/i.test(String(requestedStoreId))) {
    return false
  }
  const store = await storeModel.findById(requestedStoreId).select('companyId').lean()
  return Boolean(store) && !canAccessCompany(scopeUser, store.companyId)
}

const isAssignedStore = (assignedStores, requestedStoreId) =>
  assignedStores.some(
    (storeId) => storeId.toString() === requestedStoreId.toString()
  )

/**
 * Middleware to enforce store-level access control
 * Managers and Technicians can only access their assigned stores
 */
const storeAccessMiddleware = async (req, res, next) => {
  try {
    const userRole = req.userRole
    const assignedStores = req.assignedStores || []
    const requestedStoreId =
      req.params.storeId || req.body.storeId || req.query.storeId

    // Admins and SuperAdmins can access all stores in their company
    if (userRole === ROLES.SUPER_ADMIN) {
      return next()
    }

    // Sub Admin: any store of an assigned company.
    if (userRole === ROLES.SUB_ADMIN) {
      if (await subAdminDeniedStore(req.scopeUser, requestedStoreId)) {
        return res.status(403).json({ message: STORE_FORBIDDEN_MESSAGE })
      }
      return next()
    }

    // Managers and Technicians can only access assigned stores
    if (userRole === 'Manager' || userRole === 'Technician') {
      if (requestedStoreId && !isAssignedStore(assignedStores, requestedStoreId)) {
        return res.status(403).json({ message: STORE_FORBIDDEN_MESSAGE })
      }
      // Attach store filter for list queries
      req.storeFilter = { _id: { $in: assignedStores } }
    }

    return next()
  } catch (error) {
    safeLog.error('Store access control error:', error)
    return res
      .status(500)
      .json({ message: 'Internal server error in store access control' })
  }
}

/**
 * Combined middleware for complete authorization
 */
const authorizeCompanyAndStore = [
  companyScopingMiddleware,
  storeAccessMiddleware,
]

export {
  companyScopingMiddleware,
  storeAccessMiddleware,
  authorizeCompanyAndStore,
}
export default companyScopingMiddleware
