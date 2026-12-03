// Customer Payouts filters through the real Express routes and login
// middleware. Database calls are replaced with in-memory fakes.
import { expect } from 'chai'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import BuybackPayout from '../models/buybackPayoutModel.js'
import UsersModel from '../models/UsersModel.js'
import storeModel from '../models/storeModel.js'
import companyModel from '../models/companyModel.js'
import leads from '../models/leadsModel.js'
import buybackPayoutRoute from '../routes/buybackPayoutRoute.js'

const oid = () => new mongoose.Types.ObjectId()

const chain = (value) => {
  const query = {
    select: () => query,
    populate: () => query,
    sort: () => query,
    skip: () => query,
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

describe('Customer Payouts filters over HTTP (real routes + login check)', () => {
  let server
  let base
  let savedSecret
  const companyId = oid()
  let actor
  let seen

  before(async () => {
    savedSecret = process.env.JWT_SECERET
    process.env.JWT_SECERET = 'test-secret-for-filters'
    const app = express()
    app.use('/api/buyback-payouts', buybackPayoutRoute)
    await new Promise((resolve) => {
      server = app.listen(0, resolve)
    })
    base = `http://127.0.0.1:${server.address().port}/api/buyback-payouts`
  })

  after(async () => {
    process.env.JWT_SECERET = savedSecret
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    actor = { _id: oid(), role: 'Company Admin', companyId, assignedStores: [] }
    seen = { listFilter: undefined, findById: [], distinct: 0 }
    fake(UsersModel, 'findById', (userId) => {
      seen.findById.push(String(userId))
      return chain(actor)
    })
    fake(UsersModel, 'find', () => chain([]))
    fake(leads, 'find', () => chain([]))
    fake(storeModel, 'find', () => chain([]))
    fake(companyModel, 'find', () => chain([]))
    fake(BuybackPayout, 'find', (filter) => {
      seen.listFilter = filter
      return chain([])
    })
    fake(BuybackPayout, 'countDocuments', async () => 0)
    fake(BuybackPayout, 'distinct', async () => {
      seen.distinct += 1
      return []
    })
    fake(BuybackPayout, 'findById', async () => null)
  })
  afterEach(restoreAll)

  const token = () => jwt.sign({ userId: String(actor._id) }, process.env.JWT_SECERET)
  const get = (path, auth = true) =>
    fetch(`${base}${path}`, { headers: auth ? { Authorization: token() } : {} })

  it('GET /filter-options reaches the filter options (not the "/:id" route)', async () => {
    const response = await get('/filter-options')
    const body = await response.json()
    expect(response.status).to.equal(200)
    expect(body.success).to.equal(true)
    expect(body.data).to.include.keys('canFilterCompany', 'companies', 'stores', 'paidBy', 'decidedBy')
    expect(seen.distinct).to.equal(4)
  })

  it('GET /filter-options is never cached by the browser', async () => {
    const response = await get('/filter-options')
    expect(response.headers.get('cache-control')).to.match(/no-store/)
  })

  it('GET /filter-options without a login is refused', async () => {
    const response = await get('/filter-options', false)
    expect(response.status).to.equal(403)
  })

  it('GET /:id (used by Product Sold) still opens one payout', async () => {
    const response = await get(`/${oid()}`)
    expect(response.status).to.equal(404)
    expect((await response.json()).message).to.equal('Payout not found')
  })

  it('GET / with filters builds the right filter', async () => {
    const storeId = String(oid())
    const response = await get(
      `/?status=SUCCESS&storeId=${storeId}&approvalStatus=APPROVED&linkState=DELIVERED&createdFrom=2026-12-01&createdTo=2026-12-03&page=1&limit=10`,
    )
    expect(response.status).to.equal(200)
    expect(seen.listFilter).to.include({
      status: 'SUCCESS',
      storeId,
      'approval.status': 'APPROVED',
      linkNotificationState: 'DELIVERED',
    })
    expect(String(seen.listFilter.companyId)).to.equal(String(companyId))
    expect(seen.listFilter.createdAt).to.have.keys('$gte', '$lte')
  })

  it('GET / with no filters behaves as before (role scope only)', async () => {
    const response = await get('/?page=1&limit=10')
    const body = await response.json()
    expect(response.status).to.equal(200)
    expect(body.data).to.deep.equal({ items: [], total: 0, page: 1, limit: 10 })
    expect(Object.keys(seen.listFilter)).to.deep.equal(['companyId'])
  })

  it('GET / with a reversed date range returns 400 and a clear message', async () => {
    const response = await get('/?createdFrom=2026-12-05&createdTo=2026-12-01')
    expect(response.status).to.equal(400)
    expect((await response.json()).message).to.equal(
      'Created date: the From date cannot be after the To date',
    )
    expect(seen.listFilter).to.equal(undefined)
  })

  it('GET / with a repeated date (createdTo=a&createdTo=b) returns 400', async () => {
    const response = await get('/?createdTo=2026-12-01&createdTo=2026-12-02')
    expect(response.status).to.equal(400)
  })

  it('GET / with query operators (status[$ne]=, companyId[$ne]=) ignores them', async () => {
    const response = await get('/?status[$ne]=SUCCESS&companyId[$ne]=x&paidBy[$gt]=')
    expect(response.status).to.equal(200)
    expect(seen.listFilter).to.not.have.property('status')
    expect(seen.listFilter).to.not.have.property('paymentClaimedBy')
    expect(String(seen.listFilter.companyId)).to.equal(String(companyId))
  })

  it('GET / as Company Admin asking for another company returns an empty list', async () => {
    const response = await get(`/?companyId=${oid()}`)
    expect(response.status).to.equal(200)
    expect(seen.listFilter.companyId).to.deep.equal({ $in: [] })
  })

  it('GET / as Accounts User filters by any company', async () => {
    actor = { ...actor, role: 'Accounts User' }
    const otherCompany = String(oid())
    const response = await get(`/?companyId=${otherCompany}`)
    expect(response.status).to.equal(200)
    expect(seen.listFilter.companyId).to.equal(otherCompany)
  })

  it('GET / with an expired / wrong login token is refused', async () => {
    const response = await fetch(`${base}/?status=SUCCESS`, {
      headers: { Authorization: jwt.sign({ userId: 'x' }, 'wrong-secret') },
    })
    expect(response.status).to.not.equal(200)
    expect(seen.listFilter).to.equal(undefined)
  })
})
