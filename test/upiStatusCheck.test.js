// UPI status check on HSBC's upiapi-uat.hsbc.bank.in host:
//  1. HSBC's status answer arrives wrapped in apiResp and must be unwrapped.
//  2. The status path that exists on the new host (meTransQuery) is used
//     first, and HSBC's "no record found" answer (P / FAILURE / "NA") keeps
//     the payout as Status unknown without overwriting its RRN or codes.
// Runs the real status-check code; HSBC's answers come from an intercepted
// axios call (plain, unencrypted mode), the database is faked.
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
import {
  refreshPayoutStatus,
  makePayout,
  reconcileIncompletePayouts,
} from '../services/buybackPayoutService.js'
import {
  isUpiStatusNotFound,
  UPI_STATUS_NOT_FOUND_MESSAGE,
} from '../services/buybackPayout/processing.js'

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
    sort: () => query,
    limit: () => query,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  }
  return query
}

// HSBC's real "no record found" status answer (captured from UAT).
const NOT_FOUND = {
  meRefNo: '', meOrderNo: '', transId: '', transRRN: 'NA', transAmount: '0.00',
  transAuthDateTime: 'NA', transStatus: 'P', transMessage: 'FAILURE', respCode: 'NA', transApprNo: 'NA',
}
const PAID = { transStatus: 'S', respCode: '00', transMessage: 'Transaction success', transRRN: '633413879250', transId: 'HSB50448', transAmount: '1.00' }
const DECLINED = { transStatus: 'F', respCode: 'U30', transMessage: 'Debit has failed', transRRN: '633413879251' }

const admin = { _id: oid(), role: 'Super Admin', status: true }
const unknownPayout = (overrides = {}) => ({
  _id: oid(),
  leadId: oid(),
  companyId: oid(),
  storeId: oid(),
  initiatedBy: admin._id,
  amount: 1,
  provider: 'HSBC_UPI',
  status: PAYOUT_STATUS.STATUS_UNKNOWN,
  statusMessage: 'HSBC did not confirm the result. Use status enquiry before retrying.',
  merchantOrderNo: '17960244583467',
  providerTransactionRrn: '633413879250',
  providerResponseCode: '00',
  attempts: [],
  updatedAt: new Date(Date.now() - 10 * 60000),
  async save() {
    return this
  },
  ...overrides,
})

let savedEnv
const setEnv = () => {
  savedEnv = {
    mode: process.env.HSBC_UPI_ENCRYPTION_MODE,
    paths: process.env.HSBC_UPI_STATUS_PATHS,
    mock: process.env.HSBC_UPI_MOCK_MODE,
    notify: process.env.PAYOUT_SUCCESS_NOTIFICATION_MODE,
    merchant: process.env.HSBC_UPI_MERCHANT_ID,
  }
  process.env.HSBC_UPI_ENCRYPTION_MODE = 'PLAIN'
  delete process.env.HSBC_UPI_STATUS_PATHS // use the built-in default order
  process.env.HSBC_UPI_MOCK_MODE = 'false'
  process.env.PAYOUT_SUCCESS_NOTIFICATION_MODE = 'EMAIL'
  process.env.HSBC_UPI_MERCHANT_ID = process.env.HSBC_UPI_MERCHANT_ID || 'TESTMERCHANT'
}
const restoreEnv = () => {
  const put = (key, value) => (value === undefined ? delete process.env[key] : (process.env[key] = value))
  put('HSBC_UPI_ENCRYPTION_MODE', savedEnv.mode)
  put('HSBC_UPI_STATUS_PATHS', savedEnv.paths)
  put('HSBC_UPI_MOCK_MODE', savedEnv.mock)
  put('PAYOUT_SUCCESS_NOTIFICATION_MODE', savedEnv.notify)
  put('HSBC_UPI_MERCHANT_ID', savedEnv.merchant)
}

// answer(path) -> { status, data } for HSBC; returns the paths called.
const wire = (payout, answer) => {
  const seen = { paths: [], mails: 0 }
  fake(axios, 'post', async (url) => {
    if (/hsbc/i.test(url)) {
      const path = url.replace(/^https?:\/\/[^/]+/, '')
      seen.paths.push(path)
      const reply = answer(path)
      if (reply.status >= 400) {
        const error = new Error(`Request failed with status code ${reply.status}`)
        error.response = { status: reply.status, data: {} }
        throw error
      }
      // HSBC wraps status answers in apiResp.
      return { status: 200, data: { apiResp: reply.data } }
    }
    return { status: 200, data: Buffer.from('%PDF-1.4').toString('base64') }
  })
  fake(BuybackPayout, 'findById', () => chain(payout))
  fake(BuybackPayout, 'find', () => chain([payout]))
  fake(UsersModel, 'findById', () => chain(admin))
  fake(leads, 'findByIdAndUpdate', async () => ({}))
  // Automatic hand-off to logistics once the status check finds SUCCESS.
  seen.logisticsLots = []
  fake(devicesLot, 'findOne', () => chain(null))
  fake(devicesLot, 'create', async (doc) => {
    const lot = { _id: oid(), ...doc }
    seen.logisticsLots.push(lot)
    return lot
  })
  fake(leads, 'updateOne', async () => ({}))
  // Marks the payout as sent to logistics (succeeds unless already sent).
  fake(BuybackPayout, 'findOneAndUpdate', () => chain(payout.logistics?.lotId ? null : payout))
  fake(leads, 'findById', () => chain({ emailId: 'nobody@example.com', modelId: { name: 'Test' } }))
  fake(leadsController, 'getLeadById', async (id) => ({ _id: id, name: 'Test', emailId: 'nobody@example.com', modelId: { name: 'Test' }, userId: {}, store: {} }))
  fake(companyModel, 'findById', () => chain({ showPrice: true }))
  fake(transporter, 'sendMail', async () => {
    seen.mails += 1
    return { messageId: 'test' }
  })
  return seen
}

describe('UPI status answer recognition', () => {
  it('HSBC "no record found" answer (P / FAILURE / NA) is recognised', () => {
    expect(isUpiStatusNotFound(NOT_FOUND)).to.equal(true)
  })
  it('real answers are not mistaken for "not found"', () => {
    expect(isUpiStatusNotFound(PAID)).to.equal(false)
    expect(isUpiStatusNotFound(DECLINED)).to.equal(false)
    expect(isUpiStatusNotFound({ transStatus: 'R', respCode: 'NA', transRRN: 'NA' })).to.equal(false)
    // Pending with real details from HSBC is a real answer.
    expect(isUpiStatusNotFound({ transStatus: 'P', respCode: '91', transRRN: '633413879252' })).to.equal(false)
  })
})

describe('Check Status (UPI) on the new HSBC host', () => {
  beforeEach(setEnv)
  afterEach(() => {
    restoreAll()
    restoreEnv()
  })

  it('uses /upi/api/v2/meTransQuery first (the path that exists on the new host)', async () => {
    const payout = unknownPayout()
    const seen = wire(payout, () => ({ data: PAID }))
    await refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(admin._id) })
    expect(seen.paths[0]).to.equal('/upi/api/v2/meTransQuery')
  })

  it('Check Status finds "S": the payout is sent to logistics automatically', async () => {
    const payout = unknownPayout()
    const seen = wire(payout, () => ({ data: PAID }))
    await refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(admin._id) })
    expect(seen.logisticsLots).to.have.length(1)
    expect(payout.logistics.automatic).to.equal(true)
  })

  it('"no record found": NOT sent to logistics (payment not confirmed)', async () => {
    const payout = unknownPayout()
    const seen = wire(payout, () => ({ data: NOT_FOUND }))
    await refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(admin._id) })
    expect(seen.logisticsLots).to.have.length(0)
  })

  it('apiResp is unwrapped: HSBC "S" marks the payout SUCCESS, receipt built', async () => {
    const payout = unknownPayout()
    wire(payout, () => ({ data: PAID }))
    await refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(admin._id) })
    expect(payout.status).to.equal('SUCCESS')
    expect(payout.providerStatus).to.equal('S')
    expect(payout.providerResponseCode).to.equal('00')
    expect(payout.receiptState).to.equal('COMPLETED')
  })

  it('HSBC "F": payout FAILED with HSBC\'s message', async () => {
    const payout = unknownPayout()
    wire(payout, () => ({ data: DECLINED }))
    await refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(admin._id) })
    expect(payout.status).to.equal('FAILED')
    expect(payout.statusMessage).to.equal('Debit has failed')
  })

  it('"no record found": stays Status unknown, clear message, RRN and code NOT overwritten with NA', async () => {
    const payout = unknownPayout()
    wire(payout, () => ({ data: NOT_FOUND }))
    await refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(admin._id) })
    expect(payout.status).to.equal('STATUS_UNKNOWN')
    expect(payout.statusMessage).to.equal(UPI_STATUS_NOT_FOUND_MESSAGE)
    expect(payout.statusMessage).to.not.include('FAILURE')
    expect(payout.providerTransactionRrn).to.equal('633413879250')
    expect(payout.providerResponseCode).to.equal('00')
    expect(payout.attempts.at(-1).outcome).to.equal('STATUS_NOT_FOUND')
  })

  it('after "no record found", Make Payment is still blocked (no double payment)', async () => {
    const payout = unknownPayout()
    wire(payout, () => ({ data: NOT_FOUND }))
    await refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(admin._id) })
    let refused
    try {
      await makePayout({ payoutId: String(payout._id), actorId: String(admin._id) })
    } catch (error) {
      refused = error
    }
    expect(refused.statusCode).to.equal(409)
    expect(refused.message).to.match(/checked before another attempt/)
  })

  it('if meTransQuery is missing (404), the old status path is tried next', async () => {
    const payout = unknownPayout()
    const seen = wire(payout, (path) => (path === '/upi/api/v2/meTransQuery' ? { status: 404 } : { data: PAID }))
    await refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(admin._id) })
    expect(seen.paths.slice(0, 2)).to.deep.equal(['/upi/api/v2/meTransQuery', '/upi/api/v2/meTransQuery'])
    expect(seen.paths).to.include('/upi/v2/mePayTransQuery')
    expect(payout.status).to.equal('SUCCESS')
  })

  it('every status path missing (404): clear "enquiry unavailable" message, still Status unknown', async () => {
    const payout = unknownPayout()
    wire(payout, () => ({ status: 404 }))
    let refused
    try {
      await refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(admin._id) })
    } catch (error) {
      refused = error
    }
    expect(refused.statusCode).to.equal(502)
    expect(payout.status).to.equal('STATUS_UNKNOWN')
    expect(payout.statusMessage).to.match(/status enquiry is currently unavailable/)
  })
})

describe('Automatic status check (every ~5 min) on the new HSBC host', () => {
  beforeEach(setEnv)
  afterEach(() => {
    restoreAll()
    restoreEnv()
  })

  it('"no record found": stays Status unknown, ids kept, attempt AUTO_STATUS_NOT_FOUND', async () => {
    const payout = unknownPayout()
    wire(payout, () => ({ data: NOT_FOUND }))
    await reconcileIncompletePayouts()
    expect(payout.status).to.equal('STATUS_UNKNOWN')
    expect(payout.providerTransactionRrn).to.equal('633413879250')
    expect(payout.attempts.at(-1).outcome).to.equal('AUTO_STATUS_NOT_FOUND')
  })

  it('HSBC "S": the automatic check marks the payout SUCCESS', async () => {
    const payout = unknownPayout()
    wire(payout, () => ({ data: PAID }))
    await reconcileIncompletePayouts()
    expect(payout.status).to.equal('SUCCESS')
  })
})
