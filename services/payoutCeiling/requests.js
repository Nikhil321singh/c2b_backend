// Requests to raise a store's payout ceiling (payoutSettings.payoutCeiling,
// the cap on ONE customer payout).
//
// 1. Sell Now is blocked by the ceiling; the seller raises a request from the
//    same screen, with a reason. The amount is the payout the sale needs.
// 2. Super Admin, Sub Admin and Company Admin of the store's company are
//    notified. The notification opens the store's edit form.
// 3. Saving a ceiling that covers the amount approves the request (see
//    resolveCeilingRequests); an approver can also reject it with a reason.
// 4. The seller is notified and can click Sell Now again.
//
// The seller never sees the ceiling itself, only the amount they asked for.
import PayoutCeilingRequest, {
  CEILING_REQUEST_STATUS as STATUS,
} from '../../models/payoutCeilingRequestModel.js'
import UsersModel from '../../models/UsersModel.js'
import leads from '../../models/leadsModel.js'
import storeModel from '../../models/storeModel.js'
import { canAccessCompany } from '../../utils/companyAccess.js'
import { safeLog } from '../../utils/piiMasking.js'
import { emitNotifications, NOTIFICATION_TYPES } from '../notificationService.js'
import { resolveStorePayoutCeiling } from '../buybackPayout/validation.js'
import {
  COMMENT_MAX,
  MAX_LIMIT_AMOUNT,
  PayoutLimitError,
  REQUEST_REASON_MAX,
  REQUEST_REASON_MIN,
  ROLE,
  canRequestFor,
  formatInr,
  isId,
  roundMoney,
} from '../payoutLimit/common.js'
import { loadActor, storeForActor } from '../payoutLimit/admin.js'

// Notifications point at the store, so a click opens its edit form.
export const ENTITY_STORE_CEILING = 'storePayoutCeiling'

const OPEN = [STATUS.PENDING]

const cleanText = (value) =>
  typeof value === 'string'
    ? value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
    : ''

const message = (actor, kind, text) => ({
  by: actor._id,
  byName: actor.name || '',
  byRole: actor.role || '',
  kind,
  text,
  at: new Date(),
})

const isRequester = (request, actor) =>
  String(request.requestedBy?._id || request.requestedBy) === String(actor._id)

// The roles that can already set the store ceiling, limited to the store's
// company: they decide ceiling requests.
export const canDecideCeilingFor = (actor, store) => {
  if (actor?.role === ROLE.SUPER_ADMIN) {
    return true
  }
  if (actor?.role === ROLE.SUB_ADMIN) {
    return canAccessCompany(actor, store.companyId)
  }
  if (actor?.role === ROLE.COMPANY_ADMIN) {
    return String(actor.companyId) === String(store.companyId)
  }
  return false
}

// Older user records have no status field; only a user switched off
// (status: false) is left out.
const approverQuery = (store) => ({
  status: { $ne: false },
  $or: [
    { role: ROLE.SUPER_ADMIN },
    { role: ROLE.SUB_ADMIN, assignedCompanies: store.companyId },
    { role: ROLE.COMPANY_ADMIN, companyId: store.companyId },
  ],
})

const effectiveCeiling = (store) =>
  resolveStorePayoutCeiling(store?.payoutSettings?.payoutCeiling)

/* ------------------------------ notifications ----------------------------- */

const notify = (label, work) =>
  work().catch((error) => {
    safeLog.error(`Payout ceiling notification failed: ${label}`, {
      message: error?.message,
    })
  })

const notifyRaised = (request, store, requester) =>
  notify('request raised', async () => {
    const users = await UsersModel.find(approverQuery(store)).select('_id').lean()
    const ids = [...new Set(users.map((user) => String(user._id)))].filter(
      (id) => id !== String(requester._id),
    )
    await emitNotifications(
      ids.map((userId) => ({
        userId,
        companyId: store.companyId,
        type: NOTIFICATION_TYPES.PAYOUT_CEILING_REQUEST_RAISED,
        title: `Payout ceiling request: ${store.storeName}`,
        body:
          `${requester.name || 'A store user'} needs the ceiling raised so a ${formatInr(request.amount)} payout can go through ` +
          `(current ceiling ${formatInr(effectiveCeiling(store))}). Reason: ${request.reason}`,
        entityType: ENTITY_STORE_CEILING,
        entityId: store._id,
        createdBy: requester._id,
      })),
    )
  })

const notifyRequester = (request, store, actor, title, body) =>
  notify('request updated', async () => {
    if (String(request.requestedBy) === String(actor?._id)) {
      return
    }
    await emitNotifications([
      {
        userId: request.requestedBy,
        companyId: store.companyId,
        type: NOTIFICATION_TYPES.PAYOUT_CEILING_REQUEST_UPDATED,
        title,
        body,
        entityType: ENTITY_STORE_CEILING,
        entityId: store._id,
        createdBy: actor?._id || null,
      },
    ])
  })

/* --------------------------------- views ---------------------------------- */

// What a user may see of an open request. Approvers get the reason and who
// asked; others only learn that one is waiting (and whether it is theirs).
const requestView = (request, actor, store) => {
  const mine = isRequester(request, actor)
  const base = {
    _id: request._id,
    status: request.status,
    amount: request.amount,
    createdAt: request.createdAt,
    mine,
  }
  if (!canDecideCeilingFor(actor, store)) {
    return base
  }
  return {
    ...base,
    reason: request.reason,
    leadId: request.leadId || null,
    requestedByName: request.requestedBy?.name || '',
    requestedByRole: request.requestedBy?.role || '',
    canReject: !mine,
  }
}

const findOpenRequest = (storeId) =>
  PayoutCeilingRequest.findOne({ storeId, status: { $in: OPEN } })
    .sort({ createdAt: -1 })
    .populate('requestedBy', 'name role')
    .lean()

// The ceiling request state of one store, for the Sell Now popup and the
// store edit form.
export const getStoreCeilingStatus = async ({ actorId, storeId }) => {
  const actor = await loadActor(actorId)
  const store = await storeForActor(actor, storeId)
  const open = await findOpenRequest(store._id)
  const canDecide = canDecideCeilingFor(actor, store)
  return {
    storeId: String(store._id),
    storeName: store.storeName || '',
    canRequest: canRequestFor(actor, store),
    canDecide,
    ...(canDecide ? { currentCeiling: effectiveCeiling(store) } : {}),
    openRequest: open ? requestView(open, actor, store) : null,
  }
}

/* -------------------------------- actions --------------------------------- */

const readReason = (value) => {
  const reason = cleanText(value)
  if (reason.length < REQUEST_REASON_MIN || reason.length > REQUEST_REASON_MAX) {
    throw new PayoutLimitError(
      `Please explain why the store needs a higher ceiling (${REQUEST_REASON_MIN} to ${REQUEST_REASON_MAX} characters)`,
      422,
    )
  }
  return reason
}

const readAmount = (value) => {
  const amount = roundMoney(value)
  if (!Number.isFinite(amount) || amount < 1 || amount > MAX_LIMIT_AMOUNT) {
    throw new PayoutLimitError(
      `Amount must be between ₹1 and ${formatInr(MAX_LIMIT_AMOUNT)}`,
      422,
    )
  }
  return amount
}

// The blocked lead must belong to the store and not be sold yet.
const assertLeadForStore = async (leadId, store) => {
  if (!isId(leadId)) {
    throw new PayoutLimitError('Valid leadId is required', 422)
  }
  const lead = await leads.findById(leadId).select('storeId is_selled').lean()
  if (!lead || String(lead.storeId) !== String(store._id)) {
    throw new PayoutLimitError('This device does not belong to the store', 422)
  }
  if (lead.is_selled) {
    throw new PayoutLimitError('This device is already sold', 409)
  }
  return lead
}

export const raiseCeilingRequest = async ({ actorId, body = {} }) => {
  const actor = await loadActor(actorId)
  const store = await storeForActor(actor, body.storeId)
  if (!canRequestFor(actor, store)) {
    throw new PayoutLimitError(
      'You can only request a higher ceiling for your own store',
      403,
    )
  }
  const lead = await assertLeadForStore(body.leadId, store)
  const amount = readAmount(body.amount)
  const reason = readReason(body.reason)

  const ceiling = effectiveCeiling(store)
  if (ceiling <= 0 || amount <= ceiling) {
    throw new PayoutLimitError(
      'This amount is already within the store ceiling. Please try Sell Now again.',
      409,
    )
  }

  const open = await findOpenRequest(store._id)
  if (open) {
    throw new PayoutLimitError(
      isRequester(open, actor)
        ? `You already asked for a ${formatInr(open.amount)} payout. You will get a notification when it is decided.`
        : 'A ceiling request for this store is already waiting for approval.',
      409,
    )
  }

  let request
  try {
    request = await PayoutCeilingRequest.create({
      storeId: store._id,
      companyId: store.companyId,
      leadId: lead._id,
      requestedBy: actor._id,
      amount,
      reason,
      messages: [message(actor, 'REQUEST', reason)],
    })
  } catch (error) {
    // Another seller of the store raised one at the same moment (the unique
    // index allows one open request per store).
    if (error?.code === 11000) {
      throw new PayoutLimitError(
        'A ceiling request for this store is already waiting for approval.',
        409,
      )
    }
    throw error
  }
  notifyRaised(request, store, actor)
  return { request: requestView(request.toObject(), actor, store) }
}

const loadOwnStoreRequest = async (actor, requestId) => {
  if (!isId(requestId)) {
    throw new PayoutLimitError('Valid request id is required', 422)
  }
  const request = await PayoutCeilingRequest.findById(requestId).lean()
  if (!request) {
    throw new PayoutLimitError('Request not found', 404)
  }
  const store = await storeForActor(actor, String(request.storeId))
  return { request, store }
}

export const rejectCeilingRequest = async ({ actorId, requestId, body = {} }) => {
  const actor = await loadActor(actorId)
  const { request, store } = await loadOwnStoreRequest(actor, requestId)
  if (!canDecideCeilingFor(actor, store)) {
    throw new PayoutLimitError(
      'Only Super Admin, or a Sub Admin or Company Admin of this company, can decide ceiling requests',
      403,
    )
  }
  if (isRequester(request, actor)) {
    throw new PayoutLimitError(
      'You raised this request, so another approver must decide it',
      403,
    )
  }
  const comment = cleanText(body.comment)
  if (!comment) {
    throw new PayoutLimitError('Please write the reason for rejecting', 422)
  }
  if (comment.length > COMMENT_MAX) {
    throw new PayoutLimitError(`Comment can be at most ${COMMENT_MAX} characters`, 422)
  }

  // One decision wins, even if two approvers act at the same moment.
  const rejected = await PayoutCeilingRequest.findOneAndUpdate(
    { _id: request._id, status: { $in: OPEN } },
    {
      $set: { status: STATUS.REJECTED, decidedBy: actor._id, decidedAt: new Date() },
      $push: { messages: message(actor, 'REJECT', comment) },
    },
    { new: true },
  ).lean()
  if (!rejected) {
    throw new PayoutLimitError('This request has already been decided', 409)
  }
  notifyRequester(
    rejected,
    store,
    actor,
    `Payout ceiling request rejected: ${store.storeName}`,
    `The ${formatInr(rejected.amount)} payout was not approved. Reason: ${comment}`,
  )
  return rejected
}

export const cancelCeilingRequest = async ({ actorId, requestId }) => {
  const actor = await loadActor(actorId)
  const { request } = await loadOwnStoreRequest(actor, requestId)
  if (!isRequester(request, actor)) {
    throw new PayoutLimitError(
      'Only the person who raised this request can cancel it',
      403,
    )
  }
  const cancelled = await PayoutCeilingRequest.findOneAndUpdate(
    { _id: request._id, status: { $in: OPEN } },
    {
      $set: { status: STATUS.CANCELLED },
      $push: { messages: message(actor, 'CANCEL', '') },
    },
    { new: true },
  ).lean()
  if (!cancelled) {
    throw new PayoutLimitError('This request is already closed', 409)
  }
  return cancelled
}

// Called after a store's payout settings are saved: every open request the
// new ceiling now covers is approved and its seller is told to sell again.
// Best-effort: a failure is logged and never fails the store save.
export const resolveCeilingRequests = async ({ storeId, actorId }) => {
  try {
    const open = await PayoutCeilingRequest.find({
      storeId,
      status: { $in: OPEN },
    }).lean()
    if (!open.length) {
      return
    }
    const store = await storeModel
      .findById(storeId)
      .select('storeName companyId payoutSettings')
      .lean()
    if (!store) {
      return
    }
    const ceiling = effectiveCeiling(store)
    const covered = open.filter((request) => ceiling <= 0 || request.amount <= ceiling)
    if (!covered.length) {
      return
    }
    const actor = await UsersModel.findById(actorId).select('name role').lean()
    const by = actor || { _id: actorId }
    const note = ceiling > 0 ? `Ceiling set to ${formatInr(ceiling)}` : 'Ceiling removed'

    for (const request of covered) {
      const approved = await PayoutCeilingRequest.findOneAndUpdate(
        { _id: request._id, status: { $in: OPEN } },
        {
          $set: {
            status: STATUS.APPROVED,
            approvedCeiling: ceiling,
            decidedBy: by._id,
            decidedAt: new Date(),
          },
          $push: { messages: message(by, 'APPROVE', note) },
        },
        { new: true },
      ).lean()
      if (approved) {
        notifyRequester(
          approved,
          store,
          by,
          `Payout ceiling increased: ${store.storeName}`,
          `Your ${formatInr(approved.amount)} payout is now allowed. Open the device again and click Sell Now.`,
        )
      }
    }
  } catch (error) {
    safeLog.error('Resolving payout ceiling requests failed', {
      storeId: String(storeId),
      message: error?.message,
    })
  }
}
