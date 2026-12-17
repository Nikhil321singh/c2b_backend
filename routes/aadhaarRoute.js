import express from 'express'
import verifyToken from '../middlewares/authJwt.js'
import {
  getAadhaarConfig,
  initiateAadhaar,
  completeAadhaar,
  getAadhaarVerification,
  surepassAppReturn,
} from '../controller/surepassAadhaarController.js'

const aadhaarRoute = express.Router()

// Public on purpose: Surepass redirects the app's in-app browser here, which
// carries no auth header. It only forwards to the app's fixed deep link.
aadhaarRoute.get('/surepass/return', surepassAppReturn)

aadhaarRoute.get('/config', verifyToken, getAadhaarConfig)
aadhaarRoute.post('/initiate', verifyToken, initiateAadhaar)
aadhaarRoute.post('/complete', verifyToken, completeAadhaar)
aadhaarRoute.get('/verification', verifyToken, getAadhaarVerification)

export default aadhaarRoute
