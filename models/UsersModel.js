import mongoose from 'mongoose'
import { SELLER } from '../const.js'
import { lastChangeSchema } from './auditLogModel.js'
const { Schema } = mongoose

const UsersSchema = new Schema(
  {
    firstName: { type: String },
    lastName: { type: String },
    name: { type: String, require: [true, 'name is required '] },
    email: {
      type: String,
      require: [true, 'email is required '],
      unique: true,
    },
    phoneNumber: { type: String },
    password: { type: String },
    role: {
      type: String,
      require: [true, 'role is required '],
    },
    state: { type: String },
    city: { type: String },
    status: { type: Boolean, default: true },
    website: { type: String },
    // One-to-One: User belongs to ONE company
    companyId: {
      type: mongoose.Types.ObjectId,
      ref: 'company',
      required: true,
      index: true,
    },
    address: { type: String },
    managerName: { type: String },
    pincode: { type: String },
    profileImage: { type: String },
    grestMember: { type: Boolean, require: true },
    storeId: {
      type: mongoose.Types.ObjectId,
      ref: 'store',
    },
    assignedStores: [
      {
        type: mongoose.Types.ObjectId,
        ref: 'store',
      },
    ],
    // Sub Admin only: the companies Super Admin gave them. They see and act
    // on these companies only. companyId holds the first one, so code that
    // expects a single company keeps working.
    assignedCompanies: [
      {
        type: mongoose.Types.ObjectId,
        ref: 'company',
      },
    ],
    createdBy: {
      type: mongoose.Types.ObjectId,
      ref: 'users',
    },
    tokenVersion: { type: Number, default: 0 },
    refreshToken: { type: String },
    refreshTokenExpiry: { type: Date },
    // Why, when and by whom this user was last edited (full history: auditlogs)
    lastChange: { type: lastChangeSchema },
  },
  { timestamps: true }
)

// Performance optimization indexes
UsersSchema.index({ email: 1 }, { unique: true })
UsersSchema.index({ role: 1, companyId: 1 })
UsersSchema.index({ storeId: 1 })
UsersSchema.index({ role: 1, assignedCompanies: 1 })

UsersSchema.methods.isBuilderAdmin = async function () {
  return this.role === SELLER
}

const UsersModel = mongoose.model('users', UsersSchema)

export default UsersModel
