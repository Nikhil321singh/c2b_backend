import express from 'express'
import verifyToken from '../middlewares/authJwt.js'
import payoutConfigController from '../controller/payoutConfigController.js'

// Focused payout-configuration API (Super Admin + Company Admin). Read/update
// company buyback settings and per-store payout settings without driving the
// full company/store CRUD endpoints.
//
// The store's HSBC payout limit lives here too: GET/PUT /stores/:storeId carry
// it as `payoutLimit`, and the limit list, history and limit requests sit
// beside them. Limit rules (who may see, set, request, decide) are checked in
// services/payoutLimit.
const payoutConfigRoute = express.Router()

payoutConfigRoute
  .get('/company', verifyToken, payoutConfigController.getCompany)
  .put('/company', verifyToken, payoutConfigController.updateCompany)
  .get('/stores/:storeId', verifyToken, payoutConfigController.getStore)
  .put('/stores/:storeId', verifyToken, payoutConfigController.updateStore)
  .get('/limits', verifyToken, payoutConfigController.listStoreLimits)
  .get('/stores/:storeId/limit-history', verifyToken, payoutConfigController.limitHistory)
  .get('/limit-requests', verifyToken, payoutConfigController.listLimitRequests)
  .post('/limit-requests', verifyToken, payoutConfigController.raiseLimitRequest)
  .post('/limit-requests/:id/decision', verifyToken, payoutConfigController.decideLimitRequest)
  .post('/limit-requests/:id/cancel', verifyToken, payoutConfigController.cancelLimitRequest)
  // Requests to raise a store's payout ceiling (the cap on one payout).
  .get('/stores/:storeId/ceiling-request', verifyToken, payoutConfigController.storeCeilingStatus)
  .post('/ceiling-requests', verifyToken, payoutConfigController.raiseCeilingRequest)
  .post('/ceiling-requests/:id/reject', verifyToken, payoutConfigController.rejectCeilingRequest)
  .post('/ceiling-requests/:id/cancel', verifyToken, payoutConfigController.cancelCeilingRequest)

export default payoutConfigRoute
