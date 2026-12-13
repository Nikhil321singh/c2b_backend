// Requests for more payout limit (maker-checker): a store user raises one
// with an amount and reason; a Manager / Admin Manager of the store, a Sub
// Admin of its company or Super Admin approves or rejects it. Nobody decides
// their own request.
import StorePayoutLimit from '../../models/storePayoutLimitModel.js'
import { HISTORY_TYPES } from '../../models/payoutLimitHistoryModel.js'
import PayoutLimitRequest, {
  LIMIT_REQUEST_STATUS as STATUS,
  OPEN_REQUEST_STATUSES,
} from '../../models/payoutLimitRequestModel.js'
import storeModel from '../../models/storeModel.js'
import {
  COMMENT_MAX,
  MAX_LIMIT_AMOUNT,
  PayoutLimitError,
  REQUEST_REASON_MAX,
  REQUEST_REASON_MIN,
  balanceOf,
  canDecideFor,
  canRequestFor,
  companyFilterOf,
  dateRangeOf,
  escapeRegex,
  formatInr,
  isId,
  roundMoney,
  seesOnlyOwnRequests,
  storeScopeFilter,
} from './common.js'
import { companyNamesOf, loadActor, storeForActor } from './admin.js'
import { writeHistory } from './core.js'
import { currentAlertLevel, notifyRequestRaised, notifyRequestUpdated } from './alerts.js'

const cleanText = (value) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim() : ''

const readAmount = (value, label = 'Amount') => {
  const amount = roundMoney(value)
  if (!Number.isFinite(amount) || amount < 1 || amount > MAX_LIMIT_AMOUNT) {
    throw new PayoutLimitError(`${label} must be between ₹1 and ${formatInr(MAX_LIMIT_AMOUNT)}`, 422)
  }
  return amount
}

const readComment = (value, required, what) => {
  const text = cleanText(value)
  if (required && text.length < 3) {
    throw new PayoutLimitError(`Please write a short ${what}`, 422)
  }
  if (text.length > COMMENT_MAX) {
    throw new PayoutLimitError(`Comment can be at most ${COMMENT_MAX} characters`, 422)
  }
  return text
}

const message = (actor, kind, text) => ({
  by: actor._id,
  byName: actor.name,
  byRole: actor.role,
  kind,
  text,
  at: new Date(),
})

const isRequester = (request, actor) => String(request.requestedBy) === String(actor._id)

export const raiseRequest = async ({ actorId, body = {} }) => {
  const actor = await loadActor(actorId)
  const store = await storeForActor(actor, body.storeId)
  if (!canRequestFor(actor, store)) {
    throw new PayoutLimitError('You can only request more limit for your own store', 403)
  }
  const limit = await StorePayoutLimit.findOne({ storeId: store._id }).lean()
  if (!limit?.enabled) {
    throw new PayoutLimitError(
      'This store has no payout limit turned on, so there is nothing to top up. Ask Super Admin to set a limit first.',
      409,
    )
  }
  const amount = readAmount(body.amount)
  const reason = cleanText(body.reason)
  if (reason.length < REQUEST_REASON_MIN || reason.length > REQUEST_REASON_MAX) {
    throw new PayoutLimitError(
      `Please explain why the store needs more (${REQUEST_REASON_MIN} to ${REQUEST_REASON_MAX} characters)`,
      422,
    )
  }
  const open = await PayoutLimitRequest.findOne({
    storeId: store._id,
    status: { $in: OPEN_REQUEST_STATUSES },
  }).lean()
  if (open) {
    throw new PayoutLimitError(
      `This store already has an open request for ${formatInr(open.amount)}. Wait for its decision.`,
      409,
    )
  }
  const request = await PayoutLimitRequest.create({
    storeId: store._id,
    companyId: store.companyId,
    requestedBy: actor._id,
    amount,
    reason,
    messages: [message(actor, 'REQUEST', reason)],
  })
  notifyRequestRaised(request, store, actor)
  return request.toObject()
}

const requestView = (request, actor, store, companyName = '') => {
  const open = OPEN_REQUEST_STATUSES.includes(request.status)
  const mine = isRequester(request, actor)
  return {
    ...request,
    storeName: store?.storeName || '',
    companyName,
    mine,
    canDecide: open && !mine && Boolean(store) && canDecideFor(actor, store),
    canCancel: mine && open,
  }
}

const applyStatusFilter = (filter, status) => {
  if (status === 'open') {
    filter.status = { $in: OPEN_REQUEST_STATUSES }
  } else if (typeof status === 'string' && Object.values(STATUS).includes(status)) {
    filter.status = status
  }
}

const buildRequestFilter = async (actor, scope, query) => {
  const filter = { ...scope }
  if (seesOnlyOwnRequests(actor)) {
    filter.requestedBy = actor._id
  }
  applyStatusFilter(filter, query.status)
  const storeConditions = []
  if (isId(query.storeId)) {
    storeConditions.push({ storeId: query.storeId })
  }
  // Store name search, kept inside the user's scope by the $and.
  if (typeof query.search === 'string' && query.search.trim()) {
    const matched = await storeModel
      .find({ storeName: { $regex: escapeRegex(query.search.trim().slice(0, 50)), $options: 'i' } })
      .select('_id')
      .limit(500)
      .lean()
    storeConditions.push({ storeId: { $in: matched.map((store) => store._id) } })
  }
  if (storeConditions.length) {
    filter.$and = storeConditions
  }
  const company = companyFilterOf(scope, query.companyId)
  if (company) {
    filter.companyId = company
  }
  // Date filter: the day the request was raised.
  const raised = dateRangeOf(query)
  if (raised) {
    filter.createdAt = raised
  }
  return filter
}

export const listRequests = async ({ actorId, query = {} }) => {
  const actor = await loadActor(actorId)
  const scope = storeScopeFilter(actor)
  if (!scope) {
    return { items: [], total: 0, page: 1, limit: 20 }
  }
  const filter = await buildRequestFilter(actor, scope, query)
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), 100)
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1)
  const [rows, total] = await Promise.all([
    PayoutLimitRequest.find(filter)
      // Approved list (store approvals popup): latest approval first.
      .sort(filter.status === STATUS.APPROVED ? { decidedAt: -1, createdAt: -1 } : { createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('requestedBy', 'name role')
      .populate('decidedBy', 'name role')
      .lean(),
    PayoutLimitRequest.countDocuments(filter),
  ])
  const stores = await storeModel
    .find({ _id: { $in: rows.map((row) => row.storeId) } })
    .select('storeName companyId')
    .lean()
  // Who asked, for which store and company: shown to the approver.
  const companyNames = await companyNamesOf(stores.map((s) => s.companyId))
  const items = rows.map((row) => {
    const store = stores.find((s) => String(s._id) === String(row.storeId))
    const plain = {
      ...row,
      requestedBy: row.requestedBy?._id || row.requestedBy,
      requestedByName: row.requestedBy?.name || '',
      requestedByRole: row.requestedBy?.role || '',
      decidedByName: row.decidedBy?.name || '',
      decidedByRole: row.decidedBy?.role || '',
    }
    return requestView(plain, actor, store, companyNames[String(store?.companyId)] || '')
  })
  // Companies for the filter: those with requests the user may see.
  const companyIds = await PayoutLimitRequest.distinct('companyId', { ...scope, ...(seesOnlyOwnRequests(actor) ? { requestedBy: actor._id } : {}) })
  const companyOptions = await companyNamesOf(companyIds)
  const companies = Object.entries(companyOptions)
    .map(([_id, name]) => ({ _id, name }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return { items, total, page, limit, companies }
}

const loadRequest = async (actor, requestId) => {
  if (!isId(requestId)) {
    throw new PayoutLimitError('Valid request id is required', 422)
  }
  const request = await PayoutLimitRequest.findById(requestId).lean()
  if (!request) {
    throw new PayoutLimitError('Request not found', 404)
  }
  // A Sale User cannot open another user's request.
  if (seesOnlyOwnRequests(actor) && !isRequester(request, actor)) {
    throw new PayoutLimitError('Request not found', 404)
  }
  const store = await storeForActor(actor, String(request.storeId))
  return { request, store }
}

const ACTIONS = ['APPROVE', 'REJECT']

const assertCanDecide = (actor, request, store, action) => {
  if (!ACTIONS.includes(action)) {
    throw new PayoutLimitError('Action must be APPROVE or REJECT', 422)
  }
  if (!canDecideFor(actor, store)) {
    throw new PayoutLimitError(
      'Only a Manager of this store, a Sub Admin of its company or Super Admin can decide limit requests',
      403,
    )
  }
  if (isRequester(request, actor)) {
    throw new PayoutLimitError('You raised this request, so another approver must decide it', 403)
  }
  if (!OPEN_REQUEST_STATUSES.includes(request.status)) {
    throw new PayoutLimitError('This request has already been decided', 409)
  }
}

// Adds the approved amount to the store's limit. Returns the balance text
// for the notification ('' when the store has no limit record).
const topUpLimit = async (request, approvedAmount, actor, comment) => {
  const topped = await StorePayoutLimit.findOneAndUpdate(
    { storeId: request.storeId },
    { $inc: { limitAmount: approvedAmount } },
    { new: true },
  ).lean()
  if (!topped) {
    return ''
  }
  await StorePayoutLimit.updateOne({ _id: topped._id }, { $set: { 'alertState.level': currentAlertLevel(topped) } })
  await writeHistory(topped, {
    type: HISTORY_TYPES.TOP_UP,
    amount: approvedAmount,
    requestId: request._id,
    actorId: actor._id,
    note: comment ? `Request approved: ${comment}` : 'Request approved',
  })
  return ` Now available: ${formatInr(balanceOf(topped).availableAmount)}.`
}

export const decideRequest = async ({ actorId, requestId, body = {} }) => {
  const actor = await loadActor(actorId)
  const { request, store } = await loadRequest(actor, requestId)
  const action = typeof body.action === 'string' ? body.action.toUpperCase() : ''
  assertCanDecide(actor, request, store, action)
  const comment = readComment(body.comment, action === 'REJECT', 'reason for rejecting')
  const approvedAmount = action === 'APPROVE' ? readAmount(body.approvedAmount ?? request.amount, 'Approved amount') : 0
  const nextStatus = action === 'APPROVE' ? STATUS.APPROVED : STATUS.REJECTED

  // One decision wins, even if two approvers click at the same moment.
  const decided = await PayoutLimitRequest.findOneAndUpdate(
    { _id: request._id, status: request.status },
    {
      $set: {
        status: nextStatus,
        decidedBy: actor._id,
        decidedAt: new Date(),
        ...(action === 'APPROVE' ? { approvedAmount } : {}),
      },
      $push: { messages: message(actor, action, comment) },
    },
    { new: true },
  ).lean()
  if (!decided) {
    throw new PayoutLimitError('Someone else just updated this request. Please reload.', 409)
  }

  const balanceText = action === 'APPROVE' ? await topUpLimit(request, approvedAmount, actor, comment) : ''

  const amountText =
    action === 'APPROVE' && approvedAmount !== request.amount
      ? `${formatInr(approvedAmount)} of the ${formatInr(request.amount)} asked`
      : formatInr(request.amount)
  const outcome = {
    APPROVE: [`Limit request approved: ${store.storeName}`, `${amountText} added to the payout limit.${balanceText}`],
    REJECT: [`Limit request rejected: ${store.storeName}`, `${formatInr(request.amount)} was not approved. Reason: ${comment}`],
  }[action]
  notifyRequestUpdated(decided, store, actor, [request.requestedBy], ...outcome)
  return decided
}

export const cancelRequest = async ({ actorId, requestId }) => {
  const actor = await loadActor(actorId)
  const { request } = await loadRequest(actor, requestId)
  if (!isRequester(request, actor)) {
    throw new PayoutLimitError('Only the person who raised this request can cancel it', 403)
  }
  const cancelled = await PayoutLimitRequest.findOneAndUpdate(
    { _id: request._id, status: { $in: OPEN_REQUEST_STATUSES } },
    { $set: { status: STATUS.CANCELLED }, $push: { messages: message(actor, 'CANCEL', '') } },
    { new: true },
  ).lean()
  if (!cancelled) {
    throw new PayoutLimitError('This request is already closed', 409)
  }
  return cancelled
}
