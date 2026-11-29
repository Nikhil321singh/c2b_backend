// Customer payment link: submitting bank details or a UPI ID. The approval
// email is turned off for now (it froze the Confirm button when mail is
// blocked), so the customer is answered straight away and no email is sent.
// Positive, negative and rare cases. Database, mail and HSBC are fakes.
import { expect } from 'chai'
import crypto from 'crypto'
import mongoose from 'mongoose'
import BuybackPayout, { PAYOUT_STATUS } from '../models/buybackPayoutModel.js'
import leads from '../models/leadsModel.js'
import transporter from '../utils/transporter.js'
import {
  submitCustomerBankDetails,
  submitCustomerVpa,
} from '../services/buybackPayout/customer.js'
import { PayoutBusinessError } from '../services/buybackPayout/validation.js'

const oid = () => new mongoose.Types.ObjectId()
const newToken = () => crypto.randomBytes(32).toString('base64url')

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

const GOOD_BANK = { accountNumber: '765432123456789', ifsc: 'HDFC0000053', accountName: 'Gaurav kumar' }

// A payout waiting for the customer, as the link would find it.
const waitingPayout = ({ provider = 'HSBC_IMPS', approval = true, expiresInMin = 30, status = PAYOUT_STATUS.AWAITING_VPA } = {}) => ({
  _id: oid(),
  leadId: oid(),
  companyId: oid(),
  storeId: oid(),
  amount: 32840,
  currency: 'INR',
  provider,
  status,
  statusMessage: 'Waiting for the customer to provide bank account details.',
  customerLinkExpiresAt: new Date(Date.now() + expiresInMin * 60000),
  approval: approval
    ? { required: true, threshold: 0, status: 'PENDING' }
    : { required: false, threshold: 0, status: 'NOT_REQUIRED' },
  saves: 0,
  async save() {
    this.saves += 1
    return this
  },
})

// Wires the fakes; returns what happened (lead updates, mails, lookups).
const setup = (payout) => {
  const seen = { leadUpdates: [], soldMarks: [], mails: 0, lookups: 0 }
  fake(BuybackPayout, 'findOne', () => ({
    select: async () => {
      seen.lookups += 1
      return payout
    },
  }))
  fake(leads, 'findByIdAndUpdate', async (id, update) => {
    seen.leadUpdates.push(update)
    return {}
  })
  // Marking the lead sold when the customer confirms.
  fake(leads, 'updateOne', async (filter, update) => {
    seen.soldMarks.push({ filter, update })
    return { modifiedCount: 1 }
  })
  // A blocked mail server: a send would never finish.
  fake(transporter, 'sendMail', () => {
    seen.mails += 1
    return new Promise(() => {})
  })
  return seen
}

const expectRefused = async (promise, statusCode, pattern) => {
  try {
    await promise
  } catch (error) {
    expect(error).to.be.instanceOf(PayoutBusinessError)
    expect(error.statusCode).to.equal(statusCode)
    if (pattern) {
      expect(error.message).to.match(pattern)
    }
    return error
  }
  throw new Error('Expected the submission to be refused')
}

const withUpiMock = () => {
  const saved = {
    mock: process.env.HSBC_UPI_MOCK_MODE,
    merchant: process.env.HSBC_UPI_MERCHANT_ID,
  }
  process.env.HSBC_UPI_MOCK_MODE = 'true'
  process.env.HSBC_UPI_MERCHANT_ID = process.env.HSBC_UPI_MERCHANT_ID || 'TESTMERCHANT'
  return () => {
    process.env.HSBC_UPI_MOCK_MODE = saved.mock
    if (saved.merchant === undefined) {
      delete process.env.HSBC_UPI_MERCHANT_ID
    } else {
      process.env.HSBC_UPI_MERCHANT_ID = saved.merchant
    }
  }
}

describe('Customer link submit: positive cases (no freeze, no email)', () => {
  afterEach(restoreAll)

  it('bank details + approval needed: saved, Pending approval, answered at once, NO email', async () => {
    const payout = waitingPayout()
    const seen = setup(payout)
    const started = Date.now()
    const result = await submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK })
    expect(Date.now() - started).to.be.lessThan(2000)
    expect(result.status).to.equal('PENDING_APPROVAL')
    expect(result.statusMessage).to.equal('Bank details received. Waiting for payout approval.')
    expect(result.beneficiaryAccountMasked).to.match(/6789$/)
    expect(result.beneficiaryAccountMasked).to.not.include('765432123456789')
    expect(seen.mails).to.equal(0)
    expect(payout.saves).to.equal(1)
    expect(payout.beneficiaryAccountNumberEncrypted).to.be.a('string').and.not.include('765432123456789')
    expect(payout.customerLinkSubmittedAt).to.be.instanceOf(Date)
  })

  it('bank details, no approval needed: Ready for payment, NO email', async () => {
    const seen = setup(waitingPayout({ approval: false }))
    const result = await submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK })
    expect(result.status).to.equal('READY_FOR_PAYMENT')
    expect(result.statusMessage).to.equal('Bank details received. The store can now make the payment.')
    expect(seen.mails).to.equal(0)
  })

  it('NEFT payout also accepts bank details', async () => {
    setup(waitingPayout({ provider: 'HSBC_NEFT' }))
    const result = await submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK })
    expect(result.status).to.equal('PENDING_APPROVAL')
  })

  it('customer confirms: the lead is marked SOLD now (Payment Pending, sold time = now)', async () => {
    const payout = waitingPayout()
    const seen = setup(payout)
    const before = Date.now()
    await submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK })
    expect(seen.soldMarks).to.have.length(1)
    const { filter, update } = seen.soldMarks[0]
    expect(String(filter._id)).to.equal(String(payout.leadId))
    // Only a lead that is not sold yet: an old lead keeps its sold time.
    expect(filter.is_selled).to.deep.equal({ $ne: true })
    expect(update.$set).to.include({ is_selled: true, status: 'Payment Pending' })
    expect(update.$set.soldAt.getTime()).to.be.at.least(before)
  })

  it('UPI confirm also marks the lead sold', async () => {
    const restoreEnv = withUpiMock()
    try {
      const seen = setup(waitingPayout({ provider: 'HSBC_UPI', approval: false }))
      await submitCustomerVpa({ token: newToken(), vpa: 'name@bank' })
      expect(seen.soldMarks).to.have.length(1)
      expect(seen.soldMarks[0].update.$set.is_selled).to.equal(true)
    } finally {
      restoreEnv()
    }
  })

  it('lead gets the payout status and a history entry', async () => {
    const payout = waitingPayout()
    const seen = setup(payout)
    await submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK })
    expect(seen.leadUpdates.some((u) => u.payoutStatus === 'PENDING_APPROVAL')).to.equal(true)
    const history = seen.leadUpdates.find((u) => u.$push?.history)
    expect(history.$push.history.action).to.equal('Customer bank details received for IMPS payout')
    expect(history.$push.history.changes.approvalRequired).to.equal(true)
  })

  it('UPI ID verified (HSBC mock): Pending approval, masked UPI, NO email', async () => {
    const restoreEnv = withUpiMock()
    try {
      const seen = setup(waitingPayout({ provider: 'HSBC_UPI' }))
      const result = await submitCustomerVpa({ token: newToken(), vpa: '  Test.User@HSBC ' })
      expect(result.status).to.equal('PENDING_APPROVAL')
      expect(result.statusMessage).to.equal('UPI ID verified. Waiting for payout approval.')
      expect(result.beneficiaryVpaMasked).to.be.a('string').and.not.equal('test.user@hsbc')
      expect(seen.mails).to.equal(0)
    } finally {
      restoreEnv()
    }
  })

  it('UPI ID, no approval needed: Ready for payment', async () => {
    const restoreEnv = withUpiMock()
    try {
      setup(waitingPayout({ provider: 'HSBC_UPI', approval: false }))
      const result = await submitCustomerVpa({ token: newToken(), vpa: 'name@bank' })
      expect(result.status).to.equal('READY_FOR_PAYMENT')
    } finally {
      restoreEnv()
    }
  })
})

describe('Customer link submit: negative cases (clear message, nothing saved)', () => {
  afterEach(restoreAll)

  const badBank = [
    ['account too short', { ...GOOD_BANK, accountNumber: '12345' }],
    ['account with letters', { ...GOOD_BANK, accountNumber: '76543ABC23456' }],
    ['IFSC wrong format', { ...GOOD_BANK, ifsc: 'BAD0IFSC' }],
    ['IFSC 5th character not 0', { ...GOOD_BANK, ifsc: 'HDFC1000053' }],
    ['empty name', { ...GOOD_BANK, accountName: '' }],
    ['name with digits only', { ...GOOD_BANK, accountName: '12345' }],
  ]
  for (const [name, details] of badBank) {
    it(`bank details refused: ${name} (400), payout not saved`, async () => {
      const payout = waitingPayout()
      const seen = setup(payout)
      const error = await expectRefused(submitCustomerBankDetails({ token: newToken(), ...details }), 400)
      expect(error.message).to.be.a('string').and.not.equal('')
      expect(payout.saves).to.equal(0)
      expect(seen.mails).to.equal(0)
      expect(seen.soldMarks).to.have.length(0)
    })
  }

  it('expired link: "Payment link has expired" (410)', async () => {
    const seen = setup(waitingPayout({ status: PAYOUT_STATUS.EXPIRED }))
    await expectRefused(submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK }), 410, /expired/)
    expect(seen.soldMarks).to.have.length(0)
  })

  it('missing or short token: "Invalid payment link" (404)', async () => {
    setup(waitingPayout())
    await expectRefused(submitCustomerBankDetails({ token: 'abc', ...GOOD_BANK }), 404, /Invalid payment link/)
    await expectRefused(submitCustomerBankDetails({ token: '', ...GOOD_BANK }), 404, /Invalid payment link/)
  })

  it('unknown token: "Payment link not found" (404)', async () => {
    setup(null)
    await expectRefused(submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK }), 404, /not found/)
  })

  it('bank details sent to a UPI payout: refused (409)', async () => {
    setup(waitingPayout({ provider: 'HSBC_UPI' }))
    await expectRefused(submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK }), 409, /does not accept bank details/)
  })

  for (const vpa of ['', 'noatsign', '@bank', 'a@1bank', `${'x'.repeat(260)}@bank`]) {
    it(`UPI ID refused before calling HSBC: "${vpa.slice(0, 20)}"`, async () => {
      const payout = waitingPayout({ provider: 'HSBC_UPI' })
      const seen = setup(payout)
      await expectRefused(submitCustomerVpa({ token: newToken(), vpa }), 400, /valid UPI ID/)
      expect(seen.lookups).to.equal(0)
      expect(payout.saves).to.equal(0)
    })
  }
})

describe('Customer link submit: rare cases', () => {
  afterEach(restoreAll)

  it('submitted twice (double tap / refresh): second time shows status, details not overwritten', async () => {
    const payout = waitingPayout()
    const seen = setup(payout)
    await submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK })
    const firstEncrypted = payout.beneficiaryAccountNumberEncrypted
    const again = await submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK, accountNumber: '111122223333' })
    expect(again.status).to.equal('PENDING_APPROVAL')
    expect(payout.beneficiaryAccountNumberEncrypted).to.equal(firstEncrypted)
    expect(payout.saves).to.equal(1)
    // Marked sold once, not again on the second submit.
    expect(seen.soldMarks).to.have.length(1)
    expect(seen.mails).to.equal(0)
  })

  it('link time ran out while the page was open: expires on submit (410), not saved', async () => {
    const payout = waitingPayout({ expiresInMin: -1 })
    const seen = setup(payout)
    await expectRefused(submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK }), 410, /expired/)
    expect(seen.soldMarks).to.have.length(0)
    expect(payout.status).to.equal('EXPIRED')
    expect(payout.beneficiaryAccountNumberEncrypted).to.equal(undefined)
  })

  it('blocked mail server cannot hold the customer (mail never even started)', async () => {
    const seen = setup(waitingPayout())
    const result = await Promise.race([
      submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK }),
      new Promise((resolve) => setTimeout(() => resolve('TIMED OUT'), 3000)),
    ])
    expect(result).to.not.equal('TIMED OUT')
    expect(seen.mails).to.equal(0)
  })

  it('lowercase IFSC and spaces are accepted and stored cleanly', async () => {
    const payout = waitingPayout()
    setup(payout)
    const result = await submitCustomerBankDetails({ token: newToken(), accountNumber: '765432123456789', ifsc: 'hdfc0000053', accountName: '  Gaurav   kumar ' })
    expect(result.status).to.equal('PENDING_APPROVAL')
  })

  it('already paid payout: submit just shows Success, nothing changes', async () => {
    const payout = waitingPayout({ status: PAYOUT_STATUS.SUCCESS })
    payout.statusMessage = 'Payment completed successfully.'
    setup(payout)
    const result = await submitCustomerBankDetails({ token: newToken(), ...GOOD_BANK })
    expect(result.status).to.equal('SUCCESS')
    expect(payout.saves).to.equal(0)
  })
})
