import mongoose from 'mongoose'
import BuybackPayout, { PAYOUT_STATUS } from '../../models/buybackPayoutModel.js'
import devicesLot from '../../models/devicesLotModel.js'
import leads from '../../models/leadsModel.js'
import { safeLog } from '../../utils/piiMasking.js'
import {
  PayoutBusinessError,
  ADMIN_ROLES,
  ROLE_MANAGER,
} from './validation.js'
import { assertPayoutAccess } from './access.js'

// Lot status the logistics screen treats as "paid, ready to dispatch". It is
// the same status the manual Pickup & Cancel flow sets on Confirm Payment.
export const PAYOUT_LOT_STATUS = 'Out For Pickup'
export const LOT_SOURCE = Object.freeze({ MANUAL: 'MANUAL', PAYOUT: 'PAYOUT' })

const PROVIDER_LABELS = {
  HSBC_UPI: 'HSBC UPI',
  HSBC_IMPS: 'HSBC IMPS',
  HSBC_NEFT: 'HSBC NEFT',
}

const REMARKS_MAX_LENGTH = 250

// One lot per payout, so the payout's own order number (unique per payout)
// makes the lot code unique too. A timestamp could repeat when two payouts
// are confirmed in the same millisecond.
export const payoutLotCode = (payout) =>
  `LOT-PO-${payout.merchantOrderNo || payout._id}`

const actorStoreIds = (actor) =>
  [actor.storeId, ...(actor.assignedStores || [])].filter(Boolean).map(String)

// Admins for the company, Managers for their stores, and the sales person who
// raised the payout may hand the device to logistics.
const assertCanAssign = (actor, payout) => {
  if (ADMIN_ROLES.has(actor.role)) {
    return
  }
  if (actor.role === ROLE_MANAGER) {
    if (actorStoreIds(actor).includes(String(payout.storeId))) {
      return
    }
    throw new PayoutBusinessError(
      'Managers can send to logistics only for their assigned stores',
      403,
    )
  }
  if (String(payout.initiatedBy) === String(actor._id)) {
    return
  }
  throw new PayoutBusinessError(
    'Only the sales person or an administrator can send this device to logistics',
    403,
  )
}

const paymentReference = (payout) =>
  [
    PROVIDER_LABELS[payout.provider] || payout.provider,
    payout.providerTransactionRrn
      ? `RRN ${payout.providerTransactionRrn}`
      : `Order ${payout.merchantOrderNo}`,
  ]
    .filter(Boolean)
    .join(' · ')

const assertNotAlreadyInLot = async (payout) => {
  if (payout.logistics?.lotId) {
    throw new PayoutBusinessError(
      `Already sent to logistics in ${payout.logistics.lotCode || 'a lot'}`,
      409,
    )
  }
  const existing = await devicesLot
    .findOne({ deviceList: payout.leadId })
    .select('uniqueCode status')
    .lean()
  if (existing) {
    throw new PayoutBusinessError(
      `This device is already in lot ${existing.uniqueCode} (${existing.status})`,
      409,
    )
  }
}

export const AUTO_LOGISTICS_REMARK = 'Sent to logistics automatically after the payment succeeded'

/**
 * Create the single-device logistics lot for a paid payout and link it.
 * Shared by the manual button and the automatic hand-off. The database
 * enforces one lot per payout; a lost race removes the duplicate lot.
 */
const createPayoutLogisticsLot = async (payout, { performedBy, lotUserId, remarks, automatic }) => {
  await assertNotAlreadyInLot(payout)
  const note = String(remarks || '').trim().slice(0, REMARKS_MAX_LENGTH)
  const now = new Date()
  const reference = paymentReference(payout)
  let lot
  try {
    lot = await devicesLot.create({
      source: LOT_SOURCE.PAYOUT,
      buybackPayoutId: payout._id,
      status: PAYOUT_LOT_STATUS,
      totalDevice: 1,
      totalAmount: payout.amount,
      deviceList: [payout.leadId],
      userId: lotUserId,
      storeId: payout.storeId,
      companyId: payout.companyId,
      uniqueCode: payoutLotCode(payout),
      paidAt: payout.paidAt,
      paymentReference: reference,
      remarks: note || `Customer paid via ${reference}`,
      history: [
        {
          action: automatic ? 'AUTO_SENT_FROM_CUSTOMER_PAYOUT' : 'SENT_FROM_CUSTOMER_PAYOUT',
          fromStatus: '',
          toStatus: PAYOUT_LOT_STATUS,
          performedBy: performedBy || null,
          remarks: note,
          timestamp: now,
        },
      ],
    })
  } catch (error) {
    if (error.code === 11000) {
      throw new PayoutBusinessError('This payout was already sent to logistics', 409)
    }
    throw error
  }

  const logistics = {
    lotId: lot._id,
    lotCode: lot.uniqueCode,
    assignedAt: now,
    assignedBy: performedBy || null,
    remarks: note,
    automatic: Boolean(automatic),
  }
  const claimed = await BuybackPayout.findOneAndUpdate(
    { _id: payout._id, 'logistics.lotId': { $exists: false } },
    { $set: { logistics } },
    { new: true },
  )
  if (!claimed) {
    // Another request won the race; drop the duplicate lot.
    await devicesLot.deleteOne({ _id: lot._id })
    throw new PayoutBusinessError('This payout was already sent to logistics', 409)
  }

  try {
    await leads.updateOne(
      { _id: payout.leadId },
      {
        $push: {
          history: {
            action: automatic ? 'AUTO_SENT_TO_LOGISTICS' : 'SENT_TO_LOGISTICS',
            performedBy: performedBy || null,
            timestamp: now,
            changes: {
              source: LOT_SOURCE.PAYOUT,
              lotId: lot._id,
              lotCode: lot.uniqueCode,
              payoutId: payout._id,
            },
          },
        },
      },
    )
  } catch (error) {
    // History is informational; the hand-off itself already succeeded.
    safeLog.error('Unable to record logistics hand-off on lead', error)
  }
  return logistics
}

/**
 * Hand a paid customer payout's device to the logistics team (manual
 * button). Creates a single-device lot marked as coming from Customer
 * Payouts, so it appears on the Logistics screen next to the manually raised
 * lots. Idempotent: a payout can be sent once.
 */
export const assignPayoutToLogistics = async ({ payoutId, actorId, remarks }) => {
  if (!mongoose.isValidObjectId(payoutId)) {
    throw new PayoutBusinessError('Invalid payout ID')
  }
  const payout = await BuybackPayout.findById(payoutId)
  if (!payout) {
    throw new PayoutBusinessError('Payout not found', 404)
  }
  const actor = await assertPayoutAccess(payout, actorId)
  assertCanAssign(actor, payout)
  if (payout.status !== PAYOUT_STATUS.SUCCESS) {
    throw new PayoutBusinessError(
      'Only a successful payout can be sent to logistics',
      409,
    )
  }
  await createPayoutLogisticsLot(payout, {
    performedBy: actor._id,
    lotUserId: actor._id,
    remarks,
    automatic: false,
  })
  return BuybackPayout.findById(payout._id)
    .populate('logistics.assignedBy', 'name email')
    .lean()
}

/**
 * Send a payout's device to logistics automatically as soon as the payment
 * succeeds. Runs inside the payment flow, so it never throws: a payout that is
 * already sent, or a device already in a lot, is skipped; any other error is
 * logged and retried by the background reconciliation. Returns the logistics
 * details, or null when nothing was sent.
 */
export const autoSendPayoutToLogistics = async (payout) => {
  if (!payout || payout.status !== PAYOUT_STATUS.SUCCESS || payout.logistics?.lotId) {
    return null
  }
  try {
    const logistics = await createPayoutLogisticsLot(payout, {
      performedBy: null,
      lotUserId: payout.initiatedBy,
      remarks: AUTO_LOGISTICS_REMARK,
      automatic: true,
    })
    payout.logistics = logistics
    return logistics
  } catch (error) {
    if (error instanceof PayoutBusinessError) {
      safeLog.info('Automatic logistics hand-off skipped', { payoutId: String(payout._id), reason: error.message })
    } else {
      safeLog.error('Automatic logistics hand-off failed; will retry', { payoutId: String(payout._id), error: error?.message })
    }
    return null
  }
}
