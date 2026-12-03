// Make Payment (IMPS / NEFT): the stored bank details are decrypted only in
// memory, sent to HSBC, and HSBC's reply is saved on the payout. Runs the real
// makePayout code with real encryption and real HSBC request building and
// reply parsing. Every outgoing HTTP call (HSBC, PDF service) is intercepted
// and answered here; the database and email are fakes.
import { expect } from 'chai'
import axios from 'axios'
import mongoose from 'mongoose'
import BuybackPayout, { PAYOUT_STATUS } from '../models/buybackPayoutModel.js'
import leads from '../models/leadsModel.js'
import devicesLot from '../models/devicesLotModel.js'
import UsersModel from '../models/UsersModel.js'
import companyModel from '../models/companyModel.js'
import transporter from '../utils/transporter.js'
import leadsController from '../controller/leadsController.js'
import { encryptPII } from '../utils/kmsEncryption.js'
import { makePayout, PayoutBusinessError } from '../services/buybackPayoutService.js'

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
const chain = (value) => {
  const query = {
    select: () => query,
    populate: () => query,
    lean: () => query,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  }
  return query
}

const ACCOUNT = '765432123456789'
const IFSC = 'HDFC0000053'
const NAME = 'Gaurav kumar'
const companyId = oid()
const storeId = oid()
const superAdmin = { _id: oid(), role: 'Super Admin', status: true }

// A payout whose customer has confirmed bank details (stored encrypted).
const readyPayout = async (provider, overrides = {}) => ({
  _id: oid(),
  leadId: oid(),
  companyId,
  storeId,
  initiatedBy: oid(),
  amount: 1250,
  provider,
  status: PAYOUT_STATUS.READY_FOR_PAYMENT,
  statusMessage: 'Bank details received. The store can now make the payment.',
  approval: { required: false, status: 'NOT_REQUIRED' },
  beneficiaryAccountNumberEncrypted: await encryptPII(ACCOUNT),
  beneficiaryIfscEncrypted: await encryptPII(IFSC),
  beneficiaryNameEncrypted: await encryptPII(NAME),
  beneficiaryAccountMasked: '****6789',
  attempts: [],
  saves: 0,
  async save() {
    this.saves += 1
    return this
  },
  ...overrides,
})

// hsbc(url, body) decides HSBC's answer; returns everything that happened.
const run = async (payout, { actor = superAdmin, hsbc, claim = 'ok', mail } = {}) => {
  const seen = { hsbcCalls: [], pdfCalls: 0, mails: [], leadUpdates: [], logisticsLots: [] }
  fake(axios, 'post', async (url, body) => {
    if (/hsbc/i.test(url)) {
      seen.hsbcCalls.push({ url, body: typeof body === 'string' ? body : JSON.stringify(body) })
      return hsbc(url, body)
    }
    seen.pdfCalls += 1
    return { data: Buffer.from('%PDF-1.4 test').toString('base64'), status: 200 }
  })
  fake(BuybackPayout, 'findById', () => chain(payout))
  fake(BuybackPayout, 'findOneAndUpdate', (filter, update) => {
    if (claim !== 'ok') {
      return chain(null)
    }
    Object.assign(payout, update)
    return chain(payout)
  })
  fake(UsersModel, 'findById', () => chain(actor))
  fake(leads, 'findByIdAndUpdate', async (id, update) => {
    seen.leadUpdates.push(update)
    return {}
  })
  // Automatic hand-off to logistics after a successful payment.
  fake(devicesLot, 'findOne', () => chain(null))
  fake(devicesLot, 'create', async (doc) => {
    const lot = { _id: new mongoose.Types.ObjectId(), ...doc }
    seen.logisticsLots.push(lot)
    return lot
  })
  fake(leads, 'updateOne', async () => ({}))
  fake(leads, 'findById', () => chain({ _id: payout.leadId, name: 'Gaurav kumar', emailId: 'customer@example.com', phoneNumber: '9876543210', modelId: { name: 'iPhone 12' } }))
  fake(leadsController, 'getLeadById', async () => ({
    _id: payout.leadId,
    uniqueCode: 'GRUNITEST1',
    name: 'Gaurav kumar',
    emailId: 'customer@example.com',
    phoneNumber: '9876543210',
    modelId: { name: 'iPhone 12' },
    userId: { _id: oid(), companyId },
    store: {},
    price: 1250,
    bonusPrice: 0,
  }))
  fake(companyModel, 'findById', () => chain({ showPrice: true, maskInfo: false }))
  fake(transporter, 'sendMail', mail || (async (message) => {
    seen.mails.push(message)
    return { messageId: 'test' }
  }))
  try {
    seen.result = await makePayout({ payoutId: String(payout ? payout._id : oid()), actorId: String(actor._id) })
  } catch (error) {
    seen.error = error
  }
  return seen
}

const hsbcReply = (statusCode, statusDesc = '') => async () => ({ data: { statusCode, statusDesc }, status: 200 })
const hsbcDown = async () => {
  const error = new Error('connect ETIMEDOUT')
  error.code = 'ETIMEDOUT'
  throw error
}

let savedMode
before(() => {
  savedMode = process.env.PAYOUT_SUCCESS_NOTIFICATION_MODE
  process.env.PAYOUT_SUCCESS_NOTIFICATION_MODE = 'EMAIL'
})
after(() => {
  if (savedMode === undefined) {
    delete process.env.PAYOUT_SUCCESS_NOTIFICATION_MODE
  } else {
    process.env.PAYOUT_SUCCESS_NOTIFICATION_MODE = savedMode
  }
})

describe('Make Payment: details decrypted in memory and sent to HSBC', () => {
  afterEach(restoreAll)

  it('IMPS: the real account and IFSC go to HSBC instant-settlement with the amount', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    const seen = await run(payout, { hsbc: hsbcReply('ACSC', 'Payment has been accepted by the beneficiary bank') })
    expect(seen.error).to.equal(undefined)
    expect(seen.hsbcCalls).to.have.length(1)
    const call = seen.hsbcCalls[0]
    expect(call.url).to.match(/payments\/instant-settlement$/)
    expect(call.body).to.include(ACCOUNT)
    expect(call.body).to.include(IFSC)
    expect(call.body).to.include('1250')
    expect(call.body).to.include(payout.merchantOrderNo)
  })

  it('NEFT: the real account, IFSC and NAME go to HSBC instant-receipt', async () => {
    const payout = await readyPayout('HSBC_NEFT')
    const seen = await run(payout, { hsbc: hsbcReply('ACCP', 'Accepted Instruction Validation') })
    const call = seen.hsbcCalls[0]
    expect(call.url).to.match(/payments\/instant-receipt$/)
    expect(call.body).to.include(ACCOUNT)
    expect(call.body).to.include(IFSC)
    expect(call.body).to.include(NAME)
  })

  it('the plain bank details are never written back to the payout record', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    await run(payout, { hsbc: hsbcReply('ACSC') })
    const stored = JSON.stringify({ ...payout, save: undefined })
    expect(stored).to.not.include(ACCOUNT)
    expect(stored).to.not.include(NAME)
    expect(payout.beneficiaryAccountMasked).to.equal('****6789')
  })
})

describe('Make Payment: HSBC reply saved on the payout', () => {
  afterEach(restoreAll)

  it('IMPS accepted (ACSC): Success, paid time, response code and attempt saved', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    await run(payout, { hsbc: hsbcReply('ACSC', 'Payment has been accepted by the beneficiary bank') })
    expect(payout.status).to.equal('SUCCESS')
    expect(payout.paidAt).to.be.instanceOf(Date)
    expect(payout.providerResponseCode).to.equal('ACSC')
    expect(payout.providerMessage).to.match(/accepted/)
    expect(payout.merchantOrderNo).to.be.a('string').and.not.equal('')
    expect(payout.paymentClaimedBy).to.equal(String(superAdmin._id))
    expect(payout.attempts).to.have.length(1)
    expect(payout.attempts[0]).to.include({ outcome: 'SUCCESS', responseCode: 'ACSC', httpStatus: 200, requestReference: payout.merchantOrderNo })
  })

  it('IMPS success: sent to logistics AUTOMATICALLY (one Customer Payout lot)', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    const seen = await run(payout, { hsbc: hsbcReply('ACSC') })
    expect(seen.logisticsLots).to.have.length(1)
    expect(seen.logisticsLots[0]).to.include({ source: 'PAYOUT', status: 'Out For Pickup', totalDevice: 1, totalAmount: 1250 })
    expect(String(seen.logisticsLots[0].userId)).to.equal(String(payout.initiatedBy))
    expect(payout.logistics).to.include({ automatic: true })
  })

  it('NEFT still processing: NOT sent to logistics', async () => {
    const payout = await readyPayout('HSBC_NEFT')
    const seen = await run(payout, { hsbc: hsbcReply('ACCP') })
    expect(seen.logisticsLots).to.have.length(0)
  })

  it('IMPS declined: NOT sent to logistics', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    const seen = await run(payout, { hsbc: hsbcReply('RJCT', 'Rejected') })
    expect(seen.logisticsLots).to.have.length(0)
  })

  it('IMPS success: lead Completed, receipt PDF built, customer receipt + success emails', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    const seen = await run(payout, { hsbc: hsbcReply('ACSC') })
    expect(seen.leadUpdates.some((u) => u.status === 'Completed')).to.equal(true)
    expect(seen.pdfCalls).to.equal(2)
    expect(payout.receiptState).to.equal('COMPLETED')
    expect(seen.mails.some((m) => m.subject === 'Your Purchase Confirmation')).to.equal(true)
  })

  it('NEFT accepted (ACCP): Processing, waiting for settlement; no receipt yet', async () => {
    const payout = await readyPayout('HSBC_NEFT')
    const seen = await run(payout, { hsbc: hsbcReply('ACCP', 'Accepted Instruction Validation') })
    expect(payout.status).to.equal('PROCESSING')
    expect(payout.statusMessage).to.match(/awaiting settlement/)
    expect(payout.providerResponseCode).to.equal('ACCP')
    expect(seen.pdfCalls).to.equal(0)
    expect(payout.attempts[0]).to.include({ outcome: 'ACCP', responseCode: 'ACCP' })
  })

  it('NEFT settled at once (ACSC): Success', async () => {
    const payout = await readyPayout('HSBC_NEFT')
    await run(payout, { hsbc: hsbcReply('ACSC') })
    expect(payout.status).to.equal('SUCCESS')
  })
})

describe('Make Payment: negative cases', () => {
  afterEach(restoreAll)

  it('IMPS declined by HSBC (RJCT): Failed with HSBC\'s message, no receipt', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    const seen = await run(payout, { hsbc: hsbcReply('RJCT', 'Beneficiary account closed') })
    expect(payout.status).to.equal('FAILED')
    expect(payout.statusMessage).to.equal('Beneficiary account closed')
    expect(payout.failedAt).to.be.instanceOf(Date)
    expect(seen.pdfCalls).to.equal(0)
  })

  it('NEFT rejected (RJCT): Failed', async () => {
    const payout = await readyPayout('HSBC_NEFT')
    await run(payout, { hsbc: hsbcReply('RJCT', 'Rejected') })
    expect(payout.status).to.equal('FAILED')
  })

  for (const status of ['AWAITING_VPA', 'PENDING_APPROVAL', 'EXPIRED', 'FAILED', 'REJECTED']) {
    it(`payout ${status}: "not ready for payment" (409), HSBC never called`, async () => {
      const payout = await readyPayout('HSBC_IMPS', { status })
      const seen = await run(payout, { hsbc: hsbcReply('ACSC') })
      expect(seen.error).to.be.instanceOf(PayoutBusinessError)
      expect(seen.error.statusCode).to.equal(409)
      expect(seen.error.message).to.equal('Payout is not ready for payment')
      expect(seen.hsbcCalls).to.have.length(0)
    })
  }

  it('already Processing: "check status before another attempt" (409), HSBC never called', async () => {
    const payout = await readyPayout('HSBC_NEFT', { status: 'PROCESSING' })
    const seen = await run(payout, { hsbc: hsbcReply('ACCP') })
    expect(seen.error.statusCode).to.equal(409)
    expect(seen.error.message).to.match(/checked before another attempt/)
    expect(seen.hsbcCalls).to.have.length(0)
  })

  it('a Sale User who did not make the sale: refused (403), HSBC never called', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    const seen = await run(payout, { actor: { _id: oid(), role: 'Sale User', companyId, storeId, status: true }, hsbc: hsbcReply('ACSC') })
    expect(seen.error.statusCode).to.equal(403)
    expect(seen.hsbcCalls).to.have.length(0)
  })

  it('payout not found: 404, HSBC never called', async () => {
    const seen = await run(null, { hsbc: hsbcReply('ACSC') })
    expect(seen.error.statusCode).to.equal(404)
    expect(seen.hsbcCalls).to.have.length(0)
  })
})

describe('Make Payment: rare cases', () => {
  afterEach(restoreAll)

  it('HSBC unreachable / timeout: Status unknown, error recorded, no double payment possible', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    const seen = await run(payout, { hsbc: hsbcDown })
    expect(seen.error).to.equal(undefined)
    expect(payout.status).to.equal('STATUS_UNKNOWN')
    expect(payout.statusMessage).to.match(/status enquiry before retrying/)
    expect(payout.attempts[0].outcome).to.equal('TRANSPORT_ERROR')
    // A second Make Payment is now refused until the status is checked.
    restoreAll()
    const again = await run(payout, { hsbc: hsbcReply('ACSC') })
    expect(again.error.statusCode).to.equal(409)
    expect(again.hsbcCalls).to.have.length(0)
  })

  it('two Make Payment clicks at once: the second loses the claim (409), HSBC called only by the first', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    const seen = await run(payout, { hsbc: hsbcReply('ACSC'), claim: 'lost' })
    expect(seen.error.statusCode).to.equal(409)
    expect(seen.error.message).to.equal('Payout is already being processed')
    expect(seen.hsbcCalls).to.have.length(0)
  })

  it('already paid (Success): no second payment, HSBC never called', async () => {
    const payout = await readyPayout('HSBC_IMPS', { status: 'SUCCESS', receiptState: 'COMPLETED', paidAt: new Date() })
    const seen = await run(payout, { hsbc: hsbcReply('ACSC') })
    expect(seen.error).to.equal(undefined)
    expect(seen.hsbcCalls).to.have.length(0)
  })

  it('receipt step fails after a successful payment: payment stays Success, receipt marked FAILED', async () => {
    const payout = await readyPayout('HSBC_IMPS')
    const seen = await run(payout, { hsbc: hsbcReply('ACSC') })
    expect(seen.hsbcCalls).to.have.length(1)
    expect(payout.status).to.equal('SUCCESS')
    expect(payout.receiptState).to.equal('COMPLETED')
    // Same payment, but the customer receipt email cannot be delivered.
    restoreAll()
    const payout2 = await readyPayout('HSBC_IMPS')
    const failingMail = async () => {
      throw new Error('Connection timeout')
    }
    const seen2 = await run(payout2, { hsbc: hsbcReply('ACSC'), mail: failingMail })
    expect(seen2.error).to.equal(undefined)
    expect(seen2.hsbcCalls).to.have.length(1)
    expect(payout2.status).to.equal('SUCCESS')
    expect(payout2.receiptState).to.equal('FAILED')
  })
})
