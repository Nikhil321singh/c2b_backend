import AadhaarVerification from '../models/AadhaarVerification.js'
import leadsModel from '../models/leadsModel.js'
import { findAccessibleLeadId } from '../utils/aadhaarLead.js'
import UsersModel from '../models/UsersModel.js'
import * as surepassService from '../services/surepassService.js'
import { encryptPII, decryptPII } from '../utils/kmsEncryption.js'
import { safeLog } from '../utils/piiMasking.js'

/**
 * Surepass DigiLocker Aadhaar verification endpoints (provider: SUREPASS).
 *
 * Every attempt is persisted in AadhaarVerification so we always know that
 * Surepass verified which Aadhaar. If Surepass fails, the response sets
 * `manualAllowed: true` so the frontend can fall back to manual entry.
 */

export const AadhaarProviderError = surepassService.AadhaarProviderError

const PROVIDER = 'SUREPASS'

const ERROR_CODES = {
  AUTH_FAILED: 'AADHAAR_AUTH_FAILED',
  RATE_LIMITED: 'AADHAAR_RATE_LIMITED',
  PROVIDER_ERROR: 'AADHAAR_PROVIDER_ERROR',
  TIMEOUT: 'AADHAAR_TIMEOUT',
  NETWORK_ERROR: 'AADHAAR_NETWORK_ERROR',
  SESSION_NOT_FOUND: 'AADHAAR_SESSION_NOT_FOUND',
  VERIFICATION_FAILED: 'AADHAAR_VERIFICATION_FAILED',
  NOT_LINKED: 'AADHAAR_NOT_LINKED',
  INCOMPLETE: 'AADHAAR_INCOMPLETE',
  BAD_REQUEST: 'AADHAAR_BAD_REQUEST',
  SESSION_EXPIRED: 'AADHAAR_SESSION_EXPIRED',
  ALREADY_COMPLETED: 'AADHAAR_ALREADY_COMPLETED',
  VALIDATION: 'AADHAAR_VALIDATION_ERROR',
  NOT_CONFIGURED: 'AADHAAR_NOT_CONFIGURED',
}
export { ERROR_CODES }

const SESSION_TTL_SECONDS = 600

const getActorContext = async (req) => {
  const user = await UsersModel.findById(req.userId).select('companyId storeId').lean()
  return {
    userId: req.userId,
    companyId: user?.companyId || null,
    storeId: req.storeId || user?.storeId || null,
  }
}

const toClientHttpStatus = (errorCode) => {
  switch (errorCode) {
    case ERROR_CODES.SESSION_NOT_FOUND:
      return 404
    case ERROR_CODES.SESSION_EXPIRED:
      return 410
    case ERROR_CODES.ALREADY_COMPLETED:
      return 409
    case ERROR_CODES.VALIDATION:
    case ERROR_CODES.BAD_REQUEST:
      return 400
    case ERROR_CODES.RATE_LIMITED:
      return 429
    case ERROR_CODES.NOT_CONFIGURED:
      return 503
    default:
      // Provider-side auth failures (401/403) and 5xx/timeout/network are
      // surfaced as 502 so the frontend logout interceptor never sees them.
      return 502
  }
}

const sendError = (res, { errorCode, message, failedStep = null, retryable = true, manualAllowed = false, status }) => {
  return res.status(status || toClientHttpStatus(errorCode)).json({
    success: false,
    errorCode,
    message,
    failedStep,
    retryable,
    manualAllowed,
  })
}

const sendControllerError = (res, error) =>
  sendError(res, {
    errorCode: error.errorCode,
    message: error.message,
    failedStep: error.step,
    retryable: error.retryable ?? true,
    manualAllowed: error.manualAllowed ?? false,
    status: error.httpStatus,
  })

const linkLeadToVerification = async (leadId, verificationId) => {
  if (!leadId) {
    return
  }
  await leadsModel.findByIdAndUpdate(leadId, {
    aadhaarVerificationId: verificationId,
    aadhaarVerifiedBy: PROVIDER,
  })
}

// A verification can be read or finished only by the user who started it.
const findVerification = async ({ verificationId, clientId, userId }) => {
  if (verificationId) {
    return AadhaarVerification.findOne({ _id: String(verificationId), userId })
  }
  if (clientId) {
    return AadhaarVerification.findOne({
      providerClientId: String(clientId),
      userId,
    })
  }
  return null
}

const isTerminalFailure = (errorCode) => [
  ERROR_CODES.AUTH_FAILED,
  ERROR_CODES.SESSION_NOT_FOUND,
  ERROR_CODES.VERIFICATION_FAILED,
  ERROR_CODES.NOT_LINKED,
  ERROR_CODES.INCOMPLETE,
  ERROR_CODES.PROVIDER_ERROR,
].includes(errorCode)

const markFailed = async (record, { errorCode, message, failedStep }) => {
  record.status = 'FAILED'
  record.errorCode = errorCode
  record.errorMessage = message
  record.failedStep = failedStep || 'all'
  record.attemptCount = (record.attemptCount || 0) + 1
  const doc = await record.save()
  safeLog.info(`[AADHAAR] Marked verification ${doc._id} FAILED (${errorCode})`)
  return doc
}

// GET /api/aadhaar/config - tells the app which verification to offer first.
export const getAadhaarConfig = (req, res) =>
  res.status(200).json({
    success: true,
    data: { surepassEnabled: surepassService.isConfigured() },
  })

// POST /api/aadhaar/initiate  { leadId?, redirectUrl? }
export const initiateAadhaar = async (req, res) => {
  try {
    const { leadId, redirectUrl } = req.body || {}
    if (!redirectUrl) {
      return sendError(res, {
        errorCode: ERROR_CODES.VALIDATION,
        message: 'redirectUrl is required.',
        retryable: false,
      })
    }
    // Not set up on this server: the app continues with DigiLocker directly.
    if (!surepassService.isConfigured()) {
      return sendError(res, {
        errorCode: ERROR_CODES.NOT_CONFIGURED,
        message: 'This verification method is not available.',
        retryable: false,
      })
    }
    const actor = await getActorContext(req)
    const accessibleLeadId = await findAccessibleLeadId(req, leadId)
    const targetUrl = redirectUrl

    const init = await surepassService.initialize({ redirectUrl: targetUrl })
    if (!init?.clientId || !init?.url) {
      throw new AadhaarProviderError({
        errorCode: ERROR_CODES.INCOMPLETE,
        message: 'Surepass did not return a usable DigiLocker session.',
        httpStatus: 502,
        step: 'initialize',
      })
    }

    const record = await AadhaarVerification.create({
      leadId: accessibleLeadId,
      companyId: actor.companyId,
      storeId: actor.storeId,
      userId: actor.userId,
      provider: PROVIDER,
      status: 'INITIATED',
      providerClientId: init.clientId,
      redirectUrl: targetUrl,
      expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
      attemptCount: 1,
    })

    safeLog.info(`[AADHAAR] Initiated Surepass verification ${record._id}`)
    return res.status(200).json({
      success: true,
      data: {
        verificationId: record._id,
        provider: PROVIDER,
        clientId: init.clientId,
        url: init.url,
        expirySeconds: init.expirySeconds || SESSION_TTL_SECONDS,
      },
    })
  } catch (error) {
    safeLog.error(`[AADHAAR] Surepass initialize failed: ${error.errorCode || error.message}`)
    return sendControllerError(res, error)
  }
}

// Guards the verification record: missing / expired / already-completed
// records get their error response sent here and yield null so the caller
// stops without responding a second time.
const ensureRecordActive = async (record, res) => {
  if (!record) {
    sendError(res, {
      errorCode: ERROR_CODES.SESSION_NOT_FOUND,
      message: 'DigiLocker session not found. Please start a new verification.',
      retryable: false,
      manualAllowed: true,
    })
    return null
  }

  const now = new Date()
  const expired =
    record.status === 'EXPIRED' ||
    (record.status === 'INITIATED' && record.expiresAt && record.expiresAt < now)
  if (expired) {
    if (record.status !== 'EXPIRED') {
      record.status = 'EXPIRED'
      record.errorCode = ERROR_CODES.SESSION_EXPIRED
      record.errorMessage = 'Verification session expired. Please start again.'
      await record.save()
    }
    sendError(res, {
      errorCode: ERROR_CODES.SESSION_EXPIRED,
      message: 'Verification session expired. Please start again.',
      retryable: true,
      manualAllowed: true,
    })
    return null
  }

  if (record.status === 'COMPLETED') {
    sendError(res, {
      errorCode: ERROR_CODES.ALREADY_COMPLETED,
      message: 'This Aadhaar has already been verified.',
      retryable: false,
    })
    return null
  }

  return record
}

// GET status step: polls Surepass and resolves one of incomplete / failed /
// not-linked / completed.
const handleStatusStep = async (record, res) => {
  const status = await surepassService.getStatus(record.providerClientId)

  // Still in progress on the provider's side. That is not a failure:
  // keep the session alive and retryable so the user can finish in
  // DigiLocker and retry, instead of being told their Aadhaar isn't
  // linked to an account they never opened.
  if (!status.completed && !status.failed) {
    return sendError(res, {
      errorCode: ERROR_CODES.INCOMPLETE,
      message:
        'DigiLocker verification has not finished yet. Please complete it in DigiLocker and retry, or enter your Aadhaar manually.',
      failedStep: 'status',
      retryable: true,
      manualAllowed: true,
    })
  }

  if (status.failed) {
    const doc = await markFailed(record, {
      errorCode: ERROR_CODES.VERIFICATION_FAILED,
      message: 'DigiLocker verification did not complete successfully.',
      failedStep: 'status',
    })
    return sendError(res, {
      errorCode: doc.errorCode,
      message: doc.errorMessage,
      failedStep: 'status',
      retryable: false,
      manualAllowed: true,
    })
  }

  if (!status.aadhaarLinked) {
    const doc = await markFailed(record, {
      errorCode: ERROR_CODES.NOT_LINKED,
      message: 'Aadhaar is not linked to this DigiLocker account.',
      failedStep: 'status',
    })
    return sendError(res, {
      errorCode: doc.errorCode,
      message: doc.errorMessage,
      failedStep: 'status',
      retryable: false,
      manualAllowed: true,
    })
  }

  record.attemptCount = (record.attemptCount || 0) + 1
  await record.save()
  return res.status(200).json({
    success: true,
    data: { status: 'completed', completed: true, failed: false, aadhaarLinked: true },
  })
}

// Download step: fetches the parsed Aadhaar, persists it on the record and
// links the lead to this verification.
const handleDownloadStep = async (record, res) => {
  const result = await surepassService.downloadAadhaar(record.providerClientId)
  if (!result?.maskedAadhaar) {
    throw new AadhaarProviderError({
      errorCode: ERROR_CODES.INCOMPLETE,
      message: 'Verification did not return the Aadhaar details. Please retry.',
      httpStatus: 502,
      step: 'download',
    })
  }

  const encryptedMasked = await encryptPII(result.maskedAadhaar)
  record.status = 'COMPLETED'
  record.maskedAadhaar = encryptedMasked
  record.name = result.name || null
  record.dob = result.dob || null
  record.gender = result.gender || null
  record.address = result.address || {}
  record.verifiedAt = new Date()
  record.failedStep = null
  record.errorCode = null
  record.errorMessage = null
  record.attemptCount = (record.attemptCount || 0) + 1
  const saved = await record.save()

  if (record.leadId) {
    await linkLeadToVerification(record.leadId, saved._id)
  }

  safeLog.info(`[AADHAAR] Verification ${saved._id} COMPLETED`)
  return res.status(200).json({
    success: true,
    data: {
      verificationId: saved._id,
      provider: saved.provider,
      status: saved.status,
      maskedAadhaar: result.maskedAadhaar,
      name: result.name,
      dob: result.dob,
      gender: result.gender,
      address: result.address || {},
      verifiedAt: saved.verifiedAt,
    },
  })
}

// Provider-step failures: terminal codes mark the record FAILED, transient
// ones keep it alive with attemptCount bumped so the user can retry.
const handleProviderStepError = async (error, record, step, res) => {
  const errorCode = error.errorCode || ERROR_CODES.PROVIDER_ERROR
  const failedStep = error.step || step
  const isTerminal = isTerminalFailure(errorCode)

  if (isTerminal) {
    const doc = await markFailed(record, {
      errorCode,
      message: error.message || 'Aadhaar verification failed.',
      failedStep,
    })
    return sendError(res, {
      errorCode,
      message: doc.errorMessage,
      failedStep,
      retryable: false,
      manualAllowed: true,
    })
  }

  record.attemptCount = (record.attemptCount || 0) + 1
  await record.save()
  return sendError(res, {
    errorCode,
    message: error.message || 'Aadhaar verification failed. Please retry.',
    failedStep,
    retryable: true,
    manualAllowed: step === 'download',
  })
}

// POST /api/aadhaar/complete  { verificationId?, clientId?, step }
export const completeAadhaar = async (req, res) => {
  try {
    const { verificationId, clientId, step } = req.body || {}

    if (!['status', 'download'].includes(step)) {
      return sendError(res, {
        errorCode: ERROR_CODES.VALIDATION,
        message: 'step must be either "status" or "download".',
        retryable: false,
      })
    }

    const found = await findVerification({
      verificationId,
      clientId,
      userId: req.userId,
    })
    const record = await ensureRecordActive(found, res)
    if (!record) {
      return res
    }

    try {
      if (step === 'status') {
        return await handleStatusStep(record, res)
      }
      return await handleDownloadStep(record, res)
    } catch (error) {
      return handleProviderStepError(error, record, step, res)
    }
  } catch (error) {
    safeLog.error(`[AADHAAR] completeAadhaar unexpected error: ${error.message}`)
    return sendError(res, {
      errorCode: ERROR_CODES.PROVIDER_ERROR,
      message: 'Could not complete Aadhaar verification. Please try again.',
      manualAllowed: true,
    })
  }
}

// Native app deep link the return page hands the user back to. Host must stay
// "digilocker" - the Android intent-filter matches scheme + host.
const DEFAULT_SUREPASS_APP_DEEP_LINK = 'grestc2b://digilocker/surepass'

const escapeHtml = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

// GET /api/aadhaar/surepass/return  (public - opened by the in-app browser)
//
// Surepass only accepts an https redirect_url, so the Android/iOS app sends
// this endpoint instead of its custom scheme. After DigiLocker, Surepass lands
// the in-app browser here and this page forwards the user into the app via
// the deep link (query params passed through). The visible button covers
// browsers that block an automatic jump to a custom scheme. The web app keeps
// using its own https page as redirect_url and never hits this route.
export const surepassAppReturn = (req, res) => {
  const deepLinkBase = process.env.SUREPASS_APP_DEEP_LINK || DEFAULT_SUREPASS_APP_DEEP_LINK
  const query = new URLSearchParams(req.query || {}).toString()
  const deepLink = `${deepLinkBase}${query ? `?${query}` : ''}`
  const safeLink = escapeHtml(deepLink)

  safeLog.info('[AADHAAR] Surepass app return hit, forwarding to app deep link')

  res.set('Cache-Control', 'no-store')
  return res.status(200).type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Returning to Grest</title>
<style>
  body { font-family: -apple-system, Roboto, Arial, sans-serif; margin: 0; padding: 48px 16px; text-align: center; color: #222; background: #fff; }
  a { display: inline-block; margin-top: 24px; padding: 14px 28px; background: #ec2d5b; color: #fff; border-radius: 8px; text-decoration: none; font-weight: 600; }
</style>
</head>
<body>
<p>Aadhaar verification finished. Returning to the Grest app...</p>
<a href="${safeLink}">Return to Grest app</a>
<script>window.location.replace(${JSON.stringify(deepLink).replace(/</g, '\\u003c')})</script>
</body>
</html>`)
}

// GET /api/aadhaar/verification?verificationId=... | ?leadId=... | ?clientId=...
export const getAadhaarVerification = async (req, res) => {
  try {
    const { verificationId, leadId, clientId } = req.query || {}

    let record = null
    if (verificationId || clientId) {
      record = await findVerification({
        verificationId,
        clientId,
        userId: req.userId,
      })
    } else if (leadId) {
      const accessibleLeadId = await findAccessibleLeadId(req, leadId)
      const lead = accessibleLeadId
        ? await leadsModel
            .findById(accessibleLeadId)
            .select('aadhaarVerificationId')
            .lean()
        : null
      if (lead?.aadhaarVerificationId) {
        record = await AadhaarVerification.findById(lead.aadhaarVerificationId)
      }
    }

    if (!record) {
      return sendError(res, {
        errorCode: ERROR_CODES.SESSION_NOT_FOUND,
        message: 'No Aadhaar verification found.',
        retryable: false,
      })
    }

    let maskedAadhaar = record.maskedAadhaar
    try {
      maskedAadhaar = maskedAadhaar ? await decryptPII(maskedAadhaar) : maskedAadhaar
    } catch (e) {
      safeLog.warn(`[AADHAAR] Could not decrypt stored maskedAadhaar for ${record._id}`)
    }

    return res.status(200).json({
      success: true,
      data: {
        verificationId: record._id,
        provider: record.provider,
        status: record.status,
        leadId: record.leadId,
        maskedAadhaar,
        name: record.name,
        dob: record.dob,
        gender: record.gender,
        address: record.address || {},
        errorCode: record.errorCode,
        failedStep: record.failedStep,
        attemptCount: record.attemptCount,
        verifiedAt: record.verifiedAt,
        createdAt: record.createdAt,
      },
    })
  } catch (error) {
    safeLog.error(`[AADHAAR] getAadhaarVerification unexpected error: ${error.message}`)
    return sendError(res, {
      errorCode: ERROR_CODES.PROVIDER_ERROR,
      message: 'Could not fetch Aadhaar verification details. Please try again.',
      retryable: false,
    })
  }
}
