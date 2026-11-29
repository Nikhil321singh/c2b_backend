// HSBC payout: Back / refresh, then Sell again. Until the customer enters and
// confirms their details, the same payout screen opens again. After that it
// stays "Item sold out" as before. Database calls are fakes.
import { expect } from 'chai'
import mongoose from 'mongoose'
import BuybackPayout, { PAYOUT_STATUS } from '../models/buybackPayoutModel.js'
import leadsController from '../controller/leadsController.js'
import questionnaireController, {
  buildReopenedPayoutResponse,
} from '../controller/questionnaireController.js'
import {
  CUSTOMER_NOT_SUBMITTED_STATUSES,
  findPayoutAwaitingCustomer,
} from '../services/buybackPayout/operations.js'

const oid = () => new mongoose.Types.ObjectId()

const originals = []
const fake = (target, key, impl) => {
  originals.push([target, key, target[key]])
  target[key] = impl
}
const restoreAll = () => {
  while (originals.length) {
    const [target, key, original] = originals.pop()
    target[key] = original
  }
}

const userId = oid()
const soldLead = () => ({
  _id: oid(),
  userId: { _id: userId },
  modelId: { name: 'iPhone 12' },
  is_selled: true,
  status: 'Payment Pending',
})
const payout = (status, extra = {}) => ({
  _id: oid(),
  amount: 1250,
  status,
  statusMessage: 'Waiting for the customer to provide bank account details.',
  approval: { required: false },
  linkNotificationState: 'DELIVERED',
  ...extra,
})

// Runs the real Sell endpoint and returns the JSON it sent.
const sellAgain = async (lead, payoutsByStatus) => {
  let lookup
  fake(leadsController, 'getLeadById', async () => lead)
  fake(BuybackPayout, 'findOne', async (filter) => {
    lookup = filter
    return payoutsByStatus.find((p) => filter.status.$in.includes(p.status)) || null
  })
  const sent = {}
  const res = {
    status(code) {
      sent.code = code
      return this
    },
    json(body) {
      sent.body = body
      return this
    },
  }
  await questionnaireController.itemPurchased({ body: { id: String(lead._id) }, userId: String(userId) }, res)
  return { ...sent, lookup }
}

describe('Sell again: payout screen kept until the customer submits', () => {
  afterEach(restoreAll)

  it('only "waiting for details" and "link expired" count as not submitted', () => {
    expect(CUSTOMER_NOT_SUBMITTED_STATUSES).to.deep.equal([PAYOUT_STATUS.AWAITING_VPA, PAYOUT_STATUS.EXPIRED])
    for (const status of ['PENDING_APPROVAL', 'READY_FOR_PAYMENT', 'PROCESSING', 'STATUS_UNKNOWN', 'FAILED', 'SUCCESS', 'REJECTED']) {
      expect(CUSTOMER_NOT_SUBMITTED_STATUSES, status).to.not.include(status)
    }
  })

  it('looks up only this lead, in the not-submitted statuses', async () => {
    let filter
    fake(BuybackPayout, 'findOne', async (f) => {
      filter = f
      return null
    })
    const leadId = oid()
    await findPayoutAwaitingCustomer(leadId)
    expect(filter.leadId).to.equal(leadId)
    expect(filter.status.$in).to.deep.equal(CUSTOMER_NOT_SUBMITTED_STATUSES)
  })

  it('customer has NOT entered details: Sell again reopens the same payout screen', async () => {
    const lead = soldLead()
    const waiting = payout(PAYOUT_STATUS.AWAITING_VPA)
    const { code, body } = await sellAgain(lead, [waiting])
    expect(code).to.equal(200)
    expect(body.payout).to.include({ id: waiting._id, status: 'AWAITING_VPA', amount: 1250, paymentLink: null, notificationDelivered: true })
    expect(body.message).to.not.equal('Item sold out')
  })

  it('link expired (never submitted): reopens the screen so a new link can be sent', async () => {
    const { body } = await sellAgain(soldLead(), [payout(PAYOUT_STATUS.EXPIRED)])
    expect(body.payout.status).to.equal('EXPIRED')
  })

  it('customer HAS entered and confirmed details: unchanged, "Item sold out"', async () => {
    for (const status of ['PENDING_APPROVAL', 'READY_FOR_PAYMENT', 'PROCESSING', 'SUCCESS']) {
      const { body } = await sellAgain(soldLead(), [payout(status)])
      expect(body.message, status).to.equal('Item sold out')
      expect(body, status).to.not.have.property('payout')
      restoreAll()
    }
  })

  it('manual sale (no payout): unchanged, "Item sold out"', async () => {
    const { body } = await sellAgain(soldLead(), [])
    expect(body.message).to.equal('Item sold out')
  })

  it('response has the same shape as the first Sell, so the screen can show it', () => {
    const lead = soldLead()
    const p = payout(PAYOUT_STATUS.AWAITING_VPA, { linkNotificationState: 'FAILED', approval: { required: true } })
    const body = buildReopenedPayoutResponse(lead, p)
    expect(body).to.include({ success: true, id: lead._id })
    expect(body.payout).to.have.all.keys('id', 'amount', 'status', 'statusMessage', 'approvalRequired', 'paymentLink', 'notificationDelivered')
    expect(body.payout).to.include({ approvalRequired: true, notificationDelivered: false })
  })
})
