import mongoose from 'mongoose'
import { safeLog } from '../utils/piiMasking.js'
import brands from '../models/brandsModel.js'
import categoryModel from '../models/categoryModel.js'
import modelsModel from '../models/modelsModel.js'
import gradePriceModel from '../models/gradePriceModel.js'
import leadsModel from '../models/leadsModel.js'
import s3Controller from './s3.controller.js'
import { escapeRegex } from '../utils/modelManagementValidator.js'

const CATEGORY_NOT_FOUND = 'Category not found'
const BRAND_NOT_FOUND = 'Brand not found'
const MODEL_NOT_FOUND = 'Model not found'
const BRAND_ALREADY_EXISTS = 'Brand already exists'
const MODEL_ALREADY_EXISTS = 'Model already exists'
const BRAND_INFO = 'brandInfo'
const BRAND_INFO_REF = '$brandInfo'
const CATEGORY_INFO = 'categoryInfo'
const CATEGORY_INFO_REF = '$categoryInfo'

const PHOTO_FIELDS = ['front', 'back', 'upFront', 'downFront']

const notFoundResponse = (res, message) => res.status(404).json({ success: false, message })

const duplicateResponse = (res, message, errors) => res.status(409).json({ success: false, message, errors })

const parseVariants = (value) => (typeof value === 'string' ? JSON.parse(value) : value)

const getVariantLabel = (variant) => {
  const ram = variant.RAM ? ` / ${variant.RAM}` : ''
  return `${variant.storage}${ram}`
}

const ensureVariantIds = (config = []) =>
  config.map((variant) => {
    if (!variant.variantId) {
      variant.variantId = new mongoose.Types.ObjectId()
    }
    return variant
  })

const uploadPhotos = async (files = {}) => {
  const photos = {}
  await Promise.all(
    PHOTO_FIELDS.map(async (field) => {
      const file = files[field]?.[0]
      if (file) {
        photos[field] = await s3Controller.uploadFileBuffer(file)
      }
    }),
  )
  return photos
}

const nextViewOn = async () => {
  const last = await brands.findOne().sort({ viewOn: -1 }).select('viewOn')
  return last ? last.viewOn + 1 : 1
}

const isDuplicate = (value, query) => {
  const escaped = escapeRegex(value)
  return query.findOne({ name: { $regex: `^${escaped}$`, $options: 'i' } })
}

const create = async (req, res) => {
  try {
    const brandName = req.body.brandName.trim()
    const deviceType = req.body.deviceType.trim()

    const category = await categoryModel.findOne({ categoryCode: deviceType })
    if (!category) {
      return res.status(404).json({ success: false, message: CATEGORY_NOT_FOUND })
    }

    const duplicate = await isDuplicate(brandName, brands)
    if (duplicate) {
      return res.status(409).json({ success: false, message: BRAND_ALREADY_EXISTS, errors: { brandName: BRAND_ALREADY_EXISTS } })
    }

    const logo = await s3Controller.uploadFileBuffer(req.files.brandImage[0])
    const brand = await brands.create({
      name: brandName,
      logo,
      viewOn: await nextViewOn(),
      deviceTypes: [deviceType],
      isAdminAdded: true,
    })

    return res.status(201).json({ success: true, message: 'Brand created successfully', data: brand })
  } catch (error) {
    safeLog.error('create brand error:', error)
    return res.status(500).json({ success: false, message: error.message })
  }
}

const updateBrand = async (req, res) => {
  try {
    const { brandId, brandName } = req.body
    const deviceType = req.body.deviceType?.trim()

    const brand = await brands.findById(brandId)
    if (!brand) {
      return res.status(404).json({ success: false, message: BRAND_NOT_FOUND })
    }

    if (deviceType) {
      const category = await categoryModel.findOne({ categoryCode: deviceType })
      if (!category) {
        return res.status(404).json({ success: false, message: CATEGORY_NOT_FOUND })
      }
    }

    const duplicate = await isDuplicate(brandName, brands)
    if (duplicate && duplicate._id.toString() !== brandId) {
      return res.status(409).json({ success: false, message: BRAND_ALREADY_EXISTS, errors: { brandName: BRAND_ALREADY_EXISTS } })
    }

    const update = { name: brandName, isAdminAdded: true }
    if (req.files?.brandImage?.[0]) {
      update.logo = await s3Controller.uploadFileBuffer(req.files.brandImage[0])
    }
    if (deviceType && !brand.deviceTypes.includes(deviceType)) {
      update.deviceTypes = [...brand.deviceTypes, deviceType]
    }

    const updated = await brands.findByIdAndUpdate(brandId, { $set: update }, { new: true })
    return res.status(200).json({ success: true, message: 'Brand updated successfully', data: updated })
  } catch (error) {
    safeLog.error('updateBrand error:', error)
    return res.status(500).json({ success: false, message: error.message })
  }
}

const createModel = async (req, res) => {
  try {
    const { brandId, type, name, series } = req.body
    const variants = parseVariants(req.body.variants)

    const brand = await brands.findById(brandId)
    if (!brand) {
      return res.status(404).json({ success: false, message: BRAND_NOT_FOUND })
    }

    const category = await categoryModel.findOne({ categoryCode: type })
    if (!category) {
      return res.status(404).json({ success: false, message: CATEGORY_NOT_FOUND })
    }

    const duplicate = await modelsModel.findOne({
      brandId,
      type,
      name: { $regex: `^${escapeRegex(name)}$`, $options: 'i' },
    })
    if (duplicate) {
      return res.status(409).json({ success: false, message: MODEL_ALREADY_EXISTS, errors: { name: MODEL_ALREADY_EXISTS } })
    }

    const phonePhotos = await uploadPhotos(req.files)
    const model = await modelsModel.create({
      brandId,
      type,
      name,
      series: series || '',
      config: variants.map(({ storage, RAM }) => ({ storage, RAM: RAM || '' })),
      phonePhotos,
    })

    if (!brand.deviceTypes.includes(type)) {
      brand.deviceTypes.push(type)
      await brand.save()
    }

    return res.status(201).json({ success: true, message: 'Model created successfully', data: model })
  } catch (error) {
    safeLog.error('createModel error:', error)
    return res.status(500).json({ success: false, message: error.message })
  }
}

const validateModelUpdateReferences = async (req, model) => {
  if (req.body.brandId && req.body.brandId !== model.brandId.toString()) {
    const brand = await brands.findById(req.body.brandId)
    if (!brand) {
      return BRAND_NOT_FOUND
    }
  }
  if (req.body.type && req.body.type !== model.type) {
    const category = await categoryModel.findOne({ categoryCode: req.body.type })
    if (!category) {
      return CATEGORY_NOT_FOUND
    }
  }
  return null
}

const buildSubmittedVariants = (variants, existingVariants, existingById) => {
  const submittedVariants = []
  const changes = []

  for (const variant of variants) {
    const existing = variant.variantId
      ? existingById.get(variant.variantId.toString())
      : existingVariants.find(
          (item) => item.storage === variant.storage && (item.RAM || '') === (variant.RAM || ''),
        )

    submittedVariants.push({
      ...(existing ? { variantId: existing.variantId } : {}),
      storage: variant.storage,
      RAM: variant.RAM || '',
      price: existing ? existing.price : undefined,
    })

    if (existing && (existing.storage !== variant.storage || (existing.RAM || '') !== (variant.RAM || ''))) {
      changes.push({
        oldStorage: existing.storage,
        oldRam: existing.RAM || '',
        storage: variant.storage,
        ram: variant.RAM || '',
      })
    }
  }

  return { submittedVariants, changes }
}

const getRemovedVariants = (existingVariants, submittedVariants) => {
  const submittedIds = new Set(
    submittedVariants.filter((variant) => variant.variantId).map((variant) => variant.variantId.toString()),
  )
  return existingVariants.filter((variant) => !submittedIds.has(variant.variantId?.toString()))
}

const getLinkedRecordCount = async (model, variant) => {
  const priceCount = await gradePriceModel.countDocuments({ modelId: model._id, storage: variant.storage, RAM: variant.RAM || '' })
  const leadCount = await leadsModel.countDocuments({ modelId: model._id, storage: variant.storage, ram: variant.RAM || '' })
  return priceCount + leadCount
}

const updateGradePricesForChanges = async (model, changes) => {
  for (const change of changes) {
    await gradePriceModel.updateMany(
      { modelId: model._id, storage: change.oldStorage, RAM: change.oldRam },
      { $set: { storage: change.storage, RAM: change.ram } },
    )
  }
}

const updateModel = async (req, res) => {
  try {
    const { id } = req.params
    const { name, series } = req.body
    const variants = parseVariants(req.body.variants)

    const model = await modelsModel.findById(id)
    if (!model) {
      return notFoundResponse(res, MODEL_NOT_FOUND)
    }

    const referenceError = await validateModelUpdateReferences(req, model)
    if (referenceError) {
      return notFoundResponse(res, referenceError)
    }

    const duplicate = await modelsModel.findOne({
      brandId: model.brandId,
      type: model.type,
      name: { $regex: `^${escapeRegex(name)}$`, $options: 'i' },
      _id: { $ne: model._id },
    })
    if (duplicate) {
      return duplicateResponse(res, MODEL_ALREADY_EXISTS, { name: MODEL_ALREADY_EXISTS })
    }

    const existingVariants = ensureVariantIds(model.config || [])
    const existingById = new Map(
      existingVariants.filter((variant) => variant.variantId).map((variant) => [variant.variantId.toString(), variant]),
    )
    const { submittedVariants, changes } = buildSubmittedVariants(variants, existingVariants, existingById)
    const removedVariants = getRemovedVariants(existingVariants, submittedVariants)

    for (const variant of removedVariants) {
      const linkedCount = await getLinkedRecordCount(model, variant)
      if (linkedCount > 0) {
        return res.status(409).json({
          success: false,
          message: `Variant ${getVariantLabel(variant)} cannot be removed because prices or leads are linked to it`,
        })
      }
    }

    await updateGradePricesForChanges(model, changes)

    const uploadedPhotos = await uploadPhotos(req.files)
    model.name = name
    model.series = series || ''
    model.config = submittedVariants
    model.phonePhotos = { ...(model.phonePhotos?.toObject ? model.phonePhotos.toObject() : model.phonePhotos), ...uploadedPhotos }
    await model.save()

    return res.status(200).json({ success: true, message: 'Model updated successfully', data: model })
  } catch (error) {
    safeLog.error('updateModel error:', error)
    return res.status(500).json({ success: false, message: error.message })
  }
}

const getAdminModels = async (req, res) => {
  try {
    const { brandId, type, search = '', series = '', page, limit } = req.query
    const objectIdValue = new mongoose.Types.ObjectId(brandId)

    const match = { brandId: objectIdValue, type }
    if (search) {
      match.name = { $regex: escapeRegex(search), $options: 'i' }
    }
    if (series) {
      match.series = { $regex: escapeRegex(series), $options: 'i' }
    }

    const seriesAggregation = await modelsModel.aggregate([
      { $match: { brandId: objectIdValue, type } },
      { $group: { _id: '$series' } },
      { $sort: { _id: 1 } },
    ])
    const seriesList = [
      { name: 'All', seriesKey: '' },
      ...seriesAggregation
        .filter((item) => item._id)
        .map((item) => ({ name: item._id, seriesKey: item._id })),
    ]

    const basePipeline = [
      { $match: match },
      { $addFields: { allConfig: '$config' } },
      { $sort: { name: 1, series: 1 } },
      { $unwind: '$config' },
      {
        $lookup: {
          from: 'brands',
          localField: 'brandId',
          foreignField: '_id',
          as: BRAND_INFO,
        },
      },
      { $unwind: { path: BRAND_INFO_REF, preserveNullAndEmptyArrays: true } },
    ]

    const [countResult] = await modelsModel.aggregate([...basePipeline, { $count: 'total' }])
    const total = countResult?.total || 0

    const rows = await modelsModel.aggregate([
      ...basePipeline,
      { $skip: (page - 1) * limit },
      { $limit: limit },
      {
        $project: {
          _id: 1,
          variantId: '$config.variantId',
          modelName: '$name',
          brand: `${BRAND_INFO_REF}.name`,
          series: { $ifNull: ['$series', ''] },
          storage: { $ifNull: ['$config.storage', ''] },
          RAM: { $ifNull: ['$config.RAM', ''] },
          image: { $ifNull: ['$phonePhotos.front', ''] },
          variants: { $ifNull: ['$allConfig', []] },
          phonePhotos: {
            front: { $ifNull: ['$phonePhotos.front', ''] },
            back: { $ifNull: ['$phonePhotos.back', ''] },
            upFront: { $ifNull: ['$phonePhotos.upFront', ''] },
            downFront: { $ifNull: ['$phonePhotos.downFront', ''] },
          },
        },
      },
    ])

    return res.status(200).json({
      success: true,
      message: 'Models fetched successfully',
      data: rows,
      seriesList,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    })
  } catch (error) {
    safeLog.error('getAdminModels error:', error)
    return res.status(500).json({ success: false, message: error.message })
  }
}

const getBrands = async (req, res) => {
  try {
    const deviceType = req.query.deviceType
    let query = {}

    if (deviceType) {
      if (deviceType === 'more') {
        // For "mothen", exclude CTG1, CTG2, CTG5
        query = { deviceTypes: { $nin: ['CTG1', 'CTG2', 'CTG5'] } }
      } else {
        query = { deviceTypes: deviceType }
      }
    }

    const data = await brands.find(query).sort({ viewOn: 1 })
    res.status(200).json({ data, message: 'brands fetched successfully.' })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
}

const getAllBrandsModels = async (req, res) => {
  const deviceType = req.query.type || 'CTG1'

  try {
    const data = await modelsModel.aggregate([
      {
        $match: {
          type: deviceType,
        },
      },
      {
        $lookup: {
          from: 'brands',
          localField: 'brandId',
          foreignField: '_id',
          as: BRAND_INFO,
        },
      },
      {
        $unwind: BRAND_INFO_REF,
      },
      {
        $lookup: {
          from: 'categories',
          localField: 'type',
          foreignField: 'categoryCode',
          as: CATEGORY_INFO,
        },
      },
      {
        $unwind: CATEGORY_INFO_REF,
      },
      {
        $group: {
          _id: '$brandId',
          brand: { $first: BRAND_INFO_REF },
          models: {
            $push: {
              _id: '$_id',
              name: '$name',
              core: '$core',
              config: '$config',
              chipset: '$chipset',
              back_camera: '$back_camera',
              front_camera: '$front_camera',
              type: '$type',
              categoryName: `${CATEGORY_INFO_REF}.categoryName`,
            },
          },
        },
      },
    ])
    res.status(200).json({ data, message: 'data fetched successfully.' })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
}

//slecetd brnad all modelsModel

const SelectedBrandModels = async (req, res) => {
  try {
    const deviceType = req.body.deviceType || 'CTG1'
    const brandIdRaw =
      req.body.brandId ||
      req.body.brandid || // backward compatibility
      req.body.brandID

    const search = req.body.search || ''
    const series = req.body.series || ''
    const companyIdRaw = req.body.companyId || null

    /* ---------------- VALIDATION ---------------- */
    if (!brandIdRaw || !mongoose.Types.ObjectId.isValid(brandIdRaw)) {
      return res.status(400).json({ message: 'Invalid or missing brandId' })
    }

    const brandId = new mongoose.Types.ObjectId(brandIdRaw)
    const companyId =
      companyIdRaw && mongoose.Types.ObjectId.isValid(companyIdRaw)
        ? new mongoose.Types.ObjectId(companyIdRaw)
        : null

    /* ---------------- MODEL MATCH ---------------- */
    const modelMatch = {
      brandId,
      type: deviceType,
      name: { $regex: search, $options: 'i' },
    }

    if (series) {
      modelMatch.series = { $regex: series, $options: 'i' }
    }

    /* ---------------- PRICE LOOKUP PIPELINE ---------------- */
    const $modelId = '$modelId'
    const companyIdField = '$companyId'
    const priceLookupPipeline = companyId
      ? [
          // company price first, fallback to global
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: [$modelId, '$$modelId'] },
                  {
                    $or: [
                      { $eq: [companyIdField, companyId] },
                      {
                        $and: [
                          { $eq: ['$isGlobalPrice', true] },
                          {
                            $or: [
                              { $eq: [companyIdField, null] },
                              { $eq: [{ $type: companyIdField }, 'missing'] },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          },
          {
            $addFields: {
              priority: {
                $cond: [{ $eq: [companyIdField, companyId] }, 1, 2],
              },
            },
          },
          { $sort: { priority: 1, updatedAt: -1 } },
          {
            $group: {
              _id: { storage: '$storage', RAM: '$RAM' },
              priceDoc: { $first: '$$ROOT' },
            },
          },
          { $replaceRoot: { newRoot: '$priceDoc' } },
        ]
      : [
          // only global price
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: [$modelId, '$$modelId'] },
                  { $eq: ['$isGlobalPrice', true] },
                  {
                    $or: [
                      { $eq: [companyIdField, null] },
                      { $eq: [{ $type: companyIdField }, 'missing'] },
                    ],
                  },
                ],
              },
            },
          },
        ]

    /* ---------------- AGGREGATION ---------------- */
    const documents = await modelsModel.aggregate([
      { $match: modelMatch },

      {
        $lookup: {
          from: 'gradeprices',
          let: { modelId: '$_id' },
          pipeline: priceLookupPipeline,
          as: 'priceDocs',
        },
      },

      /* -------- Merge A_PLUS into config.price -------- */
      {
        $addFields: {
          config: {
            $map: {
              input: '$config',
              as: 'cfg',
              in: {
                $let: {
                  vars: {
                    matchedPrice: {
                      $first: {
                        $filter: {
                          input: '$priceDocs',
                          as: 'p',
                          cond: {
                            $and: [
                              { $eq: ['$$p.storage', '$$cfg.storage'] },
                              { $eq: ['$$p.RAM', '$$cfg.RAM'] },
                            ],
                          },
                        },
                      },
                    },
                  },
                  in: {
                    $mergeObjects: [
                      '$$cfg',
                      {
                        price: {
                          $ifNull: [
                            '$$matchedPrice.grades.A_PLUS',
                            '$$cfg.price',
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },

      /* -------- Remove priceDocs -------- */
      {
        $project: {
          priceDocs: 0,
        },
      },

      /* -------- Category -------- */
      {
        $lookup: {
          from: 'categories',
          localField: 'type',
          foreignField: 'categoryCode',
          as: CATEGORY_INFO,
        },
      },
      {
        $unwind: {
          path: CATEGORY_INFO_REF,
          preserveNullAndEmptyArrays: true,
        },
      },
    ])

    /* ---------------- SERIES LIST ---------------- */
    const seriesList = await modelsModel.aggregate([
      { $match: { brandId, type: deviceType } },
      { $group: { _id: '$series' } },
      { $sort: { _id: 1 } },
    ])

    let uniqueSeriesList = seriesList
      .filter((item) => item._id)
      .map((item) => ({ name: item._id, seriesKey: item._id }))

    uniqueSeriesList = [{ name: 'All', seriesKey: '' }, ...uniqueSeriesList]

    return res.status(200).json({
      seriesList: uniqueSeriesList,
      models: documents,
    })
  } catch (error) {
    safeLog.info('SelectedBrandModels error:', error)
    return res.status(500).json({ message: error.message })
  }
}

export default {
  create,
  updateBrand,
  createModel,
  updateModel,
  getAdminModels,
  getBrands,
  getAllBrandsModels,
  SelectedBrandModels,
}
