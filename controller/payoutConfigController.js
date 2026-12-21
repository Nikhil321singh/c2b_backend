import { safeLog } from '../utils/piiMasking.js'
import {
  PayoutConfigError,
  getCompanyPayoutConfig,
  updateCompanyPayoutConfig,
  getStorePayoutConfig,
  updateStorePayoutConfig,
} from '../services/payoutConfigService.js'
import { PayoutLimitError } from '../services/payoutLimit/common.js'
import { getStoreLimit, listHistory, listStoreLimits, setStoreLimit } from '../services/payoutLimit/admin.js'
import {
  cancelRequest,
  decideRequest,
  listRequests,
  raiseRequest,
} from '../services/payoutLimit/requests.js'
import {
  cancelCeilingRequest,
  getStoreCeilingStatus,
  raiseCeilingRequest,
  rejectCeilingRequest,
} from '../services/payoutCeiling/requests.js'

const handleError = (res, error, fallbackMessage) => {
  if (error instanceof PayoutConfigError || error instanceof PayoutLimitError) {
    return res
      .status(error.statusCode)
      .json({ success: false, message: error.message })
  }
  safeLog.error(fallbackMessage, error)
  return res.status(500).json({ success: false, message: fallbackMessage })
}

const handle = (fallbackMessage, work) => async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await work(req) })
  } catch (error) {
    return handleError(res, error, fallbackMessage)
  }
}

const getCompany = async (req, res) => {
  try {
    const data = await getCompanyPayoutConfig({
      actorId: req.userId,
      companyId: req.query.companyId,
    })
    return res.status(200).json({ success: true, data })
  } catch (error) {
    return handleError(res, error, 'Unable to load company payout configuration')
  }
}

const updateCompany = async (req, res) => {
  try {
    const data = await updateCompanyPayoutConfig({
      actorId: req.userId,
      companyId: req.body.companyId,
      settings: req.body.buybackPayoutSettings || req.body.settings || req.body,
    })
    return res.status(200).json({ success: true, data })
  } catch (error) {
    return handleError(res, error, 'Unable to update company payout configuration')
  }
}

// The store's HSBC payout limit rides along with its payout settings. A failure
// to read the limit never breaks the payout settings response.
const readLimitQuietly = async (actorId, storeId) => {
  try {
    return await getStoreLimit({ actorId, storeId })
  } catch (error) {
    if (!(error instanceof PayoutLimitError)) {
      safeLog.error('Unable to load the payout limit', { message: error?.message })
    }
    return null
  }
}

const getStore = async (req, res) => {
  try {
    const data = await getStorePayoutConfig({
      actorId: req.userId,
      storeId: req.params.storeId,
    })
    data.payoutLimit = await readLimitQuietly(req.userId, req.params.storeId)
    return res.status(200).json({ success: true, data })
  } catch (error) {
    return handleError(res, error, 'Unable to load store payout configuration')
  }
}

const hasOwn = (body, key) => Object.prototype.hasOwnProperty.call(body || {}, key)

// Without a payoutLimit block this is the original payout settings update.
// With one, Super Admin saves the limit (reason + effective date required),
// and the payout settings only when they are sent too.
const updateStore = async (req, res) => {
  try {
    const body = req.body || {}
    if (!hasOwn(body, 'payoutLimit')) {
      const configOnly = await updateStorePayoutConfig({
        actorId: req.userId,
        storeId: req.params.storeId,
        settings: body.payoutSettings || body.settings || body,
      })
      return res.status(200).json({ success: true, data: configOnly })
    }

    const { view, changed } = await setStoreLimit({
      actorId: req.userId,
      storeId: req.params.storeId,
      body: { ...(body.payoutLimit || {}), reason: body.reason, effectiveDate: body.effectiveDate },
      req,
    })
    const settings = body.payoutSettings || body.settings
    const data = settings
      ? await updateStorePayoutConfig({ actorId: req.userId, storeId: req.params.storeId, settings })
      : { storeId: view.storeId, storeName: view.storeName }
    data.payoutLimit = { ...view, changed }
    return res.status(200).json({ success: true, data })
  } catch (error) {
    return handleError(res, error, 'Unable to update store payout configuration')
  }
}

export default {
  getCompany,
  updateCompany,
  getStore,
  updateStore,
  listStoreLimits: handle('Unable to load payout limits', (req) =>
    listStoreLimits({ actorId: req.userId, query: req.query }),
  ),
  limitHistory: handle('Unable to load the payout limit history', (req) =>
    listHistory({ actorId: req.userId, storeId: req.params.storeId, query: req.query }),
  ),
  listLimitRequests: handle('Unable to load limit requests', (req) =>
    listRequests({ actorId: req.userId, query: req.query }),
  ),
  raiseLimitRequest: handle('Unable to raise the limit request', (req) =>
    raiseRequest({ actorId: req.userId, body: req.body }),
  ),
  decideLimitRequest: handle('Unable to update the limit request', (req) =>
    decideRequest({ actorId: req.userId, requestId: req.params.id, body: req.body }),
  ),
  cancelLimitRequest: handle('Unable to cancel the limit request', (req) =>
    cancelRequest({ actorId: req.userId, requestId: req.params.id }),
  ),
  storeCeilingStatus: handle('Unable to load the ceiling request', (req) =>
    getStoreCeilingStatus({ actorId: req.userId, storeId: req.params.storeId }),
  ),
  raiseCeilingRequest: handle('Unable to raise the ceiling request', (req) =>
    raiseCeilingRequest({ actorId: req.userId, body: req.body }),
  ),
  rejectCeilingRequest: handle('Unable to reject the ceiling request', (req) =>
    rejectCeilingRequest({ actorId: req.userId, requestId: req.params.id, body: req.body }),
  ),
  cancelCeilingRequest: handle('Unable to cancel the ceiling request', (req) =>
    cancelCeilingRequest({ actorId: req.userId, requestId: req.params.id }),
  ),
}
