// Customer Payouts filters: status, company, store, approval, customer link,
// paid by, approved / rejected by, created date and paid-on date. Database
// calls are replaced with in-memory fakes; no MongoDB traffic.
import { expect } from 'chai'
import mongoose from 'mongoose'
import BuybackPayout, { PAYOUT_STATUS } from '../models/buybackPayoutModel.js'
import UsersModel from '../models/UsersModel.js'
import storeModel from '../models/storeModel.js'
import companyModel from '../models/companyModel.js'
import leads from '../models/leadsModel.js'
import {
  listPayoutsForUser,
  getPayoutFilterOptions,
  PayoutBusinessError,
} from '../services/buybackPayoutService.js'

const oid = () => new mongoose.Types.ObjectId()
const id = () => String(oid())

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
const user = (role, overrides = {}) => ({
  _id: oid(),
  role,
  companyId,
  storeId: undefined,
  assignedStores: [],
  ...overrides,
})

// Runs the list with fakes and returns the filter sent to MongoDB.
const filterFor = async (actor, query) => {
  let filter
  const rows = {
    populate: () => rows,
    sort: () => rows,
    skip: () => rows,
    limit: () => rows,
    lean: async () => [],
  }
  fake(UsersModel, 'findById', () => chain(actor))
  fake(UsersModel, 'find', () => chain([]))
  fake(leads, 'find', () => chain([]))
  fake(storeModel, 'find', () => chain([]))
  fake(BuybackPayout, 'find', (f) => {
    filter = f
    return rows
  })
  fake(BuybackPayout, 'countDocuments', async () => 0)
  await listPayoutsForUser({ actorId: String(actor._id), query })
  return filter
}

const expectBadRequest = async (actor, query, pattern) => {
  try {
    await filterFor(actor, query)
  } catch (error) {
    expect(error).to.be.instanceOf(PayoutBusinessError)
    expect(error.statusCode).to.equal(400)
    expect(error.message).to.match(pattern)
    return
  }
  throw new Error('expected a 400 error')
}

const ADMIN = () => user('Super Admin')
const IST = (text) => new Date(text).toISOString()

describe('Customer Payouts filters', () => {
  afterEach(restoreAll)

  // ---------------- Positive ----------------
  describe('positive', () => {
    it('no filters: only the role scope (nothing extra)', async () => {
      const filter = await filterFor(ADMIN(), {})
      expect(filter).to.deep.equal({})
    })

    it('status filter, for every payout status', async () => {
      for (const status of Object.values(PAYOUT_STATUS)) {
        const filter = await filterFor(ADMIN(), { status })
        expect(filter.status, status).to.equal(status)
        restoreAll()
      }
    })

    it('company filter for Super Admin and Accounts User', async () => {
      for (const role of ['Super Admin', 'Accounts User']) {
        const company = id()
        const filter = await filterFor(user(role), { companyId: company })
        expect(String(filter.companyId), role).to.equal(company)
        restoreAll()
      }
    })

    it('store filter for an admin', async () => {
      const store = id()
      const filter = await filterFor(user('Company Admin'), { storeId: store })
      expect(String(filter.storeId)).to.equal(store)
      expect(String(filter.companyId)).to.equal(String(companyId))
    })

    it('store filter for a Manager on an assigned store', async () => {
      const assigned = oid()
      const filter = await filterFor(user('Manager', { storeId, assignedStores: [assigned] }), {
        storeId: String(assigned),
      })
      expect(String(filter.storeId)).to.equal(String(assigned))
    })

    it('approval filter, for every approval value', async () => {
      for (const value of ['NOT_REQUIRED', 'PENDING', 'APPROVED', 'REJECTED']) {
        const filter = await filterFor(ADMIN(), { approvalStatus: value })
        expect(filter['approval.status'], value).to.equal(value)
        restoreAll()
      }
    })

    it('customer link filter, for every link value', async () => {
      for (const value of ['NOT_SENT', 'DELIVERED', 'FAILED']) {
        const filter = await filterFor(ADMIN(), { linkState: value })
        expect(filter.linkNotificationState, value).to.equal(value)
        restoreAll()
      }
    })

    it('paid by and approved / rejected by filters', async () => {
      const payer = id()
      const approver = id()
      const filter = await filterFor(ADMIN(), { paidBy: payer, decidedBy: approver })
      expect(filter.paymentClaimedBy).to.equal(payer)
      expect(filter['approval.decidedBy']).to.equal(approver)
    })

    it('created date range covers both whole days in India time', async () => {
      const filter = await filterFor(ADMIN(), { createdFrom: '2026-12-01', createdTo: '2026-12-03' })
      expect(filter.createdAt.$gte.toISOString()).to.equal(IST('2026-12-01T00:00:00.000+05:30'))
      expect(filter.createdAt.$lte.toISOString()).to.equal(IST('2026-12-03T23:59:59.999+05:30'))
    })

    it('paid-on date range uses paidAt', async () => {
      const filter = await filterFor(ADMIN(), { paidFrom: '2026-11-01', paidTo: '2026-11-30' })
      expect(filter.paidAt.$gte.toISOString()).to.equal(IST('2026-11-01T00:00:00.000+05:30'))
      expect(filter.paidAt.$lte.toISOString()).to.equal(IST('2026-11-30T23:59:59.999+05:30'))
      expect(filter).to.not.have.property('createdAt')
    })

    it('all filters together, with search and paging', async () => {
      const company = id()
      const store = id()
      const payer = id()
      const approver = id()
      const filter = await filterFor(ADMIN(), {
        status: 'SUCCESS',
        companyId: company,
        storeId: store,
        approvalStatus: 'APPROVED',
        linkState: 'DELIVERED',
        paidBy: payer,
        decidedBy: approver,
        createdFrom: '2026-11-01',
        createdTo: '2026-11-30',
        paidFrom: '2026-11-02',
        paidTo: '2026-12-01',
        search: 'GRUN',
        page: '2',
        limit: '10',
      })
      expect(filter).to.include({
        status: 'SUCCESS',
        companyId: company,
        storeId: store,
        'approval.status': 'APPROVED',
        linkNotificationState: 'DELIVERED',
        paymentClaimedBy: payer,
        'approval.decidedBy': approver,
      })
      expect(filter.createdAt).to.have.keys('$gte', '$lte')
      expect(filter.paidAt).to.have.keys('$gte', '$lte')
      expect(filter.$or.length).to.be.greaterThan(0)
    })
  })

  // ---------------- Negative ----------------
  describe('negative', () => {
    it('Company Admin picking another company sees nothing (never widens)', async () => {
      const filter = await filterFor(user('Company Admin'), { companyId: id() })
      expect(filter.companyId).to.deep.equal({ $in: [] })
    })

    it('Company Admin picking own company keeps the own company', async () => {
      const filter = await filterFor(user('Company Admin'), { companyId: String(companyId) })
      expect(String(filter.companyId)).to.equal(String(companyId))
    })

    it('Manager picking a store that is not assigned sees nothing', async () => {
      const filter = await filterFor(user('Manager', { storeId }), { storeId: id() })
      expect(filter.storeId).to.deep.equal({ $in: [] })
    })

    it('a sales user stays on own payouts whatever is filtered', async () => {
      const actor = user('Sales User')
      const filter = await filterFor(actor, { companyId: id(), storeId: id(), paidBy: id() })
      expect(String(filter.initiatedBy)).to.equal(String(actor._id))
      expect(filter.companyId).to.deep.equal({ $in: [] })
    })

    it('unknown status, approval and link values are ignored', async () => {
      const filter = await filterFor(ADMIN(), {
        status: 'PAID',
        approvalStatus: 'MAYBE',
        linkState: 'opened',
      })
      expect(filter).to.deep.equal({})
    })

    it('values are case sensitive (lower case is ignored)', async () => {
      const filter = await filterFor(ADMIN(), { status: 'success', approvalStatus: 'pending' })
      expect(filter).to.deep.equal({})
    })

    it('bad ids are ignored for company, store, paid by and approved by', async () => {
      for (const bad of ['123', 'not-an-id', 'aaaaaaaaaaaa', 'zzzzzzzzzzzzzzzzzzzzzzzz', `${id()}x`]) {
        const filter = await filterFor(ADMIN(), { companyId: bad, storeId: bad, paidBy: bad, decidedBy: bad })
        expect(filter, bad).to.deep.equal({})
        restoreAll()
      }
    })

    it('a From date after the To date is refused with a clear message', async () => {
      await expectBadRequest(ADMIN(), { createdFrom: '2026-12-05', createdTo: '2026-12-01' }, /Created date: the From date cannot be after the To date/)
      restoreAll()
      await expectBadRequest(ADMIN(), { paidFrom: '2026-12-05', paidTo: '2026-12-01' }, /Paid-on date: the From date cannot be after the To date/)
    })

    it('badly written dates are refused', async () => {
      for (const bad of ['01-12-2026', '2026/12/01', '2026-1-1', 'yesterday', '2026-12-01T10:00']) {
        await expectBadRequest(ADMIN(), { createdFrom: bad }, /Created date: the From date is not valid/)
        restoreAll()
      }
      await expectBadRequest(ADMIN(), { paidTo: 'abc' }, /Paid-on date: the To date is not valid/)
    })

    it('days that do not exist are refused', async () => {
      for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-04-31', '2025-02-29']) {
        await expectBadRequest(ADMIN(), { createdTo: bad }, /To date is not valid/)
        restoreAll()
      }
    })
  })

  // ---------------- Edge ----------------
  describe('edge', () => {
    it('same From and To day covers that whole day', async () => {
      const filter = await filterFor(ADMIN(), { createdFrom: '2026-12-03', createdTo: '2026-12-03' })
      const span = filter.createdAt.$lte - filter.createdAt.$gte
      expect(span).to.equal(24 * 60 * 60 * 1000 - 1)
    })

    it('only From: open-ended range up to now', async () => {
      const filter = await filterFor(ADMIN(), { createdFrom: '2026-12-01' })
      expect(filter.createdAt).to.have.keys('$gte')
    })

    it('only To: everything up to the end of that day', async () => {
      const filter = await filterFor(ADMIN(), { paidTo: '2026-12-01' })
      expect(filter.paidAt).to.have.keys('$lte')
    })

    it('an 11:30 PM India-time payout falls on its India day, not the UTC day', async () => {
      const filter = await filterFor(ADMIN(), { createdFrom: '2026-12-03', createdTo: '2026-12-03' })
      // 2026-12-03 23:30 IST is 2026-12-03 18:00 UTC: inside.
      const lateNight = new Date('2026-12-03T23:30:00+05:30')
      expect(lateNight >= filter.createdAt.$gte && lateNight <= filter.createdAt.$lte).to.equal(true)
      // 2026-12-04 00:30 IST is still 2026-12-03 in UTC: outside.
      const nextDay = new Date('2026-12-04T00:30:00+05:30')
      expect(nextDay <= filter.createdAt.$lte).to.equal(false)
    })

    it('leap day is accepted in a leap year', async () => {
      const filter = await filterFor(ADMIN(), { createdFrom: '2028-02-29' })
      expect(filter.createdAt.$gte.toISOString()).to.equal(IST('2028-02-29T00:00:00.000+05:30'))
    })

    it('empty strings and spaces mean "no filter"', async () => {
      const filter = await filterFor(ADMIN(), {
        status: '', companyId: '', storeId: '  ', approvalStatus: '', linkState: '',
        paidBy: '', decidedBy: '', createdFrom: '', createdTo: '  ', paidFrom: '', paidTo: '',
      })
      expect(filter).to.deep.equal({})
    })

    it('ids with spaces around them still work', async () => {
      const store = id()
      const filter = await filterFor(ADMIN(), { storeId: `  ${store} ` })
      expect(filter.storeId).to.equal(store)
    })

    it('upper-case hex ids are accepted', async () => {
      const company = id().toUpperCase()
      const filter = await filterFor(ADMIN(), { companyId: company })
      expect(filter.companyId).to.equal(company)
    })

    it('a store filter replaces the Manager store list, never adds to it', async () => {
      const filter = await filterFor(user('Manager', { storeId }), { storeId: String(storeId) })
      expect(String(filter.storeId)).to.equal(String(storeId))
    })

    it('a Manager with no stores and a store filter still sees nothing', async () => {
      const filter = await filterFor(user('Manager'), { storeId: id() })
      expect(filter.storeId).to.deep.equal({ $in: [] })
    })

    it('Accounts User without a company may still filter by any company', async () => {
      const company = id()
      const filter = await filterFor(user('Accounts User', { companyId: undefined }), { companyId: company })
      expect(filter.companyId).to.equal(company)
    })
  })

  // ---------------- Rare / attack ----------------
  describe('rare and hostile input', () => {
    it('query operators such as status[$ne]= are ignored, not passed to MongoDB', async () => {
      const filter = await filterFor(ADMIN(), {
        status: { $ne: 'SUCCESS' },
        companyId: { $ne: null },
        storeId: { $gt: '' },
        approvalStatus: { $exists: true },
        linkState: ['DELIVERED', 'FAILED'],
        paidBy: { $ne: null },
        decidedBy: [id()],
      })
      expect(filter).to.deep.equal({})
    })

    it('date operators such as createdFrom[$gt]= are refused', async () => {
      await expectBadRequest(ADMIN(), { createdFrom: { $gt: '' } }, /From date is not valid/)
    })

    it('a Company Admin cannot reach another company with a hostile company value', async () => {
      const filter = await filterFor(user('Company Admin'), { companyId: { $ne: null } })
      expect(String(filter.companyId)).to.equal(String(companyId))
    })

    it('a date list (createdTo=a&createdTo=b) is refused', async () => {
      await expectBadRequest(ADMIN(), { createdTo: ['2026-12-01', '2026-12-02'] }, /To date is not valid/)
    })

    it('a very long or script-like date is refused', async () => {
      await expectBadRequest(ADMIN(), { paidFrom: '<script>alert(1)</script>' }, /From date is not valid/)
      restoreAll()
      await expectBadRequest(ADMIN(), { paidFrom: '2026-12-01'.repeat(100) }, /From date is not valid/)
    })

    it('a refused date never reaches the database', async () => {
      let queried = false
      fake(UsersModel, 'findById', () => chain(ADMIN()))
      fake(BuybackPayout, 'find', () => {
        queried = true
        return chain([])
      })
      fake(BuybackPayout, 'countDocuments', async () => {
        queried = true
        return 0
      })
      try {
        await listPayoutsForUser({ actorId: id(), query: { createdFrom: 'bad' } })
      } catch {
        // expected
      }
      expect(queried).to.equal(false)
    })
  })
})

describe('Customer Payouts filter options (dropdown lists)', () => {
  afterEach(restoreAll)

  const optionsFor = async (actor, data = {}) => {
    const seen = { distinctScopes: [] }
    const values = {
      companyId: data.companyIds || [],
      storeId: data.storeIds || [],
      paymentClaimedBy: data.payerIds || [],
      'approval.decidedBy': data.approverIds || [],
    }
    fake(UsersModel, 'findById', () => chain(actor))
    fake(BuybackPayout, 'distinct', async (field, scope) => {
      seen.distinctScopes.push(scope)
      return values[field]
    })
    fake(companyModel, 'find', (f) => {
      seen.companyQuery = f
      return chain(data.companies || [])
    })
    fake(storeModel, 'find', (f) => {
      seen.storeQuery = f
      return chain(data.stores || [])
    })
    let userCall = 0
    fake(UsersModel, 'find', (f) => {
      userCall += 1
      seen[userCall === 1 ? 'payerQuery' : 'approverQuery'] = f
      return chain(userCall === 1 ? data.payers || [] : data.approvers || [])
    })
    const result = await getPayoutFilterOptions({ actorId: String(actor._id) })
    return { result, ...seen }
  }

  it('POSITIVE: returns sorted companies, stores (with company) and users', async () => {
    const c1 = oid()
    const c2 = oid()
    const s1 = oid()
    const u1 = oid()
    const u2 = oid()
    const { result } = await optionsFor(ADMIN(), {
      companyIds: [c1, c2],
      storeIds: [s1],
      payerIds: [u1, u2],
      approverIds: [u2],
      companies: [{ _id: c1, name: 'Zeta' }, { _id: c2, name: 'Alpha' }],
      stores: [{ _id: s1, storeName: 'Patna', companyId: c1 }],
      payers: [{ _id: u1, name: 'Ravi' }, { _id: u2, email: 'amit@x.com' }],
      approvers: [{ _id: u2, name: 'Amit' }],
    })
    expect(result.canFilterCompany).to.equal(true)
    expect(result.companies.map((c) => c.label)).to.deep.equal(['Alpha', 'Zeta'])
    expect(result.stores).to.deep.equal([{ value: String(s1), label: 'Patna', companyId: String(c1) }])
    expect(result.paidBy.map((u) => u.label)).to.deep.equal(['amit@x.com', 'Ravi'])
    expect(result.decidedBy).to.deep.equal([{ value: String(u2), label: 'Amit' }])
  })

  it('Accounts User may filter by company; Company Admin and Manager may not', async () => {
    expect((await optionsFor(user('Accounts User'))).result.canFilterCompany).to.equal(true)
    restoreAll()
    expect((await optionsFor(user('Company Admin'))).result.canFilterCompany).to.equal(false)
    restoreAll()
    expect((await optionsFor(user('Manager', { storeId }))).result.canFilterCompany).to.equal(false)
  })

  it('NEGATIVE: lists only values from payouts the user may see (Company Admin scope)', async () => {
    const { distinctScopes } = await optionsFor(user('Company Admin'))
    expect(distinctScopes).to.have.length(4)
    distinctScopes.forEach((scope) => expect(String(scope.companyId)).to.equal(String(companyId)))
  })

  it('NEGATIVE: a Manager only gets values from assigned stores', async () => {
    const { distinctScopes } = await optionsFor(user('Manager', { storeId }))
    distinctScopes.forEach((scope) => expect(scope.storeId.$in.map(String)).to.deep.equal([String(storeId)]))
  })

  it('NEGATIVE: a sales user only gets values from own payouts', async () => {
    const actor = user('Sales User')
    const { distinctScopes } = await optionsFor(actor)
    distinctScopes.forEach((scope) => expect(String(scope.initiatedBy)).to.equal(String(actor._id)))
  })

  it('EDGE: no payouts gives empty lists (no crash)', async () => {
    const { result } = await optionsFor(ADMIN())
    expect(result).to.deep.include({ companies: [], stores: [], paidBy: [], decidedBy: [] })
  })

  it('EDGE: empty (null) ids from payouts never paid or approved are skipped', async () => {
    const u1 = oid()
    const { payerQuery, approverQuery } = await optionsFor(ADMIN(), {
      payerIds: [null, u1],
      approverIds: [null],
    })
    expect(payerQuery._id.$in).to.deep.equal([u1])
    expect(approverQuery._id.$in).to.deep.equal([])
  })

  it('RARE: a deleted store, company or user without a name gets a safe label', async () => {
    const c1 = oid()
    const s1 = oid()
    const u1 = oid()
    const { result } = await optionsFor(ADMIN(), {
      companies: [{ _id: c1 }],
      stores: [{ _id: s1 }],
      payers: [{ _id: u1 }],
    })
    expect(result.companies[0].label).to.equal('Unnamed company')
    expect(result.stores[0]).to.deep.equal({ value: String(s1), label: 'Unnamed store', companyId: '' })
    expect(result.paidBy[0].label).to.equal('Unknown user')
  })

  it('NEGATIVE: unknown user gets 401', async () => {
    fake(UsersModel, 'findById', () => chain(null))
    try {
      await getPayoutFilterOptions({ actorId: id() })
      throw new Error('expected 401')
    } catch (error) {
      expect(error.statusCode).to.equal(401)
    }
  })
})
