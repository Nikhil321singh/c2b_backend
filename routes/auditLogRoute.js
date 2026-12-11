import express from 'express'
import auditLogController from '../controller/auditLogController.js'
import verifyToken from '../middlewares/authJwt.js'
import { checkRole, ROLES } from '../middlewares/rbac.js'

const auditLogRoute = express.Router()

// GET /api/audit-log?entityType=user&entityId=<id>&page=1&limit=20
auditLogRoute.get(
  '/',
  verifyToken,
  checkRole([ROLES.SUPER_ADMIN, ROLES.SUB_ADMIN, ROLES.COMPANY_ADMIN, ROLES.ADMIN_MANAGER]),
  auditLogController.list,
)

export default auditLogRoute
