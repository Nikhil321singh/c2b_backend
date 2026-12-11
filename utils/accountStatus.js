// Active / inactive user accounts. Every user is active unless an
// administrator turns them off (users.status === false). An inactive user
// cannot log in, refresh a session or call the API.
export const ACCOUNT_INACTIVE_CODE = 'ACCOUNT_INACTIVE'
export const ACCOUNT_INACTIVE_MESSAGE =
  'Your account is inactive. Please contact your administrator to activate it.'

// Missing status (older users) counts as active.
export const isInactiveUser = (user) => user?.status === false

export const inactiveAccountBody = () => ({
  success: false,
  code: ACCOUNT_INACTIVE_CODE,
  message: ACCOUNT_INACTIVE_MESSAGE,
  // The login pages read "error".
  error: ACCOUNT_INACTIVE_MESSAGE,
})

// The "status" value sent by the edit form: true / false (or "true" /
// "false"). Anything else is invalid (undefined).
export const readStatusValue = (value) => {
  if (value === true || value === 'true') {
    return true
  }
  if (value === false || value === 'false') {
    return false
  }
  return undefined
}
