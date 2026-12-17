import cron from 'node-cron'
import AadhaarVerification from '../models/AadhaarVerification.js'
import { safeLog } from './piiMasking.js'

/**
 * Surepass Aadhaar verification expiry cron.
 *
 * Cron job name: Surepassadharverifcation
 *
 * Runs on a configurable schedule (AADHAAR_EXPIRY_CRON, default every 5
 * minutes, Asia/Kolkata) and moves any AadhaarVerification record that was INITIATED
 * but never completed into EXPIRED so stale DigiLocker sessions are cleaned up.
 */

export const CRON_JOB_NAME = 'Surepassadharverifcation'

let cronJob = null

export const expireStaleAadhaarVerifications = async () => {
  try {
    const now = new Date()
    const result = await AadhaarVerification.updateMany(
      { status: 'INITIATED', expiresAt: { $lt: now } },
      {
        $set: {
          status: 'EXPIRED',
          errorCode: 'AADHAAR_SESSION_EXPIRED',
          errorMessage: 'Verification session expired. Please start again.',
        },
      }
    )
    if (result.modifiedCount > 0) {
      safeLog.info(`[${CRON_JOB_NAME}] Expired ${result.modifiedCount} stale Aadhaar verification session(s)`)
    }
  } catch (error) {
    safeLog.error(`[${CRON_JOB_NAME}] Failed to expire stale Aadhaar verifications: ${error.message}`)
  }
}

export const startSurepassAadhaarVerificationCron = () => {
  if (cronJob) {
    safeLog.warn(`[${CRON_JOB_NAME}] Cron already running, skipping`)
    return null
  }

  const expression = process.env.AADHAAR_EXPIRY_CRON || '*/5 * * * *'
  const timezone = process.env.TIMEZONE || 'Asia/Kolkata'

  cronJob = cron.schedule(
    expression,
    () => {
      expireStaleAadhaarVerifications()
    },
    {
      name: CRON_JOB_NAME,
      timezone,
    }
  )

  safeLog.info(`[${CRON_JOB_NAME}] Cron started (${expression})`)
  return cronJob
}

export const stopSurepassAadhaarVerificationCron = () => {
  if (cronJob) {
    if (cronJob.stop) {
      cronJob.stop()
    }
    cronJob = null
    safeLog.info(`[${CRON_JOB_NAME}] Cron stopped`)
  }
}
