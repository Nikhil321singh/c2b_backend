// Logistics status shown on Customer Payouts and Store Payments rows.
// Database calls are replaced with in-memory fakes; no MongoDB traffic.
import { expect } from 'chai'
import mongoose from 'mongoose'
import BuybackPayout from '../models/buybackPayoutModel.js'
import devicesLot from '../models/devicesLotModel.js'
import UsersModel from '../models/UsersModel.js'
import storeModel from '../models/storeModel.js'
import companyModel from '../models/companyModel.js'
import leads from '../models/leadsModel.js'
import warehouseItemModel, { LOGISTICS_STATUS } from '../models/warehouseItemModel.js'
import {
  attachLotLogisticsStatus,
  attachPayoutLogisticsStatus,
  MIXED,
  NOT_SENT,
  summariseLot,
} from '../services/logisticsStatusLookup.js'
import { listPayoutsForUser } from '../services/buybackPayoutService.js'
import { listStorePayments } from '../services/storePaymentService.js'

const S = LOGISTICS_STATUS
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

// Fakes the warehouse lookup; records every filter it receives.
const warehouse = (rows, seen = []) => {
  fake(warehouseItemModel, 'find', (filter) => {
    seen.push(filter)
    return chain(rows)
  })
  return seen
}

describe('Logistics status column', () => {
  afterEach(restoreAll)

  describe('Customer Payouts rows', () => {
    it('POSITIVE: a sent payout shows its warehouse status', async () => {
      const leadId = oid()
      warehouse([{ leadId, logisticsStatus: S.IN_TRANSIT }])
      const items = [{ leadId: { _id: leadId }, logistics: { lotId: oid() } }]
      await attachPayoutLogisticsStatus(items)
      expect(items[0].logisticsStatus).to.equal(S.IN_TRANSIT)
    })

    it('POSITIVE: works when leadId is a plain id (not populated)', async () => {
      const leadId = oid()
      warehouse([{ leadId, logisticsStatus: S.DELIVERED }])
      const items = [{ leadId, logistics: { lotId: oid() } }]
      await attachPayoutLogisticsStatus(items)
      expect(items[0].logisticsStatus).to.equal(S.DELIVERED)
    })

    it('a payout not handed to logistics shows "Not Sent" and is not looked up', async () => {
      const seen = warehouse([])
      const items = [
        { leadId: { _id: oid() }, logistics: {} },
        { leadId: { _id: oid() } },
      ]
      await attachPayoutLogisticsStatus(items)
      expect(items.map((item) => item.logisticsStatus)).to.deep.equal([NOT_SENT, NOT_SENT])
      expect(seen).to.have.length(0)
    })

    it('EDGE: sent but no warehouse record yet shows "Not Booked"', async () => {
      warehouse([])
      const items = [{ leadId: { _id: oid() }, logistics: { lotId: oid() } }]
      await attachPayoutLogisticsStatus(items)
      expect(items[0].logisticsStatus).to.equal(S.NOT_BOOKED)
    })

    it('EDGE: a cancelled then re-booked shipment shows its latest status', async () => {
      const leadId = oid()
      warehouse([{ leadId, logisticsStatus: S.BOOKED }])
      const items = [{ leadId: { _id: leadId }, logistics: { lotId: oid() } }]
      await attachPayoutLogisticsStatus(items)
      expect(items[0].logisticsStatus).to.equal(S.BOOKED)
    })

    it('RARE: an unknown status in the database is shown as "Not Booked"', async () => {
      const leadId = oid()
      warehouse([{ leadId, logisticsStatus: 'Teleported' }])
      const items = [{ leadId: { _id: leadId }, logistics: { lotId: oid() } }]
      await attachPayoutLogisticsStatus(items)
      expect(items[0].logisticsStatus).to.equal(S.NOT_BOOKED)
    })

    it('one lookup for the whole page, each lead asked once', async () => {
      const leadId = oid()
      const seen = warehouse([{ leadId, logisticsStatus: S.BOOKED }])
      const items = [
        { leadId: { _id: leadId }, logistics: { lotId: oid() } },
        { leadId: { _id: leadId }, logistics: { lotId: oid() } },
        { leadId: { _id: oid() }, logistics: { lotId: oid() } },
      ]
      await attachPayoutLogisticsStatus(items)
      expect(seen).to.have.length(1)
      expect(seen[0].leadId.$in).to.have.length(2)
    })

    it('EDGE: an empty page makes no lookup', async () => {
      const seen = warehouse([])
      expect(await attachPayoutLogisticsStatus([])).to.deep.equal([])
      expect(seen).to.have.length(0)
    })

    it('NEGATIVE: a failing warehouse lookup does not break the list', async () => {
      fake(warehouseItemModel, 'find', () => chain(Promise.reject(new Error('db down'))))
      const items = [{ leadId: { _id: oid() }, logistics: { lotId: oid() } }]
      await attachPayoutLogisticsStatus(items)
      expect(items[0]).to.not.have.property('logisticsStatus')
    })

    it('NEGATIVE: a sent payout with no lead is left as "Not Booked", never crashes', async () => {
      const seen = warehouse([])
      const items = [{ leadId: null, logistics: { lotId: oid() } }]
      await attachPayoutLogisticsStatus(items)
      expect(items[0].logisticsStatus).to.equal(S.NOT_BOOKED)
      expect(seen).to.have.length(0)
    })
  })

  describe('Store Payments lots', () => {
    it('POSITIVE: every device at one stage gives that stage', () => {
      const a = oid()
      const b = oid()
      const result = summariseLot({ deviceList: [a, b] }, [
        { leadId: a, logisticsStatus: S.DELIVERED },
        { leadId: b, logisticsStatus: S.DELIVERED },
      ])
      expect(result).to.deep.equal({
        logisticsStatus: S.DELIVERED,
        logisticsSummary: [{ status: S.DELIVERED, count: 2 }],
      })
    })

    it('mixed stages give "Mixed" with counts, furthest-behind stage first', () => {
      const [a, b, c] = [oid(), oid(), oid()]
      const result = summariseLot({ deviceList: [{ _id: a }, { _id: b }, { _id: c }] }, [
        { leadId: a, logisticsStatus: S.DELIVERED },
        { leadId: b, logisticsStatus: S.IN_TRANSIT },
        { leadId: c, logisticsStatus: S.DELIVERED },
      ])
      expect(result.logisticsStatus).to.equal(MIXED)
      expect(result.logisticsSummary).to.deep.equal([
        { status: S.IN_TRANSIT, count: 1 },
        { status: S.DELIVERED, count: 2 },
      ])
    })

    it('EDGE: devices with no warehouse record count as "Not Booked"', () => {
      const [a, b] = [oid(), oid()]
      const result = summariseLot({ deviceList: [a, b] }, [
        { leadId: a, logisticsStatus: S.BOOKED },
      ])
      expect(result.logisticsSummary).to.deep.equal([
        { status: S.NOT_BOOKED, count: 1 },
        { status: S.BOOKED, count: 1 },
      ])
    })

    it('EDGE: a cancelled device is listed after Delivered', () => {
      const [a, b] = [oid(), oid()]
      const result = summariseLot({ deviceList: [a, b] }, [
        { leadId: a, logisticsStatus: S.CANCELLED },
        { leadId: b, logisticsStatus: S.DELIVERED },
      ])
      expect(result.logisticsSummary.map((row) => row.status)).to.deep.equal([
        S.DELIVERED,
        S.CANCELLED,
      ])
    })

    it('EDGE: a lot with no devices is "Not Booked" with an empty summary', () => {
      expect(summariseLot({ deviceList: [] }, [])).to.deep.equal({
        logisticsStatus: S.NOT_BOOKED,
        logisticsSummary: [],
      })
      expect(summariseLot({}, [])).to.deep.equal({
        logisticsStatus: S.NOT_BOOKED,
        logisticsSummary: [],
      })
    })

    it('RARE: a device listed twice in a lot is counted once', () => {
      const a = oid()
      const result = summariseLot({ deviceList: [a, a] }, [
        { leadId: a, logisticsStatus: S.BOOKED },
      ])
      expect(result.logisticsSummary).to.deep.equal([{ status: S.BOOKED, count: 1 }])
    })

    it('RARE: a warehouse record for a device not in the lot is ignored', () => {
      const a = oid()
      const result = summariseLot({ deviceList: [a] }, [
        { leadId: a, logisticsStatus: S.BOOKED },
        { leadId: oid(), logisticsStatus: S.DELIVERED },
      ])
      expect(result.logisticsStatus).to.equal(S.BOOKED)
    })

    it('one lookup for all lots on the page, records go to the right lot', async () => {
      const [lot1, lot2, a, b] = [oid(), oid(), oid(), oid()]
      const seen = warehouse([
        { lotId: lot1, leadId: a, logisticsStatus: S.IN_TRANSIT },
        { lotId: lot2, leadId: b, logisticsStatus: S.DELIVERED },
      ])
      const lots = [
        { _id: lot1, deviceList: [{ _id: a }] },
        { _id: lot2, deviceList: [{ _id: b }] },
      ]
      await attachLotLogisticsStatus(lots)
      expect(seen).to.have.length(1)
      expect(seen[0].lotId.$in).to.have.length(2)
      expect(lots.map((lot) => lot.logisticsStatus)).to.deep.equal([S.IN_TRANSIT, S.DELIVERED])
    })

    it('NEGATIVE: a failing warehouse lookup does not break the list', async () => {
      fake(warehouseItemModel, 'find', () => chain(Promise.reject(new Error('db down'))))
      const lots = [{ _id: oid(), deviceList: [oid()] }]
      await attachLotLogisticsStatus(lots)
      expect(lots[0]).to.not.have.property('logisticsStatus')
    })
  })

  describe('wired into the lists', () => {
    const companyId = oid()
    const actor = { _id: oid(), role: 'Super Admin', companyId, assignedStores: [], status: true }

    it('Customer Payouts list returns logisticsStatus on each row', async () => {
      const sentLead = oid()
      const payouts = [
        { _id: oid(), leadId: { _id: sentLead }, logistics: { lotId: oid() } },
        { _id: oid(), leadId: { _id: oid() }, logistics: {} },
      ]
      fake(UsersModel, 'findById', () => chain(actor))
      fake(UsersModel, 'find', () => chain([]))
      fake(leads, 'find', () => chain([]))
      fake(storeModel, 'find', () => chain([]))
      fake(BuybackPayout, 'find', () => chain(payouts))
      fake(BuybackPayout, 'countDocuments', async () => 2)
      warehouse([{ leadId: sentLead, logisticsStatus: S.PICKUP_COMPLETE }])
      const result = await listPayoutsForUser({ actorId: String(actor._id), query: {} })
      expect(result.items.map((row) => row.logisticsStatus)).to.deep.equal([
        S.PICKUP_COMPLETE,
        NOT_SENT,
      ])
    })

    it('Store Payments list returns logisticsStatus and logisticsSummary on each lot', async () => {
      const [lotId, a, b] = [oid(), oid(), oid()]
      const lots = [{ _id: lotId, deviceList: [{ _id: a }, { _id: b }] }]
      fake(UsersModel, 'findById', () => chain(actor))
      fake(devicesLot, 'find', () => chain(lots))
      fake(devicesLot, 'countDocuments', async () => 1)
      fake(storeModel, 'find', () => chain([]))
      fake(companyModel, 'find', () => chain([]))
      warehouse([
        { lotId, leadId: a, logisticsStatus: S.DELIVERED },
        { lotId, leadId: b, logisticsStatus: S.OUT_FOR_PICKUP },
      ])
      const result = await listStorePayments({ actorId: String(actor._id), query: {} })
      expect(result.items[0].logisticsStatus).to.equal(MIXED)
      expect(result.items[0].logisticsSummary).to.deep.equal([
        { status: S.OUT_FOR_PICKUP, count: 1 },
        { status: S.DELIVERED, count: 1 },
      ])
    })
  })
})
