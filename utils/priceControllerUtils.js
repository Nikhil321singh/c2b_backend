import modelsModel from '../models/modelsModel.js'

/* -------------------- Constants -------------------- */
const MODEL_DETAILS = 'Model Details'
const A_WARRANTY = 'A+WARRANTY'
const DB_TIMEOUT = 20000
const GRADE_MAPPING = {
  [A_WARRANTY]: 'A_PLUS',
  A: 'A',
  'A-': 'A_MINUS',
  'A-Limited': 'A_MINUS_LIMITED',
  B: 'B',
  'B+': 'B_PLUS',
  'B-': 'B_MINUS',
  'B-Limited': 'B_MINUS_LIMITED',
  'C+': 'C_PLUS',
  C: 'C',
  'C-': 'C_MINUS',
  'C-Limited': 'C_MINUS_LIMITED',
  'D+': 'D_PLUS',
  D: 'D',
  'D-': 'D_MINUS',
  E: 'E',
}
const GRADE_COLUMNS = [
  A_WARRANTY,
  'A',
  'A-',
  'A-Limited',
  'B+',
  'B',
  'B-',
  'B-Limited',
  'C+',
  'C',
  'C-',
  'C-Limited',
  'D+',
  'D',
  'D-',
  'E',
]

/* -------------------- Utils -------------------- */
const escapeRegExp = (string) => string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/* -------------------- Grade Mapping -------------------- */
const buildGrades = (data) => {
  const grades = {}
  for (const [csvKey, gradeKey] of Object.entries(GRADE_MAPPING)) {
    if (data[csvKey] !== undefined && data[csvKey] !== '') {
      grades[gradeKey] = Number(data[csvKey])
    }
  }
  return grades
}

const buildGradeColumns = (grades = {}) => {
  const columns = {}
  for (const column of GRADE_COLUMNS) {
    columns[column] = grades?.[GRADE_MAPPING[column]] ?? ''
  }
  return columns
}

/* -------------------- Model Fetching -------------------- */
const buildModelIdMap = (models) =>
  new Map(models.map((model) => [model.name.toLowerCase(), model._id]))

const fetchModelIdMap = async (batch, category, modelDetailsColumn) => {
  const modelNames = batch
    .map((a) => a[modelDetailsColumn]?.trim())
    .filter(Boolean)

  const models = await modelsModel
    .find(
      {
        name: {
          $in: modelNames.map((n) => new RegExp(`^${escapeRegExp(n)}$`, 'i')),
        },
        type: category,
      },
      { _id: 1, name: 1 },
    )
    .lean()
    .maxTimeMS(DB_TIMEOUT)

  return buildModelIdMap(models)
}

const fetchAllModelIdMap = async (category) => {
  const models = await modelsModel
    .find({ type: category }, { _id: 1, name: 1 })
    .lean()
    .maxTimeMS(DB_TIMEOUT)

  return buildModelIdMap(models)
}

const ensureModelIds = async (
  batch,
  category,
  modelDetailsColumn,
  modelIdMap,
) => {
  const missingRows = batch.filter((row) => {
    const modelName = row[modelDetailsColumn]?.trim()
    return modelName && !modelIdMap.has(modelName.toLowerCase())
  })

  if (missingRows.length === 0) {
    return modelIdMap
  }

  const fetched = await fetchModelIdMap(
    missingRows,
    category,
    modelDetailsColumn,
  )
  for (const [modelName, modelId] of fetched) {
    modelIdMap.set(modelName, modelId)
  }
  return modelIdMap
}

export {
  escapeRegExp,
  buildGrades,
  buildGradeColumns,
  buildModelIdMap,
  fetchModelIdMap,
  fetchAllModelIdMap,
  ensureModelIds,
  MODEL_DETAILS,
  A_WARRANTY,
  DB_TIMEOUT,
  GRADE_MAPPING,
  GRADE_COLUMNS,
}
