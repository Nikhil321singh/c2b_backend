import mongoose from 'mongoose'
const { Schema } = mongoose

/**
 * Aadhaar Verification audit trail.
 *
 * One document per Aadhaar verification attempt. We always keep track of
 * which provider (SPRINTVERIFY / SUREPASS / MANUAL) verified (or failed to
 * verify) a given lead, plus every related detail, so the attempt can be
 * audited later.
 *
 * PII note: `maskedAadhaar` is encrypted with the existing KMS util before it
 * is stored here. All logging of this collection must go through safeLog.
 */
const aadhaarVerificationSchema = new Schema(
  {
    leadId: {
      type: Schema.Types.ObjectId,
      ref: 'leads',
    },
    companyId: {
      type: Schema.Types.ObjectId,
      ref: 'company',
    },
    storeId: {
      type: Schema.Types.ObjectId,
      ref: 'store',
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'users',
    },
    provider: {
      type: String,
      enum: ['SPRINTVERIFY', 'SUREPASS', 'MANUAL'],
      default: 'SUREPASS',
    },
    status: {
      type: String,
      enum: ['INITIATED', 'COMPLETED', 'FAILED', 'EXPIRED', 'MANUAL'],
      default: 'INITIATED',
    },
    providerClientId: {
      type: String,
    },
    maskedAadhaar: {
      type: String,
    },
    name: {
      type: String,
    },
    dob: {
      type: String,
    },
    gender: {
      type: String,
    },
    address: {
      type: Object,
      default: {},
    },
    failedStep: {
      type: String,
    },
    errorCode: {
      type: String,
    },
    errorMessage: {
      type: String,
    },
    attemptCount: {
      type: Number,
      default: 1,
    },
    manualReason: {
      type: String,
    },
    verifiedAt: {
      type: Date,
    },
    redirectUrl: {
      type: String,
    },
    expiresAt: {
      type: Date,
    },
  },
  { timestamps: true }
)

aadhaarVerificationSchema.index({ leadId: 1 })
aadhaarVerificationSchema.index({ userId: 1 })
aadhaarVerificationSchema.index({ providerClientId: 1 })
aadhaarVerificationSchema.index({ provider: 1 })
aadhaarVerificationSchema.index({ createdAt: 1 })
aadhaarVerificationSchema.index({ status: 1, expiresAt: 1 })

const AadhaarVerification = mongoose.model(
  'aadhaarverifications',
  aadhaarVerificationSchema
)

export default AadhaarVerification
