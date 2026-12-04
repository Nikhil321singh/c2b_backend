// Company tabs on Customer Payouts and Store Payments:
//   tab=focus  -> only the focus company (Radical Retail Pvt Ltd by default)
//   tab=others -> every company except the focus company
//   no tab     -> no change
// The company is found by its code, which is the same in every environment
// (its database id is not). The tab is added on top of the user's own company
// limits, so it can only narrow what they see, never widen it.
import companyModel from '../models/companyModel.js'

export const FOCUS_COMPANY_CODE = process.env.FOCUS_COMPANY_CODE || 'COMPRRPL5'
export const COMPANY_TABS = ['focus', 'others']

export const findFocusCompany = async () => {
  try {
    return await companyModel
      .findOne({ companyCode: FOCUS_COMPANY_CODE })
      .select('name companyCode')
      .lean()
  } catch {
    return null
  }
}

// Adds a condition without replacing any companyId limit already in the filter.
const addCondition = (filter, condition) => {
  filter.$and = [...(filter.$and || []), condition]
}

export const applyCompanyTab = async (filter, tab) => {
  if (!COMPANY_TABS.includes(tab)) {
    return filter
  }
  const focus = await findFocusCompany()
  if (tab === 'focus') {
    addCondition(filter, { companyId: focus ? focus._id : { $in: [] } })
  } else if (focus) {
    addCondition(filter, { companyId: { $ne: focus._id } })
  }
  return filter
}

// For the screen: the focus company's name for the tab label.
export const focusCompanyInfo = async () => {
  const focus = await findFocusCompany()
  return focus
    ? { id: String(focus._id), name: focus.name, code: focus.companyCode }
    : { id: '', name: '', code: FOCUS_COMPANY_CODE }
}
