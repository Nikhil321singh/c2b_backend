// Adds the Warehouse & Logistics shipment status to Customer Payouts and
// Store Payments list rows. The status is kept per device (one warehouse item
// per lead); a device with no warehouse record yet is "Not Booked", the same
// default the Warehouse & Logistics screen uses.
import warehouseItemModel, { LOGISTICS_STATUS } from '../models/warehouseItemModel.js'
import devicesLotModel from '../models/devicesLotModel.js'
import { safeLog } from '../utils/piiMasking.js'
import {
  PAID_LOT_MATCH,
  PAID_STATUSES,
  PENDING_PAYMENT,
} from '../controller/logisticsHelpers.js'

// A payout or store payment lot that is not on the Logistics screen yet
// (it gets there once the payment succeeds).
export const NOT_SENT = 'Not Sent'

// Display order: furthest-behind stage first, then Cancelled.
export const LOGISTICS_STATUS_ORDER = [
  LOGISTICS_STATUS.NOT_BOOKED,
  LOGISTICS_STATUS.BOOKED,
  LOGISTICS_STATUS.PICKUP_REGISTERED,
  LOGISTICS_STATUS.OUT_FOR_PICKUP,
  LOGISTICS_STATUS.PICKUP_COMPLETE,
  LOGISTICS_STATUS.IN_TRANSIT,
  LOGISTICS_STATUS.DELIVERED,
  LOGISTICS_STATUS.CANCELLED,
]

const idOf = (value) => (value && value._id ? value._id : value)
const key = (value) => {
  const id = idOf(value)
  return id ? String(id) : ''
}

const knownStatus = (status) =>
  LOGISTICS_STATUS_ORDER.includes(status) ? status : LOGISTICS_STATUS.NOT_BOOKED

// The list must still load if the warehouse lookup fails: rows then carry no
// status and the screens show "-".
const safeFind = async (filter) => {
  try {
    return await warehouseItemModel
      .find(filter)
      .select('leadId lotId logisticsStatus')
      .lean()
  } catch (error) {
    safeLog.error('Logistics status lookup failed:', error)
    return null
  }
}

// Customer Payouts: one payout is one device.
//   not handed to logistics -> "Not Sent"
//   handed over, no warehouse record -> "Not Booked"
//   otherwise -> the warehouse status
export const attachPayoutLogisticsStatus = async (items = []) => {
  const sent = items.filter((item) => item?.logistics?.lotId && key(item.leadId))
  const leadIds = [...new Set(sent.map((item) => key(item.leadId)))]
  const rows = leadIds.length ? await safeFind({ leadId: { $in: leadIds } }) : []
  // A failed lookup (null) leaves the items as they are.
  if (rows !== null) {
    const byLead = new Map(rows.map((row) => [key(row.leadId), row.logisticsStatus]))
    for (const item of items) {
      item.logisticsStatus = item?.logistics?.lotId
        ? knownStatus(byLead.get(key(item.leadId)))
        : NOT_SENT
    }
  }
  return items
}

// Store Payments: one lot holds several devices.
//   logisticsSummary: [{ status, count }] in LOGISTICS_STATUS_ORDER
//   logisticsStatus: the one status when every device shares it, else "Mixed"
export const MIXED = 'Mixed'

export const summariseLot = (lot, rows) => {
  const devices = (lot.deviceList || []).map(key).filter(Boolean)
  const byLead = new Map(rows.map((row) => [key(row.leadId), row.logisticsStatus]))
  const counts = new Map()
  for (const leadId of new Set(devices)) {
    const status = knownStatus(byLead.get(leadId))
    counts.set(status, (counts.get(status) || 0) + 1)
  }
  const summary = LOGISTICS_STATUS_ORDER.filter((status) => counts.has(status)).map(
    (status) => ({ status, count: counts.get(status) }),
  )
  let lotStatus = LOGISTICS_STATUS.NOT_BOOKED
  if (summary.length === 1) {
    lotStatus = summary[0].status
  } else if (summary.length > 1) {
    lotStatus = MIXED
  }
  return { logisticsStatus: lotStatus, logisticsSummary: summary }
}

// Same rule as the Logistics screen (PAID_LOT_MATCH): a lot is listed there
// once it is paid.
export const isLotInLogistics = (lot) =>
  Boolean(lot) &&
  (PAID_STATUSES.includes(lot.status) ||
    (lot.status === PENDING_PAYMENT &&
      lot.paymentReceipt !== undefined &&
      lot.paymentReceipt !== null &&
      lot.paymentReceipt !== '') ||
    lot.paymentStatus === 'PAYMENT_DONE')

const NOT_SENT_LOT = { logisticsStatus: NOT_SENT, logisticsSummary: [] }

const applyLotSummaries = (lots, rows) => {
  const byLot = new Map()
  for (const row of rows) {
    const lotKey = key(row.lotId)
    if (!byLot.has(lotKey)) {
      byLot.set(lotKey, [])
    }
    byLot.get(lotKey).push(row)
  }
  for (const lot of lots) {
    Object.assign(
      lot,
      isLotInLogistics(lot) ? summariseLot(lot, byLot.get(key(lot._id)) || []) : NOT_SENT_LOT,
    )
  }
}

export const attachLotLogisticsStatus = async (lots = []) => {
  const lotIds = [
    ...new Set(lots.filter(isLotInLogistics).map((lot) => key(lot?._id)).filter(Boolean)),
  ]
  const rows = lotIds.length ? await safeFind({ lotId: { $in: lotIds } }) : []
  // A failed lookup (null) leaves the lots as they are.
  if (rows !== null) {
    applyLotSummaries(lots, rows)
  }
  return lots
}

// ---------------------------------------------------------------------------
// Logistics Status filter (Customer Payouts and Store Payments). It matches
// the column: "Not Sent", or a stage from the Logistics screen. A device with
// no warehouse record yet counts as "Not Booked", as on that screen.
// ---------------------------------------------------------------------------

export const LOGISTICS_FILTER_VALUES = [NOT_SENT, ...LOGISTICS_STATUS_ORDER]

// The picked status, or '' for anything that is not a known value (query
// operators such as logisticsStatus[$ne]= are ignored).
export const pickLogisticsStatus = (value) =>
  typeof value === 'string' && LOGISTICS_FILTER_VALUES.includes(value) ? value : ''

const addCondition = (filter, condition) => {
  filter.$and = [...(filter.$and || []), condition]
}

// A fresh copy each time, so casting a query never changes the shared rule.
const paidLotMatch = () => structuredClone(PAID_LOT_MATCH)

// Customer Payouts: one payout is one device (its lead).
export const applyPayoutLogisticsFilter = async (filter, value) => {
  const status = pickLogisticsStatus(value)
  if (!status) {
    return filter
  }
  if (status === NOT_SENT) {
    addCondition(filter, { 'logistics.lotId': { $in: [null] } })
    return filter
  }
  const sent = { 'logistics.lotId': { $nin: [null] } }
  if (status === LOGISTICS_STATUS.NOT_BOOKED) {
    // Sent, and the device has not moved past Not Booked (or has no record).
    const moved = await warehouseItemModel.distinct('leadId', {
      logisticsStatus: { $ne: LOGISTICS_STATUS.NOT_BOOKED },
    })
    addCondition(filter, { ...sent, leadId: { $nin: moved } })
    return filter
  }
  const leadIds = await warehouseItemModel.distinct('leadId', { logisticsStatus: status })
  addCondition(filter, { ...sent, leadId: { $in: leadIds } })
  return filter
}

// Store Payments: one lot holds several devices. A lot matches a stage when
// at least one of its devices is at that stage, so a "Mixed" lot is found
// under each of its stages. Run it after the other filters: for Not Booked it
// reads the lots those filters leave.
export const applyLotLogisticsFilter = async (filter, value) => {
  const status = pickLogisticsStatus(value)
  if (!status) {
    return filter
  }
  if (status === NOT_SENT) {
    addCondition(filter, { $nor: [paidLotMatch()] })
    return filter
  }
  if (status !== LOGISTICS_STATUS.NOT_BOOKED) {
    const lotIds = await warehouseItemModel.distinct('lotId', { logisticsStatus: status })
    addCondition(filter, paidLotMatch())
    addCondition(filter, { _id: { $in: lotIds } })
    return filter
  }
  // Not Booked: a paid lot with a device that has no warehouse record or one
  // still at Not Booked.
  const lots = await devicesLotModel
    .find({ $and: [filter, paidLotMatch()] })
    .select('_id deviceList')
    .lean()
  const moved = lots.length
    ? await warehouseItemModel
        .find({
          lotId: { $in: lots.map((lot) => lot._id) },
          logisticsStatus: { $ne: LOGISTICS_STATUS.NOT_BOOKED },
        })
        .select('lotId leadId')
        .lean()
    : []
  const movedByLot = new Map()
  for (const row of moved) {
    const lotKey = key(row.lotId)
    if (!movedByLot.has(lotKey)) {
      movedByLot.set(lotKey, new Set())
    }
    movedByLot.get(lotKey).add(key(row.leadId))
  }
  const matching = lots
    .filter((lot) => {
      const movedLeads = movedByLot.get(key(lot._id)) || new Set()
      return (lot.deviceList || []).map(key).some((leadId) => leadId && !movedLeads.has(leadId))
    })
    .map((lot) => lot._id)
  addCondition(filter, { _id: { $in: matching } })
  return filter
}
