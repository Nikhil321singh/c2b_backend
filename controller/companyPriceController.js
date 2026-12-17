import gradeprice from '../models/gradePriceModel.js'
import csv from '../controller/questionnaireController.js'
import companyModel from '../models/companyModel.js'
import categoryModel from '../models/categoryModel.js'
import modelsModel from '../models/modelsModel.js'
import s3Controller from './s3.controller.js'
import mongoose from 'mongoose'
import {
  buildGrades,
  buildGradeColumns,
  fetchAllModelIdMap,
  ensureModelIds,
  MODEL_DETAILS,
  DB_TIMEOUT,
} from '../utils/priceControllerUtils.js'
import { safeLog } from '../utils/piiMasking.js'

/* -------------------- Constants -------------------- */
const BATCH_SIZE = 100

/* -------------------- Helper Functions -------------------- */

const extractPriceData = (row) => ({
  modelName: row[MODEL_DETAILS]?.trim(),
  RAM: row['Ram']?.trim() || null,
  storage: row['Storage']?.trim(),
  rawData: row,
})

const createCompanyPriceBulkOp = (priceData, modelId, companyId) => ({
  updateOne: {
    filter: {
      modelId,
      storage: priceData.storage,
      RAM: priceData.RAM,
      companyId: new mongoose.Types.ObjectId(companyId),
    },
    update: {
      $set: {
        modelId,
        storage: priceData.storage,
        RAM: priceData.RAM,
        grades: buildGrades(priceData.rawData),
        companyId: new mongoose.Types.ObjectId(companyId),
        isGlobalPrice: false,
      },
    },
    upsert: true,
  },
})

const processCompanyPriceBulkOps = async (
  batch,
  modelIdMap,
  companyId,
  rejected,
) => {
  const priceBulkOps = []
  let updated = 0

  for (const row of batch) {
    const priceData = extractPriceData(row)
    const modelId = modelIdMap.get(priceData.modelName?.toLowerCase())

    if (!modelId) {
      rejected.push({
        ...row,
        reason: 'Model not found. Upload global pricing first to create model.',
      })
      continue
    }

    const priceOp = createCompanyPriceBulkOp(priceData, modelId, companyId)
    priceBulkOps.push(priceOp)
    updated++
  }

  if (priceBulkOps.length > 0) {
    await gradeprice.bulkWrite(priceBulkOps, {
      ordered: false,
      maxTimeMS: DB_TIMEOUT,
    })
  }

  return updated
}

const buildVariantExpression = (storageRef, ramRef) => ({
  storage: { $ifNull: [storageRef, null] },
  RAM: { $ifNull: [ramRef, null] },
})

const matchesVariant = (storageRef, ramRef) => ({
  $and: [
    { $eq: ['$$price.storage', storageRef] },
    { $eq: ['$$price.RAM', ramRef] },
  ],
})

const buildCompanyPriceSheetPipeline = (companyObjectId, category) => [
  { $match: { type: category } },
  {
    $lookup: {
      from: 'brands',
      localField: 'brandId',
      foreignField: '_id',
      as: 'brandInfo',
    },
  },
  {
    $lookup: {
      from: 'gradeprices',
      let: { modelId: '$_id' },
      pipeline: [
        {
          $match: {
            $expr: { $eq: ['$modelId', '$$modelId'] },
            $or: [
              { companyId: companyObjectId },
              { isGlobalPrice: true, companyId: null },
            ],
          },
        },
        {
          $addFields: {
            pricePriority: {
              $cond: [{ $eq: ['$companyId', companyObjectId] }, 0, 1],
            },
          },
        },
        { $sort: { pricePriority: 1, updatedAt: -1 } },
        {
          $group: {
            _id: buildVariantExpression('$storage', '$RAM'),
            docs: { $push: '$$ROOT' },
          },
        },
        {
          $addFields: {
            companyDocs: {
              $filter: {
                input: '$docs',
                as: 'price',
                cond: { $eq: ['$$price.pricePriority', 0] },
              },
            },
            globalDocs: {
              $filter: {
                input: '$docs',
                as: 'price',
                cond: { $eq: ['$$price.pricePriority', 1] },
              },
            },
          },
        },
        {
          $project: {
            _id: 0,
            storage: '$_id.storage',
            RAM: '$_id.RAM',
            companyGrades: { $arrayElemAt: ['$companyDocs.grades', 0] },
            globalGrades: { $arrayElemAt: ['$globalDocs.grades', 0] },
            hasCompanyPrice: { $gt: [{ $size: '$companyDocs' }, 0] },
            hasGlobalPrice: { $gt: [{ $size: '$globalDocs' }, 0] },
          },
        },
      ],
      as: 'prices',
    },
  },
  {
    $addFields: {
      brandName: {
        $ifNull: [{ $arrayElemAt: ['$brandInfo.name', 0] }, ''],
      },
      variants: {
        $setUnion: [
          {
            $map: {
              input: { $ifNull: ['$config', []] },
              as: 'cfg',
              in: buildVariantExpression('$$cfg.storage', '$$cfg.RAM'),
            },
          },
          {
            $map: {
              input: {
                $filter: {
                  input: '$prices',
                  as: 'price',
                  cond: { $eq: ['$$price.hasCompanyPrice', true] },
                },
              },
              as: 'price',
              in: buildVariantExpression('$$price.storage', '$$price.RAM'),
            },
          },
        ],
      },
    },
  },
  { $unwind: '$variants' },
  {
    $addFields: {
      matchedPrice: {
        $let: {
          vars: {
            variantStorage: { $ifNull: ['$variants.storage', null] },
            variantRam: { $ifNull: ['$variants.RAM', null] },
          },
          in: {
            $arrayElemAt: [
              {
                $filter: {
                  input: '$prices',
                  as: 'price',
                  cond: matchesVariant('$$variantStorage', '$$variantRam'),
                },
              },
              0,
            ],
          },
        },
      },
    },
  },
  {
    $addFields: {
      selectedGrades: {
        $cond: [
          { $eq: ['$matchedPrice.hasCompanyPrice', true] },
          { $ifNull: ['$matchedPrice.companyGrades', {}] },
          { $ifNull: ['$matchedPrice.globalGrades', {}] },
        ],
      },
      priceType: {
        $cond: [
          { $eq: ['$matchedPrice.hasCompanyPrice', true] },
          'Company',
          {
            $cond: [
              { $eq: ['$matchedPrice.hasGlobalPrice', true] },
              'Global',
              'No Price',
            ],
          },
        ],
      },
    },
  },
  {
    $project: {
      _id: 0,
      'Model Details': { $ifNull: ['$name', ''] },
      Brand: '$brandName',
      Series: { $ifNull: ['$series', ''] },
      Storage: { $ifNull: ['$variants.storage', ''] },
      Ram: { $ifNull: ['$variants.RAM', ''] },
      grades: '$selectedGrades',
      priceType: '$priceType',
    },
  },
  { $sort: { Brand: 1, 'Model Details': 1, Storage: 1 } },
]

/* -------------------- Company Price Upload -------------------- */
const addEditCompanyModelsAndPrice = async (req, res) => {
  try {
    const { companyId, category } = req.body

    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ message: 'Valid companyId is required' })
    }

    if (!req.file) {
      return res.status(400).json({ message: 'File is required' })
    }

    const fileName = req.file.originalname
    const fileUrl = await s3Controller.uploadFileBuffer(req.file, fileName)

    await companyModel.findByIdAndUpdate(companyId, {
      $push: {
        priceSheets: {
          fileName,
          fileUrl,
          category,
          uploadedAt: new Date(),
        },
      },
    })

    const cs = csv.convertCsvToJson(req.file)
    let updated = 0
    const rejected = []
    const modelIdMap = cs.length ? await fetchAllModelIdMap(category) : new Map()

    for (let i = 0; i < cs.length; i += BATCH_SIZE) {
      const batch = cs.slice(i, i + BATCH_SIZE)
      await ensureModelIds(batch, category, MODEL_DETAILS, modelIdMap)
      const batchUpdated = await processCompanyPriceBulkOps(
        batch,
        modelIdMap,
        companyId,
        rejected,
      )
      updated += batchUpdated
    }

    return res.status(200).json({
      rejected,
      message: `${updated} company prices upserted, ${rejected.length} rejected.`,
    })
  } catch (error) {
    safeLog.error(error)
    return res.status(500).json({ message: error.message })
  }
}

const downloadCompanyPriceSheet = async (req, res) => {
  try {
    const { companyId } = req.params
    const requestedCategory = Array.isArray(req.query.category)
      ? req.query.category[0]
      : req.query.category
    const category = typeof requestedCategory === 'string' ? requestedCategory.trim() : ''

    if (!mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ message: 'Valid companyId is required' })
    }

    if (!category) {
      return res.status(400).json({ message: 'Category is required' })
    }

    const [company, categoryDoc] = await Promise.all([
      companyModel
        .findById(companyId)
        .select('_id')
        .lean()
        .maxTimeMS(DB_TIMEOUT),
      categoryModel
        .findOne({ categoryCode: category })
        .select('_id')
        .lean()
        .maxTimeMS(DB_TIMEOUT),
    ])

    if (!company) {
      return res.status(404).json({ message: 'Company not found' })
    }

    if (!categoryDoc) {
      return res.status(400).json({ message: 'Invalid category' })
    }

    const companyObjectId = new mongoose.Types.ObjectId(companyId)
    const priceRows = await modelsModel
      .aggregate(buildCompanyPriceSheetPipeline(companyObjectId, category))
      .option({ maxTimeMS: DB_TIMEOUT, allowDiskUse: true })
      .exec()

    const data = priceRows.map((row, index) => {
      const { grades, priceType, ...details } = row
      return {
        'Sr No.': index + 1,
        ...details,
        ...buildGradeColumns(grades ?? {}),
        'Price Type': priceType ?? 'No Price',
      }
    })

    return res.status(200).json({
      data,
      message: data.length
        ? 'Company price sheet fetched successfully'
        : 'No models found for this category',
    })
  } catch (error) {
    safeLog.error(error)
    return res.status(500).json({ message: error.message })
  }
}

/* -------------------- Export -------------------- */
export default {
  addEditCompanyModelsAndPrice,
  downloadCompanyPriceSheet,
}
