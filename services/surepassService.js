import axios from 'axios'
import { safeLog } from '../utils/piiMasking.js'

/**
 * Surepass DigiLocker integration (Aadhaar verification) — separate service.
 *
 * Follows the official Surepass Digiboost Web SDK flow (docs:
 * github.com/surepassio/surepass-digiboost-web-sdk):
 *   1. POST  /api/v1/digilocker/initialize                      - create session
 *   2. SDK page https://digilocker-sdk.notbot.in/?token=...     - user consents in
 *      DigiLocker (URL built from the init token, backend only - no client SDK)
 *   3. GET   /api/v1/digilocker/status/{client_id}              - completion status
 *   4. GET   /api/v1/digilocker/download-aadhaar/{client_id}    - parsed Aadhaar data
 *
 * Config (backend only). Surepass is used only when both SUREPASS_BASE_URL and
 * SUREPASS_TOKEN are set (see isConfigured); until then the app keeps using
 * the existing DigiLocker flow.
 *   SUREPASS_BASE_URL      sandbox: https://sandbox.surepass.app
 *                          production: https://kyc-api.surepass.app
 *   SUREPASS_SDK_BASE_URL  default https://digilocker-sdk.notbot.in
 *   SUREPASS_TOKEN         sandbox/production Bearer JWT
 *   SUREPASS_TIMEOUT_MS    default 20000
 *
 * Every provider failure is normalised into an AadhaarProviderError carrying a
 * fixed errorCode + message that the controller maps to HTTP status (provider
 * 401/403 never reach the client as 401/403).
 */

export const DEFAULT_SUREPASS_SDK_BASE_URL = 'https://digilocker-sdk.notbot.in'
export const DEFAULT_SUREPASS_TIMEOUT_MS = 20000
export const SUREPASS_MAX_AUTO_RETRIES = 1

export const SUREPASS_ERROR_CODES = {
  AUTH_FAILED: 'AADHAAR_AUTH_FAILED',
  RATE_LIMITED: 'AADHAAR_RATE_LIMITED',
  PROVIDER_ERROR: 'AADHAAR_PROVIDER_ERROR',
  TIMEOUT: 'AADHAAR_TIMEOUT',
  NETWORK: 'AADHAAR_NETWORK_ERROR',
  SESSION_NOT_FOUND: 'AADHAAR_SESSION_NOT_FOUND',
  VERIFICATION_FAILED: 'AADHAAR_VERIFICATION_FAILED',
  NOT_LINKED: 'AADHAAR_NOT_LINKED',
  INCOMPLETE: 'AADHAAR_INCOMPLETE',
  BAD_REQUEST: 'AADHAAR_BAD_REQUEST',
}

export class AadhaarProviderError extends Error {
  constructor({ errorCode, message, httpStatus = 502, step = null, provider = 'SUREPASS' }) {
    super(message)
    this.name = 'AadhaarProviderError'
    this.errorCode = errorCode
    this.httpStatus = httpStatus
    this.step = step
    this.provider = provider
    this.retryable = true
  }
}

// No sandbox default on purpose: a missing URL must never let test Aadhaar data
// pass as a real verification.
const getBaseUrl = () => process.env.SUREPASS_BASE_URL || ''

export const isConfigured = () =>
  Boolean(process.env.SUREPASS_BASE_URL && process.env.SUREPASS_TOKEN)

const getSdkBaseUrl = () =>
  process.env.SUREPASS_SDK_BASE_URL || DEFAULT_SUREPASS_SDK_BASE_URL

const getTimeoutMs = () =>
  Number(process.env.SUREPASS_TIMEOUT_MS) || DEFAULT_SUREPASS_TIMEOUT_MS

const isRetriableNetworkError = (error) => {
  if (error.response) {
    return false
  }
  const code = error.code || error.constructor?.name || ''
  return ['ECONNABORTED', 'ETIMEDOUT', 'ENETUNREACH', 'ECONNRESET', 'ERR_NETWORK', 'EAI_AGAIN'].includes(code)
}

// Single low-level request with 1 automatic retry on 5xx / timeout / network.
const surepassRequest = async ({ method, path, body }) => {
  const timeoutMs = getTimeoutMs()
  const token = process.env.SUREPASS_TOKEN

  const buildConfig = () => ({
    method,
    url: `${getBaseUrl()}${path}`,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { data: body } : {}),
    timeout: timeoutMs,
    validateStatus: () => true,
  })

  let lastError = null
  for (let attempt = 0; attempt <= SUREPASS_MAX_AUTO_RETRIES; attempt += 1) {
    try {
      const response = await axios(buildConfig())
      if (response.status >= 500) {
        // Transient provider/server error - leave it to the retry loop.
        lastError = response
        continue
      }
      return response
    } catch (error) {
      safeLog.warn(`[SUREPASS] Request attempt ${attempt} failed on ${method} ${path}`, {
        code: error.code,
        message: error.message,
        hasResponse: !!error.response,
        providerStatus: error.response?.status,
      })
      if (isRetriableNetworkError(error) && attempt < SUREPASS_MAX_AUTO_RETRIES) {
        lastError = error
        continue
      }
      throw toNetworkError(error)
    }
  }

  const finalResponse = lastError
  safeLog.error(`[SUREPASS] Server error on ${method} ${path} after retry: HTTP ${finalResponse?.status}`)
  throw new AadhaarProviderError({
    errorCode: SUREPASS_ERROR_CODES.PROVIDER_ERROR,
    message: finalResponse?.status >= 500
      ? 'Surepass is temporarily unavailable. Please retry.'
      : 'Surepass request failed after retries.',
    httpStatus: 502,
  })
}

const toNetworkError = (error) => {
  const isTimeout = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT'
  return new AadhaarProviderError({
    errorCode: isTimeout ? SUREPASS_ERROR_CODES.TIMEOUT : SUREPASS_ERROR_CODES.NETWORK,
    message: isTimeout
      ? 'Surepass did not respond in time. Please retry.'
      : 'Could not reach the verification service. Check your connection.',
    httpStatus: 502,
  })
}

const mapHttpError = (httpStatus, body, step) => {
  const message = body?.message

  if (httpStatus === 401 || httpStatus === 403) {
    return new AadhaarProviderError({
      errorCode: SUREPASS_ERROR_CODES.AUTH_FAILED,
      message: 'Aadhaar verification service authentication failed. Please retry.',
      httpStatus: 502, // never leak provider 401/403 (frontend reserves them for logout)
      step,
    })
  }

  if (httpStatus === 429) {
    return new AadhaarProviderError({
      errorCode: SUREPASS_ERROR_CODES.RATE_LIMITED,
      message: 'Too many requests. Please wait a moment and try again.',
      httpStatus: 429,
      step,
    })
  }

  if (httpStatus === 404) {
    return new AadhaarProviderError({
      errorCode: SUREPASS_ERROR_CODES.SESSION_NOT_FOUND,
      message: message || 'DigiLocker session not found. Please start a new verification.',
      httpStatus: 404,
      step,
    })
  }

  if (httpStatus === 422) {
    return new AadhaarProviderError({
      errorCode: SUREPASS_ERROR_CODES.VERIFICATION_FAILED,
      message: message || 'Aadhaar verification failed. Please try again.',
      httpStatus: 422,
      step,
    })
  }

  if (httpStatus >= 500) {
    return new AadhaarProviderError({
      errorCode: SUREPASS_ERROR_CODES.PROVIDER_ERROR,
      message: message || 'Surepass is temporarily unavailable. Please retry.',
      httpStatus: 502,
      step,
    })
  }

  return new AadhaarProviderError({
    errorCode: SUREPASS_ERROR_CODES.BAD_REQUEST,
    message: message || `Surepass rejected the request (HTTP ${httpStatus}).`,
    httpStatus: httpStatus || 502,
    step,
  })
}

const assertSuccess = (response, step) => {
  if (response.status >= 200 && response.status < 300 && response.data?.success !== false) {
    return response.data.data
  }
  throw mapHttpError(response.status, response.data, step)
}

/**
 * POST /api/v1/digilocker/initialize
 * Per the official SDK docs the response is { client_id, token, expiry_seconds };
 * the user-facing DigiLocker URL is built from the token (see buildSdkUrl).
 * Returns { clientId, token, url, expirySeconds }.
 */
export const initialize = async ({ redirectUrl, logoUrl }) => {
  const data = {
    signup_flow: true,
    skip_main_screen: false,
  }
  // The posted redirect_url is embedded into the returned token; the hosted
  // DigiLocker SDK page reads it from the token and navigates the user back
  // to it after a successful share. Without it, the SDK page shows
  // "Documents Shared Successfully!" but never leaves (redirect stuck).
  if (redirectUrl) {
    data.redirect_url = redirectUrl
  }
  const logo = logoUrl || process.env.LOGO_URL
  if (logo) {
    data.logo_url = logo
  }

  const wireBody = { data }
  const response = await surepassRequest({
    method: 'post',
    path: '/api/v1/digilocker/initialize',
    body: wireBody,
  })

  const init = assertSuccess(response, 'initialize')
  if (!init?.client_id || !init?.token) {
    throw new AadhaarProviderError({
      errorCode: SUREPASS_ERROR_CODES.INCOMPLETE,
      message: 'Surepass did not return a usable DigiLocker session.',
      httpStatus: 502,
      step: 'initialize',
    })
  }

  const url = buildSdkUrl(init.token, redirectUrl)

  return {
    clientId: init.client_id,
    token: init.token,
    url,
    expirySeconds: Number(init.expiry_seconds) || 600,
  }
}

// The official web SDK points the browser at digilocker-sdk.notbot.in using the
// init token. gateway is derived from the API base URL (UAT = sandbox).
const buildSdkUrl = (token, origin) => {
  const env = getBaseUrl().includes('sandbox') ? 'sandbox' : 'production'
  const query = new URLSearchParams({
    gateway: env,
    type: 'digilocker',
    token,
    auth_type: 'web',
    ...(origin ? { origin: `${origin}` } : {}),
  })
  return `${getSdkBaseUrl()}/?${query.toString()}`
}

/**
 * GET /api/v1/digilocker/status/{client_id}
 * Returns { status, completed, failed, aadhaarLinked, errorDescription }.
 */
export const getStatus = async (clientId) => {
  const response = await surepassRequest({
    method: 'get',
    path: `/api/v1/digilocker/status/${encodeURIComponent(clientId)}`,
  })

  const data = assertSuccess(response, 'status')
  if (!data) {
    throw new AadhaarProviderError({
      errorCode: SUREPASS_ERROR_CODES.INCOMPLETE,
      message: 'Surepass did not return a DigiLocker status for this session.',
      httpStatus: 502,
      step: 'status',
    })
  }

  const isCompleted = data.status === 'completed' || data.completed === true
  return {
    status: data.status || 'pending',
    completed: isCompleted,
    failed: data.failed === true || data.status === 'failed',
    // Once status=completed the session is usable; only an explicit
    // `aadhaar_linked: false` should block the download step.
    aadhaarLinked: isCompleted ? data.aadhaar_linked !== false : data.aadhaar_linked === true,
    errorDescription: data.error_description || null,
  }
}

/**
 * GET /api/v1/digilocker/download-aadhaar/{client_id}
 * Returns normalized KYC: { clientId, name, dob, gender, mobileNumber,
 * maskedAadhaar, address, profileImage, xmlUrl }.
 */
// Flattens the provider's nested address block, tolerating both the short
// and long key spellings Surepass uses across versions.
const normalizeAddress = (address, fullAddress) => ({
  house: address.house || null,
  street: address.street || null,
  locality: address.loc || address.locality || null,
  vtc: address.vtc || null,
  subDistrict: address.subdist || address.subDistrict || null,
  district: address.dist || address.district || null,
  state: address.state || null,
  postOffice: address.po || address.post_office || null,
  country: address.country || null,
  fullAddress: fullAddress || null,
})

const normalizeKyc = (data, clientId, meta, xmlData, maskedAadhaar, address) => ({
  clientId: data?.client_id || clientId,
  name: xmlData.full_name || meta.name || null,
  dob: xmlData.dob || meta.dob || null,
  gender: xmlData.gender || meta.gender || null,
  mobileNumber: meta.mobile_number || null,
  maskedAadhaar,
  address,
  profileImage: xmlData.profile_image || null,
  xmlUrl: data?.xml_url || null,
})

export const downloadAadhaar = async (clientId) => {
  const response = await surepassRequest({
    method: 'get',
    path: `/api/v1/digilocker/download-aadhaar/${encodeURIComponent(clientId)}`,
  })

  const data = assertSuccess(response, 'download')
  const meta = data?.digilocker_metadata || {}
  const xmlData = data?.aadhaar_xml_data || {}
  const address = xmlData?.address || {}

  const maskedAadhaar = xmlData?.masked_aadhaar || null
  if (!maskedAadhaar) {
    throw new AadhaarProviderError({
      errorCode: SUREPASS_ERROR_CODES.INCOMPLETE,
      message: 'Surepass did not return the Aadhaar details. Please retry.',
      httpStatus: 502,
      step: 'download',
    })
  }

  return normalizeKyc(
    data,
    clientId,
    meta,
    xmlData,
    maskedAadhaar,
    normalizeAddress(address, xmlData.full_address),
  )
}

export default {
  name: 'SUREPASS',
  isConfigured,
  initialize,
  getStatus,
  downloadAadhaar,
}
