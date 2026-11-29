// HSBC payout mode: Sell Now creates the payout but the lead is NOT sold yet
// ("Waiting for customer"). It becomes sold when the customer confirms their
// details (see customerSubmitNoEmail.test.js). Runs the real Sell endpoint
// with fake database calls. Positive, negative and rare cases.
import { expect } from 'chai'
import mongoose from 'mongoose'
import BuybackPayout, { PAYOUT_STATUS } from '../models/buybackPayoutModel.js'
import leads from '../models/leadsModel.js'
import storeModel from '../models/storeModel.js'
import companyModel from '../models/companyModel.js'
import leadsController from '../controller/leadsController.js'
import questionnaireController, {
  buildSaleLeadUpdate,
} from '../controller/questionnaireController.js'
import {
  validatePayoutEligibility,
  SOLD_OR_WAITING_FOR_CUSTOMER,
} from '../services/buybackPayout/settings.js'
import { buildQueryParam } from '../utils/priceCalculationService.js'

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

// Chainable stand-in for a Mongoose query.
const chain = (value) => {
  const query = {
    select: () => query,
    populate: () => query,
    lean: () => query,
    limit: () => query,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  }
  return query
}

const userId = oid()
const companyId = oid()
const storeId = oid()

const quotedLead = (overrides = {}) => ({
  _id: oid(),
  userId: { _id: userId, companyId },
  companyId,
  storeId,
  modelId: { name: 'iPhone 12' },
  status: 'Pending in QC',
  is_selled: false,
  phoneNumber: '9876543210',
  documentId: { IMEI: '356789012345678' },
  ...overrides,
})

const storeWith = (mode, extra = {}) => ({
  _id: storeId,
  storeName: 'Payout at store',
  payoutSettings: {
    enabled: true,
    mode,
    approvalEnabled: true,
    approvalThreshold: 0,
    customerLinkExpiryMinutes: 30,
    ...extra,
  },
  companyId: { buybackPayoutSettings: { enabled: true } },
})

const payoutDoc = (status, overrides = {}) => ({
  _id: oid(),
  amount: 32840,
  status,
  statusMessage: 'Waiting for the customer to provide bank account details.',
  approval: { required: true, status: 'PENDING' },
  linkNotificationState: 'DELIVERED',
  ...overrides,
})

// Runs the real Sell endpoint. `payoutLookups` answers each
// BuybackPayout.findOne in turn; `create` decides what creating a payout does.
const sell = async (lead, { store = storeWith('HSBC_IMPS'), payoutLookups = [null], create, counts = 0 } = {}) => {
  const seen = { leadUpdates: [], created: 0 }
  let lookup = 0
  fake(leadsController, 'getLeadById', async () => lead)
  fake(companyModel, 'findById', () => chain({ showPrice: false, maskInfo: false }))
  fake(storeModel, 'findById', () => chain(store))
  fake(leads, 'findByIdAndUpdate', async (id, update) => {
    seen.leadUpdates.push(update)
    return {}
  })
  fake(leads, 'findOne', () => chain(null))
  fake(leads, 'countDocuments', async () => counts)
  fake(BuybackPayout, 'findOne', async () => {
    const answer = payoutLookups[Math.min(lookup, payoutLookups.length - 1)]
    lookup += 1
    return answer
  })
  fake(BuybackPayout, 'create', async (doc) => {
    seen.created += 1
    if (create) {
      return create(doc)
    }
    return { _id: oid(), ...doc, status: PAYOUT_STATUS.AWAITING_VPA, approval: doc.approval }
  })
  const res = {
    status(code) {
      seen.code = code
      return this
    },
    json(body) {
      seen.body = body
      return this
    },
  }
  await questionnaireController.itemPurchased(
    { body: { id: String(lead._id), sellingPrice: 32840, bonusPrice: 0 }, userId: String(userId) },
    res,
  )
  return seen
}

describe('Sell Now (HSBC): lead is NOT sold until the customer confirms', () => {
  afterEach(restoreAll)

  it('creates the payout; lead saved as Waiting for customer, NOT sold, no sold time', async () => {
    const seen = await sell(quotedLead())
    expect(seen.code).to.equal(200)
    expect(seen.created).to.equal(1)
    expect(seen.body.payout).to.include({ status: 'AWAITING_VPA', amount: 32840 })
    const saleUpdate = seen.leadUpdates.find((u) => 'is_selled' in u)
    expect(saleUpdate.is_selled).to.equal(false)
    expect(saleUpdate.status).to.equal('Waiting for customer')
    expect(saleUpdate.payoutAmount).to.equal(32840)
    expect(saleUpdate).to.not.have.property('soldAt')
    expect(saleUpdate.price).to.equal(32840)
    // The payout is linked to the lead.
    expect(seen.leadUpdates.some((u) => u.payoutId)).to.equal(true)
  })

  it('works the same for UPI and NEFT stores', async () => {
    for (const mode of ['HSBC_UPI', 'HSBC_NEFT']) {
      const seen = await sell(quotedLead(), { store: storeWith(mode) })
      expect(seen.created, mode).to.equal(1)
      expect(seen.leadUpdates.find((u) => 'is_selled' in u).is_selled, mode).to.equal(false)
      restoreAll()
    }
  })
})

describe('Sell again (Back / refresh) before the customer confirms', () => {
  afterEach(restoreAll)

  it('lead not sold + payout waiting: reopens the SAME payout, nothing created or re-priced', async () => {
    const waiting = payoutDoc(PAYOUT_STATUS.AWAITING_VPA)
    const lead = quotedLead({ status: 'Waiting for customer' })
    const seen = await sell(lead, { payoutLookups: [waiting] })
    expect(seen.body.payout).to.include({ id: waiting._id, status: 'AWAITING_VPA' })
    expect(seen.created).to.equal(0)
    expect(seen.leadUpdates).to.have.length(0)
  })

  it('lead not sold + link expired: reopens the payout so a new link can be sent', async () => {
    const seen = await sell(quotedLead({ status: 'Waiting for customer' }), { payoutLookups: [payoutDoc(PAYOUT_STATUS.EXPIRED)] })
    expect(seen.body.payout.status).to.equal('EXPIRED')
    expect(seen.created).to.equal(0)
  })

  it('store switched to Manual after the payout was made: still reopens the payout, no manual sale', async () => {
    const seen = await sell(quotedLead({ status: 'Waiting for customer' }), {
      store: storeWith('MANUAL'),
      payoutLookups: [payoutDoc(PAYOUT_STATUS.AWAITING_VPA)],
    })
    expect(seen.body.payout.status).to.equal('AWAITING_VPA')
    expect(seen.leadUpdates).to.have.length(0)
  })
})

describe('Sell again after the customer confirmed (lead now sold)', () => {
  afterEach(restoreAll)

  for (const status of ['PENDING_APPROVAL', 'READY_FOR_PAYMENT', 'PROCESSING', 'SUCCESS', 'FAILED']) {
    it(`payout ${status}: "Item sold out", nothing changes`, async () => {
      const seen = await sell(quotedLead({ is_selled: true, status: 'Payment Pending' }), { payoutLookups: [null] })
      expect(seen.body.message).to.equal('Item sold out')
      expect(seen.created).to.equal(0)
      expect(seen.leadUpdates).to.have.length(0)
    })
  }

  it('old lead sold at Sell (before this change) with a waiting payout: still reopens', async () => {
    const seen = await sell(quotedLead({ is_selled: true, status: 'Payment Pending' }), {
      payoutLookups: [payoutDoc(PAYOUT_STATUS.AWAITING_VPA)],
    })
    expect(seen.body.payout.status).to.equal('AWAITING_VPA')
  })

  it('rare: lead not sold but payout already past the customer step: "Item sold out"', async () => {
    const seen = await sell(quotedLead(), { payoutLookups: [payoutDoc(PAYOUT_STATUS.READY_FOR_PAYMENT)] })
    expect(seen.body.message).to.equal('Item sold out')
    expect(seen.created).to.equal(0)
  })
})

describe('Sell: negative and rare cases', () => {
  afterEach(restoreAll)

  it('another seller\'s lead: refused (400), nothing created', async () => {
    const lead = quotedLead({ userId: { _id: oid(), companyId } })
    const seen = await sell(lead)
    expect(seen.code).to.equal(400)
    expect(seen.body.message).to.equal('Invalid user or id')
    expect(seen.created).to.equal(0)
  })

  it('customer selling limit reached (waiting leads count): refused (409), nothing created', async () => {
    const store = storeWith('HSBC_IMPS')
    store.companyId.buybackPayoutSettings = { enabled: true, customerSellLimitCount: 3, customerSellLimitWindowDays: 4 }
    const seen = await sell(quotedLead(), { store, counts: 3 })
    expect(seen.code).to.equal(409)
    expect(seen.body.message).to.match(/Customer selling limit reached/)
    expect(seen.created).to.equal(0)
    expect(seen.leadUpdates.find((u) => 'is_selled' in u)).to.equal(undefined)
  })

  it('two Sell clicks at the same moment: the second keeps the first payout, lead NOT rolled back', async () => {
    const first = payoutDoc(PAYOUT_STATUS.AWAITING_VPA)
    const seen = await sell(quotedLead(), {
      // No payout seen at first (both clicks pass the checks) ...
      payoutLookups: [null, null, first],
      // ... then the database refuses a second payout for the same lead.
      create: () => {
        const error = new Error('E11000 duplicate key error')
        error.code = 11000
        throw error
      },
    })
    expect(seen.code).to.equal(200)
    expect(seen.body.payout.id).to.equal(first._id)
    const rollback = seen.leadUpdates.find((u) => u.$set && u.$unset)
    expect(rollback).to.equal(undefined)
  })

  it('payout creation fails for another reason: the lead is rolled back', async () => {
    const seen = await sell(quotedLead(), {
      create: () => {
        throw new Error('database down')
      },
    })
    expect(seen.code).to.equal(500)
    const rollback = seen.leadUpdates.find((u) => u.$set && u.$unset)
    expect(rollback.$set).to.include({ is_selled: false, status: 'Pending in QC' })
  })
})

describe('Building blocks', () => {
  afterEach(restoreAll)

  it('manual sale is unchanged: sold straight away with its sold time', () => {
    const lead = { price: 5000, tncVersion: 'v1', soldAt: new Date() }
    const update = buildSaleLeadUpdate(lead, { isHsbcPayout: false, payoutAmount: 5000 })
    expect(update).to.include({ is_selled: true, soldAt: lead.soldAt })
    expect(update).to.not.have.property('status')
    expect(update).to.not.have.property('payoutAmount')
  })

  it('limits count sold leads AND leads waiting for the customer', async () => {
    const seen = {}
    fake(leads, 'findByIdAndUpdate', async () => ({}))
    fake(leads, 'findOne', (filter) => {
      seen.cooldown = filter
      return chain(null)
    })
    fake(leads, 'countDocuments', async (filter) => {
      seen.limit = filter
      return 0
    })
    await validatePayoutEligibility({
      lead: quotedLead(),
      amount: 500,
      settings: { payoutCeiling: 1000000, deviceCooldownDays: 7, customerSellLimitCount: 3, customerSellLimitWindowDays: 4 },
    })
    for (const filter of [seen.cooldown, seen.limit]) {
      expect(filter).to.not.have.property('is_selled')
      expect(filter.$and[0]).to.deep.equal(SOLD_OR_WAITING_FOR_CUSTOMER)
    }
    expect(SOLD_OR_WAITING_FOR_CUSTOMER.$or).to.deep.equal([{ is_selled: true }, { status: 'Waiting for customer' }])
  })

  it('a new quote never reuses a lead that has a payout', () => {
    expect(buildQueryParam('9876543210', oid(), '128', '6', oid())).to.include({ is_selled: false, payoutId: null })
  })
})
