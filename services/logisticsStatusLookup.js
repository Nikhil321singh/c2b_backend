// Adds the Warehouse & Logistics shipment status to Customer Payouts and
// Store Payments list rows. The status is kept per device (one warehouse item
// per lead); a device with no warehouse record yet is "Not Booked", the same
// default the Warehouse & Logistics screen uses.
import warehouseItemModel, { LOGISTICS_STATUS } from '../models/warehouseItemModel.js'
import { safeLog } from '../utils/piiMasking.js'

// A payout that has not been handed to logistics yet.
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
  if (rows === null) {
    return items
  }
  const byLead = new Map(rows.map((row) => [key(row.leadId), row.logisticsStatus]))
  for (const item of items) {
    item.logisticsStatus = item?.logistics?.lotId
      ? knownStatus(byLead.get(key(item.leadId)))
      : NOT_SENT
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
  let status = LOGISTICS_STATUS.NOT_BOOKED
  if (summary.length === 1) {
    status = summary[0].status
  } else if (summary.length > 1) {
    status = MIXED
  }
  return { logisticsStatus: status, logisticsSummary: summary }
}

export const attachLotLogisticsStatus = async (lots = []) => {
  const lotIds = [...new Set(lots.map((lot) => key(lot?._id)).filter(Boolean))]
  const rows = lotIds.length ? await safeFind({ lotId: { $in: lotIds } }) : []
  if (rows === null) {
    return lots
  }
  const byLot = new Map()
  for (const row of rows) {
    const lotKey = key(row.lotId)
    if (!byLot.has(lotKey)) {
      byLot.set(lotKey, [])
    }
    byLot.get(lotKey).push(row)
  }
  for (const lot of lots) {
    Object.assign(lot, summariseLot(lot, byLot.get(key(lot._id)) || []))
  }
  return lots
}
