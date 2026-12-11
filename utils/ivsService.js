import axios from 'axios'
import { safeLog } from '../utils/piiMasking.js'
import crypto from 'crypto'
import ImeiVerificationLog from '../models/ImeiVerificationLog.js'

const IVS_STATUS = Object.freeze({
  CLEAN: 'CLEAN',
  BLOCKED: 'BLOCKED',
  STOLEN: 'STOLEN',
  UNKNOWN: 'UNKNOWN',
  ERROR: 'ERROR',
})

const IVS_STATUS_LABELS = Object.freeze({
  [IVS_STATUS.CLEAN]: 'Clean / Valid',
  [IVS_STATUS.BLOCKED]: 'Blocked',
  [IVS_STATUS.STOLEN]: 'Stolen',
  [IVS_STATUS.UNKNOWN]: 'Unknown / No Record',
  [IVS_STATUS.ERROR]: 'IVS Unavailable',
})

const MAX_RETRIES = 2
const REQUEST_TIMEOUT = 10000
const CONTENT_TYPE_JSON = 'application/json'
const DEFAULT_VALIDITY_MINUTES = 60

// Only genuine C-DOT answers are reused; ERROR means C-DOT was never reached.
const CACHEABLE_STATUSES = [
  IVS_STATUS.CLEAN,
  IVS_STATUS.BLOCKED,
  IVS_STATUS.STOLEN,
  IVS_STATUS.UNKNOWN,
]

function getValidityMs() {
  const minutes = Number(process.env.IVS_VERIFICATION_VALIDITY_MINUTES)
  return (minutes > 0 ? minutes : DEFAULT_VALIDITY_MINUTES) * 60 * 1000
}

let cachedAccessToken = null
let cachedRefreshToken = null
let tokenExpiresAt = null

function buildConfig() {
  const baseUrl = process.env.CDOT_IVS_BASE_URL
  if (!baseUrl) {
    throw new Error('CDOT_IVS_BASE_URL environment variable is required')
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    username: process.env.CDOT_IVS_USERNAME || '',
    password: process.env.CDOT_IVS_PASSWORD || '',
  }
}

// Luhn checksum: 15th digit of an IMEI is a check digit over the first 14.
// Rejecting invalid IMEIs locally avoids paying for C-DOT lookups on typos.
export function isValidImeiLuhn(imei) {
  if (typeof imei !== 'string' || !/^\d{15}$/.test(imei)) {
    return false
  }
  let sum = 0
  for (let i = 0; i < imei.length; i++) {
    let digit = Number(imei[i])
    if (i % 2 === 1) {
      digit *= 2
      if (digit > 9) {
        digit -= 9
      }
    }
    sum += digit
  }
  return sum % 10 === 0
}

function generateReferenceId() {
  return `IVS-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
}

function isTokenExpired() {
  if (!tokenExpiresAt) {
    return true
  }
  return Date.now() >= tokenExpiresAt - 60000
}

function decodeJwtPayload(token) {
  try {
    const base64url = token.split('.')[1]
    const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/')
    const padded =
      base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf-8'))
  } catch {
    return {}
  }
}

async function login(config) {
  safeLog.info('[IVS] Authenticating with C-DOT API')

  const response = await axios.post(
    `${config.baseUrl}/login`,
    { username: config.username, password: config.password },
    {
      timeout: REQUEST_TIMEOUT,
      headers: { 'Content-Type': CONTENT_TYPE_JSON },
    },
  )

  const { accessToken, refreshToken } = response.data
  if (!accessToken) {
    throw new Error('Login response missing accessToken')
  }

  cachedAccessToken = accessToken
  cachedRefreshToken = refreshToken || null

  const payload = decodeJwtPayload(accessToken)
  tokenExpiresAt = (payload.exp || 0) * 1000

  safeLog.info('[IVS] Authentication successful', {
    expiresAt: new Date(tokenExpiresAt).toISOString(),
    hasRefreshToken: !!cachedRefreshToken,
  })

  return accessToken
}

async function refreshAccessToken(config) {
  if (!cachedRefreshToken) {
    safeLog.warn('[IVS] No refresh token available, re-logging in')
    return login(config)
  }

  safeLog.info('[IVS] Refreshing access token')
  const response = await axios.post(
    `${config.baseUrl}/refresh`,
    { refreshToken: cachedRefreshToken },
    { timeout: REQUEST_TIMEOUT, headers: { 'Content-Type': CONTENT_TYPE_JSON } },
  )

  const { accessToken } = response.data
  if (!accessToken) {
    throw new Error('Refresh response missing accessToken')
  }

  cachedAccessToken = accessToken
  const payload = decodeJwtPayload(accessToken)
  tokenExpiresAt = (payload.exp || 0) * 1000

  safeLog.info('[IVS] Token refreshed', { expiresAt: new Date(tokenExpiresAt).toISOString() })
  return accessToken
}

async function getValidAccessToken(config) {
  if (cachedAccessToken && !isTokenExpired()) {
    return cachedAccessToken
  }

  if (cachedRefreshToken) {
    try {
      return await refreshAccessToken(config)
    } catch (error) {
      safeLog.warn('[IVS] Token refresh failed, re-logging in', { error: error.message })
    }
  }

  return login(config)
}

function mapCdotStatus(cdotStatus) {
  if (!cdotStatus) {
    return IVS_STATUS.UNKNOWN
  }
  const normalized = cdotStatus.toLowerCase().trim()
  if (normalized === 'non-blocked') {
    return IVS_STATUS.CLEAN
  }
  if (normalized === 'blocked') {
    return IVS_STATUS.BLOCKED
  }
  if (normalized === 'stolen') {
    return IVS_STATUS.STOLEN
  }
  if (normalized === 'invalid') {
    return IVS_STATUS.UNKNOWN
  }
  return IVS_STATUS.UNKNOWN
}

async function checkSingleImei(imei, accessToken, config) {
  const requestPayload = { imeis: [imei] }

  const response = await axios.post(
    `${config.baseUrl}/imei-status`,
    requestPayload,
    {
      timeout: REQUEST_TIMEOUT,
      headers: {
        'Content-Type': CONTENT_TYPE_JSON,
        Authorization: `Bearer ${accessToken}`,
      },
    },
  )

  const result = response.data
  if (!result || typeof result !== 'object') {
    return { status: IVS_STATUS.ERROR, rawResponse: result, details: null }
  }

  const imeiData = result[imei]
  if (!imeiData) {
    return { status: IVS_STATUS.UNKNOWN, rawResponse: result, details: null }
  }

  return {
    status: mapCdotStatus(imeiData.status),
    rawCdotStatus: imeiData.status || null,
    rawResponse: result,
    details: imeiData,
  }
}

// Returns the latest live C-DOT result for this IMEI within the validity
// window, matching it as either IMEI 1 or IMEI 2 of an earlier check.
// Results that were themselves reused are skipped so the window is always
// measured from the original C-DOT call.
async function findRecentImeiResult(imei) {
  const since = new Date(Date.now() - getValidityMs())
  const matchSlot = (field) => ({
    [field]: imei,
    [`${field}Status`]: { $in: CACHEABLE_STATUSES },
    [`${field}CachedFrom`]: null,
  })

  const log = await ImeiVerificationLog.findOne({
    verifiedAt: { $gte: since },
    ivsRawResponse: { $ne: null },
    $or: [matchSlot('imei1'), matchSlot('imei2')],
  })
    .sort({ verifiedAt: -1 })
    .lean()

  if (!log) {
    return null
  }

  const slot = log.imei1 === imei && CACHEABLE_STATUSES.includes(log.imei1Status) && !log.imei1CachedFrom
    ? 'imei1'
    : 'imei2'
  const rawResponse = log.ivsRawResponse?.[slot] || null
  const details = rawResponse?.[imei] || null

  return {
    status: log[`${slot}Status`],
    rawCdotStatus: details?.status || null,
    rawResponse,
    details,
    cachedFrom: log.referenceId,
    originalVerifiedAt: log.verifiedAt,
  }
}

async function getCachedImeiResult(imei, referenceId) {
  if (!imei) {
    return null
  }
  try {
    return await findRecentImeiResult(imei)
  } catch (error) {
    safeLog.warn('[IVS] Cache lookup failed, falling back to C-DOT', { referenceId, error: error.message })
    return null
  }
}

function isRetryableError(error) {
  if (!error.response) {
    return true
  }
  const status = error.response.status
  return status >= 500 || status === 429
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function checkImeiWithRetry(imei, accessToken, config, referenceId) {
  let currentToken = accessToken
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      if (attempt > 0) {
        await delay(Math.min(1000 * Math.pow(2, attempt), 5000))
        if (attempt === 1 && isTokenExpired()) {
          currentToken = await getValidAccessToken(config)
        }
      }
      return await checkSingleImei(imei, currentToken, config)
    } catch (error) {
      safeLog.warn(`[IVS] IMEI check attempt ${attempt + 1} failed`, {
        referenceId, imei, error: error.message, status: error.response?.status,
      })
      if (error.response?.status === 401) {
        currentToken = await getValidAccessToken(config)
        continue
      }
      if (!isRetryableError(error)) {
        break
      }
    }
  }
  return null
}

function buildErrorResponse(imei1Status, imei2, imei2Result, message, referenceId) {
  return {
    imei1Status,
    imei2Status: imei2 ? (imei2Result?.status || imei1Status) : null,
    allowTransaction: false,
    verifiedAt: new Date().toISOString(),
    referenceId,
    message,
    rawResponse: null,
  }
}

function buildMessage(imei1Result, imei2Result, imei2) {
  const isClean =
    imei1Result.status === IVS_STATUS.CLEAN &&
    (!imei2 || imei2Result?.status === IVS_STATUS.CLEAN)

  if (isClean) {
    return 'Device IMEI is clean. Transaction can proceed.'
  }
  if (imei1Result.status === IVS_STATUS.BLOCKED) {
    return 'Device IMEI 1 is blocked by CEIR. This device cannot be purchased.'
  }
  if (imei1Result.status === IVS_STATUS.STOLEN) {
    return 'Device IMEI 1 is reported as stolen. This device cannot be purchased.'
  }
  if (imei1Result.status === IVS_STATUS.UNKNOWN) {
    return 'IMEI not found in CEIR database. Supervisor approval required.'
  }
  return 'Unable to verify IMEI status. Please try again or use supervisor override.'
}

function getSourceLabel(result) {
  return result?.cachedFrom ? 'cache' : 'c-dot'
}

// Fills in any IMEI not served from cache with a live C-DOT check.
// Returns { errorResponse } when C-DOT cannot be reached for config/auth reasons.
async function resolveLiveResults({ imei1, imei2, imei1Result, imei2Result, referenceId }) {
  const needsImei1 = !imei1Result
  const needsImei2 = Boolean(imei2) && !imei2Result

  if (!needsImei1 && !needsImei2) {
    return { imei1Result, imei2Result }
  }

  const config = buildConfig()

  if (!config.username || !config.password) {
    safeLog.warn('[IVS] C-DOT credentials not configured')
    return { errorResponse: buildErrorResponse(IVS_STATUS.UNKNOWN, imei2, null, 'IVS not configured. Contact system administrator.', referenceId) }
  }

  let accessToken
  try {
    accessToken = await getValidAccessToken(config)
  } catch (authError) {
    safeLog.error('[IVS] Authentication failed', { referenceId, error: authError.message })
    return { errorResponse: buildErrorResponse(IVS_STATUS.ERROR, imei2, null, 'IMEI verification service authentication failed. Use supervisor override to proceed.', referenceId) }
  }

  const [liveImei1, liveImei2] = await Promise.all([
    needsImei1 ? checkImeiWithRetry(imei1, accessToken, config, referenceId) : Promise.resolve(imei1Result),
    needsImei2 ? checkImeiWithRetry(imei2, accessToken, config, referenceId) : Promise.resolve(imei2Result),
  ])
  return { imei1Result: liveImei1, imei2Result: liveImei2 }
}

function buildSuccessResponse(imei1Result, imei2Result, imei2, referenceId) {
  return {
    imei1Status: imei1Result.status,
    imei1CdotStatus: imei1Result.rawCdotStatus,
    imei2Status: imei2Result ? imei2Result.status : null,
    imei2CdotStatus: imei2Result ? imei2Result.rawCdotStatus : null,
    allowTransaction:
      imei1Result.status === IVS_STATUS.CLEAN &&
      (!imei2 || imei2Result?.status === IVS_STATUS.CLEAN),
    verifiedAt: new Date().toISOString(),
    referenceId,
    imei1CachedFrom: imei1Result.cachedFrom || null,
    imei2CachedFrom: imei2Result?.cachedFrom || null,
    message: buildMessage(imei1Result, imei2Result, imei2),
    rawResponse: {
      imei1: imei1Result.rawResponse,
      imei2: imei2Result?.rawResponse || null,
    },
  }
}

export async function verifyImeiWithIvs({ imei1, imei2, deviceModel }) {
  const referenceId = generateReferenceId()

  safeLog.info('[IVS] Starting verification', { referenceId })

  if (!isValidImeiLuhn(imei1) || (imei2 && !isValidImeiLuhn(imei2))) {
    safeLog.warn('[IVS] IMEI failed Luhn check, skipping C-DOT call', { referenceId })
    return buildErrorResponse(IVS_STATUS.UNKNOWN, imei2, null, 'Invalid IMEI number. Please check and re-enter.', referenceId)
  }

  const [cachedImei1, cachedImei2] = await Promise.all([
    getCachedImeiResult(imei1, referenceId),
    getCachedImeiResult(imei2, referenceId),
  ])

  const resolved = await resolveLiveResults({
    imei1,
    imei2,
    imei1Result: cachedImei1,
    imei2Result: cachedImei2,
    referenceId,
  })
  if (resolved.errorResponse) {
    return resolved.errorResponse
  }
  const { imei1Result, imei2Result } = resolved

  safeLog.info('[IVS] Verification source', {
    referenceId,
    imei1: getSourceLabel(imei1Result),
    imei2: imei2 ? getSourceLabel(imei2Result) : null,
  })

  if (!imei1Result) {
    return buildErrorResponse(IVS_STATUS.ERROR, imei2, imei2Result, 'IMEI verification service unavailable. Please try again later or use supervisor override.', referenceId)
  }

  return buildSuccessResponse(imei1Result, imei2Result, imei2, referenceId)
}

export { IVS_STATUS, IVS_STATUS_LABELS, MAX_RETRIES, REQUEST_TIMEOUT }
