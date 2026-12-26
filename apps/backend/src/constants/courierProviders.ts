export const KNOWN_COURIER_PROVIDERS = [
  'delhivery',
  'shipway',
  'xpressbees',
  'ekart',
  'shipmozo',
  'shiprocket',
  'truxcargo',
  'icarry',
  'quickpost',
] as const

export const ADMIN_SUPPORTED_COURIER_PROVIDERS = [
  'delhivery',
  'ekart',
  'xpressbees',
  'shipmozo',
  'shiprocket',
  'truxcargo',
  'icarry',
  'quickpost',
] as const

export type KnownCourierProvider = (typeof KNOWN_COURIER_PROVIDERS)[number]
