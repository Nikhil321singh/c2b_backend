// Company tabs on Customer Payouts and Store Payments: "focus" shows only the
// focus company (found by code), "others" every other company. The tab only
// narrows what the user may already see. Database calls are faked.
import { expect } from 'chai'
import mongoose from 'mongoose'
import UsersModel from '../models/UsersModel.js'
import companyModel from '../models/companyModel.js'
import storeModel from '../models/storeModel.js'
import BuybackPayout from '../models/buybackPayoutModel.js'
import devicesLot from '../models/devicesLotModel.js'
import { applyCompanyTab, FOCUS_COMPANY_CODE, focusCompanyInfo } from '../utils/companyTab.js'
import { listPayoutsForUser, getPayoutFilterOptions } from '../services/buybackPayoutService.js'
import { listStorePayments } from '../services/storePaymentService.js'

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

const radicalId = oid()
const radical = { _id: radicalId, name: 'Radical Retail Pvt Ltd', companyCode: 'COMPRRPL5' }
const otherCompany = oid()

// findOne({ companyCode }) returns Radical only for its code.
const companies = (found = radical) => {
  fake(companyModel, 'findOne', (query) =>
    chain(found && query.companyCode === found.companyCode ? found : null))
}

describe('Company tabs: Radical Retail Pvt Ltd / Other Companies', () => {
  afterEach(restoreAll)

  describe('applyCompanyTab', () => {
    it('focus code defaults to Radical Retail (COMPRRPL5)', () => {
      expect(FOCUS_COMPANY_CODE).to.equal('COMPRRPL5')
    })

    it('POSITIVE: focus tab keeps only Radical Retail', async () => {
      companies()
      const filter = await applyCompanyTab({}, 'focus')
      expect(filter.$and).to.deep.equal([{ companyId: radicalId }])
    })

    it('POSITIVE: others tab leaves Radical Retail out', async () => {
      companies()
      const filter = await applyCompanyTab({}, 'others')
      expect(filter.$and).to.deep.equal([{ companyId: { $ne: radicalId } }])
    })

    it('no tab, or an unknown tab, changes nothing', async () => {
      companies()
      expect(await applyCompanyTab({ status: 'X' }, undefined)).to.deep.equal({ status: 'X' })
      expect(await applyCompanyTab({ status: 'X' }, 'everything')).to.deep.equal({ status: 'X' })
      expect(await applyCompanyTab({}, { $ne: 'focus' })).to.deep.equal({})
    })

    it('EDGE: the user limit and picked company are kept, the tab is added on top', async () => {
      companies()
      const filter = await applyCompanyTab(
        { companyId: { $in: [otherCompany] }, $and: [{ x: 1 }] },
        'focus',
      )
      expect(filter.companyId).to.deep.equal({ $in: [otherCompany] })
      expect(filter.$and).to.deep.equal([{ x: 1 }, { companyId: radicalId }])
    })

    it('RARE: company code not found -> focus tab empty, others tab shows all', async () => {
      companies(null)
      expect((await applyCompanyTab({}, 'focus')).$and).to.deep.equal([{ companyId: { $in: [] } }])
      expect(await applyCompanyTab({}, 'others')).to.deep.equal({})
    })

    it('RARE: a failing company lookup never widens the focus tab', async () => {
      fake(companyModel, 'findOne', () => chain(Promise.reject(new Error('db down'))))
      expect((await applyCompanyTab({}, 'focus')).$and).to.deep.equal([{ companyId: { $in: [] } }])
    })

    it('focusCompanyInfo gives the tab label', async () => {
      companies()
      expect(await focusCompanyInfo()).to.deep.equal({
        id: String(radicalId),
        name: 'Radical Retail Pvt Ltd',
        code: 'COMPRRPL5',
      })
    })
  })

  describe('Customer Payouts', () => {
    const superAdmin = { _id: oid(), role: 'Super Admin', companyId: otherCompany, status: true }
    const companyAdmin = { _id: oid(), role: 'Company Admin', companyId: otherCompany, status: true }

    const listFilter = async (actor, query) => {
      let filter
      companies()
      fake(UsersModel, 'findById', () => chain(actor))
      fake(BuybackPayout, 'find', (f) => {
        filter = f
        return chain([])
      })
      fake(BuybackPayout, 'countDocuments', async () => 0)
      await listPayoutsForUser({ actorId: String(actor._id), query })
      return filter
    }

    it('focus tab lists only Radical Retail payouts', async () => {
      const filter = await listFilter(superAdmin, { tab: 'focus' })
      expect(filter.$and).to.deep.equal([{ companyId: radicalId }])
    })

    it('others tab lists every other company', async () => {
      const filter = await listFilter(superAdmin, { tab: 'others' })
      expect(filter.$and).to.deep.equal([{ companyId: { $ne: radicalId } }])
    })

    it('NEGATIVE: the tab cannot widen a Company Admin to Radical Retail', async () => {
      const filter = await listFilter(companyAdmin, { tab: 'focus' })
      expect(String(filter.companyId)).to.equal(String(otherCompany))
      expect(filter.$and).to.deep.equal([{ companyId: radicalId }])
    })

    it('filter options carry the tab label for Super Admin only', async () => {
      companies()
      fake(BuybackPayout, 'distinct', async () => [])
      fake(companyModel, 'find', () => chain([]))
      fake(storeModel, 'find', () => chain([]))
      fake(UsersModel, 'find', () => chain([]))
      fake(UsersModel, 'findById', () => chain(superAdmin))
      const forSuper = await getPayoutFilterOptions({ actorId: String(superAdmin._id) })
      expect(forSuper.focusCompany.name).to.equal('Radical Retail Pvt Ltd')
      restoreAll()
      companies()
      fake(BuybackPayout, 'distinct', async () => [])
      fake(companyModel, 'find', () => chain([]))
      fake(storeModel, 'find', () => chain([]))
      fake(UsersModel, 'find', () => chain([]))
      fake(UsersModel, 'findById', () => chain(companyAdmin))
      const forAdmin = await getPayoutFilterOptions({ actorId: String(companyAdmin._id) })
      expect(forAdmin).to.not.have.property('focusCompany')
    })
  })

  describe('Store Payments', () => {
    const accounts = { _id: oid(), role: 'Accounts User', companyId: otherCompany, status: true }

    it('focus and others tabs narrow the list', async () => {
      let filter
      companies()
      fake(UsersModel, 'findById', () => chain(accounts))
      fake(devicesLot, 'find', (f) => {
        filter = f
        return chain([])
      })
      fake(devicesLot, 'countDocuments', async () => 0)
      await listStorePayments({ actorId: String(accounts._id), query: { tab: 'focus' } })
      expect(filter.$and).to.deep.equal([{ companyId: radicalId }])
      await listStorePayments({ actorId: String(accounts._id), query: { tab: 'others' } })
      expect(filter.$and).to.deep.equal([{ companyId: { $ne: radicalId } }])
    })

    it('the options call returns the tab label', async () => {
      companies()
      fake(UsersModel, 'findById', () => chain(accounts))
      fake(devicesLot, 'find', () => chain([]))
      fake(devicesLot, 'countDocuments', async () => 0)
      fake(devicesLot, 'distinct', async () => [])
      const result = await listStorePayments({
        actorId: String(accounts._id),
        query: { withStores: 'true' },
      })
      expect(result.focusCompany.code).to.equal('COMPRRPL5')
    })
  })
})
