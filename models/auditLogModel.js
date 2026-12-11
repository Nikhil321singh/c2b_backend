import mongoose from 'mongoose'

const { Schema } = mongoose

export const AUDIT_ENTITY_TYPES = ['user', 'company', 'store']
export const AUDIT_ACTIONS = ['UPDATE', 'MOVE']

// Latest change, kept on the user / company / store itself so the record
// shows why and when it was last edited. The full history is in auditlogs.
export const lastChangeSchema = new Schema(
  {
    reason: { type: String },
    effectiveDate: { type: Date },
    changedBy: { type: Schema.Types.ObjectId, ref: 'users' },
    changedByRole: { type: String },
    changedAt: { type: Date },
    fields: [{ type: String }],
  },
  { _id: false },
)

const changeSchema = new Schema(
  {
    field: { type: String, required: true },
    from: { type: Schema.Types.Mixed },
    to: { type: Schema.Types.Mixed },
  },
  { _id: false },
)

// One entry per saved edit. Entries are only ever added: updates and deletes
// are refused below, so the history cannot be rewritten.
const auditLogSchema = new Schema(
  {
    entityType: { type: String, enum: AUDIT_ENTITY_TYPES, required: true },
    entityId: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, enum: AUDIT_ACTIONS, required: true },
    changes: { type: [changeSchema], default: [] },
    reason: { type: String, required: true },
    effectiveDate: { type: Date, required: true },
    actorId: { type: Schema.Types.ObjectId, ref: 'users', required: true },
    actorRole: { type: String },
    actorName: { type: String },
    // Every company the change touches (old and new on a move), so each
    // company's admins see the entries that concern them.
    companyIds: [{ type: Schema.Types.ObjectId, ref: 'company' }],
    ip: { type: String },
    userAgent: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

auditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 })
auditLogSchema.index({ companyIds: 1, createdAt: -1 })
auditLogSchema.index({ actorId: 1, createdAt: -1 })

const READ_ONLY = 'Audit log entries cannot be changed or deleted'
auditLogSchema.pre(
  [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'replaceOne',
    'findOneAndReplace',
    'deleteOne',
    'deleteMany',
    'findOneAndDelete',
    'findOneAndRemove',
  ],
  function refuseChange(next) {
    next(new Error(READ_ONLY))
  },
)
auditLogSchema.pre('save', function refuseResave(next) {
  next(this.isNew ? undefined : new Error(READ_ONLY))
})

const AuditLog = mongoose.model('auditlogs', auditLogSchema)

export default AuditLog
