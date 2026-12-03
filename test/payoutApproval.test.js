// Customer payout approval flow. Database calls are replaced with in-memory
// fakes; no MongoDB, HSBC or email traffic.
import { expect } from 'chai'
import mongoose from 'mongoose'
import BuybackPayout, { PAYOUT_STATUS } from '../models/buybackPayoutModel.js'
import leads from '../models/leadsModel.js'
import UsersModel from '../models/UsersModel.js'
import storeModel from '../models/storeModel.js'
import notificationModel from '../models/notificationModel.js'
import {
  approvePayout,
  makePayout,
  PayoutBusinessError,
} from '../services/buybackPayoutService.js'
import { requiresApproval } from '../services/buybackPayout/settings.js'

const oid = () => new mongoose.Types.ObjectId()

const chain = (value) => {
  const query = {
    select: () => query,
    populate: () => query,
    limit: () => query,
    lean: () => query,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  }
  return query
}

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

const companyId = oid()
const storeId = oid()

const pendingPayout = (overrides = {}) => ({
  _id: oid(),
  leadId: oid(),
  companyId,
  storeId,
  initiatedBy: oid(),
  amount: 2915,
  status: PAYOUT_STATUS.PENDING_APPROVAL,
  approval: { required: true, threshold: 0, status: 'PENDING' },
  ...overrides,
})

const user = (role, overrides = {}) => ({
  _id: oid(),
  role,
  companyId,
  storeId: undefined,
  assignedStores: [],
  ...overrides,
})

const setup = ({ payout = pendingPayout(), actor = user('Company Admin'), raceLost = false } = {}) => {
  const calls = { decided: [], leadUpdates: [], notifications: [] }
  fake(BuybackPayout, 'findById', () => chain(payout))
  fake(UsersModel, 'findById', () => chain(actor))
  fake(BuybackPayout, 'findOneAndUpdate', (filter, update) => {
    calls.decided.push({ filter, update })
    if (raceLost) {
      return chain(null)
    }
    return chain({ ...payout, ...flatten(update.$set) })
  })
  fake(leads, 'findByIdAndUpdate', async (id, update) => {
    calls.leadUpdates.push({ id, update })
    return {}
  })
  // Rejection emails look the lead up first; failing here keeps the test
  // offline (the service catches notification errors by design).
  fake(leads, 'findById', () => {
    throw new Error('offline test: no customer email')
  })
  fake(notificationModel, 'create', async (doc) => {
    calls.notifications.push(doc)
    return doc
  })
  return { payout, actor, calls }
}

// Turn {'approval.status': x, status: y} into a nested object.
const flatten = (set) => {
  const out = {}
  for (const [path, value] of Object.entries(set)) {
    const keys = path.split('.')
    let node = out
    keys.slice(0, -1).forEach((key) => {
      node[key] = node[key] || {}
      node = node[key]
    })
    node[keys.at(-1)] = value
  }
  return out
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
    return
  }
  throw new Error('Expected the request to be refused')
}

describe('Payout approval: when is approval required', () => {
  const settings = (approvalEnabled, approvalThreshold) => ({ approvalEnabled, approvalThreshold })

  it('approval off: never required', () => {
    expect(requiresApproval(settings(false, 0), 100000)).to.equal(false)
  })

  it('approval on, amount 0: every payout needs approval', () => {
    expect(requiresApproval(settings(true, 0), 1)).to.equal(true)
    expect(requiresApproval(settings(true, 0), 2915)).to.equal(true)
  })

  it('approval on, amount 2000: only payouts of 2000 or more', () => {
    expect(requiresApproval(settings(true, 2000), 1999.99)).to.equal(false)
    expect(requiresApproval(settings(true, 2000), 2000)).to.equal(true)
    expect(requiresApproval(settings(true, 2000), 2915)).to.equal(true)
  })

  it('approval on, amount 5000: a 2915 payout goes straight through', () => {
    expect(requiresApproval(settings(true, 5000), 2915)).to.equal(false)
  })
})

describe('Payout approval: approve', () => {
  afterEach(restoreAll)

  it('Company Admin approves: payout becomes Ready for payment', async () => {
    const { payout, actor, calls } = setup()
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true })

    expect(result.status).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
    expect(result.approval.status).to.equal('APPROVED')
    expect(String(result.approval.decidedBy)).to.equal(String(actor._id))
    expect(result.approval.decidedAt).to.be.instanceOf(Date)
    // Only a still-pending payout can be decided.
    expect(calls.decided[0].filter).to.deep.include({
      status: PAYOUT_STATUS.PENDING_APPROVAL,
      'approval.status': 'PENDING',
    })
    // Lead status sync + lead history.
    expect(calls.leadUpdates.some((u) => u.update.payoutStatus === PAYOUT_STATUS.READY_FOR_PAYMENT)).to.equal(true)
    expect(calls.leadUpdates.some((u) => u.update.$push?.history?.action === 'HSBC UPI payout approved')).to.equal(true)
    // Sales person is notified in-app.
    expect(calls.notifications).to.have.length(1)
    expect(String(calls.notifications[0].userId)).to.equal(String(payout.initiatedBy))
    expect(calls.notifications[0].title).to.equal('Customer payout approved')
  })

  it('Accounts User can approve any store of their company', async () => {
    const { payout, actor } = setup({ actor: user('Accounts User') })
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true })
    expect(result.status).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
  })

  it('Accounts User of another company CAN approve (access to all companies)', async () => {
    const { payout, actor } = setup({ actor: user('Accounts User', { companyId: oid() }) })
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true })
    expect(result.status).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
  })

  it('Company Admin of another company still cannot approve', async () => {
    const { payout, actor } = setup({ actor: user('Company Admin', { companyId: oid() }) })
    await expectRefused(
      approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }),
      403,
      /Access denied/,
    )
  })

  it('Accounts User passes the payer check for Make Payment', async () => {
    const ready = pendingPayout({ status: PAYOUT_STATUS.READY_FOR_PAYMENT })
    const accounts = user('Accounts User')
    setup({ payout: ready, actor: accounts })
    // The payer check passes; the next guard (no lock taken in the fake) is
    // what stops this offline test, proving the role is allowed to pay.
    fake(BuybackPayout, 'findOneAndUpdate', () => chain(null))
    await expectRefused(
      makePayout({ payoutId: String(ready._id), actorId: String(accounts._id) }),
      409,
      /already being processed/,
    )
  })

  it('Super Admin can approve', async () => {
    const { payout, actor } = setup({ actor: user('Super Admin', { companyId: oid() }) })
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true })
    expect(result.status).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
  })

  // Admin Managers approve only for their assigned stores (same rule as the
  // approval e-mail recipients in customer.js).
  it('an Admin Manager assigned to the store can approve', async () => {
    const { payout, actor } = setup({ actor: user('Admin Manager', { assignedStores: [storeId] }) })
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true })
    expect(result.status).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
  })

  it('the store Manager can approve', async () => {
    const { payout, actor } = setup({ actor: user('Manager', { storeId }) })
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true })
    expect(result.status).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
  })

  it('a Manager with the store in assignedStores can approve', async () => {
    const { payout, actor } = setup({ actor: user('Manager', { storeId: oid(), assignedStores: [storeId] }) })
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true })
    expect(result.status).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
  })

  it('an Admin Manager of another store of the same company is refused', async () => {
    const { payout, actor } = setup({ actor: user('Admin Manager', { storeId: oid() }) })
    await expectRefused(
      approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }),
      403,
      /assigned stores/,
    )
  })
})

describe('Payout approval: reject', () => {
  afterEach(restoreAll)

  it('rejecting needs a remark', async () => {
    const { payout, actor, calls } = setup()
    await expectRefused(
      approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: false, remarks: '   ' }),
      400,
      /remark is required/,
    )
    expect(calls.decided).to.have.length(0)
  })

  it('rejecting with a remark: payout becomes Rejected and the sales person is told why', async () => {
    const { payout, actor, calls } = setup()
    const result = await approvePayout({
      payoutId: String(payout._id),
      actorId: String(actor._id),
      approved: false,
      remarks: '  IMEI mismatch  ',
    })
    expect(result.status).to.equal(PAYOUT_STATUS.REJECTED)
    expect(result.approval.status).to.equal('REJECTED')
    expect(result.approval.remarks).to.equal('IMEI mismatch')
    expect(calls.notifications[0].title).to.equal('Customer payout rejected')
    expect(calls.notifications[0].body).to.match(/IMEI mismatch/)
  })
})

describe('Payout approval: refused cases', () => {
  afterEach(restoreAll)

  it('before the customer enters details (Awaiting details) it cannot be approved yet', async () => {
    const { payout, actor, calls } = setup({ payout: pendingPayout({ status: PAYOUT_STATUS.AWAITING_VPA }) })
    await expectRefused(
      approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }),
      400,
      /not awaiting approval/,
    )
    expect(calls.decided).to.have.length(0)
  })

  for (const status of [PAYOUT_STATUS.READY_FOR_PAYMENT, PAYOUT_STATUS.SUCCESS, PAYOUT_STATUS.REJECTED]) {
    it(`a payout already ${status} cannot be approved again`, async () => {
      const { payout, actor } = setup({ payout: pendingPayout({ status }) })
      await expectRefused(
        approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }),
        400,
      )
    })
  }

  for (const role of ['Sale User', 'Technician', 'Store Admin']) {
    it(`${role} cannot approve`, async () => {
      const { payout, actor, calls } = setup({ actor: user(role, { storeId }) })
      await expectRefused(
        approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }),
        403,
        /approval permission/,
      )
      expect(calls.decided).to.have.length(0)
    })
  }

  it('a Manager of a different store cannot approve', async () => {
    const { payout, actor } = setup({ actor: user('Manager', { storeId: oid() }) })
    await expectRefused(
      approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }),
      403,
      /assigned stores/,
    )
  })

  it('an admin of another company cannot approve', async () => {
    const { payout, actor } = setup({ actor: user('Company Admin', { companyId: oid() }) })
    await expectRefused(
      approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }),
      403,
      /Access denied/,
    )
  })

  it('two approvers at once: the second gets "already decided"', async () => {
    const { payout, actor } = setup({ raceLost: true })
    await expectRefused(
      approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }),
      409,
      /already been decided/,
    )
  })

  it('Make Payment is blocked while the payout waits for approval', async () => {
    const payout = pendingPayout()
    const sales = user('Sale User', { _id: payout.initiatedBy })
    setup({ payout, actor: sales })
    await expectRefused(
      makePayout({ payoutId: String(payout._id), actorId: String(sales._id) }),
      409,
      /not ready for payment/,
    )
  })
})

describe('Lead status after a customer payout', () => {
  afterEach(restoreAll)

  it('a successful HSBC payout marks the lead Completed', async () => {
    const { syncLeadStatus } = await import('../services/buybackPayout/processing.js')
    let update
    fake(leads, 'findByIdAndUpdate', async (_id, body) => {
      update = body
      return {}
    })
    await syncLeadStatus({ _id: oid(), leadId: oid(), status: PAYOUT_STATUS.SUCCESS, amount: 2915 })
    expect(update.status).to.equal('Completed')
    expect(update.payoutStatus).to.equal(PAYOUT_STATUS.SUCCESS)
  })

  it('an unfinished payout leaves the lead status alone', async () => {
    const { syncLeadStatus } = await import('../services/buybackPayout/processing.js')
    for (const status of [PAYOUT_STATUS.PROCESSING, PAYOUT_STATUS.FAILED, PAYOUT_STATUS.READY_FOR_PAYMENT]) {
      let update
      fake(leads, 'findByIdAndUpdate', async (_id, body) => {
        update = body
        return {}
      })
      await syncLeadStatus({ _id: oid(), leadId: oid(), status })
      expect(update, status).to.not.have.property('status')
      restoreAll()
    }
  })
})

describe('Accounts User: every company and every store (Customer Payouts)', () => {
  afterEach(restoreAll)

  const listFilterFor = async (actor) => {
    const { listPayoutsForUser } = await import('../services/buybackPayoutService.js')
    let filter
    const query = {
      populate: () => query,
      sort: () => query,
      skip: () => query,
      limit: () => query,
      lean: async () => [],
    }
    fake(UsersModel, 'findById', () => chain(actor))
    fake(BuybackPayout, 'find', (f) => {
      filter = f
      return query
    })
    fake(BuybackPayout, 'countDocuments', async () => 0)
    await listPayoutsForUser({ actorId: String(actor._id), query: {} })
    return filter
  }

  it('lists payouts of ALL companies and stores, like Super Admin', async () => {
    const filter = await listFilterFor(user('Accounts User'))
    expect(filter).to.not.have.property('companyId')
    expect(filter).to.not.have.property('storeId')
    expect(filter).to.not.have.property('initiatedBy')
  })

  it('same list scope as Super Admin', async () => {
    const accounts = await listFilterFor(user('Accounts User'))
    restoreAll()
    const superAdmin = await listFilterFor(user('Super Admin'))
    expect(accounts).to.deep.equal(superAdmin)
  })

  it('an Accounts User without a company also sees all payouts', async () => {
    const filter = await listFilterFor(user('Accounts User', { companyId: undefined }))
    expect(filter).to.not.have.property('companyId')
  })

  it('other roles stay limited to their own company', async () => {
    for (const role of ['Company Admin', 'Admin Manager']) {
      const filter = await listFilterFor(user(role))
      expect(String(filter.companyId), role).to.equal(String(companyId))
      restoreAll()
    }
  })

  it('a store on the Accounts User profile does not narrow the list', async () => {
    const filter = await listFilterFor(user('Accounts User', { storeId: oid(), assignedStores: [oid()] }))
    expect(filter).to.not.have.property('storeId')
  })

  it('compared with a Manager, who is limited to assigned stores', async () => {
    const filter = await listFilterFor(user('Manager', { storeId }))
    expect(filter.storeId.$in.map(String)).to.deep.equal([String(storeId)])
  })

  it('can approve payouts from two different stores of the company', async () => {
    for (const payoutStore of [oid(), oid()]) {
      const { payout, actor } = setup({ payout: pendingPayout({ storeId: payoutStore }), actor: user('Accounts User') })
      const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true })
      expect(result.status, String(payoutStore)).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
      restoreAll()
    }
  })

  it('an Accounts User of another company sees and approves payouts of this company', async () => {
    const other = user('Accounts User', { companyId: oid() })
    const filter = await listFilterFor(other)
    expect(filter).to.not.have.property('companyId')
    restoreAll()
    const { payout } = setup({ actor: other })
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(other._id), approved: true })
    expect(result.status).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
  })
})

describe('Customer Payouts list: paging and search over all records', () => {
  afterEach(restoreAll)

  // Runs the list with fakes; returns the payout filter, skip/limit and result.
  const runList = async (actor, query, { leadRows = [], storeRows = [], userRows = [], total = 0 } = {}) => {
    const { listPayoutsForUser } = await import('../services/buybackPayoutService.js')
    const seen = {}
    const payoutQuery = {
      populate: () => payoutQuery,
      sort: () => payoutQuery,
      skip: (n) => {
        seen.skip = n
        return payoutQuery
      },
      limit: (n) => {
        seen.limit = n
        return payoutQuery
      },
      lean: async () => [],
    }
    fake(UsersModel, 'findById', () => chain(actor))
    fake(UsersModel, 'find', (f) => {
      seen.userQuery = f
      return chain(userRows)
    })
    fake(leads, 'find', (f) => {
      seen.leadQuery = f
      return chain(leadRows)
    })
    fake(storeModel, 'find', () => chain(storeRows))
    fake(BuybackPayout, 'find', (f) => {
      seen.filter = f
      return payoutQuery
    })
    fake(BuybackPayout, 'countDocuments', async () => total)
    const result = await listPayoutsForUser({ actorId: String(actor._id), query })
    return { ...seen, result }
  }

  it('no search: no $or and no extra lookups', async () => {
    const { filter, leadQuery } = await runList(user('Company Admin'), {})
    expect(filter).to.not.have.property('$or')
    expect(leadQuery).to.equal(undefined)
  })

  it('page 3 of 20 skips 40 rows and returns the total for the pager', async () => {
    const { skip, limit, result } = await runList(user('Company Admin'), { page: '3', limit: '20' }, { total: 86 })
    expect(skip).to.equal(40)
    expect(limit).to.equal(20)
    expect(result).to.include({ total: 86, page: 3, limit: 20 })
  })

  it('caps the page size at 100 and treats a bad page as page 1', async () => {
    const { skip, limit } = await runList(user('Company Admin'), { page: '-4', limit: '5000' })
    expect(limit).to.equal(100)
    expect(skip).to.equal(0)
  })

  it('search matches lead code, store, initiator and payout fields', async () => {
    const leadId = oid()
    const matchedStore = oid()
    const initiator = oid()
    const { filter } = await runList(user('Company Admin'), { search: 'grunipas' }, {
      leadRows: [{ _id: leadId }],
      storeRows: [{ _id: matchedStore }],
      userRows: [{ _id: initiator }],
    })
    const fields = filter.$or.map((clause) => Object.keys(clause)[0])
    expect(fields).to.include.members([
      'merchantOrderNo', 'providerTransactionRrn', 'providerResponseCode', 'status',
      'provider', 'beneficiaryAccountMasked', 'beneficiaryVpaMasked', 'leadId', 'storeId', 'initiatedBy',
    ])
    expect(filter.$or.find((c) => c.leadId).leadId.$in).to.deep.equal([leadId])
  })

  it('search text is escaped, trimmed and capped at 50 characters', async () => {
    const { leadQuery } = await runList(user('Company Admin'), { search: `  a.*(b${'x'.repeat(80)}  ` })
    const pattern = leadQuery.uniqueCode.$regex
    // Special characters are escaped, so they match literally.
    expect(pattern.startsWith(String.raw`a\.\*\(b`)).to.equal(true)
    expect(new RegExp(pattern).test(`a.*(b${'x'.repeat(45)}`)).to.equal(true)
    expect(new RegExp(pattern).test(`aZZZb${'x'.repeat(45)}`)).to.equal(false)
    // 50 typed characters (the escape backslashes are not counted).
    expect(pattern.split('\\').join('')).to.have.length(50)
    expect(leadQuery.uniqueCode.$options).to.equal('i')
  })

  it('search keeps a company-limited role in its company (never shows another company)', async () => {
    const { filter } = await runList(user('Company Admin'), { search: 'store' }, { storeRows: [{ _id: oid() }] })
    expect(String(filter.companyId)).to.equal(String(companyId))
  })

  it('search for an Accounts User covers every company', async () => {
    const { filter } = await runList(user('Accounts User'), { search: 'store' }, { storeRows: [{ _id: oid() }] })
    expect(filter).to.not.have.property('companyId')
    expect(filter.$or.length).to.be.greaterThan(0)
  })

  it('search keeps a Manager limited to assigned stores', async () => {
    const { filter } = await runList(user('Manager', { storeId }), { search: 'store' }, { storeRows: [{ _id: oid() }] })
    expect(filter.storeId.$in.map(String)).to.deep.equal([String(storeId)])
    expect(filter.$or.length).to.be.greaterThan(0)
  })
})

describe('Accounts User all-company access: Customer Payouts scenarios', () => {
  afterEach(restoreAll)

  const otherCompany = () => oid()
  const svc = () => import('../services/buybackPayoutService.js')
  const listFilterFor = async (actor, query = {}) => {
    const { listPayoutsForUser } = await svc()
    let filter
    const q = { populate: () => q, sort: () => q, skip: () => q, limit: () => q, lean: async () => [] }
    fake(UsersModel, 'findById', () => chain(actor))
    fake(BuybackPayout, 'find', (f) => {
      filter = f
      return q
    })
    fake(BuybackPayout, 'countDocuments', async () => 0)
    await listPayoutsForUser({ actorId: String(actor._id), query })
    return filter
  }

  // ---------- Positive ----------
  it('POSITIVE: views a payout of another company', async () => {
    const { getPayoutForUser } = await svc()
    const { payout, actor } = setup({ payout: pendingPayout({ status: PAYOUT_STATUS.READY_FOR_PAYMENT }), actor: user('Accounts User', { companyId: otherCompany() }) })
    const result = await getPayoutForUser({ payoutId: String(payout._id), actorId: String(actor._id) })
    expect(String(result._id)).to.equal(String(payout._id))
  })

  it('POSITIVE: rejects a payout of another company (with remarks); the seller is notified', async () => {
    const { payout, actor, calls } = setup({ actor: user('Accounts User', { companyId: otherCompany() }) })
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: false, remarks: 'Wrong amount' })
    expect(result.status).to.equal(PAYOUT_STATUS.REJECTED)
    expect(calls.notifications).to.have.length(1)
  })

  it('POSITIVE: passes the access and payer checks for Make Payment on another company (stops only at status)', async () => {
    const { payout, actor } = setup({ actor: user('Accounts User', { companyId: otherCompany() }) })
    await expectRefused(makePayout({ payoutId: String(payout._id), actorId: String(actor._id) }), 409, /not ready for payment/)
  })

  it('POSITIVE: passes access for Send Link and Check Status on another company (stops only at the business rule)', async () => {
    const { resendPayoutLink, refreshPayoutStatus } = await svc()
    const { payout, actor } = setup({ payout: pendingPayout({ status: PAYOUT_STATUS.READY_FOR_PAYMENT }), actor: user('Accounts User', { companyId: otherCompany() }) })
    await expectRefused(resendPayoutLink({ payoutId: String(payout._id), actorId: String(actor._id) }), 409, /new link can only be sent/)
    await expectRefused(refreshPayoutStatus({ payoutId: String(payout._id), actorId: String(actor._id) }), 400, /not been initiated/)
  })

  // ---------- Negative: other roles keep their limits ----------
  for (const role of ['Company Admin', 'Admin Manager', 'Manager', 'Sale User', 'Store Admin']) {
    it(`NEGATIVE: ${role} of another company is refused (view, approve, pay)`, async () => {
      const { getPayoutForUser } = await svc()
      const { payout, actor } = setup({ actor: user(role, { companyId: otherCompany(), storeId }) })
      const ids = { payoutId: String(payout._id), actorId: String(actor._id) }
      await expectRefused(getPayoutForUser(ids), 403, /Access denied/)
      await expectRefused(approvePayout({ ...ids, approved: true }), 403, /Access denied/)
      await expectRefused(makePayout(ids), 403, /Access denied/)
    })
  }

  it('NEGATIVE: a Sale User of the SAME company who did not make the sale still cannot pay', async () => {
    const { payout, actor } = setup({ payout: pendingPayout({ status: PAYOUT_STATUS.READY_FOR_PAYMENT }), actor: user('Sale User') })
    await expectRefused(makePayout({ payoutId: String(payout._id), actorId: String(actor._id) }), 403, /lead generator or an administrator/)
  })

  it('NEGATIVE: Store Admin and Technician still cannot approve, even in their own company', async () => {
    for (const role of ['Store Admin', 'Technician']) {
      const { payout, actor } = setup({ actor: user(role) })
      await expectRefused(approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }), 403, /approval permission required/)
      restoreAll()
    }
  })

  it('NEGATIVE: a Manager of the same company still cannot approve another store', async () => {
    const { payout, actor } = setup({ actor: user('Manager', { storeId: oid() }) })
    await expectRefused(approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }), 403, /only for their assigned stores/)
  })

  // ---------- Edge cases ----------
  it('EDGE: Accounts User with NO company can act on any payout', async () => {
    const { payout, actor } = setup({ actor: user('Accounts User', { companyId: undefined }) })
    const result = await approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true })
    expect(result.status).to.equal(PAYOUT_STATUS.READY_FOR_PAYMENT)
  })

  it('EDGE: a payout with no company is open to Accounts User but refused for a Company Admin', async () => {
    const { getPayoutForUser } = await svc()
    const noCompanyPayout = pendingPayout({ companyId: undefined, status: PAYOUT_STATUS.READY_FOR_PAYMENT })
    let ctx = setup({ payout: noCompanyPayout, actor: user('Accounts User') })
    const seen = await getPayoutForUser({ payoutId: String(ctx.payout._id), actorId: String(ctx.actor._id) })
    expect(String(seen._id)).to.equal(String(noCompanyPayout._id))
    restoreAll()
    ctx = setup({ payout: noCompanyPayout, actor: user('Company Admin') })
    await expectRefused(getPayoutForUser({ payoutId: String(ctx.payout._id), actorId: String(ctx.actor._id) }), 403, /Access denied/)
  })

  it('EDGE: the role name must match exactly ("accounts user" in lower case gets NO extra access)', async () => {
    const filter = await listFilterFor(user('accounts user'))
    expect(String(filter.companyId)).to.equal(String(companyId))
    expect(String(filter.initiatedBy)).to.be.a('string')
  })

  it('EDGE: unknown user is refused (401) before any payout is read', async () => {
    const { getPayoutForUser } = await svc()
    fake(BuybackPayout, 'findById', () => chain(pendingPayout()))
    fake(UsersModel, 'findById', () => chain(null))
    await expectRefused(getPayoutForUser({ payoutId: String(oid()), actorId: String(oid()) }), 401, /User not found/)
  })

  // ---------- Rare scenarios ----------
  it('RARE: Accounts User filters the list to a store of another company: only that store, no company limit', async () => {
    const anotherStore = oid()
    const filter = await listFilterFor(user('Accounts User'), { storeId: String(anotherStore) })
    expect(String(filter.storeId)).to.equal(String(anotherStore))
    expect(filter).to.not.have.property('companyId')
  })

  it('RARE: Accounts User status filter still works across all companies', async () => {
    const filter = await listFilterFor(user('Accounts User'), { status: 'PENDING_APPROVAL' })
    expect(filter.status).to.equal('PENDING_APPROVAL')
    expect(filter).to.not.have.property('companyId')
  })

  it('RARE: two Accounts Users of different companies approve the same payout at once: only one wins', async () => {
    const { payout, actor } = setup({ actor: user('Accounts User', { companyId: otherCompany() }), raceLost: true })
    await expectRefused(approvePayout({ payoutId: String(payout._id), actorId: String(actor._id), approved: true }), 409)
  })
})
