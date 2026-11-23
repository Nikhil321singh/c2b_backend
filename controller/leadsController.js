import mongoose from 'mongoose'
import {
  canAccessCompany,
  companyFilterValue,
  companyIdsOf,
  isSubAdmin,
} from '../utils/companyAccess.js'
import xlsx from 'xlsx'
import leads from '../models/leadsModel.js'
import modelsModel from '../models/modelsModel.js'
import { CORE2 } from '../const.js'
import condtionCodesWatch from '../models/conditionCodesWatchModel.js'
import phoneCondition from '../models/phoneConditon.js'
import gradeprices from '../models/gradePriceModel.js'
import leadLifecycle from '../models/LeadLifecycle.js'
import timeRangeCal from '../utils/timeRangeCal.js'
import UsersModel from '../models/UsersModel.js'
import { safeLog } from '../utils/piiMasking.js'
import { auditLog } from '../middlewares/logSanitization.js'
import { decryptPII } from '../utils/kmsEncryption.js'
import transporter from '../utils/transporter.js'

// ---- CONSTANTS ---- //
const GRADE_MAP = {
  'A+': 'A_PLUS',
  A: 'A',
  B: 'B',
  'B-': 'B_MINUS',
  'C+': 'C_PLUS',
  C: 'C',
  'C-': 'C_MINUS',
  'D+': 'D_PLUS',
  D: 'D',
  'D-': 'D_MINUS',
  E: 'E',
}

const LITERALS = {
  PICKUP_CONFIRMED: 'Pickup Confirmed',
  SUPER_ADMIN: 'Super Admin',
  COMPANY_ADMIN: 'Company Admin',
  EVENT_ORDER_CREATED: 'orderCreated',
  EVENT_QUOTE_CREATED: 'quoteCreated',
}

const DOWNLOAD_PROJECTION = {
  createdAt: 1,
  companyId: { name: 1 },
  purchaseGrade: 1,
  phoneNumber: 1,
  name: 1,
  modelId: { name: 1, type: 1 },
  storage: 1,
  ram: 1,
  deviceReport: 1,
  actualPrice: 1,
  price: 1,
  uniqueCode: 1,
  documentId: { IMEI: 1 },
  userId: { email: 1 },
  store: { storeName: 1, 'companyId.name': 1 },
  QNA: 1,
}

// ---- HELPERS ---- //
const convertGrade = (grade) => GRADE_MAP[grade]

function checkKeysValidity(keys, adminAnswer) {
  return keys.some(
    (key) => !adminAnswer.hasOwnProperty(key) || adminAnswer[key] === '',
  )
}

const handleForbidden = (res, message = 'Forbidden: User not found.') => {
  return res.status(403).json({ message })
}

// Helper to get and validate logged-in user
const getLoggedInUser = (userId) => {
  return UsersModel.findById(userId).select(
    'role storeId companyId assignedStores assignedCompanies',
  )
}

// ---- PIPELINES ---- //
// Helper to create lookup and unwind pipeline stages
const createLookupStage = (
  from,
  localField,
  foreignField,
  as,
  preserveNull = true,
) => [
  {
    $lookup: {
      from,
      localField,
      foreignField,
      as,
    },
  },
  { $unwind: { path: `$${as}`, preserveNullAndEmptyArrays: preserveNull } },
]

const userDocPipe = [
  ...createLookupStage('users', 'userId', '_id', 'userId'),
  // The lead's own company (a user who moved later keeps old leads with the
  // old company); older leads without one use the user's company.
  {
    $lookup: {
      from: 'companies',
      let: { companyId: { $ifNull: ['$companyId', '$userId.companyId'] } },
      pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$companyId'] } } }],
      as: 'companyInfo',
    },
  },
  { $unwind: { path: '$companyInfo', preserveNullAndEmptyArrays: true } },
  ...createLookupStage('documents', 'documentId', '_id', 'documentId'),
]

const modelStorePipe = [
  ...createLookupStage('models', 'modelId', '_id', 'modelId'),
  ...createLookupStage('stores', 'storeId', '_id', 'store'),
  ...createLookupStage('condtioncodes', 'gradeId', '_id', 'gradeId'),
]

const downloadUserDocPipe = [
  ...createLookupStage('users', 'userId', '_id', 'userId'),
  ...createLookupStage('documents', 'documentId', '_id', 'documentId'),
]

const downloadModelStorePipe = [
  ...createLookupStage('models', 'modelId', '_id', 'modelId'),
  ...createLookupStage('stores', 'storeId', '_id', 'store'),
]

const CALC_PRICE = { $add: ['$price', { $ifNull: ['$bonusPrice', 0] }, { $ifNull: ['$negotiatedAmount', 0] }, { $ifNull: ['$couponDiscount', 0] }] }

const orderPipe = [
  ...createLookupStage('users', 'userid', '_id', 'user', false),
  ...createLookupStage('leads', 'lead_id', '_id', 'lead', false),
  { $match: { 'lead.is_selled': false } },
  ...createLookupStage('models', 'lead.modelId', '_id', 'lead.model', false),
  ...createLookupStage(
    'categories',
    'lead.model.type',
    'categoryCode',
    'categoryInfo',
  ),
]

// ---- QUERY BUILDERS ---- //
const buildQuery = (id, customerId, userId, isSelled, startDate, endDate) => {
  const query = {
    createdAt: { $gte: startDate.toDate(), $lte: endDate.toDate() },
  }
  if (id) {
    query._id = new mongoose.Types.ObjectId(id)
  }
  if (customerId) {
    query._id = new mongoose.Types.ObjectId(customerId)
  }
  if (userId) {
    query.userId = new mongoose.Types.ObjectId(userId)
  }
  if (isSelled) {
    query.is_selled = true
  }
  return query
}

// Helper to build search filters
const buildSearchFilters = async (rid, customerPhone) => {
  const searchFilters = []

  if (rid?.trim()) {
    // Build OR conditions for searchable fields
    // Note: For encrypted IMEI, regex won't match, so we'll handle it post-query
    const orConditions = [
      { 'modelId.name': { $regex: rid, $options: 'i' } },
      { uniqueCode: { $regex: rid, $options: 'i' } },
      { 'userId.name': { $regex: rid, $options: 'i' } },
      { 'userId.firstName': { $regex: rid, $options: 'i' } },
      { 'documentId.IMEI': { $regex: rid, $options: 'i' } }, // For unencrypted legacy IMEI
    ]

    searchFilters.push({ $or: orConditions })
  }

  if (customerPhone?.trim()) {
    searchFilters.push({
      $or: [
        { name: { $regex: customerPhone, $options: 'i' } },
        { phoneNumber: { $regex: customerPhone, $options: 'i' } },
        { emailId: { $regex: customerPhone, $options: 'i' } },
      ],
    })
  }

  return searchFilters
}

// Helper to check if IMEI matches search term (handles encryption)
const matchesIMEI = async (imeiValue, normalizedSearch) => {
  if (!imeiValue) {
    return false
  }

  try {
    const decryptedIMEI = await decryptPII(imeiValue)
    return decryptedIMEI?.toLowerCase().includes(normalizedSearch)
  } catch (error) {
    // If decryption fails, treat as plaintext
    return imeiValue.toLowerCase().includes(normalizedSearch)
  }
}

// Helper to check if other fields match search term
const matchesOtherFields = (item, normalizedSearch) => {
  return (
    item.modelId?.name?.toLowerCase().includes(normalizedSearch) ||
    item.uniqueCode?.toLowerCase().includes(normalizedSearch) ||
    item.userId?.name?.toLowerCase().includes(normalizedSearch) ||
    item.userId?.firstName?.toLowerCase().includes(normalizedSearch)
  )
}

// Helper to filter results by encrypted IMEI after decryption
const filterByEncryptedIMEI = async (data, searchIMEI) => {
  if (!searchIMEI?.trim() || !data || data.length === 0) {
    return data
  }

  const normalizedSearch = searchIMEI.trim().toLowerCase()
  const filtered = []

  for (const item of data) {
    const imeiMatches = await matchesIMEI(
      item.documentId?.IMEI,
      normalizedSearch,
    )
    const otherFieldsMatch = matchesOtherFields(item, normalizedSearch)

    if (imeiMatches || otherFieldsMatch) {
      filtered.push(item)
    }
  }

  return filtered
}

// Helper to build store filter stages
const buildStoreFilter = (store, fieldName = 'storeId') => {
  if (!store) {
    return []
  }

  const storeIds = Array.isArray(store)
    ? store.map((s) => new mongoose.Types.ObjectId(s))
    : [new mongoose.Types.ObjectId(store)]

  return [
    {
      $match: {
        [fieldName]: Array.isArray(store) ? { $in: storeIds } : storeIds[0],
      },
    },
  ]
}

// Helper to apply store scoping for non-super-admin users
const applyStoreScoping = (loggedInUser, isSuperAdmin) => {
  if (isSuperAdmin) {
    return null
  }

  if (['Admin Manager', 'Manager', 'Technician'].includes(loggedInUser.role)) {
    if (
      !loggedInUser.assignedStores ||
      loggedInUser.assignedStores.length === 0
    ) {
      return { isEmpty: true }
    }
    return { store: loggedInUser.assignedStores.map((s) => s.toString()) }
  }

  if (loggedInUser.storeId) {
    return { store: loggedInUser.storeId.toString() }
  }

  return null
}

// Helper to validate and apply company scoping
const applyCompanyScoping = (companyId, loggedInUser, isSuperAdmin) => {
  // Sub Admin: one of the assigned companies, or all of them.
  if (isSubAdmin(loggedInUser)) {
    if (!companyId) {
      return { companyAdminCompanyId: companyIdsOf(loggedInUser) }
    }
    if (!mongoose.Types.ObjectId.isValid(companyId)) {
      return { error: { status: 400, message: 'Invalid companyId format' } }
    }
    if (!canAccessCompany(loggedInUser, companyId)) {
      return {
        error: {
          status: 403,
          message: 'Forbidden: Cannot access prospects from another company',
        },
      }
    }
    return { companyAdminCompanyId: companyId }
  }

  if (!companyId && !isSuperAdmin && loggedInUser.companyId) {
    // Auto-apply company filter for non-Super Admins
    return { companyAdminCompanyId: loggedInUser.companyId.toString() }
  }

  if (!companyId) {
    return {}
  }

  // Validate ObjectId format
  if (!mongoose.Types.ObjectId.isValid(companyId)) {
    return { error: { status: 400, message: 'Invalid companyId format' } }
  }

  // Only Super Admin can filter by a different company
  if (!isSuperAdmin && companyId !== loggedInUser.companyId.toString()) {
    return {
      error: {
        status: 403,
        message: 'Forbidden: Cannot access prospects from another company',
      },
    }
  }

  return { companyAdminCompanyId: companyId }
}

const buildAggregationPipeline = async (config) => {
  const {
    query,
    rid,
    customerPhone,
    deviceType,
    grestRec,
    store,
    id,
    companyAdminCompanyId, // 👈 for Company Admin ONLY
    skipRidFilter, // 👈 NEW: skip rid filter for encrypted IMEI search
    downloadOnly = false,
  } = config

  const matchQuery = { ...query }

  if (companyAdminCompanyId) {
    delete matchQuery.companyId
  }

  const pipeline = [
    { $match: matchQuery },

    ...(downloadOnly ? downloadUserDocPipe : userDocPipe),
    ...(downloadOnly ? downloadModelStorePipe : modelStorePipe),

    ...(!downloadOnly || grestRec
      ? [
          {
            $lookup: {
              from: 'deviceslots',
              localField: '_id',
              foreignField: 'deviceList',
              as: 'lotInfo',
            },
          },
          {
            $unwind: {
              path: '$lotInfo',
              preserveNullAndEmptyArrays: true,
            },
          },
        ]
      : []),

    ...(!downloadOnly
      ? [
          {
            $lookup: {
              from: 'categories',
              localField: 'modelId.type',
              foreignField: 'categoryCode',
              as: 'categoryInfo',
            },
          },
          {
            $unwind: {
              path: '$categoryInfo',
              preserveNullAndEmptyArrays: true,
            },
          },
        ]
      : []),

    {
      $addFields: {
        actualPrice: { $ifNull: ['$actualPrice', '$price'] },
        price: CALC_PRICE,
        slabBonusAmount: { $ifNull: ['$slabBonusAmount', 0] },
        negotiatedAmount: { $ifNull: ['$negotiatedAmount', 0] },
        couponDiscount: { $ifNull: ['$couponDiscount', 0] },
        exactValue: { $ifNull: ['$exactValue', '$price'] },
        slabApplied: { $ifNull: ['$slabApplied', ''] },
        finalPrice: CALC_PRICE,
      },
    },

    ...(!downloadOnly || grestRec
      ? [
          {
            $addFields: {
              grestReceived: {
                $cond: [
                  { $eq: ['$lotInfo.status', LITERALS.PICKUP_CONFIRMED] },
                  'yes',
                  'no',
                ],
              },
              grestRecDate: {
                $cond: [
                  { $eq: ['$lotInfo.status', LITERALS.PICKUP_CONFIRMED] },
                  '$lotInfo.updatedAt',
                  null,
                ],
              },
            },
          },
        ]
      : []),
  ]

  if (!downloadOnly) {
    pipeline.push({
      $addFields: {
        grade: { $ifNull: ['$gradeId.grade', 'E'] },
      },
    })
  }

  if (companyAdminCompanyId) {
    // One company (string) or a Sub Admin's assigned companies (array).
    const companyIds = [].concat(companyAdminCompanyId).map(
      (companyId) => new mongoose.Types.ObjectId(companyId),
    )
    pipeline.push({
      $match: {
        $or: [
          { companyId: { $in: companyIds } },
          // Older leads saved without a company: the user's company.
          { companyId: null, 'userId.companyId': { $in: companyIds } },
        ],
      },
    })
  }

  // ---------------- SEARCH & FILTERS ----------------
  if (!id) {
    // Only apply rid/customerPhone filters if not skipped
    // (skipRidFilter is used when we need to fetch all records for encrypted IMEI filtering)
    if (!skipRidFilter) {
      const searchFilters = await buildSearchFilters(rid, customerPhone)

      if (searchFilters.length) {
        pipeline.push({ $match: { $and: searchFilters } })
      }
    } else if (customerPhone?.trim()) {
      // Still apply customerPhone filter even if skipping rid
      const searchFilters = await buildSearchFilters(null, customerPhone)
      if (searchFilters.length) {
        pipeline.push({ $match: { $and: searchFilters } })
      }
    }

    // Device type
    pipeline.push({ $match: { 'modelId.type': deviceType } })

    // GREST filter
    if (grestRec) {
      pipeline.push({ $match: { grestReceived: grestRec } })
    }

    // ---------------- STORE FILTER (ObjectId SAFE) ----------------
    const storeFilters = buildStoreFilter(store)
    pipeline.push(...storeFilters)
  }

  // ---------------- SECURITY ----------------
  pipeline.push({
    $project: downloadOnly
      ? DOWNLOAD_PROJECTION
      : {
          'userId.password': 0,
          'userId.tokenVersion': 0,
          deviceIdentityHash: 0,
          customerIdentityHash: 0,
        },
  })

  return pipeline
}

// Helper to process query parameters and apply scoping
const processQueryAndScoping = (req, loggedInUser, isSuperAdmin) => {
  const {
    rid = '',
    customerPhone = '',
    deviceType = 'CTG1',
    filter,
    grestRec,
    userId,
    is_selled,
    id,
    companyId,
    status,
  } = req.query

  let { store } = req.query

  const { startDate, endDate } = timeRangeCal.timeRangeCal(
    filter,
    req.query.startDate,
    req.query.endDate,
  )

  // Store scoping
  const storeScopingResult = applyStoreScoping(loggedInUser, isSuperAdmin)
  if (storeScopingResult?.store) {
    store = storeScopingResult.store
  }

  // Base query
  const query = buildQuery(id, null, userId, is_selled, startDate, endDate)

  if (status === 'Cancelled') {
    query.status = 'Cancelled'
  } else if (status === 'notCancelled') {
    query.status = { $ne: 'Cancelled' }
  } else if (status) {
    query.status = status
  }

  // Company scoping
  const companyScopingResult = applyCompanyScoping(
    companyId,
    loggedInUser,
    isSuperAdmin,
  )

  return {
    rid,
    customerPhone,
    deviceType,
    grestRec,
    store,
    id,
    query,
    companyScopingResult,
    storeScopingResult,
  }
}

const logLeadPIIAccess = (req, userRole, action, extra = {}) => {
  auditLog('PII_ACCESS', {
    userId: req.userId,
    userRole,
    action,
    resourceType: 'lead',
    ipAddress: req.ip || req.connection?.remoteAddress,
    userAgent: req.get('user-agent'),
    ...extra,
  })
}

const serialize = (data) => JSON.parse(JSON.stringify(data))

const processLeadQNA = (qnaArray) => {
  const questionData = {}
  let index = 1

  if (!qnaArray?.[0] || typeof qnaArray[0] !== 'object') {
    return questionData
  }

  for (const group in qnaArray[0]) {
    if (Array.isArray(qnaArray[0][group])) {
      qnaArray[0][group].forEach((qna) => {
        questionData[`Q${index}. ${qna?.quetion}`] = qna?.key
        index++
      })
    }
  }

  return questionData
}

const processLeadDeviceReport = (deviceReport) => {
  if (!deviceReport || typeof deviceReport !== 'object') {
    return 'N/A'
  }

  const selectedIssues = Object.entries(deviceReport)
    .filter(
      ([, value]) => value === true || value === 'Yes' || value === 'true',
    )
    .map(([key]) => key)

  return selectedIssues.length > 0 ? selectedIssues.join(', ') : 'No Issues'
}

const getLeadVariant = (lead) => {
  if (lead?.modelId?.type !== 'CTG1') {
    return '-'
  }
  return lead.storage && lead.ram
    ? `${lead.ram}/${lead.storage}`
    : lead.storage
}

const buildLeadDownloadWorkbook = (rows) => {
  const formattedRows = rows.map((item) => ({
    'Date Created': new Date(item?.createdAt).toLocaleDateString('en-IN'),
    'Company Name':
      item.companyId?.name || item.store?.companyId?.name || 'N/A',
    'Purchase Grade': item.purchaseGrade || 'N/A',
    'Store Name.': item.store?.storeName || 'N/A',
    'Store user Mobile No.': item.phoneNumber,
    'User Email': item.userId?.email,
    'Customer Mobile No.': item.phoneNumber,
    'Customer Name': item.name,
    Product: item.modelId?.name,
    Variant: getLeadVariant(item),
    'Device Issues': processLeadDeviceReport(item.deviceReport),
    Price: item.actualPrice,
    'Final Price Offered to Customer': item?.price,
    'Order Id': item?.uniqueCode,
    'IMEI No.': item.documentId?.IMEI,
    ...processLeadQNA(item?.QNA),
  }))

  const workbook = xlsx.utils.book_new()
  const worksheet = xlsx.utils.json_to_sheet(formattedRows)
  xlsx.utils.book_append_sheet(workbook, worksheet, 'data')
  return xlsx.write(workbook, { bookType: 'xlsx', type: 'buffer' })
}

const sendLeadDownloadEmail = async (loggedInUser, rows) => {
  const appName = process.env.APP_NAME || 'Grest C2B'
  const generatedAt = new Date().toLocaleString('en-IN')
  const userName =
    loggedInUser.name ||
    [loggedInUser.firstName, loggedInUser.lastName]
      .filter(Boolean)
      .join(' ') ||
    'User'
  const fileBuffer = buildLeadDownloadWorkbook(rows)
  const fileName = `Leads_Completed_${new Date().toISOString().slice(0, 10)}.xlsx`

  const info = await transporter.sendMail({
    from: process.env.MAIL,
    to: loggedInUser.email,
    subject: `${appName} - Leads Completed Sheet`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.5;color:#222;">
        <h2>Leads Completed Sheet</h2>
        <p>Dear ${userName},</p>
        <p>Your requested Leads Completed sheet has been generated successfully and is attached to this email.</p>
        <p><strong>Records:</strong> ${rows.length}</p>
        <p><strong>Generated On:</strong> ${generatedAt}</p>
        <p>If you did not request this report, please contact our support team at ${process.env.SUPPORT_EMAIL || 'support'}.</p>
        <p>In conclusion, this attachment contains the same Leads Completed data downloaded from your account and is intended only for your use.</p>
        <p style="font-size:12px;color:#666;margin-top:12px;">
          Note: Please do not reply to this email. Replies to this message are not monitored.
        </p>
        <br/>
        <p>Best Regards,</p>
        <p><strong>${appName}</strong></p>
        <p><a href="${process.env.DOMAIN}">Visit Our Website</a></p>
      </div>
    `,
    attachments: [
      {
        filename: fileName,
        content: fileBuffer,
        contentType:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
    ],
  })

  safeLog.info('Lead download email sent:', {
    messageId: info.messageId,
    recordCount: rows.length,
  })
  return info
}

const handleSingleLead = async (
  res,
  req,
  aggregationPipeline,
  id,
  loggedInUser,
) => {
  const singleRecord = await leads.aggregate(aggregationPipeline)

  if (singleRecord.length > 0) {
    logLeadPIIAccess(req, loggedInUser.role, 'VIEW_LEAD', {
      resourceId: id,
      piiFields: ['aadharNumber', 'phoneNumber', 'emailId', 'name', 'address'],
    })
  }

  const serializedRecord = singleRecord[0] ? serialize(singleRecord[0]) : null

  return res.status(200).json({
    data: serializedRecord,
    message: singleRecord.length
      ? 'Lead fetched successfully.'
      : 'Lead not found.',
  })
}

// Helper to find lead IDs by decrypting IMEI in the documents collection
const findLeadIdsByIMEI = async (searchIMEI) => {
  const Documents = mongoose.connection.collection('documents')
  const matchedLeadIds = []
  let docCursor = 0
  const BATCH_SIZE = 200

  while (matchedLeadIds.length === 0) {
    const docsBatch = await Documents.find(
      {},
      { projection: { _id: 1, IMEI: 1, leadId: 1 } },
    )
      .sort({ _id: -1 })
      .skip(docCursor)
      .limit(BATCH_SIZE)
      .toArray()

    if (docsBatch.length === 0) {
      break
    }

    for (const doc of docsBatch) {
      if (!doc.IMEI || !doc.leadId) {
        continue
      }
      try {
        const decrypted = await decryptPII(doc.IMEI)
        if (decrypted === searchIMEI) {
          matchedLeadIds.push(doc.leadId)
        }
      } catch {
        // skip invalid encrypted values
      }
    }

    docCursor += BATCH_SIZE
  }

  return matchedLeadIds
}

const handleLeadPagination = async (
  res,
  req,
  aggregationPipeline,
  page,
  limit,
  loggedInUser,
  filters,
) => {
  const skip = page * limit
  const { rid } = filters
  const FETCH_SUCCESS_MSG = 'Leads fetched successfully.'

  const shouldFilterIMEI = rid?.trim() && /^\d+$/.test(rid.trim())

  if (shouldFilterIMEI) {
    const matchedLeadIds = await findLeadIdsByIMEI(rid.trim())

    if (matchedLeadIds.length > 0) {
      aggregationPipeline.push(
        { $match: { _id: matchedLeadIds[0] } },
        { $sort: { createdAt: -1 } },
        { $skip: 0 },
        { $limit: limit },
      )

      const leadData = await leads.aggregate(aggregationPipeline, {
        allowDiskUse: true,
      })

      if (leadData.length > 0) {
        logLeadPIIAccess(req, loggedInUser.role, 'VIEW_LEAD_LIST', {
          resourceType: 'leads',
          recordCount: leadData.length,
          filters,
          piiFields: ['aadharNumber', 'phoneNumber', 'emailId', 'name', 'IMEI'],
        })
      }

      return res.status(200).json({
        data: serialize(leadData),
        totalCounts: leadData.length,
        message: FETCH_SUCCESS_MSG,
      })
    }

    return res.status(200).json({
      data: [],
      totalCounts: 0,
      message: FETCH_SUCCESS_MSG,
    })
  }

  const countResult = await leads.aggregate(
    [...aggregationPipeline, { $count: 'totalCounts' }],
    { allowDiskUse: true },
  )

  const totalCounts = countResult[0]?.totalCounts || 0

  aggregationPipeline.push(
    { $sort: { createdAt: -1, _id: -1 } },
    { $skip: skip },
    { $limit: limit },
  )

  const data = await leads.aggregate(aggregationPipeline, {
    allowDiskUse: true,
  })

  if (data.length > 0) {
    logLeadPIIAccess(req, loggedInUser.role, 'VIEW_LEAD_LIST', {
      resourceType: 'leads',
      recordCount: data.length,
      filters,
      piiFields: ['aadharNumber', 'phoneNumber', 'emailId', 'name', 'IMEI'],
    })
  }

  return res.status(200).json({
    data: serialize(data),
    totalCounts,
    message: FETCH_SUCCESS_MSG,
  })
}

const handleLeadDownload = async (
  res,
  req,
  aggregationPipeline,
  page,
  limit,
  loggedInUser,
  filters,
) => {
  void page
  void limit

  const { rid } = filters
  const FETCH_SUCCESS_MSG = 'Leads fetched successfully.'
  const shouldFilterIMEI = rid?.trim() && /^\d+$/.test(rid.trim())

  if (shouldFilterIMEI) {
    const matchedLeadIds = await findLeadIdsByIMEI(rid.trim())

    if (matchedLeadIds.length === 0) {
      return res.status(200).json({
        data: [],
        totalCounts: 0,
        message: FETCH_SUCCESS_MSG,
      })
    }

    aggregationPipeline.push(
      { $match: { _id: matchedLeadIds[0] } },
      { $sort: { createdAt: -1 } },
    )
  } else {
    aggregationPipeline.push({ $sort: { createdAt: -1, _id: -1 } })
  }

  const data = await leads.aggregate(aggregationPipeline, {
    allowDiskUse: true,
  })

  if (data.length > 0) {
    logLeadPIIAccess(req, loggedInUser.role, 'VIEW_LEAD_LIST', {
      resourceType: 'leads',
      recordCount: data.length,
      filters,
      piiFields: ['aadharNumber', 'phoneNumber', 'emailId', 'name', 'IMEI'],
    })
  }

  res.status(200).json({
    data: serialize(data),
    totalCounts: data.length,
    message: FETCH_SUCCESS_MSG,
  })

  if (loggedInUser?.email && data.length > 0) {
    void sendLeadDownloadEmail(loggedInUser, data).catch((emailError) => {
      safeLog.error('Failed to send lead download email:', {
        error: emailError.message,
      })
    })
  }
}

// ---- CORE CONTROLLERS ---- //
const findLeads = async (req, res, resultHandler, isDownload = false) => {
  try {
    const loggedInUser = await getLoggedInUser(req.userId)

    if (!loggedInUser) {
      return handleForbidden(res)
    }

    const isSuperAdmin = loggedInUser.role === LITERALS.SUPER_ADMIN
    const page = Number(req.query.page) || 0
    const limit = Number(req.query.limit) || 10

    const {
      rid,
      customerPhone,
      deviceType,
      grestRec,
      store,
      id,
      query,
      companyScopingResult,
      storeScopingResult,
    } = processQueryAndScoping(req, loggedInUser, isSuperAdmin)

    if (storeScopingResult?.isEmpty) {
      return res.status(200).json({
        data: [],
        totalCounts: 0,
        message: 'User not assigned to any stores.',
      })
    }

    if (companyScopingResult.error) {
      return res.status(companyScopingResult.error.status).json({
        message: companyScopingResult.error.message,
      })
    }

    const companyAdminCompanyId =
      companyScopingResult.companyAdminCompanyId || null

    // Check if rid looks like an IMEI (all numeric, 15 digits typically)
    // If so, skip the rid filter in aggregation and filter post-query
    const isLikelyIMEI = rid?.trim() && /^\d+$/.test(rid.trim())
    const skipRidFilter = isLikelyIMEI

    const aggregationPipeline = await buildAggregationPipeline({
      query,
      rid: skipRidFilter ? null : rid, // Don't filter by rid in aggregation if likely IMEI
      customerPhone,
      deviceType,
      grestRec,
      store,
      id,
      companyAdminCompanyId,
      skipRidFilter,
      downloadOnly: isDownload,
    })

    if (isDownload && !id && deviceType) {
      const models = await modelsModel
        .find({ type: deviceType }, { _id: 1 })
        .lean()
      aggregationPipeline.splice(1, 0, {
        $match: { modelId: { $in: models.map((model) => model._id) } },
      })
    }

    if (id) {
      return handleSingleLead(res, req, aggregationPipeline, id, loggedInUser)
    }

    return resultHandler(
      res,
      req,
      aggregationPipeline,
      page,
      limit,
      loggedInUser,
      { rid, customerPhone, deviceType, grestRec, store },
    )
  } catch (error) {
    safeLog.error('Error in findAll:', error)
    return res.status(500).json({ message: error.message })
  }
}

const findAll = async (req, res) => findLeads(req, res, handleLeadPagination)

const findAllDownload = async (req, res) =>
  findLeads(req, res, handleLeadDownload, true)

const findAllSelled = async (req, res) => {
  req.query.is_selled = true
  if (!req.query.status && !req.query.id) {
    req.query.status = 'notCancelled'
  }
  return findAll(req, res)
}

const findAllSelledDownload = async (req, res) => {
  req.query.is_selled = true
  return findAllDownload(req, res)
}

const findLeadById = async (req, res) => findAll(req, res)

const getLeadById = async (id) => {
  const { startDate, endDate } = timeRangeCal.timeRangeCal('all')
  const query = buildQuery(id, null, null, null, startDate, endDate)
  const pipeline = await buildAggregationPipeline({
    query,
    rid: '',
    customerPhone: '',
    deviceType: 'CTG1',
    grestRec: null,
    store: null,
    id,
    companyAdminCompanyId: null,
  })
  const data = await leads.aggregate(pipeline)
  return data[0] || null
}

const calculatePriceAdminWatch = async (req, res) => {
  const { adminAnswer } = req.body
  const keys = ['MobileID', 'Warranty', 'Accessories', 'Functional', 'Physical']

  if (checkKeysValidity(keys, adminAnswer)) {
    return res
      .status(403)
      .json({ success: false, message: 'QNA, modelId are required' })
  }

  const modelID = adminAnswer.MobileID
  const query = {
    warrentyCode: adminAnswer.Warranty,
    accessoriesCode: adminAnswer.Accessories,
    functionalCode: adminAnswer.Functional,
    cosmeticsCode: adminAnswer.Physical,
  }

  const gradeData = await condtionCodesWatch.findOne(query).select('grade')
  const priceData = await gradeprices
    .findOne({ modelId: modelID })
    .select('grades')
  const price = priceData.grades[convertGrade(gradeData.grade)]

  return res.status(200).json({
    data: { price, grade: gradeData.grade },
    message: 'price fetched successfully.',
  })
}

const calculatePriceAdmin = async (req, res) => {
  try {
    const { adminAnswer } = req.body
    const { MobileID: modelId, storage, ram: RAM } = adminAnswer

    const query = Object.fromEntries(
      Object.entries({
        coreCode: adminAnswer.Core,
        warrentyCode: adminAnswer.Warranty,
        displayCode: adminAnswer.Display,
        functionalMajorCode: adminAnswer.Functional_major,
        functionalMinorCode: adminAnswer.Functional_minor,
        cosmeticsCode: adminAnswer.Cosmetics,
        accessoriesCode: adminAnswer.Accessories,
        functionalCode: adminAnswer.Functional,
      }).filter(([_, value]) => value !== ''),
    )

    const gradeData =
      query.coreCode !== CORE2
        ? await phoneCondition
            .findOne((({ coreCode, ...rest }) => rest)(query))
            .select('grade')
        : { grade: 'E' }

    const priceData = await gradeprices
      .findOne({
        modelId,
        $or: [
          { storage, RAM },
          { storage, RAM: { $exists: false } },
          { storage: { $exists: false }, RAM },
          { storage: { $exists: false }, RAM: { $exists: false } },
        ],
      })
      .select('grades')

    const price =
      query.coreCode === CORE2
        ? priceData.grades.E
        : priceData.grades[convertGrade(gradeData.grade)]
    return res.status(200).json({
      data: { price, grade: gradeData.grade },
      message: 'price fetched successfully.',
    })
  } catch (e) {
    return res.status(500).json({ message: e.message })
  }
}

// ---- LIFECYCLE REPORT HELPERS ---- //
// Lifecycle rows belong to the lead's company and store; the user's are used
// only for older leads saved without them (a user who moved later must not
// take old leads along).
const leadFirstMatch = (field, value) => ({
  $match: {
    $or: [
      { [`lead.${field}`]: value },
      { [`lead.${field}`]: null, [`user.${field}`]: value },
    ],
  },
})
const lifecycleStoreFilter = (store) =>
  buildStoreFilter(store, 'storeId').map((stage) =>
    leadFirstMatch('storeId', stage.$match.storeId),
  )

// Helper to apply role-based store scoping with company scoping
const applyStoreAndCompanyScopingToLifecycle = (
  pipeline,
  isSuperAdmin,
  isCompanyAdmin,
  loggedInUser,
  store,
) => {
  // Sub Admin: always limited to the assigned companies (checked first, so a
  // store from another company cannot widen it).
  if (isSubAdmin(loggedInUser)) {
    pipeline.push(leadFirstMatch('companyId', companyFilterValue(loggedInUser)))
    if (store) {
      pipeline.push(...lifecycleStoreFilter(store))
    }
    return
  }

  if (!isSuperAdmin && !isCompanyAdmin && store) {
    pipeline.push(...lifecycleStoreFilter(store))
    return
  }

  if (isCompanyAdmin && loggedInUser.companyId) {
    pipeline.push(leadFirstMatch('companyId', loggedInUser.companyId))
    if (store) {
      pipeline.push(...lifecycleStoreFilter(store))
    }
    return
  }

  if (isSuperAdmin && store) {
    pipeline.push(...lifecycleStoreFilter(store))
  }
}

const buildSearchMatchStage = (search) => ({
  $match: {
    $or: [
      { 'lead.model.name': { $regex: search, $options: 'i' } },
      { 'lead.phoneNumber': { $regex: search, $options: 'i' } },
      { 'lead.emailId': { $regex: search, $options: 'i' } },
      { 'user.firstName': { $regex: search, $options: 'i' } },
      { 'lead.uniqueCode': { $regex: search, $options: 'i' } },
      { 'lead.name': { $regex: search, $options: 'i' } },
      { 'user.name': { $regex: search, $options: 'i' } },
    ],
  },
})

// ---- LIFECYCLE REPORTS ---- //
async function lifecycleReport(req, res, eventType, dataKey) {
  try {
    const loggedInUser = await getLoggedInUser(req.userId)
    if (!loggedInUser) {
      return handleForbidden(res)
    }

    const isSuperAdmin = loggedInUser.role === LITERALS.SUPER_ADMIN
    const isCompanyAdmin = loggedInUser.role === LITERALS.COMPANY_ADMIN
    const page = Number(req.query.page) || 0
    const limit = Number(req.query.limit) || 10
    const { time, search, fromdate, todate } = req.query
    let { store } = req.query

    // Store-level filtering for Admin Manager/Manager/Technician
    const storeScopingResult = applyStoreScoping(loggedInUser, isSuperAdmin)
    if (storeScopingResult?.isEmpty) {
      return res
        .status(200)
        .json({ code: 200, data: { [dataKey]: { count: 0, data: [] } } })
    }
    if (storeScopingResult?.store) {
      store = storeScopingResult.store
    }

    const { startDate, endDate } = timeRangeCal.timeRangeCal(
      time,
      fromdate,
      todate,
    )

    const query = [
      {
        $match: {
          eventType,
          updatedAt: { $gte: startDate.toDate(), $lte: endDate.toDate() },
        },
      },
    ]
    // Cancelled leads are sold leads, so the default "not sold" filter from
    // orderPipe must be lifted for the Cancelled tab.
    const requestedStatus = (req.query.status || '').trim()
    const basePipe =
      eventType === LITERALS.EVENT_ORDER_CREATED &&
      requestedStatus === 'Cancelled'
        ? orderPipe.filter(
            (stage) => !(stage.$match && stage.$match['lead.is_selled'] === false),
          )
        : orderPipe
    const aggregationPipeline = [...basePipe, { $sort: { createdAt: -1 } }]

    // Apply role-based store filtering
    applyStoreAndCompanyScopingToLifecycle(
      aggregationPipeline,
      isSuperAdmin,
      isCompanyAdmin,
      loggedInUser,
      store,
    )

    // Cancelled leads are hidden by default on the Customer Table. They are
    // returned only when the Cancelled tab explicitly asks for them.
    if (eventType === LITERALS.EVENT_ORDER_CREATED) {
      aggregationPipeline.push({
        $match:
          requestedStatus === 'Cancelled'
            ? { 'lead.status': 'Cancelled' }
            : { 'lead.status': { $ne: 'Cancelled' } },
      })
    }

    // Apply search filter
    if (search) {
      aggregationPipeline.push(buildSearchMatchStage(search))
    }

    const skip = page * limit
    const countResult = await leadLifecycle.aggregate([
      ...query,
      ...aggregationPipeline,
      { $count: 'totalCount' },
    ])
    const totalCount = countResult[0]?.totalCount || 0

    const results = await leadLifecycle.aggregate([
      ...query,
      ...aggregationPipeline,
      { $skip: skip },
      { $limit: limit },
    ])
    const data = { [dataKey]: { count: totalCount, data: results } }

    return res.status(200).json({ code: 200, data })
  } catch (err) {
    return res
      .status(500)
      .json({ code: 500, message: 'An error occurred', error: err.toString() })
  }
}

const orderCreated = (req, res) =>
  lifecycleReport(req, res, LITERALS.EVENT_ORDER_CREATED, 'orderData')
const QuoteCreated = (req, res) =>
  lifecycleReport(req, res, LITERALS.EVENT_QUOTE_CREATED, 'quoteData')

export default {
  findAll,
  findAllSelled,
  findAllSelledDownload,
  findLeadById,
  calculatePriceAdmin,
  orderCreated,
  QuoteCreated,
  orderPipe,
  getLeadById,
}
