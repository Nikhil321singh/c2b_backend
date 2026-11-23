import leads from '../models/leadsModel.js'
import outstandingLot from '../models/outstandingLotModel.js'
import UsersModel from '../models/UsersModel.js'
import storeModel from '../models/storeModel.js'
import leadLifecycle from '../models/LeadLifecycle.js'
import mongoose from 'mongoose'
import { safeLog } from '../utils/piiMasking.js'
import { ROLES } from '../middlewares/rbac.js'
import { canAccessCompany, isSubAdmin } from '../utils/companyAccess.js'
import {
  LEAD_STATUS,
  OPERATIONAL_STATUSES,
  SALES_STATUSES,
  STATUS_CHANGE_EVENT,
  isCancelledStatus,
  resolveStatus,
} from '../utils/leadStatus.js'
import {
  createStorePaymentRequest,
  StorePaymentError,
} from '../services/storePaymentService.js'

const ISE = 'Internal Server Error, Failed To Create New Lot'
const MSG_DEVICE_IDS_REQUIRED = 'deviceIDs is required'
const MSG_DEVICES_NOT_FOUND = 'One or more devices not found'
const MSG_IN_PAYMENT_WORKFLOW =
  'A selected lead is already in the store payment workflow'
// Leads in these store payment states must not be changed by hand.
const LOCKED_PAYMENT_STATUSES = ['PAYMENT_REQUESTED', 'FLAGGED', 'PAYMENT_DONE']
// A rejected customer payout can never be paid. Every other state is still
// open (a failed or expired payout link can be sent again) or already paid.
const CLOSED_PAYOUT_STATUS = 'REJECTED'
const CALC_PRICE = { $add: ['$price', { $ifNull: ['$bonusPrice', 0] }, { $ifNull: ['$negotiatedAmount', 0] }, { $ifNull: ['$couponDiscount', 0] }] }

/* ---------------------------------- PIPELINES ---------------------------------- */

const baseLookups = [
  {
    $lookup: {
      from: 'users',
      localField: 'userId',
      foreignField: '_id',
      as: 'userData',
    },
  },
  { $unwind: '$userData' },
  {
    $lookup: {
      from: 'models',
      localField: 'modelId',
      foreignField: '_id',
      as: 'modelData',
    },
  },
  { $unwind: '$modelData' },
  {
    $lookup: {
      from: 'categories',
      localField: 'modelData.type',
      foreignField: 'categoryCode',
      as: 'categoryInfo',
    },
  },
  { $unwind: { path: '$categoryInfo', preserveNullAndEmptyArrays: true } },
  {
    $lookup: {
      from: 'documents',
      localField: 'documentId',
      foreignField: '_id',
      as: 'docData',
    },
  },
  { $unwind: '$docData' },
  {
    $lookup: {
      from: 'stores',
      localField: 'storeId',
      foreignField: '_id',
      as: 'storeData',
    },
  },
  {
    $unwind: {
      path: '$storeData',
      preserveNullAndEmptyArrays: true,
    },
  },
  { $sort: { updatedAt: -1 } },
]

const getProjectionPipeline = (page = 0, limit = 1000) => {
  const skip = page * limit

  return [
    {
      $project: {
        is_selled: 1,
        status: 1,
        modelId: 1,
        storage: 1,
        ram: 1,
        price: CALC_PRICE,
        finalPrice: CALC_PRICE,
        createdAt: 1,
        updatedAt: 1,
        modelName: '$modelData.name',
        ramConfig: '$modelData.config',
        location: '$storeData.region',
        imei: '$docData.IMEI',
        reason: 1,
        category: '$categoryInfo.categoryName',
        QNA: 1,
        storeDetails: {
          storeId: '$storeData._id',
          storeName: '$storeData.storeName',
          region: '$storeData.region',
          address: '$storeData.address',
          phone: '$storeData.phone',
        },
      },
    },
    {
      $facet: {
        metadata: [
          { $count: 'totalCount' },
          {
            $addFields: {
              page: page,
              limit: limit,
            },
          },
        ],
        documents: [{ $skip: skip }, { $limit: limit }],
      },
    },
    {
      $project: {
        documents: 1,
        count: { $arrayElemAt: ['$metadata.totalCount', 0] },
        page: { $arrayElemAt: ['$metadata.page', 0] },
        limit: { $arrayElemAt: ['$metadata.limit', 0] },
      },
    },
  ]
}

/* ---------------------------------- HELPERS ---------------------------------- */

const buildEarlyMatch = (user, req, extra = {}) => {
  const statusQuery =
    typeof req.query.status === 'string' ? req.query.status.trim() : ''

  const earlyMatch = {
    is_selled: true,
    // Cancelled leads stay out of the active pickup list. They are returned
    // only when the Cancelled tab or filter asks for them.
    status: isCancelledStatus(statusQuery)
      ? LEAD_STATUS.CANCELLED
      : {
          $nin: [
            'Pending',
            'Completed',
            'Payment Requested',
            'Flagged',
            'Payment Done',
            LEAD_STATUS.CANCELLED,
          ],
        },
    documentId: { $exists: true, $ne: null },
    storeId: { $exists: true, $ne: null },
  }

  // Sub Admin: always the assigned companies' stores (an empty list matches
  // nothing).
  if (user.role === ROLES.SUB_ADMIN) {
    earlyMatch.storeId = {
      $in: (req.companyStoreIds || []).map((id) => new mongoose.Types.ObjectId(id)),
    }
  }

  if (user.role === ROLES.COMPANY_ADMIN && req.companyStoreIds?.length) {
    earlyMatch.storeId = {
      $in: req.companyStoreIds.map((id) => new mongoose.Types.ObjectId(id)),
    }
  }

  if (user.role === ROLES.SUPER_ADMIN || user.role === ROLES.SUB_ADMIN) {
    const { region, storeName } = req.query

    if (!region && !storeName && !extra.search) {
      const date = new Date()
      date.setDate(date.getDate() - 30)
      earlyMatch.createdAt = { $gte: date }
    }
  }

  return earlyMatch
}

const escapeRegex = (str) => {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const getCommonFilters = (req) => {
  const conditions = []
  if (req.query.region) {
    conditions.push({
      'storeData.region': new RegExp(
        `^${escapeRegex(req.query.region.trim())}$`,
        'i',
      ),
    })
  }
  if (req.query.storeName) {
    conditions.push({
      'storeData.storeName': new RegExp(
        `^${escapeRegex(req.query.storeName.trim())}$`,
        'i',
      ),
    })
  }
  return conditions
}

const getStoreConditions = (user) => {
  if (
    (user.role === ROLES.ADMIN_MANAGER ||
      user.role === ROLES.MANAGER ||
      user.role === ROLES.TECHNICIAN) &&
    user.assignedStores?.length
  ) {
    return [
      {
        'storeData._id': {
          $in: user.assignedStores.map((id) => new mongoose.Types.ObjectId(id)),
        },
      },
    ]
  }

  if (user.storeId) {
    return [{ 'storeData._id': user.storeId }]
  }

  return null
}

const buildMatchConditions = (user, req) => {
  const conditions = []

  if (user.role === ROLES.SUPER_ADMIN) {
    conditions.push(...getCommonFilters(req))
    return conditions.length > 0 ? { $and: conditions } : {}
  }

  if (
    (user.role === ROLES.COMPANY_ADMIN && req.companyStoreIds) ||
    user.role === ROLES.SUB_ADMIN
  ) {
    conditions.push({
      'storeData._id': {
        $in: req.companyStoreIds.map((id) => new mongoose.Types.ObjectId(id)),
      },
    })
    conditions.push(...getCommonFilters(req))
    return conditions.length > 0 ? { $and: conditions } : {}
  }

  const storeConditions = getStoreConditions(user)
  if (!storeConditions) {
    return null
  }

  conditions.push(...storeConditions)
  return conditions.length > 0 ? { $and: conditions } : {}
}

const executeAggregation = async ({
  earlyMatch,
  matchConditions,
  extraStages = [],
  page = 0,
  limit = 1000,
}) => {
  const pipeline = [
    { $match: earlyMatch },
    ...baseLookups,
    ...extraStages,
    ...(matchConditions ? [{ $match: matchConditions }] : []),
    ...getProjectionPipeline(page, limit),
  ]

  return leads.aggregate(pipeline).allowDiskUse(true).exec()
}

const calcPriceAggregation = (ids) =>
  leads.aggregate([
    { $match: { _id: { $in: ids } } },
    {
      $addFields: {
        price: CALC_PRICE,
        finalPrice: CALC_PRICE,
      },
    },
    {
      $group: {
        _id: null,
        totalSum: { $sum: '$finalPrice' },
        count: { $sum: 1 },
      },
    },
  ])

/* ---------------------------------- CONTROLLERS ---------------------------------- */

const allDevices = async (req, res) => {
  try {
    const user = await UsersModel.findById(req.userId).select(
      'role storeId companyId assignedStores',
    )

    if (!user) {
      return res.status(403).json({ msg: 'User not found' })
    }

    const page = parseInt(req.query.page) || 0
    const limit = parseInt(req.query.limit) || 1000

    const earlyMatch = buildEarlyMatch(user, req)
    const matchConditions = buildMatchConditions(user, req)

    if (matchConditions === null) {
      return res.status(200).json({ data: [], message: 'No store assigned' })
    }

    const data = await executeAggregation({
      earlyMatch,
      matchConditions,
      page,
      limit,
    })

    return res.status(200).json({
      data,
      message: 'Devices fetched successfully',
    })
  } catch (err) {
    safeLog.error(err)
    return res.status(500).json({ msg: 'Internal Server Error' })
  }
}

const searchDevice = async (req, res) => {
  const { rid = '', date = '', status = '' } = req.query

  try {
    const user = await UsersModel.findById(req.userId).select(
      'role storeId companyId assignedStores',
    )

    if (!user) {
      return res.status(403).json({ msg: 'User not found' })
    }

    const page = parseInt(req.query.page) || 0
    const limit = parseInt(req.query.limit) || 1000

    const earlyMatch = buildEarlyMatch(user, req, { search: true })
    const matchConditions = buildMatchConditions(user, req)

    safeLog.info('Search Debug:', {
      query: req.query,
      earlyMatch,
      matchConditions,
      userRole: user.role,
    })

    if (matchConditions === null) {
      return res.status(200).json({ data: [] })
    }

    const searchConditions = []

    // Only add rid search if provided
    if (rid && rid.trim()) {
      searchConditions.push({
        $or: [
          { tempId: { $regex: '^' + rid.trim(), $options: 'i' } },
          { 'modelData.name': { $regex: rid.trim(), $options: 'i' } },
          { 'docData.IMEI': { $regex: rid.trim(), $options: 'i' } },
        ],
      })
    }

    // Only add date search if provided
    if (date && date.trim()) {
      searchConditions.push({
        tempDate: { $regex: '^' + date.trim(), $options: 'i' },
      })
    }

    // Only add status search if provided
    if (status && status.trim()) {
      searchConditions.push({
        status: { $regex: '^' + status.trim(), $options: 'i' },
      })
    }

    const extraStages = [
      {
        $addFields: {
          tempId: { $toString: '$_id' },
          tempDate: {
            $dateToString: {
              format: '%d/%m/%Y',
              date: '$createdAt',
            },
          },
        },
      },
    ]

    // Only add search conditions if there are any
    if (searchConditions.length > 0) {
      extraStages.push({ $match: { $and: searchConditions } })
    }

    const data = await executeAggregation({
      earlyMatch,
      matchConditions,
      extraStages,
      page,
      limit,
    })

    safeLog.info('Search Result:', {
      dataLength: data?.length || 0,
      hasData: data && data.length > 0,
      firstResult: data?.[0]
        ? {
            count: data[0].count,
            documentsCount: data[0].documents?.length,
          }
        : null,
    })

    return res.status(200).json({
      data,
      message: 'Search successful',
    })
  } catch (err) {
    safeLog.error(err)
    return res.status(500).json({ msg: 'Search failed' })
  }
}

/* ---------------------------------- SIMPLE ACTIONS ---------------------------------- */

const uniqueIdList = (ids) => [...new Set(ids.map(String))]

const getStatusUpdateValidationError = ({ deviceIDs, newStatus, reason }) => {
  if (!Array.isArray(deviceIDs) || deviceIDs.length === 0) {
    return MSG_DEVICE_IDS_REQUIRED
  }
  if (deviceIDs.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    return 'Invalid device id'
  }
  if (!OPERATIONAL_STATUSES.includes(newStatus)) {
    return 'Invalid status'
  }
  if (isCancelledStatus(newStatus) && !reason) {
    return 'Reason is mandatory for cancellation'
  }
  return null
}

// The lead's company, or its store's company, is one the user may act on.
// Older leads may carry no company, or the store's previous one; the pickup
// list shows leads by store, so both are accepted.
const canActOnLeads = async (user, leadDocs) => {
  if (!isSubAdmin(user) && !user.companyId) {
    return true
  }
  const others = leadDocs.filter(
    (lead) => !lead.companyId || !canAccessCompany(user, lead.companyId),
  )
  if (others.length === 0) {
    return true
  }
  const stores = await storeModel
    .find({ _id: { $in: others.map((lead) => lead.storeId).filter(Boolean) } })
    .select('companyId')
    .lean()
  const companyByStore = new Map(
    stores.map((store) => [String(store._id), store.companyId]),
  )
  return others.every((lead) =>
    canAccessCompany(user, companyByStore.get(String(lead.storeId))),
  )
}

const getLeadAccessError = async ({ leadDocs, user, isSalesUser }) => {
  if (
    isSalesUser &&
    leadDocs.some(
      (lead) => !lead.is_selled || String(lead.userId) !== String(user._id),
    )
  ) {
    return 'Sales users can update only their own completed orders'
  }
  if (!isSalesUser && !(await canActOnLeads(user, leadDocs))) {
    return 'Cannot update leads of another company'
  }
  return null
}

const getLeadStatusError = ({ leadDocs, newStatus }) => {
  if (leadDocs.some((lead) => isCancelledStatus(lead.status))) {
    return 'Cancelled leads cannot be updated'
  }
  if (leadDocs.some((lead) => lead.status === LEAD_STATUS.COMPLETED)) {
    return 'Completed leads cannot be updated'
  }
  if (
    newStatus === LEAD_STATUS.RE_HOLD &&
    leadDocs.some((lead) => lead.status !== LEAD_STATUS.ON_HOLD)
  ) {
    return 'Re-hold is allowed only for On Hold leads'
  }
  if (
    leadDocs.some((lead) =>
      LOCKED_PAYMENT_STATUSES.includes(lead.storePaymentStatus),
    )
  ) {
    return MSG_IN_PAYMENT_WORKFLOW
  }
  if (
    isCancelledStatus(newStatus) &&
    leadDocs.some(
      (lead) => lead.payoutId && lead.payoutStatus !== CLOSED_PAYOUT_STATUS,
    )
  ) {
    return 'A lead with an open or paid customer payout cannot be cancelled'
  }
  return null
}

// Keeps the status changes on the lead's lifecycle record. The lead itself is
// already updated (with its own history entry), so a failure here is logged.
const recordStatusHistory = async ({ leadIds, status, reason, userId, changedAt }) => {
  try {
    await Promise.all(
      leadIds.map((leadId) =>
        leadLifecycle.updateOne(
          { lead_id: leadId },
          {
            $push: {
              statusHistory: { status, reason, changedBy: userId, changedAt },
            },
            $setOnInsert: {
              eventType: STATUS_CHANGE_EVENT,
              userid: userId,
              reason: reason || 'No reason provided',
            },
          },
          { upsert: true },
        ),
      ),
    )
  } catch (err) {
    safeLog.error('Status history was not saved:', err)
  }
}

const updateStatus = async (req, res) => {
  try {
    const { deviceIDs, newStatus } = req.body
    const reason =
      typeof req.body.reason === 'string' ? req.body.reason.trim() : ''

    const validationError = getStatusUpdateValidationError({
      deviceIDs,
      newStatus,
      reason,
    })
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError })
    }

    const user = await UsersModel.findById(req.userId).select(
      'role companyId storeId assignedStores assignedCompanies',
    )
    if (!user) {
      return res.status(403).json({ success: false, message: 'User not found' })
    }

    const isSalesUser = user.role === ROLES.SALES
    if (isSalesUser && !SALES_STATUSES.includes(newStatus)) {
      return res.status(403).json({
        success: false,
        message:
          'Sales users can only mark Available For Pickup, On Hold, Re-hold or Cancel leads',
      })
    }

    const leadIds = uniqueIdList(deviceIDs)
    const leadDocs = await leads
      .find({ _id: { $in: leadIds } })
      .select(
        '_id status is_selled userId companyId storeId storePaymentStatus payoutId payoutStatus',
      )
      .lean()
    if (leadDocs.length !== leadIds.length) {
      return res
        .status(404)
        .json({ success: false, message: MSG_DEVICES_NOT_FOUND })
    }

    const accessError = await getLeadAccessError({ leadDocs, user, isSalesUser })
    if (accessError) {
      return res.status(403).json({ success: false, message: accessError })
    }

    const statusError = getLeadStatusError({ leadDocs, newStatus })
    if (statusError) {
      return res.status(409).json({ success: false, message: statusError })
    }

    const status = resolveStatus(newStatus)
    const changedAt = new Date()
    const updatedIds = []

    // Each lead is changed only if it is still in the state checked above, so
    // a payment or payout started in the meantime is never overwritten.
    for (const lead of leadDocs) {
      const result = await leads.updateOne(
        {
          _id: lead._id,
          status: lead.status ?? null,
          storePaymentStatus: { $nin: LOCKED_PAYMENT_STATUSES },
          ...(isCancelledStatus(status)
            ? {
                $or: [
                  { payoutId: null },
                  { payoutStatus: CLOSED_PAYOUT_STATUS },
                ],
              }
            : {}),
        },
        {
          $set: { status, reason },
          $push: {
            history: {
              action: `Status changed to ${status}`,
              performedBy: req.userId,
              timestamp: changedAt,
              changes: { status, requestedStatus: newStatus, reason },
            },
          },
        },
      )
      if (result.modifiedCount) {
        updatedIds.push(lead._id)
      }
    }

    await recordStatusHistory({
      leadIds: updatedIds,
      status,
      reason,
      userId: req.userId,
      changedAt,
    })

    if (updatedIds.length !== leadDocs.length) {
      return res.status(409).json({
        success: false,
        message:
          'Some leads were changed by another user. Refresh and try again.',
      })
    }

    return res.status(200).json({
      data: {
        matchedCount: leadDocs.length,
        modifiedCount: updatedIds.length,
      },
      message: 'Status updated',
    })
  } catch (err) {
    safeLog.error(err)
    return res.status(500).json({ msg: 'Update failed' })
  }
}

const updateRequest = async (req, res) => {
  try {
    if (!Array.isArray(req.body.deviceIDs) || req.body.deviceIDs.length === 0) {
      return res.status(400).json({ msg: MSG_DEVICE_IDS_REQUIRED })
    }
    const ids = req.body.deviceIDs.map((id) => new mongoose.Types.ObjectId(id))

    const cancelled = await leads.exists({
      _id: { $in: ids },
      status: LEAD_STATUS.CANCELLED,
    })
    if (cancelled) {
      return res
        .status(400)
        .json({ msg: 'Cancelled leads cannot be sent for payment request' })
    }

    const eligibleIds = await leads.distinct('_id', {
      _id: { $in: ids },
      storePaymentStatus: {
        $nin: ['PAYMENT_REQUESTED', 'FLAGGED', 'PAYMENT_DONE'],
      },
    })
    if (eligibleIds.length !== ids.length) {
      return res.status(409).json({
        msg: MSG_IN_PAYMENT_WORKFLOW,
      })
    }

    const [calc] = await calcPriceAggregation(eligibleIds)

    const lot = await new outstandingLot({
      status: 'Pending Payroll Approval',
      request: req.body.newStatus,
      totalDevice: calc.count,
      totalAmount: calc.totalSum,
      deviceList: eligibleIds,
    }).save()

    await leads.updateMany(
      { _id: { $in: eligibleIds } },
      { $set: { status: req.body.newStatus } },
    )

    return res.status(200).json({ data: lot })
  } catch {
    return res.status(500).json({ msg: ISE })
  }
}

const pickupRequest = async (req, res) => {
  try {
    const lot = await createStorePaymentRequest({
      actorId: req.userId,
      leadIds: req.body.deviceIDs,
    })
    return res.status(200).json({ data: lot })
  } catch (err) {
    if (err instanceof StorePaymentError) {
      return res.status(err.statusCode).json({ msg: err.message })
    }
    safeLog.error(err)
    return res.status(500).json({ msg: ISE })
  }
}

/* ---------------------------------- EXPORT ---------------------------------- */

export default {
  allDevices,
  searchDevice,
  updateStatus,
  updateRequest,
  pickupRequest,
}
