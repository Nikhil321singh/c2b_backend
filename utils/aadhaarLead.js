import mongoose from 'mongoose'
import leadsModel from '../models/leadsModel.js'
import UsersModel from '../models/UsersModel.js'
import { canAccessCompany } from './companyAccess.js'

const sameId = (a, b) => Boolean(a && b) && String(a) === String(b)

// Returns the lead id only when the signed-in user may act on that lead (own
// lead, own store or a company they can access), otherwise null. Used before
// an Aadhaar verification is linked to a lead.
export const findAccessibleLeadId = async (req, leadId) => {
  if (!leadId || !mongoose.Types.ObjectId.isValid(leadId)) {
    return null
  }
  const lead = await leadsModel
    .findById(leadId)
    .select('userId storeId companyId')
    .lean()
  if (!lead) {
    return null
  }
  if (sameId(lead.userId, req.userId) || sameId(lead.storeId, req.storeId)) {
    return lead._id
  }
  const user = await UsersModel.findById(req.userId)
    .select('role companyId assignedCompanies')
    .lean()
  return user && canAccessCompany(user, lead.companyId) ? lead._id : null
}
