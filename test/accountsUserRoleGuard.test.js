// Only Super Admin can create an Accounts User, give someone that role, or
// edit / disable / delete an existing one (an Accounts User sees every
// company's payouts and store payments). Database calls are faked.
import { expect } from 'chai'
import mongoose from 'mongoose'
import bcrypt from 'bcryptjs'
import UsersModel from '../models/UsersModel.js'
import companyModel from '../models/companyModel.js'
import storeModel from '../models/storeModel.js'
import { BulkUserUploadLog } from '../models/BulkUploadModel.js'
import { canManageAccountsUser, preventPrivilegeEscalation } from '../middlewares/rbac.js'
import userRegistryController from '../controller/userRegistryController.js'
import usersController from '../controller/UsersController.js'
import { processSingleRow } from '../controller/bulkUserUploadHelpers.js'

const oid = () => new mongoose.Types.ObjectId()
const ONLY_SUPER = 'Only Super Admin can create, change or assign the Accounts User role'

const chain = (value) => {
  const query = {
    select: () => query,
    populate: () => query,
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
  return res
}

const companyId = oid()
const person = (role, extra = {}) => ({ _id: oid(), role, companyId, ...extra })

// Users by id; findById returns the matching one (or null).
const usersById = (...people) => {
  const map = new Map(people.map((p) => [String(p._id), p]))
  fake(UsersModel, 'findById', (userId) => chain(map.get(String(userId)) || null))
}

describe('Accounts User: Super Admin only', () => {
  afterEach(restoreAll)

  describe('rule', () => {
    it('Super Admin may manage any role, including Accounts User', () => {
      expect(canManageAccountsUser('Super Admin', 'Accounts User')).to.equal(true)
    })
    it('nobody else may touch Accounts User', () => {
      for (const role of ['Company Admin', 'Admin Manager', 'Manager', 'Accounts User']) {
        expect(canManageAccountsUser(role, 'Accounts User'), role).to.equal(false)
      }
    })
    it('other roles are not affected by this rule', () => {
      expect(canManageAccountsUser('Company Admin', 'Manager')).to.equal(true)
      expect(canManageAccountsUser('Admin Manager', 'Sale User')).to.equal(true)
    })
  })

  describe('preventPrivilegeEscalation (/user/update, /signUp, /editUser)', () => {
    const run = async (body, actor, target) => {
      usersById(actor, ...(target ? [target] : []))
      const req = { userId: String(actor._id), body }
      const res = response()
      let passed = false
      await preventPrivilegeEscalation(req, res, () => {
        passed = true
      })
      return { passed, res }
    }

    it('NEGATIVE: Company Admin giving someone the Accounts User role is refused', async () => {
      const target = person('Manager')
      const { passed, res } = await run(
        { _id: String(target._id), role: 'Accounts User' },
        person('Company Admin'),
        target,
      )
      expect(passed).to.equal(false)
      expect(res.code).to.equal(403)
      expect(res.body.message).to.equal(ONLY_SUPER)
    })

    it('NEGATIVE: Admin Manager signing up an Accounts User is refused', async () => {
      const { passed, res } = await run({ role: 'Accounts User' }, person('Admin Manager'))
      expect(passed).to.equal(false)
      expect(res.code).to.equal(403)
    })

    it('NEGATIVE: Company Admin editing an existing Accounts User (no role sent) is refused', async () => {
      const target = person('Accounts User')
      const { passed, res } = await run(
        { _id: String(target._id), phoneNumber: '9999999999' },
        person('Company Admin'),
        target,
      )
      expect(passed).to.equal(false)
      expect(res.body.message).to.equal(ONLY_SUPER)
    })

    it('NEGATIVE: Company Admin moving an Accounts User to another role is refused', async () => {
      const target = person('Accounts User')
      const { passed } = await run(
        { userID: String(target._id), role: 'Manager' },
        person('Company Admin'),
        target,
      )
      expect(passed).to.equal(false)
    })

    it('POSITIVE: Super Admin can give the Accounts User role', async () => {
      const target = person('Manager')
      const { passed } = await run(
        { _id: String(target._id), role: 'Accounts User' },
        person('Super Admin'),
        target,
      )
      expect(passed).to.equal(true)
    })

    it('POSITIVE: Super Admin can edit an Accounts User', async () => {
      const target = person('Accounts User')
      const { passed } = await run(
        { _id: String(target._id), phoneNumber: '9999999999' },
        person('Super Admin'),
        target,
      )
      expect(passed).to.equal(true)
    })

    it('unchanged: Company Admin can still assign Manager', async () => {
      const target = person('Sale User')
      const { passed } = await run(
        { _id: String(target._id), role: 'Manager' },
        person('Company Admin'),
        target,
      )
      expect(passed).to.equal(true)
    })
  })

  describe('POST /user/register (createUser)', () => {
    const body = (role) => ({
      companyId: String(companyId),
      email: `new.${Date.now()}@example.com`,
      password: 'secret123',
      role,
      phoneNumber: '9876543210',
      firstName: 'New',
    })
    let actorId
    const setup = (actor) => {
      let created
      actorId = String(actor._id)
      usersById(actor)
      fake(companyModel, 'findById', async () => ({ _id: companyId }))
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

    it('NEGATIVE: Company Admin creating an Accounts User is refused and nothing is saved', async () => {
      const createdDoc = setup(person('Company Admin'))
      const res = response()
      await userRegistryController.createUser({ userId: actorId, body: body('Accounts User') }, res)
      expect(res.code).to.equal(403)
      expect(res.body.msg).to.equal(ONLY_SUPER)
      expect(createdDoc()).to.equal(undefined)
    })

    it('NEGATIVE: Admin Manager creating an Accounts User is refused', async () => {
      setup(person('Admin Manager'))
      const res = response()
      await userRegistryController.createUser({ userId: actorId, body: body('Accounts User') }, res)
      expect(res.code).to.equal(403)
    })

    it('POSITIVE: Super Admin creates an Accounts User', async () => {
      const createdDoc = setup(person('Super Admin'))
      const res = response()
      await userRegistryController.createUser({ userId: actorId, body: body('Accounts User') }, res)
      expect(res.code).to.equal(200)
      expect(createdDoc().role).to.equal('Accounts User')
    })

    it('unchanged: Company Admin still creates a Store Admin', async () => {
      const createdDoc = setup(person('Company Admin'))
      const res = response()
      await userRegistryController.createUser({ userId: actorId, body: body('Store Admin') }, res)
      expect(res.code).to.equal(200)
      expect(createdDoc().role).to.equal('Store Admin')
    })
  })

  describe('PUT /user/update (editUser)', () => {
    const run = async (actor, target, body) => {
      usersById(actor, target)
      let updated = false
      fake(UsersModel, 'findByIdAndUpdate', async () => {
        updated = true
        return { _id: target._id }
      })
      const res = response()
      await userRegistryController.editUser(
        { userId: String(actor._id), body: { userID: String(target._id), ...body } },
        res,
      )
      return { res, updated }
    }

    it('NEGATIVE: Company Admin editing an Accounts User they created is refused', async () => {
      const admin = person('Company Admin')
      const target = person('Accounts User', { createdBy: admin._id })
      const { res, updated } = await run(admin, target, { city: 'Patna' })
      expect(res.code).to.equal(403)
      expect(res.body.msg).to.equal(ONLY_SUPER)
      expect(updated).to.equal(false)
    })

    it('NEGATIVE: Company Admin changing their Manager to Accounts User is refused', async () => {
      const admin = person('Company Admin')
      const target = person('Manager', { createdBy: admin._id })
      const { res, updated } = await run(admin, target, { role: 'Accounts User' })
      expect(res.code).to.equal(403)
      expect(updated).to.equal(false)
    })

    it('POSITIVE: Super Admin edits an Accounts User', async () => {
      const { res, updated } = await run(person('Super Admin'), person('Accounts User'), {
        city: 'Patna',
      })
      expect(res.code).to.equal(200)
      expect(updated).to.equal(true)
    })

    it('unchanged: Company Admin still edits a Manager they created', async () => {
      const admin = person('Company Admin')
      const { res } = await run(admin, person('Manager', { createdBy: admin._id }), {
        city: 'Patna',
      })
      expect(res.code).to.equal(200)
    })
  })

  describe('DELETE /user/delete (deleteUser)', () => {
    const run = async (actor, target) => {
      usersById(actor, target)
      let deleted = false
      fake(UsersModel, 'findByIdAndDelete', async () => {
        deleted = true
      })
      const res = response()
      await userRegistryController.deleteUser(
        { userId: String(actor._id), body: { userID: String(target._id) } },
        res,
      )
      return { res, deleted }
    }

    it('NEGATIVE: Company Admin deleting an Accounts User they created is refused', async () => {
      const admin = person('Company Admin')
      const { res, deleted } = await run(
        admin,
        person('Accounts User', { createdBy: admin._id }),
      )
      expect(res.code).to.equal(403)
      expect(deleted).to.equal(false)
    })

    it('POSITIVE: Super Admin deletes an Accounts User', async () => {
      const { res, deleted } = await run(person('Super Admin'), person('Accounts User'))
      expect(res.code).to.equal(200)
      expect(deleted).to.equal(true)
    })
  })

  describe('PUT /updateUserStatus', () => {
    const run = async (actor, target) => {
      usersById(actor, target)
      let changed = false
      fake(UsersModel, 'findByIdAndUpdate', async () => {
        changed = true
      })
      const res = response()
      await usersController.updateUserStatus(
        { userId: String(actor._id), body: { id: String(target._id), status: false } },
        res,
      )
      return { res, changed }
    }

    it('NEGATIVE: Admin Manager disabling an Accounts User is refused', async () => {
      const { res, changed } = await run(person('Admin Manager'), person('Accounts User'))
      expect(res.code).to.equal(403)
      expect(changed).to.equal(false)
    })

    it('POSITIVE: Super Admin disables an Accounts User', async () => {
      const { res, changed } = await run(person('Super Admin'), person('Accounts User'))
      expect(res.code).to.equal(200)
      expect(changed).to.equal(true)
    })

    it('unchanged: Admin Manager still disables a Sale User', async () => {
      const { res, changed } = await run(person('Admin Manager'), person('Sale User'))
      expect(res.code).to.equal(200)
      expect(changed).to.equal(true)
    })
  })

  describe('bulk upload', () => {
    const row = (role) => ({
      'First Name': 'Bulk',
      Email: `bulk.${Math.random()}@example.com`,
      Password: 'secret123',
      'Mobile Number': '9876543210',
      'Store Name': 'Patna Store',
      Role: role,
    })
    const run = async (loggedInUser, role) => {
      const logs = []
      let created = false
      fake(BulkUserUploadLog, 'create', async (doc) => logs.push(doc))
      fake(UsersModel, 'create', async () => {
        created = true
      })
      fake(bcrypt, 'hash', async () => 'hashed')
      const result = await processSingleRow(row(role), 0, {
        uploadJob: { _id: oid() },
        loggedInUser,
        storeMap: new Map([['patna store', oid()]]),
        companyMap: new Map(),
        existingEmails: new Set(),
        companyAdminMap: new Map(),
        failedRecordsForCSV: [],
      })
      return { result, logs, created }
    }

    it('NEGATIVE: a Company Admin row creating an Accounts User fails with a clear message', async () => {
      const { result, logs, created } = await run(person('Company Admin'), 'Accounts User')
      expect(result.succeeded).to.equal(false)
      expect(created).to.equal(false)
      expect(logs[0].errorMessage).to.include('Only Super Admin can create an Accounts User.')
    })

    it('POSITIVE: a Super Admin row creates an Accounts User', async () => {
      const { created, logs } = await run(person('Super Admin'), 'Accounts User')
      expect(created).to.equal(true)
      expect(logs[0].status).to.equal('Success')
    })

    it('unchanged: a Company Admin row still creates a Store Admin', async () => {
      const { created } = await run(person('Company Admin'), 'Store Admin')
      expect(created).to.equal(true)
    })
  })
})
