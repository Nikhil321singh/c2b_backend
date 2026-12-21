import storeModel from '../models/storeModel.js'
import axios from 'axios'
import xlsx from 'xlsx'
import utils from '../utils/required.js'
import UsersModel from '../models/UsersModel.js'
import devicesLotModel from '../models/devicesLotModel.js'
import leadModel from '../models/leadsModel.js'
import timeRangeCal from '../utils/timeRangeCal.js'
import AWS from 'aws-sdk'
import { ROLES } from '../middlewares/rbac.js'
import {
  canAccessCompany,
  companyFilterValue,
  isSubAdmin,
} from '../utils/companyAccess.js'
import mongoose from 'mongoose'
import { parseFile } from '../utils/fileParsingUtils.js'
import { safeLog } from '../utils/piiMasking.js'
import { resolveCeilingRequests } from '../services/payoutCeiling/requests.js'
import {
  compareUpdate,
  lastChangeOf,
  readChangeMeta,
  recordChange,
  stripChangeMeta,
} from '../utils/changeAudit.js'

const FP = '$price'
const FN = '$negotiatedAmount'
const FC = '$couponDiscount'
const CALC_PRICE = { $add: [FP, { $ifNull: ['$bonusPrice', 0] }, { $ifNull: [FN, 0] }, { $ifNull: [FC, 0] }] }

const MESSAGES = {
  INTERNAL_SERVER: 'Internal Server Error',
  FORBIDDEN: 'Forbidden',
  FORBIDDEN_USER: 'Forbidden: User not found.',
  NO_FILE: 'No file URL provided',
  INVALID_FILE: 'Empty or invalid file format',
  INVALID_STORE: 'Invalid store data format',
}

const STATUS = {
  PICKUP_CONFIRMED: 'Pickup Confirmed',
  AVAILABLE_FOR_PICKUP: 'Available For Pickup',
  PENDING: 'Pending',
  COMPLETED: 'Completed',
  IN_PROGRESS: 'In Progress',
}

const ROLE_NAMES = {
  ADMIN_MANAGER: 'Admin Manager',
  MANAGER: 'Manager',
  TECHNICIAN: 'Technician',
}

const PAYOUT_CONFIGURATION_ROLES = new Set([
  ROLES.SUPER_ADMIN,
  ROLES.SUB_ADMIN,
  ROLES.COMPANY_ADMIN,
  ROLES.ADMIN_MANAGER,
])

const ROLES_WITH_ASSIGNED_STORES = [
  ROLE_NAMES.ADMIN_MANAGER,
  ROLE_NAMES.MANAGER,
  ROLE_NAMES.TECHNICIAN,
]

const s3Bucket = new AWS.S3({
  region: process.env.S3_REGION,
  accessKeyId: process.env.S3_ACCESS_KEY,
  secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
})

export const PAYOUT_MODES = ['MANUAL', 'HSBC_UPI', 'HSBC_IMPS', 'HSBC_NEFT']

export const normalizePayoutSettings = (settings = {}) => {
  const normalized = {
    enabled: settings.enabled === true,
    mode: PAYOUT_MODES.includes(settings.mode) ? settings.mode : 'MANUAL',
    approvalEnabled: settings.approvalEnabled === true,
    approvalThreshold: Number(settings.approvalThreshold || 0),
    payoutCeiling: Number(settings.payoutCeiling || 0),
    customerLinkExpiryMinutes: Number(
      settings.customerLinkExpiryMinutes || 30,
    ),
  }
  if (
    !Number.isFinite(normalized.approvalThreshold) ||
    normalized.approvalThreshold < 0 ||
    !Number.isFinite(normalized.payoutCeiling) ||
    normalized.payoutCeiling < 0 ||
    !Number.isFinite(normalized.customerLinkExpiryMinutes) ||
    normalized.customerLinkExpiryMinutes < 5 ||
    normalized.customerLinkExpiryMinutes > 1440
  ) {
    throw new Error('Invalid payout configuration values')
  }
  return normalized
}

// ========== CRUD FUNCTIONS ==========
const create = async (req, res) => {
  try {
    const userId = req.userId
    req.body.createdBy = userId
    if (
      req.body.payoutSettings &&
      !PAYOUT_CONFIGURATION_ROLES.has(req.userRole)
    ) {
      return res
        .status(403)
        .json({ message: 'Payout configuration permission required' })
    }
    if (req.body.payoutSettings) {
      req.body.payoutSettings = normalizePayoutSettings(
        req.body.payoutSettings,
      )
    }

    // Validate required companyId
    if (!req.body.companyId) {
      return res.status(400).json({ message: 'companyId is required' })
    }

    // Company scoping check (Sub Admin: any assigned company)
    if (
      req.userRole !== ROLES.SUPER_ADMIN &&
      (isSubAdmin(req.scopeUser)
        ? !canAccessCompany(req.scopeUser, req.body.companyId)
        : req.body.companyId.toString() !== req.userCompanyId.toString())
    ) {
      return res
        .status(403)
        .json({ message: 'Cannot create store for another company' })
    }

    const { error } = utils.storeValidation(req.body)
    if (error) {
      return res.status(400).send({ message: error.details[0].message })
    }

    const lastDoc = await storeModel
      .findOne({ uniqueId: { $ne: '' } })
      .sort({ createdAt: -1 })
    let uniqueId = 'STOREG100'

    if (lastDoc) {
      const numbersArray = lastDoc?.uniqueId?.match(/\d+/g)
      const code = numbersArray ? numbersArray.map(Number) : []
      uniqueId = `STOREG${Number(code) + 1}`
    }

    const result = await storeModel({
      ...req.body,
      uniqueId,
      createdBy: userId,
    }).save()

    return res.status(200).json({ result })
  } catch (err) {
    return res.status(500).json({ message: err.message, status: 500 })
  }
}

// Fields set by the system, never taken from the edit form.
const STORE_SYSTEM_FIELDS = [
  '_id',
  'id',
  'createdBy',
  'updatedBy',
  'createdAt',
  'updatedAt',
  'lastChange',
  '__v',
]

const storeActorOf = (req) => ({
  _id: req.userId,
  role: req.userRole,
  name: req.scopeUser?.name,
})

const canReachCompany = (req, companyId) =>
  req.userRole === ROLES.SUPER_ADMIN ||
  (isSubAdmin(req.scopeUser)
    ? canAccessCompany(req.scopeUser, companyId)
    : String(companyId) === String(req.userCompanyId))

// A store keeps its company once it has users or leads: its history stays
// with that company. Only Super Admin (or a Sub Admin of both companies) may
// move an empty store.
const checkStoreCompanyChange = async (req, existingStore) => {
  const target = req.body.companyId
  if (target === undefined || target === null || target === '') {
    delete req.body.companyId
    return null
  }
  if (String(target) === String(existingStore.companyId)) {
    delete req.body.companyId
    return null
  }
  if (req.userRole !== ROLES.SUPER_ADMIN && !isSubAdmin(req.scopeUser)) {
    return { status: 403, message: 'Only Super Admin can move a store to another company' }
  }
  if (!mongoose.isValidObjectId(target) || !/^[a-f\d]{24}$/i.test(String(target))) {
    return { status: 422, message: 'Invalid companyId format' }
  }
  if (!canReachCompany(req, target)) {
    return { status: 403, message: 'Cannot move a store to a company not assigned to you' }
  }
  const [users, storeLeads] = await Promise.all([
    UsersModel.countDocuments({
      $or: [{ storeId: existingStore._id }, { assignedStores: existingStore._id }],
    }),
    leadModel.countDocuments({ storeId: existingStore._id }),
  ])
  if (users > 0 || storeLeads > 0) {
    return {
      status: 409,
      message:
        `This store has ${users} user(s) and ${storeLeads} lead(s), so it stays with its company. ` +
        'Move the users to another store, or create a new store in the other company.',
    }
  }
  return null
}

// A change that needs a permission or a confirmation first. Null when none.
const storeChangeRefusal = (req, changedFields, confirmed) => {
  // The form always sends the payout block: refuse only a real change.
  if (changedFields.has('payoutSettings') && !PAYOUT_CONFIGURATION_ROLES.has(req.userRole)) {
    return { status: 403, body: { message: 'Payout configuration permission required' } }
  }
  if (changedFields.has('companyId') && !confirmed) {
    return {
      status: 428,
      body: {
        message: 'Please confirm moving this store to the new company',
        code: 'CONFIRMATION_REQUIRED',
      },
    }
  }
  return null
}

// Writes only the fields that changed, and only if nobody changed the store
// since it was read. Resolves null when someone else did.
const saveStoreIfUnchanged = (req, existingStore, changedFields, meta, changes) => {
  const set = Object.fromEntries(
    Object.entries(req.body).filter(([field]) => changedFields.has(field)),
  )
  set.updatedBy = req.userId
  set.lastChange = lastChangeOf(meta, storeActorOf(req), changes)

  const filter = { _id: existingStore._id }
  if (existingStore.updatedAt) {
    filter.updatedAt = existingStore.updatedAt
  }
  return storeModel.findOneAndUpdate(
    filter,
    { $set: set },
    { new: true, runValidators: true },
  )
}

const update = async (req, res) => {
  try {
    const storeId = req.body._id || req.body.id
    if (!mongoose.isValidObjectId(storeId)) {
      return res.status(400).json({ message: 'Valid store id is required' })
    }
    const existingStore = await storeModel.findById(storeId).lean()
    if (!existingStore) {
      return res.status(404).json({ message: 'Store not found' })
    }
    if (!canReachCompany(req, existingStore.companyId)) {
      return res
        .status(403)
        .json({ message: 'Cannot update a store from another company' })
    }

    // Store configuration asks no reason; the log records who changed what,
    // with this reason when none is sent. The effective date is today.
    const meta = readChangeMeta(req.body, new Date(), { defaultReason: 'Store details updated' })
    if (meta.error) {
      return res.status(422).json({ message: meta.error })
    }
    const confirmed = req.body.confirmed === true || req.body.confirmed === 'true'
    stripChangeMeta(req.body)
    STORE_SYSTEM_FIELDS.forEach((field) => delete req.body[field])

    const companyError = await checkStoreCompanyChange(req, existingStore)
    if (companyError) {
      return res.status(companyError.status).json({ message: companyError.message })
    }

    if (req.body.payoutSettings) {
      req.body.payoutSettings = normalizePayoutSettings(
        req.body.payoutSettings,
      )
    }

    const changes = await compareUpdate(storeModel, existingStore, req.body)
    if (!changes.length) {
      return res.status(200).json({ message: 'No changes to save', result: existingStore })
    }
    const changedFields = new Set(changes.map((change) => change.field))

    const refusal = storeChangeRefusal(req, changedFields, confirmed)
    if (refusal) {
      return res.status(refusal.status).json(refusal.body)
    }
    const isMove = changedFields.has('companyId')

    const result = await saveStoreIfUnchanged(req, existingStore, changedFields, meta, changes)
    if (!result) {
      return res.status(409).json({
        message: 'This store was changed by someone else. Please reload and try again.',
      })
    }

    await recordChange({
      entityType: 'store',
      entityId: existingStore._id,
      action: isMove ? 'MOVE' : 'UPDATE',
      changes,
      meta,
      actor: storeActorOf(req),
      companyIds: [existingStore.companyId, result.companyId],
      req,
    })

    // A ceiling high enough now approves the store's open ceiling requests.
    if (changedFields.has('payoutSettings')) {
      await resolveCeilingRequests({ storeId: existingStore._id, actorId: req.userId })
    }

    return res.status(200).json({ result, message: 'Store updated successfully' })
  } catch (err) {
    safeLog.error('Store update error:', err)
    return res.status(500).json({ message: 'Failed to update store', status: 500 })
  }
}

// Sub Admin: only stores of the assigned companies.
const subAdminStoreDenied = async (req) => {
  if (!isSubAdmin(req.scopeUser)) {
    return false
  }
  const storeId = req.query._id || req.query.id
  if (!mongoose.isValidObjectId(storeId)) {
    return false
  }
  const store = await storeModel.findById(storeId).select('companyId').lean()
  return Boolean(store) && !canAccessCompany(req.scopeUser, store.companyId)
}

const deleteById = async (req, res) => {
  try {
    if (await subAdminStoreDenied(req)) {
      return res
        .status(403)
        .json({ message: 'Cannot delete a store from another company' })
    }
    const result = await storeModel.findByIdAndDelete({
      _id: req.query._id || req.query.id,
    })
    return res.status(200).json({ result })
  } catch (err) {
    return res.status(500).json({ message: err.message, status: 500 })
  }
}

const findById = async (req, res) => {
  try {
    if (await subAdminStoreDenied(req)) {
      return res
        .status(403)
        .json({ message: 'Cannot view a store from another company' })
    }
    // Plain object: the field-level access middleware masks plain objects
    // only, and sent a Mongoose document back as its internals ($__, _doc).
    const storeData = await storeModel
      .findById({
        _id: req.query._id || req.query.id,
      })
      .lean()
    return res.status(200).json({ result: storeData })
  } catch (err) {
    return res
      .status(500)
      .json({ message: MESSAGES.INTERNAL_SERVER, status: 500 })
  }
}

const escapeStoreSearch = (value) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const findAll = async (req, res) => {
  try {
    const userId = req.userId
    const user = await UsersModel.findById(userId).select(
      'role storeId companyId assignedStores assignedCompanies',
    )
    if (!user) {
      return res.status(403).json({ message: 'EHRTEHGUTIGHHU4' })
    }

    const query = {}
    // Only a single string is a valid search (?search=a&search=b gives an array).
    const search =
      typeof req.query.search === 'string' ? req.query.search.trim() : ''
    // OPTIMIZATION: Reduce default limit from 9999 to 50 to prevent full collection scans
    const limit = parseInt(req.query.limit) || 50
    const page = parseInt(req.query.page) || 1
    const skip = (page - 1) * limit

    // Company scoping - users can only see stores from their company
    if (isSubAdmin(user)) {
      query.companyId = companyFilterValue(user)
    } else if (user.role !== ROLES.SUPER_ADMIN) {
      query.companyId = user.companyId
    }

    // Role-based store filtering
    if (ROLES_WITH_ASSIGNED_STORES.includes(user.role)) {
      // Managers and Technicians see only assigned stores
      if (!user.assignedStores || user.assignedStores.length === 0) {
        return res.status(200).json({ result: [], totalRecords: 0 })
      }
      query._id = { $in: user.assignedStores }
    } else if (user.role === ROLES.STORE_ADMIN) {
      // Store Admins see only their own store
      if (!user.storeId) {
        return res.status(200).json({ result: [], totalRecords: 0 })
      }
      query._id = user.storeId
    }

    // Search: store name, email, unique ID or region; case-insensitive, partial
    // match. The text is escaped so characters such as "+", "(" or "." are
    // matched literally instead of being read as a regular expression.
    if (search) {
      const pattern = { $regex: escapeStoreSearch(search), $options: 'i' }
      query.$or = [
        { storeName: pattern },
        { email: pattern },
        { uniqueId: pattern },
        { region: pattern },
      ]
    }

    // Company name filter
    if (req.query.companyId) {
      query.companyId = req.query.companyId
    }

    // Status filter
    if (req.query.status) {
      query.status = req.query.status
    }

    // OPTIMIZATION: Parallelize find and count queries to reduce total time
    const [stores, totalRecords] = await Promise.all([
      storeModel
        .find(query)
        .populate(
          'companyId',
          'name companyCode buybackPayoutSettings.enabled',
        )
        .sort({ updatedAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      storeModel.countDocuments(query)
    ])

    return res.status(200).json({
      result: stores,
      totalRecords,
      currentPage: page,
      totalPages: Math.ceil(totalRecords / limit),
    })
  } catch (err) {
    safeLog.error('Find all stores error:', err)
    return res.status(500).json({ message: 'URTUIGRTUIGRTUGI' })
  }
}

// ========== FILE UPLOAD HELPERS ==========
const parseS3Url = (url) => {
  const match = url.match(/^https:\/\/(.+)\.s3\.(.+)\.amazonaws\.com\/(.+)$/)
  if (!match) {
    throw new Error('Invalid S3 URL format')
  }
  const [, bucket, key] = match
  return { bucket, key: decodeURIComponent(key) }
}

const fetchAndProcessFile = async (fileUrl) => {
  const { bucket, key } = parseS3Url(fileUrl)
  const signedUrl = s3Bucket.getSignedUrl('getObject', {
    Bucket: bucket,
    Key: key,
    Expires: 60,
  })
  const response = await axios.get(signedUrl, { responseType: 'arraybuffer' })

  const workbook = xlsx.read(response.data, { type: 'buffer' })
  const sheetNameList = workbook.SheetNames
  return xlsx.utils.sheet_to_json(workbook.Sheets[sheetNameList[0]], {
    defval: '',
  })
}

// Helper to validate required store fields
const validateStoreFields = (store) => {
  return (
    store.storeName &&
    store.companyCode &&
    store.region &&
    store.contactNumber &&
    store.address
  )
}

// Helper to get company map
const getCompanyMap = async () => {
  const companyModel = (await import('../models/companyModel.js')).default
  const companies = await companyModel.find({}, 'companyCode _id')
  return new Map(
    companies.map((c) => [c.companyCode?.toLowerCase().trim(), c._id]),
  )
}

// Helper to get next unique ID number
const getNextUniqueIdNumber = async () => {
  const lastDoc = await storeModel
    .findOne({ uniqueId: { $ne: '' } })
    .sort({ createdAt: -1 })

  if (lastDoc) {
    const numbersArray = lastDoc?.uniqueId?.match(/\d+/g)
    const code = numbersArray ? numbersArray.map(Number) : []
    return Number(code) + 1
  }
  return 100
}

// Helper to process a single store row
const processStoreRow = async (
  store,
  rowNumber,
  companyMap,
  nextUniqueIdNumber,
  userId,
) => {
  // Validate required fields
  if (!validateStoreFields(store)) {
    return {
      error: {
        row: rowNumber,
        message:
          'Missing required fields (storeName, companyCode, region, contactNumber, address)',
        data: store,
      },
    }
  }

  // Map companyCode to companyId
  const companyId = companyMap.get(store.companyCode.toLowerCase().trim())
  if (!companyId) {
    return {
      error: {
        row: rowNumber,
        message: `Company not found with code: ${store.companyCode}`,
        data: store,
      },
    }
  }

  // Check if store already exists
  const exists = await storeModel.findOne({
    storeName: { $regex: `^${store.storeName.trim()}$`, $options: 'i' },
    companyId: companyId,
    region: store.region.trim(),
  })

  let uniqueId
  if (exists) {
    uniqueId = exists.uniqueId
  } else {
    uniqueId = `STOREG${nextUniqueIdNumber.value}`
    nextUniqueIdNumber.value++
  }

  // Prepare store data
  const storeData = {
    storeName: store.storeName.trim(),
    companyId: companyId,
    region: store.region.trim(),
    email: store.email?.trim() || '',
    uniqueId: uniqueId,
    contactNumber: store.contactNumber.toString().trim(),
    address: store.address.trim(),
    createdBy: userId,
  }

  if (exists) {
    const updatedStore = await storeModel.findByIdAndUpdate(
      exists._id,
      { ...storeData, uniqueId: exists.uniqueId, updatedBy: userId },
      { new: true },
    )
    return { updated: updatedStore }
  } else {
    const newStore = await storeModel.create(storeData)
    return { inserted: newStore }
  }
}

const uploadData = async (req, res) => {
  try {
    const userId = req.userId

    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded.' })
    }

    const stores = await parseFile(req.file)
    if (!stores || stores.length === 0) {
      return res
        .status(400)
        .json({ message: 'The uploaded file is empty or invalid.' })
    }

    const companyMap = await getCompanyMap()
    const nextUniqueIdNumber = { value: await getNextUniqueIdNumber() }

    const updated = []
    const inserted = []
    const errors = []

    for (const [index, store] of stores.entries()) {
      const rowNumber = index + 2
      const result = await processStoreRow(
        store,
        rowNumber,
        companyMap,
        nextUniqueIdNumber,
        userId,
      )

      if (result.error) {
        errors.push(result.error)
      } else if (result.updated) {
        updated.push(result.updated)
      } else if (result.inserted) {
        inserted.push(result.inserted)
      }
    }

    return res.status(200).json({
      success: true,
      updated: updated.length,
      inserted: inserted.length,
      errors: errors.length,
      updatedStores: updated,
      insertedStores: inserted,
      errorDetails: errors,
    })
  } catch (err) {
    return res.status(500).json({ message: err.message, status: 500 })
  }
}

// ========== ADMIN REPORT HELPERS ==========
// Helper to build store access filter based on role
const buildStoreAccessFilter = (user, isCompanyAdmin) => {
  if (isCompanyAdmin) {
    if (!user.companyId) {
      return null
    }
    return { 'store.companyId': user.companyId }
  }

  if (ROLES_WITH_ASSIGNED_STORES.includes(user.role)) {
    if (!user.assignedStores || user.assignedStores.length === 0) {
      return null
    }
    return { 'store._id': { $in: user.assignedStores } }
  }

  if (!user.storeId) {
    return null
  }
  return { 'store._id': user.storeId }
}

// Helper to apply company and store filtering to pipeline
const applyCompanyAndStoreFiltering = (
  pipeline,
  companyId,
  isSuperAdmin,
  user,
  isCompanyAdmin,
) => {
  // Filter by companyId if provided
  if (companyId) {
    pipeline.push({
      $match: { 'store.companyId': new mongoose.Types.ObjectId(companyId) },
    })
    return true
  }
  // Sub Admin with no company picked: every assigned company.
  if (isSubAdmin(user)) {
    pipeline.push({ $match: { 'store.companyId': companyFilterValue(user) } })
    return true
  }
  // Apply role-based filtering if no companyId filter was applied
  if (!isSuperAdmin) {
    const storeFilter = buildStoreAccessFilter(user, isCompanyAdmin)
    if (!storeFilter) {
      return false
    }
    pipeline.push({ $match: storeFilter })
  }
  return true
}

const buildPipeline = (
  user,
  isSuperAdmin,
  isCompanyAdmin,
  leadIds,
  initialMatchQuery,
  finalMatchQuery,
  companyId = null,
) => {
  const pipeline = [
    {
      $lookup: {
        from: 'users',
        localField: 'userId',
        foreignField: '_id',
        as: 'user',
      },
    },
    { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'stores',
        localField: 'storeId',
        foreignField: '_id',
        as: 'store',
      },
    },
    { $unwind: '$store' },
  ]

  const hasAccess = applyCompanyAndStoreFiltering(
    pipeline,
    companyId,
    isSuperAdmin,
    user,
    isCompanyAdmin,
  )

  if (!hasAccess) {
    return []
  }

  pipeline.push(
    { $match: initialMatchQuery },
    {
      $addFields: {
        data: {
          storeName: '$store.storeName',
          storeId: '$store._id',
          userId: '$user._id',
          userEmail: '$user.email',
          userRole: '$user.role',
        },
      },
    },
    {
      $group: {
        _id: { $dateToString: { format: '%d/%m/%Y', date: '$createdAt' } },
        totalAvailableForPickup: {
          $sum: {
            $cond: [{ $eq: ['$status', STATUS.AVAILABLE_FOR_PICKUP] }, 1, 0],
          },
        },
        priceOfferToCustomer: {
          $sum: {
            $cond: [
              { $eq: ['$status', STATUS.AVAILABLE_FOR_PICKUP] },
              CALC_PRICE,
              0,
            ],
          },
        },
        totalPicked: {
          $sum: { $cond: [{ $in: ['$_id', leadIds] }, 1, 0] },
        },
        totalPickedPrice: {
          $sum: {
            $cond: [
              { $in: ['$_id', leadIds] },
              CALC_PRICE,
              0,
            ],
          },
        },
        pendingForPickup: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$status', STATUS.AVAILABLE_FOR_PICKUP] },
                  { $not: { $in: ['$_id', leadIds] } },
                ],
              },
              1,
              0,
            ],
          },
        },
        pendingForPickupPrice: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$status', STATUS.AVAILABLE_FOR_PICKUP] },
                  { $not: { $in: ['$_id', leadIds] } },
                ],
              },
              CALC_PRICE,
              0,
            ],
          },
        },
        data: {
          $push: {
            $cond: [
              { $eq: ['$status', STATUS.COMPLETED] },
              {
                storeId: '$data.storeId',
                storeName: '$data.storeName',
                region: '$store.region',
                availableForPickup: 1,
                price: { $add: [FP, { $ifNull: [FN, 0] }, { $ifNull: [FC, 0] }] },
                finalPrice: CALC_PRICE,
                exactValue: { $ifNull: ['$exactValue', FP] },
                slabBonusAmount: { $ifNull: ['$slabBonusAmount', 0] },
                negotiatedAmount: { $ifNull: [FN, 0] },
                couponDiscount: { $ifNull: [FC, 0] },
                couponCode: { $ifNull: ['$couponCode', ''] },
                slabApplied: { $ifNull: ['$slabApplied', ''] },
              },
              null,
            ],
          },
        },
      },
    },
    { $match: finalMatchQuery },
    {
      $project: {
        _id: 0,
        date: '$_id',
        datenew: {
          $dateFromString: { dateString: '$_id', format: '%d/%m/%Y' },
        },
        totalAvailableForPickup: 1,
        priceOfferToCustomer: 1,
        totalPicked: 1,
        totalPickedPrice: 1,
        pendingForPickup: 1,
        pendingForPickupPrice: 1,
        data: { $filter: { input: '$data', cond: { $ne: ['$$this', null] } } },
      },
    },
    { $sort: { datenew: -1 } },
  )

  return pipeline
}

const mapData = (data, key) => {
  try {
    return data.map((item) => item[key] || 0).reduce((acc, num) => acc + num, 0)
  } catch {
    return 0
  }
}

const calculateTotals = (result) => ({
  totalAvailableForPickup: mapData(result, 'totalAvailableForPickup'),
  totalPriceOfferToCustomer: mapData(result, 'priceOfferToCustomer'),
  totalPicked: mapData(result, 'totalPicked'),
  totalPickedPrice: mapData(result, 'totalPickedPrice'),
  totalPendingForPickup: mapData(result, 'pendingForPickup'),
  totalPendingForPickupPrice: mapData(result, 'pendingForPickupPrice'),
})

// Helper to validate company filter access
const validateCompanyFilter = (companyId, isSuperAdmin, user) => {
  if (!companyId) {
    return null
  }

  if (!mongoose.Types.ObjectId.isValid(companyId)) {
    return {
      status: 400,
      message: 'Invalid companyId format',
    }
  }

  const allowed = isSubAdmin(user)
    ? canAccessCompany(user, companyId)
    : companyId === user.companyId.toString()
  if (!isSuperAdmin && !allowed) {
    return {
      status: 403,
      message: 'Forbidden: Cannot access reports from another company',
    }
  }

  return null
}

// Helper to build match queries
const buildAdminReportQueries = (search, fromDate, toDate) => {
  const finalMatchQuery = search
    ? { 'data.storeName': { $regex: search, $options: 'i' } }
    : {}
  const initialMatchQuery = { is_selled: true, status: { $ne: 'Cancelled' } }

  if (fromDate && toDate) {
    const { startDate, endDate } = timeRangeCal.timeRangeCal(
      '',
      fromDate,
      toDate,
    )
    initialMatchQuery.createdAt = {
      $gte: startDate.toDate(),
      $lte: endDate.toDate(),
    }
  }

  return { initialMatchQuery, finalMatchQuery }
}

const adminReport = async (req, res) => {
  try {
    const userId = req.userId
    const user = await UsersModel.findById(userId).select(
      'role storeId companyId assignedStores assignedCompanies',
    )
    if (!user) {
      return res.status(403).json({ message: MESSAGES.FORBIDDEN_USER })
    }

    const isSuperAdmin = user.role === ROLES.SUPER_ADMIN
    const isCompanyAdmin = user.role === 'Company Admin'
    const { search, fromDate, toDate, companyId } = req.query

    // Validate company filter access
    const validationError = validateCompanyFilter(companyId, isSuperAdmin, user)
    if (validationError) {
      return res
        .status(validationError.status)
        .json({ message: validationError.message })
    }

    const { initialMatchQuery, finalMatchQuery } = buildAdminReportQueries(
      search,
      fromDate,
      toDate,
    )

    const leadIds = await devicesLotModel.distinct('deviceList', {
      status: STATUS.PICKUP_CONFIRMED,
    })

    const pipeline = buildPipeline(
      user,
      isSuperAdmin,
      isCompanyAdmin,
      leadIds,
      initialMatchQuery,
      finalMatchQuery,
      companyId,
    )

    if (pipeline.length === 0) {
      return res.status(200).json({ total: {}, result: [] })
    }

    const result = await leadModel.aggregate(pipeline)
    const total = calculateTotals(result)

    // Cancelled leads are excluded from the completed counts above, but the
    // admin dashboard also exposes how many were cancelled.
    const cancelledQuery = { is_selled: true, status: 'Cancelled' }
    if (companyId) {
      cancelledQuery.companyId = new mongoose.Types.ObjectId(companyId)
    } else if (!isSuperAdmin) {
      if (isSubAdmin(user)) {
        cancelledQuery.companyId = companyFilterValue(user)
      } else if (isCompanyAdmin && user.companyId) {
        cancelledQuery.companyId = user.companyId
      } else if (user.assignedStores?.length) {
        cancelledQuery.storeId = { $in: user.assignedStores }
      } else if (user.storeId) {
        cancelledQuery.storeId = user.storeId
      }
    }
    total.totalCancelled = await leadModel.countDocuments(cancelledQuery)

    return res.status(200).json({ total, result })
  } catch (err) {
    return res.status(500).json({ message: err.message, status: 500 })
  }
}

export default {
  create,
  update,
  deleteById,
  findById,
  findAll,
  uploadData,
  adminReport,
}
