// Change history of users, companies and stores (who changed what, when and why).
import mongoose from 'mongoose'
import AuditLog, { AUDIT_ENTITY_TYPES } from '../models/auditLogModel.js'
import UsersModel from '../models/UsersModel.js'
import { companyIdsOf, isSubAdmin, SUPER_ADMIN } from '../utils/companyAccess.js'
import { safeLog } from '../utils/piiMasking.js'

const MAX_LIMIT = 100
const COMPANY_ROLES = new Set(['Company Admin', 'Admin Manager'])

// Which entries the reader may see: Super Admin all; Sub Admin those of the
// assigned companies; Company Admin / Admin Manager those of their company.
const scopeFor = (reader) => {
  if (reader.role === SUPER_ADMIN) {
    return {}
  }
  if (isSubAdmin(reader)) {
    return { companyIds: { $in: companyIdsOf(reader).map((id) => new mongoose.Types.ObjectId(id)) } }
  }
  if (COMPANY_ROLES.has(reader.role) && reader.companyId) {
    return { companyIds: reader.companyId }
  }
  return null
}

const isId = (value) => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value)

const list = async (req, res) => {
  try {
    const reader = await UsersModel.findById(req.userId)
      .select('role companyId assignedCompanies')
      .lean()
    const scope = reader && scopeFor(reader)
    if (!scope) {
      return res.status(403).json({ message: 'You are not allowed to view the change history' })
    }

    const { entityType, entityId } = req.query
    const filter = { ...scope }
    if (entityType !== undefined) {
      if (!AUDIT_ENTITY_TYPES.includes(entityType)) {
        return res.status(422).json({ message: 'entityType must be user, company or store' })
      }
      filter.entityType = entityType
    }
    if (entityId !== undefined) {
      if (!isId(entityId)) {
        return res.status(422).json({ message: 'Invalid entityId' })
      }
      filter.entityId = new mongoose.Types.ObjectId(entityId)
    }

    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1)
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number.parseInt(req.query.limit, 10) || 20))
    const [items, total] = await Promise.all([
      AuditLog.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .select('-ip -userAgent -__v')
        .lean(),
      AuditLog.countDocuments(filter),
    ])
    return res.status(200).json({ items, total, page, limit })
  } catch (error) {
    safeLog.error('Audit log read failed:', error)
    return res.status(500).json({ message: 'Failed to load the change history' })
  }
}

export default { list }
