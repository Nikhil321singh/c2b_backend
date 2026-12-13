// Emails and receipt PDF for store payment requests.
import usersModel from '../../models/UsersModel.js'
import storeModel from '../../models/storeModel.js'
import companyModel from '../../models/companyModel.js'
import transporter from '../../utils/transporter.js'
import { ROLES } from '../../middlewares/rbac.js'
import { safeLog } from '../../utils/piiMasking.js'
import { createPdfBuffer, uploadPdfToS3 } from '../../utils/invoiceHelpers.js'
import { STORE_PAYMENT_MODES, escapeHtml } from './common.js'

export const sendWithRetries = async (mailOptions, maxAttempts = 3) => {
  let lastError
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const info = await transporter.sendMail(mailOptions)
      return { delivered: true, attempts: attempt, messageId: info.messageId }
    } catch (error) {
      lastError = error
      safeLog.error(`Store payment email attempt ${attempt} failed`, error)
    }
  }
  return {
    delivered: false,
    attempts: maxAttempts,
    error: lastError?.message || 'Email delivery failed',
  }
}

const resolvePaidRecipients = async (lot) => {
  const [store, company, managers, companyAdmins] =
    await Promise.all([
      storeModel.findById(lot.storeId).lean(),
      companyModel.findById(lot.companyId).lean(),
      usersModel
        .find({
          companyId: lot.companyId,
          role: ROLES.MANAGER,
          status: true,
          $or: [{ storeId: lot.storeId }, { assignedStores: lot.storeId }],
        })
        .select('email')
        .lean(),
      usersModel
        .find({
          companyId: lot.companyId,
          role: ROLES.COMPANY_ADMIN,
          status: true,
        })
        .select('email')
        .lean(),
    ])
  const managerEmails = managers.map((user) => user.email)
  const recipients =
    lot.paymentMode === STORE_PAYMENT_MODES.MANAGER_FUNDS
      ? managerEmails
      : [
          store?.email,
          ...managerEmails,
          ...companyAdmins.map((user) => user.email),
        ]
  return {
    recipients: [
      ...new Set(recipients.map((email) => String(email || '').trim()).filter(Boolean)),
    ],
    store,
    company,
  }
}

export const sendPaidNotification = async (lot) => {
  const { recipients, store, company } = await resolvePaidRecipients(lot)
  if (recipients.length === 0) {
    return { delivered: false, attempts: 0, error: 'No recipients configured', recipients }
  }
  const modeText =
    lot.paymentMode === STORE_PAYMENT_MODES.MANAGER_FUNDS
      ? 'paid by the account manager and recorded for reimbursement'
      : 'processed through company accounts'
  const delivery = await sendWithRetries({
    from: process.env.MAIL,
    to: recipients,
    subject: `GREST store payment completed - ${lot.uniqueCode}`,
    html: `
      <p>Store payment <strong>${escapeHtml(lot.uniqueCode)}</strong> has been ${modeText}.</p>
      <p>Company: <strong>${escapeHtml(company?.name)}</strong></p>
      <p>Store: <strong>${escapeHtml(store?.storeName)}</strong></p>
      <p>Devices: <strong>${Number(lot.totalDevice)}</strong></p>
      <p>Amount: <strong>₹${Number(lot.totalAmount).toFixed(2)}</strong></p>
      <p>Reference: <strong>${escapeHtml(lot.paymentReference || 'Not provided')}</strong></p>
      ${lot.paymentReceipt ? `<p><a href="${escapeHtml(lot.paymentReceipt)}">View receipt</a></p>` : ''}
    `,
  })
  return { ...delivery, recipients }
}

export const generateStorePaymentReceipt = async (lot) => {
  const [store, company] = await Promise.all([
    storeModel.findById(lot.storeId).lean(),
    companyModel.findById(lot.companyId).lean(),
  ])
  const html = `
    <!doctype html>
    <html>
      <head><meta charset="utf-8"><title>Store Payment Receipt</title></head>
      <body style="font-family: Arial, sans-serif; padding: 32px; color: #222">
        <h1 style="color: #ed174c">GREST Store Payment Receipt</h1>
        <p>Request: <strong>${escapeHtml(lot.uniqueCode)}</strong></p>
        <p>Company: <strong>${escapeHtml(company?.name)}</strong></p>
        <p>Store: <strong>${escapeHtml(store?.storeName)}</strong></p>
        <p>Devices: <strong>${Number(lot.totalDevice)}</strong></p>
        <p>Amount: <strong>₹${Number(lot.totalAmount).toFixed(2)}</strong></p>
        <p>Payment mode: <strong>${escapeHtml(lot.paymentMode)}</strong></p>
        <p>Payment reference: <strong>${escapeHtml(lot.paymentReference || 'Not provided')}</strong></p>
        <p>Paid at: <strong>${new Date(lot.paidAt).toISOString()}</strong></p>
        <p>This receipt was generated automatically by GREST.</p>
      </body>
    </html>
  `
  const pdfBuffer = await createPdfBuffer(html)
  return uploadPdfToS3(pdfBuffer, `store-payment-${lot.uniqueCode}`)
}
