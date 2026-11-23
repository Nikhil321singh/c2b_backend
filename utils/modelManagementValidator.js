import Joi from 'joi'

const ANY_INVALID = 'any.invalid'

export const CATEGORY_NAME_PATTERN = /^[A-Za-z0-9 ]+$/
export const BRAND_NAME_PATTERN = /^[A-Za-z0-9 &.\-]+$/
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9 &.()+\-/]+$/
export const STORAGE_PATTERN = /^(\d+(?:\.\d+)?)\s*(GB|TB)$/i
export const RAM_PATTERN = /^(\d+(?:\.\d+)?)\s*GB$/i

const objectId = Joi.string().regex(/^[0-9a-fA-F]{24}$/).message('{{#label}} must be a valid id')

const normalizeStorage = (value, helpers) => {
  if (typeof value !== 'string') {
    return helpers.error(ANY_INVALID)
  }
  const trimmed = value.trim()
  const matched = trimmed.match(STORAGE_PATTERN)
  if (!matched) {
    return helpers.error(ANY_INVALID, { message: 'Storage must be a number followed by GB or TB' })
  }
  return `${matched[1]} ${matched[2].toUpperCase()}`
}

const normalizeRam = (value, helpers) => {
  if (value === undefined || value === null || value === '') {
    return undefined
  }
  if (typeof value !== 'string') {
    return helpers.error(ANY_INVALID)
  }
  const trimmed = value.trim()
  const matched = trimmed.match(RAM_PATTERN)
  if (!matched) {
    return helpers.error(ANY_INVALID, { message: 'RAM must be a number followed by GB' })
  }
  return `${matched[1]} GB`
}

const withMessages = (schema) =>
  schema.messages({
    'any.required': '{{#label}} is required',
    'string.empty': '{{#label}} is required',
    'string.min': '{{#label}} must be at least {{#limit}} characters',
    'string.max': '{{#label}} must not exceed {{#limit}} characters',
    'string.pattern.base': '{{#label}} contains invalid characters',
    [ANY_INVALID]: '{{#message}}',
    'array.min': 'At least {{#limit}} variant is required',
    'array.max': 'At most {{#limit}} variants are allowed',
  })

const variantItemSchema = (requireRam) =>
  withMessages(
    Joi.object({
      variantId: objectId.optional().allow(null, ''),
      storage: Joi.string().trim().required().custom(normalizeStorage).label('Storage'),
      RAM: requireRam
        ? Joi.string().trim().required().custom(normalizeRam).label('RAM').messages({
            'any.required': 'RAM is required',
            'string.empty': 'RAM is required',
          })
        : Joi.string().trim().allow('', null).optional().custom(normalizeRam).label('RAM'),
      price: Joi.number().optional(),
    }).unknown(false),
  )

const variantsSchema = (requireRam) =>
  withMessages(
    Joi.array()
      .items(variantItemSchema(requireRam))
      .min(1)
      .max(20)
      .custom((variants, helpers) => {
        const seen = new Set()
        for (const variant of variants) {
          const key = `${variant.storage}|${variant.RAM || ''}`
          if (seen.has(key)) {
            return helpers.error(ANY_INVALID, { message: 'Duplicate storage and RAM combination' })
          }
          seen.add(key)
        }
        return variants
      }),
  )

export const categoryCreateSchema = withMessages(
  Joi.object({
    categoryName: Joi.string().trim().min(2).max(30).pattern(CATEGORY_NAME_PATTERN).required(),
  }).unknown(false),
)

export const categoryUpdateSchema = withMessages(
  Joi.object({
    categoryCode: Joi.string().trim().required(),
    categoryName: Joi.string().trim().min(2).max(30).pattern(CATEGORY_NAME_PATTERN).required(),
  }).unknown(false),
)

export const brandCreateSchema = withMessages(
  Joi.object({
    brandName: Joi.string().trim().min(2).max(50).pattern(BRAND_NAME_PATTERN).required(),
    deviceType: Joi.string().trim().required(),
  }).unknown(false),
)

export const brandUpdateSchema = withMessages(
  Joi.object({
    brandId: objectId.required(),
    brandName: Joi.string().trim().min(2).max(50).pattern(BRAND_NAME_PATTERN).required(),
    deviceType: Joi.string().trim().optional(),
  }).unknown(false),
)

export const adminModelsQuerySchema = withMessages(
  Joi.object({
    brandId: objectId.required(),
    type: Joi.string().trim().required(),
    search: Joi.string().trim().max(50).allow('').optional(),
    series: Joi.string().trim().max(50).allow('').optional(),
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(10),
  }).unknown(false),
)

export const idParamSchema = withMessages(
  Joi.object({ id: objectId.required() }).unknown(false),
)

export const buildModelSchema = (requireRam) =>
  withMessages(
    Joi.object({
      brandId: objectId.required(),
      type: Joi.string().trim().required(),
      name: Joi.string().trim().min(2).max(100).pattern(MODEL_NAME_PATTERN).required(),
      series: Joi.string().trim().max(50).allow('').optional(),
      variants: variantsSchema(requireRam).required(),
    }).unknown(false),
  )

const validationError = (res, error) => {
  const errors = {}
  const messages = []
  for (const detail of error.details || []) {
    const field = detail.path[0] || 'form'
    const message = (detail.context && detail.context.message) || detail.message
    if (!errors[field]) {
      errors[field] = message
    }
    messages.push(message)
  }
  return res.status(400).json({ success: false, message: messages[0] || 'Validation failed', errors })
}

export const validateBody = (schema) => (req, res, next) => {
  const { error, value } = schema.validate(req.body, { abortEarly: false, stripUnknown: false })
  if (error) {
    return validationError(res, error)
  }
  req.body = value
  return next()
}

export const validateParams = (schema) => (req, res, next) => {
  const { error, value } = schema.validate(req.params, { abortEarly: false, stripUnknown: false })
  if (error) {
    return validationError(res, error)
  }
  req.params = value
  return next()
}

export const validateQuery = (schema) => (req, res, next) => {
  const { error, value } = schema.validate(req.query, { abortEarly: false, stripUnknown: true })
  if (error) {
    return validationError(res, error)
  }
  req.query = value
  return next()
}

const ALLOWED_IMAGE_MIMES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp']
const MAX_IMAGE_SIZE = 2 * 1024 * 1024

export const imageFileFilter = (req, file, cb) => {
  if (!ALLOWED_IMAGE_MIMES.includes(file.mimetype)) {
    return cb(new Error('Only jpg, jpeg, png and webp images are allowed'), false)
  }
  return cb(null, true)
}

export const IMAGE_UPLOAD_LIMITS = { fileSize: MAX_IMAGE_SIZE }

export const validateImages = ({ required = [], max = 4 } = {}) => (req, res, next) => {
  const files = req.files || {}
  const uploaded = Object.values(files).flat()
  if (uploaded.length > max) {
    return res.status(400).json({ success: false, message: `At most ${max} images are allowed` })
  }
  for (const field of required) {
    if (!files[field] || !files[field][0]) {
      return res.status(400).json({ success: false, message: `${field} image is required`, errors: { [field]: `${field} image is required` } })
    }
  }
  for (const file of uploaded) {
    if (!ALLOWED_IMAGE_MIMES.includes(file.mimetype)) {
      return res.status(400).json({ success: false, message: 'Only jpg, jpeg, png and webp images are allowed' })
    }
    if (file.size > MAX_IMAGE_SIZE) {
      return res.status(400).json({ success: false, message: 'Image size must not exceed 2 MB' })
    }
  }
  return next()
}

export const validateModelBody = () => (req, res, next) => {
  const rawVariants = req.body.variants
  if (typeof rawVariants === 'string') {
    try {
      req.body.variants = JSON.parse(rawVariants)
    } catch {
      return res.status(400).json({ success: false, message: 'variants must be valid JSON', errors: { variants: 'variants must be valid JSON' } })
    }
  }
  return validateBody(buildModelSchema(req.body.type === 'CTG1'))(req, res, next)
}

export const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export default {
  validateBody,
  validateParams,
  validateQuery,
  validateImages,
  validateModelBody,
  buildModelSchema,
  categoryCreateSchema,
  categoryUpdateSchema,
  brandCreateSchema,
  brandUpdateSchema,
  adminModelsQuerySchema,
  idParamSchema,
  imageFileFilter,
  IMAGE_UPLOAD_LIMITS,
  escapeRegex,
}
