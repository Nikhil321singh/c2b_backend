// Edit-user rules for the user registry: who may edit whom, which fields
// each editor may change, role / company / store checks, and the save step.
import { readStatusValue } from '../utils/accountStatus.js'
import userRegistry from '../models/UsersModel.js'
import mongoose from 'mongoose'
import companyModel from '../models/companyModel.js'
import storeModel from '../models/storeModel.js'
import leads from '../models/leadsModel.js'
import { diffRecord } from '../utils/changeAudit.js'
import { canAccessCompany, isSubAdmin } from '../utils/companyAccess.js'
import {
  roleAdminManager,
  roleCompanyAdmin,
  roleAccountsUser,
  superAdmin,
  roleSubAdmin,
  USER_ROLES,
  ERROR_MSGS,
} from './userRegistryConstants.js'

// Roles each editor may NOT edit. Company Admin and Admin Manager only edit
// users below them in their own company; Super Admin, Sub Admin and Accounts
// User accounts are managed by Super Admin only.
export const LIMITED_EDITOR_ROLES = new Set([roleCompanyAdmin, roleAdminManager])
export const ROLES_ABOVE_EDITOR = {
  [roleCompanyAdmin]: new Set([superAdmin, roleSubAdmin, roleAccountsUser, roleCompanyAdmin]),
  [roleAdminManager]: new Set([
    superAdmin,
    roleSubAdmin,
    roleAccountsUser,
    roleCompanyAdmin,
    roleAdminManager,
  ]),
}

export const idsOf = (list) => (Array.isArray(list) ? list : []).filter(Boolean).map(String)

// Admin Manager: users they created, or users working in one of their stores.
export const inAdminManagerStores = (loggedInUser, existingUser) => {
  if (existingUser.createdBy && String(existingUser.createdBy) === String(loggedInUser._id)) {
    return true
  }
  const mine = new Set(idsOf(loggedInUser.assignedStores))
  const theirs = [...idsOf(existingUser.assignedStores), ...idsOf([existingUser.storeId])]
  return theirs.length > 0 && theirs.every((storeId) => mine.has(storeId))
}

// Helper to check edit permissions
export const checkEditPermission = (loggedInUser, existingUser) => {
  // Super Admin can edit anyone
  if (loggedInUser.role === superAdmin) {
    return null
  }

  // Only Super Admin edits an Accounts User, a Sub Admin or a Super Admin.
  if (existingUser.role === roleAccountsUser) {
    return ERROR_MSGS.ACCOUNTS_USER_SUPER_ADMIN_ONLY
  }
  if (existingUser.role === roleSubAdmin || existingUser.role === superAdmin) {
    return ERROR_MSGS.SUB_ADMIN_SUPER_ADMIN_ONLY
  }

  // Sub Admin: any user of the assigned companies.
  if (isSubAdmin(loggedInUser)) {
    return canAccessCompany(loggedInUser, existingUser.companyId)
      ? null
      : ERROR_MSGS.OTHER_COMPANY
  }

  if (!LIMITED_EDITOR_ROLES.has(loggedInUser.role)) {
    return 'You are not allowed to edit users'
  }

  // Company Admin / Admin Manager: own company only, always (having created
  // the user earlier does not reach into another company).
  if (
    !existingUser.companyId ||
    String(existingUser.companyId) !== String(loggedInUser.companyId)
  ) {
    return 'Cannot edit user from another company'
  }
  if (String(existingUser._id) === String(loggedInUser._id)) {
    return 'You cannot edit your own account here; ask your administrator'
  }
  if (ROLES_ABOVE_EDITOR[loggedInUser.role].has(existingUser.role)) {
    return `A ${loggedInUser.role} cannot edit a ${existingUser.role}`
  }
  if (loggedInUser.role === roleAdminManager && !inAdminManagerStores(loggedInUser, existingUser)) {
    return 'You can only edit users of your stores'
  }

  return null
}

// Helper to validate assigned stores for user edit
export const validateEditAssignedStores = async (assignedStores, companyId) => {
  if (assignedStores === undefined) {
    return null
  }

  if (!Array.isArray(assignedStores)) {
    return 'assignedStores must be an array'
  }

  if (assignedStores.length > 0) {
    const validAssignedStores = assignedStores.filter(
      (id) => id && typeof id === 'string' && mongoose.Types.ObjectId.isValid(id)
    )

    if (validAssignedStores.length !== assignedStores.length) {
      return 'assignedStores contains invalid store IDs'
    }

    const stores = await storeModel.find({
      _id: { $in: validAssignedStores },
      companyId: companyId,
    })

    if (stores.length !== assignedStores.length) {
      return 'Some assigned stores do not belong to this company or do not exist'
    }
  }

  return null
}

// Helper to validate storeId for user edit
export const validateEditStoreId = (storeId, updateData) => {
  if (storeId === undefined) {
    return null
  }
  if (storeId === '' || storeId === null) {
    updateData.storeId = null // Allow clearing the storeId
    return null
  }
  if (typeof storeId !== 'string' || !mongoose.Types.ObjectId.isValid(storeId)) {
    return 'Invalid storeId format'
  }
  return null
}

// Sub Admin's companies: a non-empty list of existing company ids. Returns
// { ids } (strings, no duplicates) or { error }.
export const validateSubAdminCompanies = async (assignedCompanies) => {
  if (!Array.isArray(assignedCompanies) || assignedCompanies.length === 0) {
    return { error: ERROR_MSGS.SUB_ADMIN_COMPANIES_REQUIRED }
  }
  const ids = [...new Set(assignedCompanies.map((id) => (typeof id === 'string' ? id.trim() : '')))]
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id) || !/^[a-f\d]{24}$/i.test(id))) {
    return { error: ERROR_MSGS.SUB_ADMIN_COMPANY_NOT_FOUND }
  }
  const found = await companyModel.countDocuments({ _id: { $in: ids } })
  if (found !== ids.length) {
    return { error: ERROR_MSGS.SUB_ADMIN_COMPANY_NOT_FOUND }
  }
  return { ids }
}

// Fields each editor may change. Company Admin and Admin Manager: store,
// reporting manager and contact details only. Super Admin and Sub Admin may
// also change email, role and company (a move). Anything else in the body
// (status, password, tokens, createdBy ...) is never written here.
export const CONTACT_EDIT_FIELDS = [
  'firstName',
  'lastName',
  'phoneNumber',
  'city',
  'state',
  'address',
  'pincode',
  'managerName',
  'storeId',
  'assignedStores',
]
export const PRIVILEGED_EDIT_FIELDS = ['email', 'role', 'grestMember', 'companyId', 'assignedCompanies']
// Active / inactive: anyone who may edit the user may change it, except on
// their own account.
export const STATUS_FIELD = 'status'
// A change of any of these is a move and needs an explicit confirmation.
export const MOVE_FIELDS = new Set(['companyId', 'storeId', 'assignedStores'])
// A change of any of these changes what the user can reach: their sessions end
// so the next sign-in carries only the new access.
export const SCOPE_FIELDS = new Set([...MOVE_FIELDS, 'role', 'assignedCompanies', STATUS_FIELD])
export const EDIT_TARGET_SELECT = '-password -refreshToken -refreshTokenExpiry'
export const SAFE_USER_SELECT = '-password -refreshToken -refreshTokenExpiry -tokenVersion'

export const pickFields = (body, fields) =>
  fields.reduce((picked, field) => {
    if (body[field] !== undefined) {
      picked[field] = body[field]
    }
    return picked
  }, {})

export const isHexId = (id) => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id)
export const isConfirmed = (value) => value === true || value === 'true'

// Privileged fields a Company Admin / Admin Manager tried to change (the form
// sends them unchanged, so only a real difference is refused).
export const refusedChanges = async (existingUser, body) => {
  const tried = pickFields(body, PRIVILEGED_EDIT_FIELDS)
  if (typeof tried.email === 'string' && typeof existingUser.email === 'string') {
    if (tried.email.trim().toLowerCase() === existingUser.email.trim().toLowerCase()) {
      delete tried.email
    }
  }
  const changes = await diffRecord(existingUser, tried, Object.keys(tried))
  return changes.map((change) => change.field)
}

// Moving to another company: Super Admin to any company, Sub Admin between
// assigned companies. Stores of the old company never come along.
export const checkCompanyMove = async (loggedInUser, existingUser, updateData, body) => {
  if (updateData.companyId === undefined) {
    return null
  }
  const target = String(updateData.companyId)
  if (target === String(existingUser.companyId)) {
    delete updateData.companyId
    return null
  }
  if (!isHexId(target)) {
    return { status: 422, msg: ERROR_MSGS.INVALID_COMPANY_ID }
  }
  if (isSubAdmin(loggedInUser) && !canAccessCompany(loggedInUser, target)) {
    return { status: 403, msg: ERROR_MSGS.OTHER_COMPANY }
  }
  if (!(await companyModel.exists({ _id: target }))) {
    return { status: 422, msg: 'The chosen company does not exist' }
  }
  if (body.storeId === undefined) {
    updateData.storeId = null
  }
  if (body.assignedStores === undefined) {
    updateData.assignedStores = []
  }
  return null
}

// Stores must belong to the user's (new) company; an Admin Manager may only
// give stores they manage themselves.
export const checkEditStores = async (loggedInUser, updateData, companyId) => {
  const assignedError = await validateEditAssignedStores(updateData.assignedStores, companyId)
  if (assignedError) {
    return { status: 400, msg: assignedError }
  }
  const storeIdError = validateEditStoreId(updateData.storeId, updateData)
  if (storeIdError) {
    return { status: 400, msg: storeIdError }
  }
  if (updateData.storeId) {
    const store = await storeModel.exists({ _id: updateData.storeId, companyId })
    if (!store) {
      return { status: 400, msg: 'The chosen store does not belong to this company' }
    }
  }
  if (loggedInUser.role === roleAdminManager) {
    const mine = new Set(idsOf(loggedInUser.assignedStores))
    const given = [...idsOf(updateData.assignedStores), ...idsOf([updateData.storeId])]
    if (given.some((storeId) => !mine.has(storeId))) {
      return { status: 403, msg: 'You can only assign stores you manage' }
    }
  }
  return null
}

// Sub Admin companies: required while the user is (or becomes) a Sub
// Admin, cleared when they stop being one. Super Admin only.
export const applySubAdminCompanies = async (loggedInUser, existingUser, updateData, body) => {
  const { role } = updateData
  if (loggedInUser.role !== superAdmin) {
    delete updateData.assignedCompanies
  }
  const finalRole = role || existingUser.role
  if (finalRole === roleSubAdmin) {
    const changing = role === roleSubAdmin && existingUser.role !== roleSubAdmin
    if (changing || body.assignedCompanies !== undefined) {
      const checked = await validateSubAdminCompanies(body.assignedCompanies)
      if (checked.error) {
        return { status: 422, msg: checked.error }
      }
      updateData.assignedCompanies = checked.ids
      updateData.companyId = checked.ids[0]
      updateData.storeId = null
      updateData.assignedStores = []
    } else {
      delete updateData.companyId
    }
  } else if (existingUser.role === roleSubAdmin) {
    updateData.assignedCompanies = []
  }
  return null
}

// Role rules (unchanged) and the Sub Admin company list.
export const checkEditRole = async (loggedInUser, existingUser, updateData, body) => {
  const { role } = updateData
  if (role && !USER_ROLES.includes(role)) {
    return { status: 422, msg: 'Cannot Assign This Role Out of Scope' }
  }
  if (role === roleAccountsUser && role !== existingUser.role && loggedInUser.role !== superAdmin) {
    return { status: 403, msg: ERROR_MSGS.ACCOUNTS_USER_SUPER_ADMIN_ONLY }
  }
  if (role === roleSubAdmin && role !== existingUser.role && loggedInUser.role !== superAdmin) {
    return { status: 403, msg: ERROR_MSGS.SUB_ADMIN_SUPER_ADMIN_ONLY }
  }
  return applySubAdminCompanies(loggedInUser, existingUser, updateData, body)
}

// Old company data stays with the old company: leads that only point at the
// user (no company / store of their own) are pinned to the old company and
// store before the user moves, so they do not follow the user.
export const pinLeadsToOldScope = async (existingUser, changedFields) => {
  if (changedFields.has('companyId') && existingUser.companyId) {
    await leads.updateMany(
      { userId: existingUser._id, companyId: null },
      { $set: { companyId: existingUser.companyId } },
    )
  }
  if (changedFields.has('storeId') && existingUser.storeId) {
    await leads.updateMany(
      { userId: existingUser._id, storeId: null },
      { $set: { storeId: existingUser.storeId } },
    )
  }
}

// Message after saving when the active / inactive status changed.
export const statusMessage = (changedFields, updatedUser) => {
  if (!changedFields.has(STATUS_FIELD)) {
    return null
  }
  return updatedUser.status === false
    ? 'User is now inactive. They have been signed out and cannot log in until made active again.'
    : 'User is now active and can log in again.'
}

// Loads the user being edited and the editor, and runs the first checks.
// Returns { failure } or { existingUser, loggedInUser }.
export const loadEditUsers = async (body, actorId) => {
  const { userID } = body
  if (!userID || typeof userID !== 'string' || !mongoose.Types.ObjectId.isValid(userID)) {
    return { failure: { status: 422, msg: 'Valid userID is required' } }
  }

  const existingUser = await userRegistry.findById(userID).select(EDIT_TARGET_SELECT).lean()
  if (!existingUser) {
    return { failure: { status: 404, msg: 'User not found, failed to update data' } }
  }

  const loggedInUser = await userRegistry
    .findById(actorId)
    .select('name role companyId assignedCompanies assignedStores')
    .lean()
  if (!loggedInUser) {
    return { failure: { status: 403, msg: ERROR_MSGS.FORBIDDEN_USER_NOT_FOUND } }
  }

  const permissionError = checkEditPermission(loggedInUser, existingUser)
  if (permissionError) {
    return { failure: { status: 403, msg: permissionError } }
  }

  if (body.password !== undefined) {
    return { failure: { status: 422, msg: 'Password cannot be changed here' } }
  }
  return { existingUser, loggedInUser }
}

// Editors other than Super Admin / Sub Admin may change contact fields only.
export const checkRefusedChanges = async (fullEditor, existingUser, body) => {
  if (fullEditor) {
    return null
  }
  const refused = await refusedChanges(existingUser, body)
  return refused.length
    ? { status: 403, msg: `You are not allowed to change: ${refused.join(', ')}` }
    : null
}

// Active / inactive status. Returns a failure, or null after setting it.
export const applyStatusChange = (body, existingUser, loggedInUser, updateData) => {
  if (body.status === undefined) {
    return null
  }
  const status = readStatusValue(body.status)
  if (status === undefined) {
    return { status: 422, msg: 'Status must be active (true) or inactive (false)' }
  }
  const ownAccount = String(existingUser._id) === String(loggedInUser._id)
  if (ownAccount && status === false && existingUser.status !== false) {
    return { status: 403, msg: 'You cannot make your own account inactive' }
  }
  updateData.status = status
  return null
}

// Trims the email (it must be free) and rebuilds the full name.
export const normaliseContactFields = async (updateData, existingUser) => {
  if (typeof updateData.email === 'string') {
    updateData.email = updateData.email.trim()
    const taken = await userRegistry.exists({
      email: updateData.email,
      _id: { $ne: existingUser._id },
    })
    if (taken) {
      return { status: 409, msg: 'Another user already uses this email' }
    }
  }
  if (updateData.firstName !== undefined || updateData.lastName !== undefined) {
    const first = updateData.firstName ?? existingUser.firstName ?? ''
    const last = updateData.lastName ?? existingUser.lastName ?? ''
    updateData.name = `${first} ${last}`.trim()
  }
  return null
}

// Only fields that really changed are written. A change of access signs
// the user out.
export const buildUserUpdate = (updateData, changedFields, lastChange) => {
  const set = Object.fromEntries(
    Object.entries(updateData).filter(([field]) => changedFields.has(field)),
  )
  set.lastChange = lastChange
  const update = { $set: set }
  const scopeChanged = [...changedFields].some((field) => SCOPE_FIELDS.has(field))
  if (scopeChanged) {
    update.$inc = { tokenVersion: 1 }
    update.$unset = { refreshToken: 1, refreshTokenExpiry: 1 }
  }
  return { update, scopeChanged }
}

// Saved only if nobody changed the user since it was read.
export const saveUserIfUnchanged = (existingUser, update) => {
  const filter = { _id: existingUser._id }
  if (existingUser.updatedAt) {
    filter.updatedAt = existingUser.updatedAt
  }
  return userRegistry
    .findOneAndUpdate(filter, update, { new: true, runValidators: true })
    .select(SAFE_USER_SELECT)
}

export const editSuccessMessage = (changedFields, updatedUser, scopeChanged) =>
  statusMessage(changedFields, updatedUser) ||
  (scopeChanged
    ? 'User updated. They must sign in again to use their new access.'
    : 'Successfully updated user data')

export const sendFailure = (res, failure) => res.status(failure.status).json({ msg: failure.msg })

// Super Admin / Sub Admin may change every field; others contact fields only.
export const editableFields = (fullEditor) =>
  fullEditor ? [...CONTACT_EDIT_FIELDS, ...PRIVILEGED_EDIT_FIELDS] : CONTACT_EDIT_FIELDS

// A company / store move must be confirmed first.
export const moveNeedsConfirmation = (isMove, body) => isMove && !isConfirmed(body.confirmed)
