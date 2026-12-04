// Store Payments screen filters: status, company, store, region, payment
// mode, request date and paid-on date, plus the dropdown lists. Database
// calls are in-memory fakes; no MongoDB traffic.
import { expect } from 'chai'
import mongoose from 'mongoose'
import devicesLot from '../models/devicesLotModel.js'
import UsersModel from '../models/UsersModel.js'
import storeModel from '../models/storeModel.js'
import companyModel from '../models/companyModel.js'
import { listStorePayments, StorePaymentError } from '../services/storePaymentService.js'

const oid = () => new mongoose.Types.ObjectId()
const id = () => String(oid())

const chain = (value) => {
  const query = {
    select: () => query,
    populate: () => query,
    lean: () => query,
    sort: () => query,
    skip: () => query,
    limit: () => query,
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
const superAdmin = () => ({ _id: oid(), role: 'Super Admin' })
const accounts = (extra = {}) => ({ _id: oid(), role: 'Accounts User', companyId, ...extra })
const companyAdmin = () => ({ _id: oid(), role: 'Company Admin', companyId })
const manager = (storeId) => ({ _id: oid(), role: 'Manager', companyId, storeId, assignedStores: [] })

const run = async (actor, query, data = {}) => {
  const seen = { distinct: [] }
  fake(UsersModel, 'findById', () => chain({ status: true, ...actor }))
  fake(devicesLot, 'find', (f) => {
    seen.filter = f
    return chain([])
  })
  fake(devicesLot, 'countDocuments', async () => 0)
  fake(devicesLot, 'distinct', async (field, scope) => {
    seen.distinct.push({ field, scope })
    return field === 'companyId' ? data.lotCompanies || [] : data.lotStores || []
  })
  fake(storeModel, 'find', (q) => {
    if (q.region) {
      seen.regionQuery = q
      return chain(data.regionStores || [])
    }
    if (q.storeName) {
      return chain([])
    }
    return chain(data.stores || [])
  })
  // Company tab label lookup (focus company by code).
  fake(companyModel, 'findOne', () => chain(null))
  fake(companyModel, 'find', (q) => {
    seen.companyQuery = q
    return chain(data.companies || [])
  })
  const result = await listStorePayments({ actorId: String(actor._id), query })
  return { ...seen, result }
}

const expectRefused = async (promise, pattern) => {
  try {
    await promise
  } catch (error) {
    expect(error).to.be.instanceOf(StorePaymentError)
    expect(error.statusCode).to.equal(400)
    expect(error.message).to.match(pattern)
    return
  }
  throw new Error('expected a 400 error')
}

const india = (text) => new Date(text).toISOString()

describe('Store Payments filters', () => {
  afterEach(restoreAll)

  // ---------------- Positive ----------------
  describe('positive', () => {
    it('no filters: only the role scope, as before', async () => {
      const { filter } = await run(companyAdmin(), {})
      expect(filter).to.deep.equal({ source: { $ne: 'PAYOUT' }, companyId })
    })

    it('status filter for every status', async () => {
      for (const status of ['PAYMENT_REQUESTED', 'FLAGGED', 'PAYMENT_DONE', 'PROCESSING']) {
        const { filter } = await run(companyAdmin(), { status })
        expect(filter.paymentStatus, status).to.equal(status)
        restoreAll()
      }
    })

    it('payment mode filter for every mode', async () => {
      for (const mode of ['COMPANY_ACCOUNTS', 'MANAGER_FUNDS', 'PREPAID_DEFERRED']) {
        const { filter } = await run(companyAdmin(), { paymentMode: mode })
        expect(filter.paymentMode, mode).to.equal(mode)
        restoreAll()
      }
    })

    it('company filter for Super Admin and Accounts User', async () => {
      for (const actor of [superAdmin(), accounts()]) {
        const company = id()
        const { filter } = await run(actor, { companyId: company })
        expect(String(filter.companyId), actor.role).to.equal(company)
        restoreAll()
      }
    })

    it('store filter', async () => {
      const store = id()
      const { filter } = await run(companyAdmin(), { storeId: store })
      expect(String(filter.storeId)).to.equal(store)
    })

    it('region filter narrows to the region stores', async () => {
      const a = oid()
      const { filter } = await run(companyAdmin(), { region: 'North' }, { regionStores: [{ _id: a }] })
      expect(filter.storeId.$in.map(String)).to.deep.equal([String(a)])
    })

    it('request date range covers both whole days in India time', async () => {
      const { filter } = await run(companyAdmin(), { fromDate: '2026-12-01', toDate: '2026-12-03' })
      expect(filter.createdAt.$gte.toISOString()).to.equal(india('2026-12-01T00:00:00.000+05:30'))
      expect(filter.createdAt.$lte.toISOString()).to.equal(india('2026-12-03T23:59:59.999+05:30'))
    })

    it('paid-on date range uses paidAt', async () => {
      const { filter } = await run(companyAdmin(), { paidFrom: '2026-11-01', paidTo: '2026-11-30' })
      expect(filter.paidAt.$gte.toISOString()).to.equal(india('2026-11-01T00:00:00.000+05:30'))
      expect(filter.paidAt.$lte.toISOString()).to.equal(india('2026-11-30T23:59:59.999+05:30'))
      expect(filter).to.not.have.property('createdAt')
    })

    it('all filters together with search and paging', async () => {
      const store = oid()
      const company = id()
      const { filter, result } = await run(accounts(), {
        status: 'PAYMENT_DONE',
        paymentMode: 'MANAGER_FUNDS',
        companyId: company,
        storeId: String(store),
        region: 'North',
        fromDate: '2026-11-01',
        toDate: '2026-11-30',
        paidFrom: '2026-11-02',
        paidTo: '2026-12-01',
        search: 'LOT-1',
        page: '1',
        limit: '10',
      }, { regionStores: [{ _id: store }] })
      expect(filter.paymentStatus).to.equal('PAYMENT_DONE')
      expect(filter.paymentMode).to.equal('MANAGER_FUNDS')
      expect(String(filter.companyId)).to.equal(company)
      expect(filter.storeId.$in.map(String)).to.deep.equal([String(store)])
      expect(filter.createdAt).to.have.keys('$gte', '$lte')
      expect(filter.paidAt).to.have.keys('$gte', '$lte')
      expect(filter.$or.length).to.be.greaterThan(0)
      expect(result).to.include({ page: 1, limit: 10 })
    })
  })

  // ---------------- Negative ----------------
  describe('negative', () => {
    it('Company Admin picking another company sees nothing', async () => {
      const { filter } = await run(companyAdmin(), { companyId: id() })
      expect(filter.companyId).to.deep.equal({ $in: [] })
    })

    it('Company Admin picking own company keeps it', async () => {
      const { filter } = await run(companyAdmin(), { companyId: String(companyId) })
      expect(String(filter.companyId)).to.equal(String(companyId))
    })

    it('Manager picking a store that is not theirs is refused (as before)', async () => {
      try {
        await run(manager(oid()), { storeId: id() })
        throw new Error('expected 403')
      } catch (error) {
        expect(error.statusCode).to.equal(403)
      }
    })

    it('Manager region filter never widens beyond own stores', async () => {
      const own = oid()
      const { filter } = await run(manager(own), { region: 'North' }, { regionStores: [{ _id: own }, { _id: oid() }] })
      expect(filter.storeId.$in.map(String)).to.deep.equal([String(own)])
    })

    it('unknown status and mode values are ignored', async () => {
      const { filter } = await run(companyAdmin(), { status: 'PAID', paymentMode: 'CASH' })
      expect(filter).to.not.have.property('paymentStatus')
      expect(filter).to.not.have.property('paymentMode')
    })

    it('lower-case values are ignored', async () => {
      const { filter } = await run(companyAdmin(), { status: 'payment_done', paymentMode: 'manager_funds' })
      expect(filter).to.not.have.property('paymentStatus')
      expect(filter).to.not.have.property('paymentMode')
    })

    it('bad company ids are ignored', async () => {
      for (const bad of ['123', 'aaaaaaaaaaaa', 'zzzzzzzzzzzzzzzzzzzzzzzz', `${id()}x`]) {
        const { filter } = await run(superAdmin(), { companyId: bad })
        expect(filter, bad).to.not.have.property('companyId')
        restoreAll()
      }
    })

    it('a bad store id is refused (as before)', async () => {
      try {
        await run(companyAdmin(), { storeId: 'abc' })
        throw new Error('expected 400')
      } catch (error) {
        expect(error.statusCode).to.equal(400)
      }
    })

    it('one-sided date ranges are refused with a clear message', async () => {
      await expectRefused(run(companyAdmin(), { fromDate: '2026-12-01' }), /Request date: choose both a valid from and to date/)
      restoreAll()
      await expectRefused(run(companyAdmin(), { paidTo: '2026-12-01' }), /Paid-on date: choose both a valid from and to date/)
    })

    it('reversed date ranges are refused', async () => {
      await expectRefused(run(companyAdmin(), { fromDate: '2026-12-05', toDate: '2026-12-01' }), /Request date: from date must be before to date/)
      restoreAll()
      await expectRefused(run(companyAdmin(), { paidFrom: '2026-12-05', paidTo: '2026-12-01' }), /Paid-on date: from date must be before to date/)
    })

    it('days that do not exist are refused', async () => {
      for (const bad of ['2026-02-30', '2026-13-01', '2026-04-31', '2025-02-29']) {
        await expectRefused(run(companyAdmin(), { fromDate: bad, toDate: '2026-12-31' }), /valid/)
        restoreAll()
      }
    })

    it('text that is not a date is refused', async () => {
      await expectRefused(run(companyAdmin(), { paidFrom: 'yesterday', paidTo: '2026-12-01' }), /valid/)
    })
  })

  // ---------------- Edge ----------------
  describe('edge', () => {
    it('same From and To day covers the whole day', async () => {
      const { filter } = await run(companyAdmin(), { paidFrom: '2026-12-03', paidTo: '2026-12-03' })
      expect(filter.paidAt.$lte - filter.paidAt.$gte).to.equal(24 * 60 * 60 * 1000 - 1)
    })

    it('a payment at 12:30 AM India time counts on its India day', async () => {
      const { filter } = await run(companyAdmin(), { fromDate: '2026-12-03', toDate: '2026-12-03' })
      const earlyMorning = new Date('2026-12-03T00:30:00+05:30')
      expect(earlyMorning >= filter.createdAt.$gte && earlyMorning <= filter.createdAt.$lte).to.equal(true)
      const prevNight = new Date('2026-12-02T23:30:00+05:30')
      expect(prevNight >= filter.createdAt.$gte).to.equal(false)
    })

    it('leap day is accepted in a leap year', async () => {
      const { filter } = await run(companyAdmin(), { fromDate: '2028-02-29', toDate: '2028-03-01' })
      expect(filter.createdAt.$gte.toISOString()).to.equal(india('2028-02-29T00:00:00.000+05:30'))
    })

    it('empty values mean "no filter"', async () => {
      const { filter } = await run(companyAdmin(), {
        status: '', paymentMode: '', companyId: '', storeId: '', region: '  ',
        fromDate: '', toDate: '', paidFrom: '', paidTo: '',
      })
      expect(filter).to.deep.equal({ source: { $ne: 'PAYOUT' }, companyId })
    })

    it('region with no stores shows nothing (no crash)', async () => {
      const { filter } = await run(companyAdmin(), { region: 'Nowhere' })
      expect(filter.storeId).to.deep.equal({ $in: [] })
    })

    it('region text is matched exactly and case-insensitively (special characters escaped)', async () => {
      const { regionQuery } = await run(companyAdmin(), { region: 'North (NCR).*' })
      expect(regionQuery.region.$regex).to.equal('^North \\(NCR\\)\\.\\*$')
      expect(regionQuery.region.$options).to.equal('i')
    })

    it('Accounts User with no company can filter by any company', async () => {
      const company = id()
      const { filter } = await run(accounts({ companyId: undefined }), { companyId: company })
      expect(String(filter.companyId)).to.equal(company)
    })

    it('Payout lots stay hidden whatever the filters', async () => {
      const { filter } = await run(superAdmin(), { paymentMode: 'COMPANY_ACCOUNTS', companyId: id() })
      expect(filter.source).to.deep.equal({ $ne: 'PAYOUT' })
    })
  })

  // ---------------- Rare / hostile ----------------
  describe('rare and hostile input', () => {
    it('query operators (status[$ne]=, paymentMode[$exists]=) are ignored', async () => {
      const { filter } = await run(companyAdmin(), {
        status: { $ne: 'PAYMENT_DONE' },
        paymentMode: { $exists: true },
        companyId: { $ne: null },
        region: { $ne: '' },
        search: { $gt: '' },
      })
      expect(filter).to.deep.equal({ source: { $ne: 'PAYOUT' }, companyId })
    })

    it('a date operator (fromDate[$gt]=) is refused', async () => {
      await expectRefused(run(companyAdmin(), { fromDate: { $gt: '' }, toDate: '2026-12-01' }), /valid/)
    })

    it('a date list (paidTo=a&paidTo=b) is refused', async () => {
      await expectRefused(run(companyAdmin(), { paidFrom: '2026-12-01', paidTo: ['2026-12-02', '2026-12-03'] }), /valid/)
    })

    it('a script-like date is refused', async () => {
      await expectRefused(run(companyAdmin(), { fromDate: '<script>', toDate: '2026-12-01' }), /valid/)
    })

    it('a refused filter never reaches the database', async () => {
      let queried = false
      fake(UsersModel, 'findById', () => chain({ status: true, ...companyAdmin() }))
      fake(devicesLot, 'find', () => {
        queried = true
        return chain([])
      })
      fake(devicesLot, 'countDocuments', async () => {
        queried = true
        return 0
      })
      try {
        await listStorePayments({ actorId: id(), query: { fromDate: 'bad', toDate: 'bad' } })
      } catch {
        // expected
      }
      expect(queried).to.equal(false)
    })

    it('older date formats still work as before (server clock)', async () => {
      const { filter } = await run(companyAdmin(), { fromDate: '2026-08-12T00:00:00', toDate: '2026-08-13T00:00:00' })
      expect(filter.createdAt.$gte.getHours()).to.equal(0)
      expect(filter.createdAt.$lte.getHours()).to.equal(23)
    })
  })
})

describe('Store Payments filter lists (withStores=true)', () => {
  afterEach(restoreAll)

  it('Super Admin / Accounts User get the company list and canFilterCompany', async () => {
    for (const actor of [superAdmin(), accounts()]) {
      const c = oid()
      const { result } = await run(actor, { withStores: 'true' }, {
        lotCompanies: [c],
        companies: [{ _id: c, name: 'Aditya Vision Limited' }],
      })
      expect(result.canFilterCompany, actor.role).to.equal(true)
      expect(result.companies).to.deep.equal([{ _id: c, name: 'Aditya Vision Limited' }])
      restoreAll()
    }
  })

  it('Company Admin gets no company list and cannot filter by company', async () => {
    const { result, companyQuery } = await run(companyAdmin(), { withStores: 'true' }, { lotCompanies: [oid()] })
    expect(result.canFilterCompany).to.equal(false)
    expect(result.companies).to.deep.equal([])
    expect(companyQuery).to.equal(undefined)
  })

  it('stores come with region and company, from lots the user may see', async () => {
    const s = oid()
    const { result, distinct } = await run(companyAdmin(), { withStores: 'true' }, {
      lotStores: [s],
      stores: [{ _id: s, storeName: 'Patna', region: 'East', companyId }],
    })
    expect(result.stores).to.deep.equal([{ _id: s, storeName: 'Patna', region: 'East', companyId }])
    const storeScope = distinct.find((d) => d.field === 'storeId').scope
    expect(String(storeScope.companyId)).to.equal(String(companyId))
    expect(storeScope.paymentMode).to.deep.equal({ $exists: true })
  })

  it('company list for Accounts User covers every company (no company limit)', async () => {
    const { distinct } = await run(accounts(), { withStores: 'true' })
    const companyScope = distinct.find((d) => d.field === 'companyId').scope
    expect(companyScope).to.not.have.property('companyId')
    expect(companyScope.source).to.deep.equal({ $ne: 'PAYOUT' })
  })

  it('no requests: empty lists, no crash, no company lookup', async () => {
    const { result, companyQuery } = await run(superAdmin(), { withStores: 'true' })
    expect(result.stores).to.deep.equal([])
    expect(result.companies).to.deep.equal([])
    expect(companyQuery).to.equal(undefined)
  })

  it('without withStores no lists are returned (normal page loads stay light)', async () => {
    const { result, distinct } = await run(superAdmin(), {})
    expect(result).to.not.have.property('stores')
    expect(result).to.not.have.property('companies')
    expect(distinct).to.have.length(0)
  })
})
