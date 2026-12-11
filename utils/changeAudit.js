// Reason, effective date, change detection and the audit trail for edits of
// users, companies and stores.
import mongoose from 'mongoose'
import AuditLog from '../models/auditLogModel.js'
import { decryptPII, PII_FIELDS_TO_ENCRYPT } from './kmsEncryption.js'
import { safeLog } from './piiMasking.js'

export const REASON_MIN_LENGTH = 5
export const REASON_MAX_LENGTH = 500
export const AUDIT_TIME_ZONE = 'Asia/Kolkata'

// Fields stored encrypted: compared after decrypting (the same value encrypts
// differently every time).
const ENCRYPTED_FIELDS = new Set(PII_FIELDS_TO_ENCRYPT)

// Personal data is masked in the log: it shows that a value changed and its
// last characters, never the whole value (whatever its format).
const MASKED_FIELDS = new Set([
  ...PII_FIELDS_TO_ENCRYPT,
  'phoneNumber',
  'contactNumber',
  'email',
  'aadharNumber',
])

export const maskValue = (value) => {
  const text = String(value)
  const at = text.indexOf('@')
  if (at > 0) {
    return `${text[0]}***${text.slice(at)}`
  }
  const keep = text.length > 6 ? 4 : Math.min(2, Math.floor(text.length / 2))
  return `${'*'.repeat(Math.max(text.length - keep, 3))}${keep ? text.slice(-keep) : ''}`
}

// Today's date (YYYY-MM-DD) in India.
export const todayInIndia = (now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: AUDIT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)

const cleanReason = (value) =>
  typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001F\u007F]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : ''

// Reads and checks the reason and effective date sent with an edit. The
// effective date is always today: a change takes effect when it is saved,
// so a past or future date is refused. Leaving it out means today.
// defaultReason: for edits whose form asks no reason (store configuration);
// the log then records this text when no reason is sent.
export const readChangeMeta = (body = {}, now = new Date(), { defaultReason } = {}) => {
  const reason = cleanReason(body.reason) || cleanReason(defaultReason)
  if (reason.length < REASON_MIN_LENGTH) {
    return {
      error: `Please give a reason for this change (at least ${REASON_MIN_LENGTH} characters)`,
    }
  }
  if (reason.length > REASON_MAX_LENGTH) {
    return { error: `Reason can be at most ${REASON_MAX_LENGTH} characters` }
  }

  const today = todayInIndia(now)
  const given = body.effectiveDate
  if (given !== undefined && given !== null && given !== '') {
    if (typeof given !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(given) || given !== today) {
      return { error: `Effective date must be today (${today})` }
    }
  }
  return { reason, effectiveDate: new Date(`${today}T00:00:00+05:30`) }
}

// The reason, date and confirmation travel with the form but are not fields
// of the record.
export const stripChangeMeta = (body = {}) => {
  delete body.reason
  delete body.effectiveDate
  delete body.confirmed
  return body
}

const isObjectId = (value) =>
  value instanceof mongoose.Types.ObjectId || value?._bsontype === 'ObjectId'

// Plain, comparable form of a stored value: ids as text, dates as ISO text,
// empty values as null, object keys in a fixed order.
export const plainValue = (value) => {
  if (value === undefined || value === null || value === '') {
    return null
  }
  if (isObjectId(value)) {
    return String(value)
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (Array.isArray(value)) {
    return value.map(plainValue)
  }
  if (typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((out, key) => {
        out[key] = plainValue(value[key])
        return out
      }, {})
  }
  return value
}

// Same check, ignoring the order of a list (a store list in another order is
// the same stores).
const sameValue = (a, b) => {
  const order = (value) =>
    Array.isArray(value) && value.every((item) => typeof item !== 'object' || item === null)
      ? [...value].map(String).sort()
      : value
  const left = order(a)
  const right = order(b)
  // Never stored vs an empty list, or vs "no" (false), is not a change.
  const blank = (value) => (Array.isArray(value) && value.length === 0) || value === false
  if ((left === null && blank(right)) || (right === null && blank(left))) {
    return true
  }
  return JSON.stringify(left) === JSON.stringify(right)
}

const readable = async (field, value) =>
  ENCRYPTED_FIELDS.has(field) && typeof value === 'string' ? decryptPII(value) : value

const masked = (field, value) => {
  if (value === null) {
    return null
  }
  return MASKED_FIELDS.has(field) ? maskValue(value) : value
}

// What changed between two versions of a record, limited to the given fields.
// Personal data is compared decrypted and logged masked.
export const diffRecord = async (before = {}, after = {}, fields = []) => {
  const changes = []
  for (const field of [...new Set(fields)]) {
    const from = plainValue(await readable(field, before?.[field]))
    const to = plainValue(await readable(field, after?.[field]))
    if (!sameValue(from, to)) {
      changes.push({ field, from: masked(field, from), to: masked(field, to) })
    }
  }
  return changes
}

// Applies an update to a copy of the stored record the way the database
// would (types cast by the schema), without saving it.
export const previewUpdate = (Model, stored, update) => {
  const draft = Model.hydrate({ ...stored })
  draft.set(update)
  return draft.toObject({ depopulate: true })
}

// Stored record and its updated copy, both with schema defaults filled in, so
// a field an older record never stored is not mistaken for a change.
export const compareUpdate = async (Model, stored, update) => {
  const before = previewUpdate(Model, stored, {})
  const after = previewUpdate(Model, stored, update)
  return diffRecord(before, after, Object.keys(update))
}

export const lastChangeOf = (meta, actor, changes, now = new Date()) => ({
  reason: meta.reason,
  effectiveDate: meta.effectiveDate,
  changedBy: actor?._id,
  changedByRole: actor?.role,
  changedAt: now,
  fields: changes.map((change) => change.field),
})

const requestIp = (req) =>
  String(req?.headers?.['x-forwarded-for'] || req?.ip || '')
    .split(',')[0]
    .trim()
    .slice(0, 64)

// Writes the audit entry. A failure is reported, never thrown: the edit is
// already saved and also carries lastChange.
export const recordChange = async ({
  entityType,
  entityId,
  action = 'UPDATE',
  changes,
  meta,
  actor,
  companyIds = [],
  req,
}) => {
  try {
    await AuditLog.create({
      entityType,
      entityId,
      action,
      changes,
      reason: meta.reason,
      effectiveDate: meta.effectiveDate,
      actorId: actor?._id,
      actorRole: actor?.role,
      actorName: actor?.name,
      companyIds: [...new Set(companyIds.filter(Boolean).map(String))],
      ip: requestIp(req),
      userAgent: String(req?.headers?.['user-agent'] || '').slice(0, 300),
    })
    return true
  } catch (error) {
    safeLog.error('Audit log write failed', {
      entityType,
      entityId: String(entityId),
      error: error?.message,
    })
    return false
  }
}
