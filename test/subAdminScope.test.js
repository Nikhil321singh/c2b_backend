// Sub Admin: Super Admin's powers, but only for the companies Super Admin
// assigned (user.assignedCompanies). Only Super Admin creates, changes or
// removes a Sub Admin. Database calls are faked.
import { expect } from 'chai'
import mongoose from 'mongoose'
import bcrypt from 'bcryptjs'
import UsersModel from '../models/UsersModel.js'
import companyModel from '../models/companyModel.js'
import BonusSlabConfig from '../models/BonusSlabConfig.js'
import storeModel from '../models/storeModel.js'
import BuybackPayout from '../models/buybackPayoutModel.js'
import devicesLot from '../models/devicesLotModel.js'
import { BulkUserUploadLog } from '../models/BulkUploadModel.js'
import {
  actsAsSuperAdminFor,
  canAccessCompany,
  companyFilterValue,
  companyIdsOf,
  narrowCompany,
} from '../utils/companyAccess.js'
import { canManageSubAdmin, preventPrivilegeEscalation } from '../middlewares/rbac.js'
import companyScopingMiddleware from '../middlewares/companyScopingMiddleware.js'
import userRegistryController from '../controller/userRegistryController.js'
import usersController from '../controller/UsersController.js'
import companyController from '../controller/companyController.js'
import { processSingleRow } from '../controller/bulkUserUploadHelpers.js'
import { assertPayoutAccess } from '../services/buybackPayout/access.js'
import { listPayoutsForUser } from '../services/buybackPayoutService.js'
import { listStorePayments } from '../services/storePaymentService.js'
import { getCompanyPayoutConfig } from '../services/payoutConfigService.js'

const oid = () => new mongoose.Types.ObjectId()
const ONLY_SUPER = 'Only Super Admin can create, change or assign the Sub Admin role'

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

const response = () => {
  const res = { code: 200, body: undefined }
  res.status = (code) => {
    res.code = code
    return res
  }
  res.json = (body) => {
    res.body = body
    return res
  }
  res.send = res.json
  return res
}

// Companies A and B are assigned to the Sub Admin; C is not.
const companyA = oid()
const companyB = oid()
const companyC = oid()
const subAdmin = (extra = {}) => ({
  _id: oid(),
  role: 'Sub Admin',
  companyId: companyA,
  assignedCompanies: [companyA, companyB],
  status: true,
  ...extra,
})
const person = (role, extra = {}) => ({ _id: oid(), role, companyId: companyA, status: true, ...extra })

const usersById = (...people) => {
  const map = new Map(people.map((p) => [String(p._id), p]))
  fake(UsersModel, 'findById', (userId) => chain(map.get(String(userId)) || null))
}

describe('Sub Admin: Super Admin powers for the assigned companies only', () => {
  afterEach(restoreAll)

  describe('company access rules', () => {
    it('Sub Admin is limited to the assigned companies', () => {
      expect(companyIdsOf(subAdmin())).to.deep.equal([String(companyA), String(companyB)])
      expect(canAccessCompany(subAdmin(), companyA)).to.equal(true)
      expect(canAccessCompany(subAdmin(), String(companyB))).to.equal(true)
      expect(canAccessCompany(subAdmin(), companyC)).to.equal(false)
    })

    it('Super Admin and Accounts User see every company; others only their own', () => {
      expect(companyIdsOf(person('Super Admin'))).to.equal(null)
      expect(companyIdsOf(person('Accounts User'))).to.equal(null)
      expect(companyIdsOf(person('Company Admin'))).to.deep.equal([String(companyA)])
      expect(canAccessCompany(person('Company Admin'), companyB)).to.equal(false)
    })

    it('EDGE: duplicate and populated assigned companies are read once', () => {
      const user = subAdmin({ assignedCompanies: [companyA, { _id: companyA, name: 'A' }, companyB] })
      expect(companyIdsOf(user)).to.deep.equal([String(companyA), String(companyB)])
    })

    it('EDGE: a Sub Admin with no companies sees nothing (never everything)', () => {
      const user = subAdmin({ assignedCompanies: [] })
      expect(companyIdsOf(user)).to.deep.equal([])
      expect(canAccessCompany(user, companyA)).to.equal(false)
      expect(companyFilterValue(user)).to.deep.equal({ $in: [] })
    })

    it('filter value: $in of the assigned companies, even when only one', () => {
      const filter = companyFilterValue(subAdmin({ assignedCompanies: [companyB] }))
      expect(filter.$in.map(String)).to.deep.equal([String(companyB)])
      expect(companyFilterValue(person('Super Admin'))).to.equal(undefined)
    })

    it('narrowCompany: allowed pick kept, other / malformed pick matches nothing', () => {
      expect(String(narrowCompany(subAdmin(), String(companyB)))).to.equal(String(companyB))
      expect(narrowCompany(subAdmin(), String(companyC))).to.deep.equal({ $in: [] })
      expect(narrowCompany(subAdmin(), { $ne: null })).to.deep.equal({ $in: [] })
      expect(narrowCompany(subAdmin(), 'not-an-id')).to.deep.equal({ $in: [] })
    })

    it('actsAsSuperAdminFor: Sub Admin only inside assigned companies', () => {
      expect(actsAsSuperAdminFor(subAdmin(), companyA)).to.equal(true)
      expect(actsAsSuperAdminFor(subAdmin(), companyC)).to.equal(false)
      expect(actsAsSuperAdminFor(person('Super Admin'), companyC)).to.equal(true)
      expect(actsAsSuperAdminFor(person('Company Admin'), companyA)).to.equal(false)
    })
  })

  describe('company scoping middleware', () => {
    const run = async (user, query = {}, body = {}) => {
      usersById(user)
      fake(storeModel, 'find', (filter) => {
        run.storeFilter = filter
        return chain([{ _id: 'store-1' }])
      })
      const req = { userId: String(user._id), query, body }
      const res = response()
      let passed = false
      await companyScopingMiddleware(req, res, () => {
        passed = true
      })
      return { req, res, passed }
    }

    it('POSITIVE: no company picked -> every assigned company and its stores', async () => {
      const { req, passed } = await run(subAdmin())
      expect(passed).to.equal(true)
      expect(req.subAdminCompanyIds).to.deep.equal([String(companyA), String(companyB)])
      expect(req.companyStoreIds).to.deep.equal(['store-1'])
      expect(req.query).to.not.have.property('companyId')
    })

    it('POSITIVE: picking an assigned company narrows to it', async () => {
      const { req, passed } = await run(subAdmin(), { companyId: String(companyB) })
      expect(passed).to.equal(true)
      expect(req.subAdminCompanyIds).to.deep.equal([String(companyB)])
    })

    it('NEGATIVE: picking another company is refused', async () => {
      const { res, passed } = await run(subAdmin(), { companyId: String(companyC) })
      expect(passed).to.equal(false)
      expect(res.code).to.equal(403)
    })

    it('NEGATIVE: sending another company in the body is refused', async () => {
      const { res, passed } = await run(subAdmin(), {}, { companyId: String(companyC) })
      expect(passed).to.equal(false)
      expect(res.code).to.equal(403)
    })

    it('RARE: an array companyId in the query is refused', async () => {
      const { passed } = await run(subAdmin(), { companyId: [String(companyA), String(companyC)] })
      expect(passed).to.equal(false)
    })

    it('EDGE: a Sub Admin with no companies is refused', async () => {
      const { res, passed } = await run(subAdmin({ assignedCompanies: [] }))
      expect(passed).to.equal(false)
      expect(res.body.message).to.equal('No company is assigned to this Sub Admin')
    })
  })

  describe('who may create / change a Sub Admin', () => {
    it('rule: only Super Admin manages the Sub Admin role', () => {
      expect(canManageSubAdmin('Super Admin', 'Sub Admin')).to.equal(true)
      for (const role of ['Sub Admin', 'Company Admin', 'Admin Manager', 'Accounts User']) {
        expect(canManageSubAdmin(role, 'Sub Admin'), role).to.equal(false)
      }
      expect(canManageSubAdmin('Company Admin', 'Manager')).to.equal(true)
    })

    const escalate = async (body, actor, target) => {
      usersById(actor, ...(target ? [target] : []))
      const res = response()
      let passed = false
      await preventPrivilegeEscalation({ userId: String(actor._id), body }, res, () => {
        passed = true
      })
      return { passed, res }
    }

    it('NEGATIVE: Company Admin giving someone the Sub Admin role is refused', async () => {
      const target = person('Manager')
      const { passed, res } = await escalate(
        { _id: String(target._id), role: 'Sub Admin' },
        person('Company Admin'),
        target,
      )
      expect(passed).to.equal(false)
      expect(res.code).to.equal(403)
    })

    it('NEGATIVE: a Sub Admin cannot make another Sub Admin or a Super Admin', async () => {
      expect((await escalate({ role: 'Sub Admin' }, subAdmin())).passed).to.equal(false)
      expect((await escalate({ role: 'Super Admin' }, subAdmin())).passed).to.equal(false)
    })

    it('NEGATIVE: a Sub Admin cannot edit a Super Admin or another Sub Admin', async () => {
      const boss = person('Super Admin')
      expect((await escalate({ _id: String(boss._id) }, subAdmin(), boss)).passed).to.equal(false)
      const peer = subAdmin()
      expect((await escalate({ _id: String(peer._id) }, subAdmin(), peer)).passed).to.equal(false)
    })

    it('POSITIVE: a Sub Admin may assign Company Admin and lower roles', async () => {
      expect((await escalate({ role: 'Company Admin' }, subAdmin())).passed).to.equal(true)
      expect((await escalate({ role: 'Manager' }, subAdmin())).passed).to.equal(true)
    })
  })

  describe('POST /user/register (createUser)', () => {
    const body = (role, extra = {}) => ({
      companyId: String(companyA),
      email: `sub.${Date.now()}.${Math.random()}@example.com`,
      password: 'secret123',
      role,
      phoneNumber: '9876543210',
      firstName: 'New',
      ...extra,
    })
    const setup = (actor, existingCompanies = 2) => {
      let created
      usersById(actor)
      fake(companyModel, 'findById', async (id) => ({ _id: id }))
      fake(companyModel, 'countDocuments', async () => existingCompanies)
      fake(UsersModel, 'findOne', async () => null)
      fake(storeModel, 'find', async () => [])
      fake(storeModel, 'findOne', async () => null)
      fake(bcrypt, 'hash', async () => 'hashed')
      fake(UsersModel, 'create', async (doc) => {
        created = doc
        return { _id: oid(), ...doc }
      })
      return () => created
    }
    const create = async (actor, payload) => {
      const res = response()
      await userRegistryController.createUser({ userId: String(actor._id), body: payload }, res)
      return res
    }

    it('POSITIVE: Super Admin creates a Sub Admin for two companies', async () => {
      const boss = person('Super Admin', { companyId: undefined })
      const created = setup(boss)
      const res = await create(
        boss,
        body('Sub Admin', {
          companyId: undefined,
          assignedCompanies: [String(companyA), String(companyB)],
          storeId: String(oid()),
        }),
      )
      expect(res.code).to.equal(200)
      expect(created().role).to.equal('Sub Admin')
      expect(created().assignedCompanies).to.deep.equal([String(companyA), String(companyB)])
      expect(String(created().companyId)).to.equal(String(companyA))
      expect(created().storeId).to.equal(undefined)
      expect(created().assignedStores).to.deep.equal([])
    })

    it('EDGE: repeated companies are saved once', async () => {
      const boss = person('Super Admin')
      const created = setup(boss, 1)
      const res = await create(
        boss,
        body('Sub Admin', { assignedCompanies: [String(companyB), String(companyB)] }),
      )
      expect(res.code).to.equal(200)
      expect(created().assignedCompanies).to.deep.equal([String(companyB)])
    })

    it('NEGATIVE: no companies chosen -> 422 and nothing saved', async () => {
      const boss = person('Super Admin')
      const created = setup(boss)
      const res = await create(boss, body('Sub Admin', { assignedCompanies: [] }))
      expect(res.code).to.equal(422)
      expect(res.body.msg).to.equal('Choose at least one company for the Sub Admin')
      expect(created()).to.equal(undefined)
    })

    it('NEGATIVE: a company that does not exist -> 422', async () => {
      const boss = person('Super Admin')
      setup(boss, 1)
      const res = await create(
        boss,
        body('Sub Admin', { assignedCompanies: [String(companyA), String(oid())] }),
      )
      expect(res.code).to.equal(422)
      expect(res.body.msg).to.equal('One or more of the chosen companies do not exist')
    })

    it('RARE: a malformed / operator company id -> 422', async () => {
      const boss = person('Super Admin')
      setup(boss)
      const bad = await create(boss, body('Sub Admin', { assignedCompanies: ['zzz'] }))
      expect(bad.code).to.equal(422)
      const op = await create(boss, body('Sub Admin', { assignedCompanies: [{ $ne: null }] }))
      expect(op.code).to.equal(422)
      const notList = await create(boss, body('Sub Admin', { assignedCompanies: String(companyA) }))
      expect(notList.code).to.equal(422)
    })

    it('NEGATIVE: Company Admin creating a Sub Admin is refused', async () => {
      const actor = person('Company Admin')
      const created = setup(actor)
      const res = await create(actor, body('Sub Admin', { assignedCompanies: [String(companyA)] }))
      expect(res.code).to.equal(403)
      expect(res.body.msg).to.equal(ONLY_SUPER)
      expect(created()).to.equal(undefined)
    })

    it('NEGATIVE: a Sub Admin creating another Sub Admin is refused', async () => {
      const actor = subAdmin()
      setup(actor)
      const res = await create(actor, body('Sub Admin', { assignedCompanies: [String(companyA)] }))
      expect(res.code).to.equal(403)
    })

    it('POSITIVE: a Sub Admin creates a Manager in an assigned company', async () => {
      const actor = subAdmin()
      const created = setup(actor)
      const res = await create(actor, body('Manager', { companyId: String(companyB) }))
      expect(res.code).to.equal(200)
      expect(String(created().companyId)).to.equal(String(companyB))
      expect(created().assignedCompanies).to.deep.equal([])
    })

    it('NEGATIVE: a Sub Admin creating a user in another company is refused', async () => {
      const actor = subAdmin()
      const created = setup(actor)
      const res = await create(actor, body('Manager', { companyId: String(companyC) }))
      expect(res.code).to.equal(403)
      expect(created()).to.equal(undefined)
    })

    it('NEGATIVE: a Sub Admin creating an Accounts User is refused', async () => {
      const actor = subAdmin()
      setup(actor)
      const res = await create(actor, body('Accounts User'))
      expect(res.code).to.equal(403)
    })
  })

  describe('bulk upload', () => {
    it('NEGATIVE: a Sub Admin row is rejected even for Super Admin', async () => {
      const logs = []
      let created = false
      fake(BulkUserUploadLog, 'create', async (doc) => logs.push(doc))
      fake(UsersModel, 'create', async () => {
        created = true
      })
      fake(bcrypt, 'hash', async () => 'hashed')
      const result = await processSingleRow(
        {
          'First Name': 'Bulk',
          Email: `bulk.${Math.random()}@example.com`,
          Password: 'secret123',
          'Mobile Number': '9876543210',
          'Store Name': 'Patna Store',
          Role: 'Sub Admin',
        },
        0,
        {
          uploadJob: { _id: oid() },
          loggedInUser: person('Super Admin'),
          storeMap: new Map([['patna store', oid()]]),
          companyMap: new Map(),
          existingEmails: new Set(),
          companyAdminMap: new Map(),
          failedRecordsForCSV: [],
        },
      )
      expect(result.succeeded).to.equal(false)
      expect(created).to.equal(false)
      expect(logs[0].errorMessage).to.include('Create a Sub Admin from Register User')
    })
  })

  describe('enable / disable a user (updateUserStatus)', () => {
    const run = async (actor, target) => {
      usersById(actor, target)
      let updated = false
      fake(UsersModel, 'findByIdAndUpdate', async () => {
        updated = true
      })
      const res = response()
      await usersController.updateUserStatus(
        { userId: String(actor._id), body: { id: String(target._id), status: false } },
        res,
      )
      return { res, updated }
    }

    it('POSITIVE: Sub Admin disables a user of an assigned company', async () => {
      const { res, updated } = await run(subAdmin(), person('Manager', { companyId: companyB }))
      expect(res.code).to.equal(200)
      expect(updated).to.equal(true)
    })

    it('NEGATIVE: Sub Admin disabling a user of another company is refused', async () => {
      const { res, updated } = await run(subAdmin(), person('Manager', { companyId: companyC }))
      expect(res.code).to.equal(403)
      expect(updated).to.equal(false)
    })

    it('NEGATIVE: Sub Admin disabling a Super Admin or Sub Admin is refused', async () => {
      expect((await run(subAdmin(), person('Super Admin'))).res.code).to.equal(403)
      expect((await run(subAdmin(), subAdmin())).res.code).to.equal(403)
    })

    it('NEGATIVE: Company Admin disabling a Sub Admin is refused', async () => {
      const { res } = await run(person('Company Admin'), subAdmin())
      expect(res.code).to.equal(403)
    })

    it('POSITIVE: Super Admin disables a Sub Admin', async () => {
      const { res, updated } = await run(person('Super Admin'), subAdmin())
      expect(res.code).to.equal(200)
      expect(updated).to.equal(true)
    })
  })

  describe('companies', () => {
    const sub = subAdmin()
    const req = (extra = {}) => ({
      userId: String(sub._id),
      userRole: 'Sub Admin',
      userCompanyId: companyA,
      scopeUser: sub,
      query: {},
      body: {},
      ...extra,
    })

    it('list shows only the assigned companies', async () => {
      let filter
      fake(companyModel, 'find', (f) => {
        filter = f
        return chain([])
      })
      fake(companyModel, 'countDocuments', async () => 0)
      fake(BonusSlabConfig, 'find', () => chain([]))
      const res = response()
      await companyController.findAll(req(), res)
      expect(res.code).to.equal(200)
      expect(filter._id.$in).to.deep.equal([String(companyA), String(companyB)])
    })

    it('NEGATIVE: opening another company is refused', async () => {
      const res = response()
      await companyController.findById(req({ query: { id: String(companyC) } }), res)
      expect(res.code).to.equal(403)
    })

    it('NEGATIVE: a Sub Admin cannot create or delete companies', async () => {
      const created = response()
      await companyController.create(req({ body: { name: 'X' } }), created)
      expect(created.code).to.equal(403)
      const removed = response()
      await companyController.deleteById(req({ query: { id: String(companyA) } }), removed)
      expect(removed.code).to.equal(403)
    })

    it('NEGATIVE: editing another company is refused', async () => {
      fake(companyModel, 'findById', async () => ({ _id: companyC }))
      const res = response()
      await companyController.update(req({ body: { _id: String(companyC), name: 'X' } }), res)
      expect(res.code).to.equal(403)
    })

    it('NEGATIVE: bulk payout switch including another company is refused', async () => {
      usersById(sub)
      let changed = false
      fake(companyModel, 'updateMany', async () => {
        changed = true
        return { modifiedCount: 2 }
      })
      const res = response()
      await companyController.bulkToggleBuybackPayout(
        req({ body: { companyIds: [String(companyA), String(companyC)], enabled: true } }),
        res,
      )
      expect(res.code).to.equal(403)
      expect(changed).to.equal(false)
    })

    it('POSITIVE: bulk payout switch for assigned companies works', async () => {
      usersById(sub)
      fake(companyModel, 'updateMany', async () => ({ modifiedCount: 2 }))
      const res = response()
      await companyController.bulkToggleBuybackPayout(
        req({ body: { companyIds: [String(companyA), String(companyB)], enabled: true } }),
        res,
      )
      expect(res.code).to.equal(200)
    })
  })

  describe('Customer Payouts', () => {
    it('POSITIVE: may act on a payout of an assigned company', async () => {
      const actor = subAdmin()
      usersById(actor)
      const result = await assertPayoutAccess(
        { companyId: companyB, storeId: oid(), initiatedBy: oid() },
        String(actor._id),
        { approver: true, payer: true },
      )
      expect(result.role).to.equal('Sub Admin')
    })

    it('NEGATIVE: a payout of another company is refused', async () => {
      const actor = subAdmin()
      usersById(actor)
      let error
      try {
        await assertPayoutAccess({ companyId: companyC }, String(actor._id))
      } catch (caught) {
        error = caught
      }
      expect(error?.statusCode).to.equal(403)
    })

    const listFilter = async (actor, query = {}) => {
      let filter
      usersById(actor)
      fake(BuybackPayout, 'find', (f) => {
        filter = f
        return chain([])
      })
      fake(BuybackPayout, 'countDocuments', async () => 0)
      await listPayoutsForUser({ actorId: String(actor._id), query })
      return filter
    }

    it('list covers every store of the assigned companies only', async () => {
      const filter = await listFilter(subAdmin())
      expect(filter.companyId.$in.map(String)).to.deep.equal([String(companyA), String(companyB)])
      expect(filter).to.not.have.property('storeId')
      expect(filter).to.not.have.property('initiatedBy')
    })

    it('company filter: assigned company narrows, another company shows nothing', async () => {
      const own = await listFilter(subAdmin(), { companyId: String(companyB) })
      expect(String(own.companyId)).to.equal(String(companyB))
      const other = await listFilter(subAdmin(), { companyId: String(companyC) })
      expect(other.companyId).to.deep.equal({ $in: [] })
    })
  })

  describe('Store Payments', () => {
    const listFilter = async (actor, query = {}) => {
      let filter
      usersById(actor)
      fake(devicesLot, 'find', (f) => {
        filter = f
        return chain([])
      })
      fake(devicesLot, 'countDocuments', async () => 0)
      await listStorePayments({ actorId: String(actor._id), query })
      return filter
    }

    it('list covers the assigned companies only', async () => {
      const filter = await listFilter(subAdmin())
      expect(filter.companyId.$in.map(String)).to.deep.equal([String(companyA), String(companyB)])
    })

    it('company filter: another company shows nothing', async () => {
      const filter = await listFilter(subAdmin(), { companyId: String(companyC) })
      expect(filter.companyId).to.deep.equal({ $in: [] })
    })
  })

  describe('payout configuration', () => {
    it('POSITIVE: reads an assigned company', async () => {
      const actor = subAdmin()
      usersById(actor)
      fake(companyModel, 'findById', () => chain({ name: 'B' }))
      const result = await getCompanyPayoutConfig({ actorId: String(actor._id), companyId: String(companyB) })
      expect(result.companyId).to.equal(String(companyB))
    })

    it('NEGATIVE: another company is refused', async () => {
      const actor = subAdmin()
      usersById(actor)
      let error
      try {
        await getCompanyPayoutConfig({ actorId: String(actor._id), companyId: String(companyC) })
      } catch (caught) {
        error = caught
      }
      expect(error?.statusCode).to.equal(403)
    })
  })
})
