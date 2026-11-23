export const LEAD_STATUS = Object.freeze({
  AVAILABLE_FOR_PICKUP: 'Available For Pickup',
  ON_HOLD: 'On Hold',
  RE_HOLD: 'Re-hold',
  CANCELLED: 'Cancelled',
  QC_DONE: 'QC Done',
  PENDING_IN_QC: 'Pending in QC',
  PENDING: 'Pending',
  COMPLETED: 'Completed',
})

export const STATUS_CHANGE_EVENT = 'statusChanged'

export const OPERATIONAL_STATUSES = Object.freeze([
  LEAD_STATUS.AVAILABLE_FOR_PICKUP,
  LEAD_STATUS.QC_DONE,
  LEAD_STATUS.PENDING_IN_QC,
  LEAD_STATUS.ON_HOLD,
  LEAD_STATUS.RE_HOLD,
  LEAD_STATUS.CANCELLED,
])

export const SALES_STATUSES = Object.freeze([
  LEAD_STATUS.AVAILABLE_FOR_PICKUP,
  LEAD_STATUS.ON_HOLD,
  LEAD_STATUS.RE_HOLD,
  LEAD_STATUS.CANCELLED,
])

export const isCancelledStatus = (status) => status === LEAD_STATUS.CANCELLED

export const resolveStatus = (status) =>
  status === LEAD_STATUS.RE_HOLD
    ? LEAD_STATUS.AVAILABLE_FOR_PICKUP
    : status
