// Roles, field selections and messages shared by the user registry
// controller and its edit-user helpers.

export const ISE = 'Internal Server Error'

export const roleSaleUser = 'Sale User'
export const roleSales = 'Sales'
export const roleTechnician = 'Technician'
export const roleManager = 'Manager'
export const roleAdmin = 'Admin'
export const roleAdminManager = 'Admin Manager'
export const roleCompanyAdmin = 'Company Admin'
export const roleStoreAdmin = 'Store Admin'
export const roleAccountsUser = 'Accounts User'
export const superAdmin = 'Super Admin'
export const roleSubAdmin = 'Sub Admin'

export const PASSWORD_MIN_LENGTH = 6
export const BULK_PASSWORD_MIN_LENGTH = 6

// Query field selections (used multiple times)
export const SELECT_ROLE_COMPANY = 'role companyId assignedCompanies'
export const SELECT_COMPANY_ROLE = 'companyId role assignedCompanies'
export const SELECT_COMPANY_CREATED_BY = 'companyId createdBy role'
export const SELECT_USER_SCOPE = 'role storeId companyId assignedStores assignedCompanies'
export const USER_ROLES = [
  roleAdminManager,
  roleTechnician,
  roleSaleUser,
  roleAdmin,
  roleCompanyAdmin,
  roleManager,
  roleSales,
  roleStoreAdmin,
  roleAccountsUser,
  roleSubAdmin,
]

// Roles with assigned stores (for filtering)
export const ROLES_WITH_ASSIGNED_STORES = [
  roleAdminManager,
  roleTechnician,
  roleManager,
]

// Error messages
export const ERROR_MSGS = {
  INVALID_COMPANY_ID: 'Invalid companyId format',
  FORBIDDEN_DIFFERENT_COMPANY:
    'Forbidden: Cannot search users from another company',
  NOT_ASSIGNED_TO_STORE: 'User not assigned to a store.',
  FORBIDDEN_USER_NOT_FOUND: 'Forbidden: User not found.',
  ACCOUNTS_USER_SUPER_ADMIN_ONLY:
    'Only Super Admin can create, change or assign the Accounts User role',
  SUB_ADMIN_SUPER_ADMIN_ONLY:
    'Only Super Admin can create, change or assign the Sub Admin role',
  SUB_ADMIN_COMPANIES_REQUIRED: 'Choose at least one company for the Sub Admin',
  SUB_ADMIN_COMPANY_NOT_FOUND: 'One or more of the chosen companies do not exist',
  OTHER_COMPANY: 'You can only manage users of the companies assigned to you',
  USER_NOT_FOUND: 'User not found',
}
