import axios from 'axios'
import { createHash } from 'crypto'
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  SQL,
  sql,
} from 'drizzle-orm'
import { DelhiveryManifestError, HttpError } from '../../utils/classes'
import {
  DELHIVERY_ALLOWED_COURIER_IDS,
  getDelhiveryShippingModeByCourierId,
  isSupportedDelhiveryCourierId,
  normalizeCourierId,
} from '../../utils/delhiveryCourier'
import { getBucketName } from '../../utils/functions'
import { db } from '../client'
import { b2b_orders } from '../schema/b2bOrders'
import { b2c_orders } from '../schema/b2cOrders'
import { invoicePreferences } from '../schema/invoicePreferences'
import { tracking_events } from '../schema/trackingEvents'
// import { shippingRate, shippingRateCard } from '../schema/shippingRateCard'
import { sendWebhookEvent } from '../../services/webhookDelivery.service'
import { users } from '../schema/users'
import { wallets, walletTransactions } from '../schema/wallet'
import dayjs from 'dayjs'
import { computeRovChargeForOrder } from './insurance.service'
import {
  formatPickupAddress,
  loadInvoiceAssets,
  normalizePickupDetails,
} from './invoiceHelpers'
import { generateInvoicePDF, Product } from './invoice.service'
import { loadPlatformLogoDataUrl } from './platformLogo.service'
import { presignDownload, presignUpload } from './upload.service'
import { createWalletTransaction } from './wallet.service'
import { walletOfUser } from './walletTopupService'
import { resolveInvoiceNumber } from './invoiceNumber.service'

import * as dotenv from 'dotenv'
import { PgTransaction } from 'drizzle-orm/pg-core'
import path from 'path'
import PdfPrinter from 'pdfmake'
import {
  requireMerchantOrderReadiness,
  requireMerchantOrderReadinessWithOptions,
} from '../../utils/merchantReadiness'
import { courierPriorityProfiles } from '../schema/courierPriority'
import { couriers } from '../schema/couriers'
import { locations } from '../schema/locations'
import { addresses, pickupAddresses } from '../schema/pickupAddresses'
import { plans } from '../schema/plans'
import { shippingRates } from '../schema/shippingRates'
import { userPlans } from '../schema/userPlans'
import { userProfiles } from '../schema/userProfile'
import { b2bPincodes, b2bZoneToZoneRates, zones } from '../schema/zones'
import { calculateB2BRate } from './b2bAdmin.service'
import { DelhiveryService } from './couriers/delhivery.service'
import { EkartService } from './couriers/ekart.service'
import { IcarryService } from './couriers/icarry.service'
import { ShiprocketCourierService } from './couriers/shiprocket.service'
import {
  ShipmozoPushOrderRequest,
  ShipmozoService,
} from './couriers/shipmozo.service'
import { TruxcargoService } from './couriers/truxcargo.service'
import { QuickpostService, quickpostLocalCourierId, type QuickpostRate } from './couriers/quickpost.service'
import { syncQuickpostCouriers } from './couriers/quickpostCatalog.service'
import { XpressbeesService } from './couriers/xpressbees.service'
import { calculateOrderWeights } from './courierWeightCalculation.service'
import { generateLabelForOrder } from './generateCustomLabelService'
import {
  computeB2CRateCardCharge,
  fetchResolvedB2CRateCards,
  findMatchingSlabIndex,
  formatCourierSlabDisplayName,
  normalizeB2CShippingMode,
} from './b2cRateCard.service'
import { calculateFreight } from './pricing/chargeableFreight'
import { SHIPROCKET_COURIER_SEEDS } from '../../constants/shiprocketCouriers'
import { TRUXCARGO_COURIER_SEEDS } from '../../constants/truxcargoCouriers'
import { ICARRY_COURIER_SEEDS } from '../../constants/icarryCouriers'
import { getEffectiveCourierConfig, IcarryConfig, QuickpostConfig } from './courierCredentials.service'
import {
  normalizeAwb,
  normalizeOrderNumber,
  normalizePhoneDigits,
  normalizeTrackingStatusCode,
  resolveTrackingProviderKey,
} from '../../utils/tracking'

// Load correct .env based on NODE_ENV
const env = process.env.NODE_ENV || 'development'
dotenv.config({ path: path.resolve(__dirname, `../../.env.${env}`) })

const pdfFonts = {
  Helvetica: {
    normal: 'Helvetica',
    bold: 'Helvetica-Bold',
    italics: 'Helvetica-Oblique',
    bolditalics: 'Helvetica-BoldOblique',
  },
}

const MAX_MANIFEST_RETRY_ATTEMPTS = 3
const ORIGINAL_WALLET_DEBIT_REASONS = ['B2C Prepaid Order Payment', 'B2C COD Service Charges']

const loadManifestBranding = async () => {
  const logoDataUrl = await loadPlatformLogoDataUrl()
  const images: Record<string, string> = {}

  if (logoDataUrl?.startsWith('data:image/')) {
    images.platformLogo = logoDataUrl
  }

  return {
    images: Object.keys(images).length ? images : undefined,
    header: images.platformLogo
      ? {
          columns: [
            { image: 'platformLogo', width: 84, alignment: 'left' },
            {
              text: 'Manifest',
              fontSize: 16,
              bold: true,
              alignment: 'right',
              margin: [0, 10, 0, 0],
            },
          ],
          margin: [0, 0, 0, 14],
        }
      : {
          text: 'Manifest',
          fontSize: 16,
          bold: true,
          alignment: 'center',
          margin: [0, 0, 0, 10],
        },
  }
}

const truncateColumnValue = (value: string, maxLength = 255) => {
  if (value.length <= maxLength) return value
  return `${value.slice(0, Math.max(0, maxLength - 3))}...`
}

const getErrorStatusCode = (error: any, fallback = 500) =>
  typeof error?.statusCode === 'number' ? error.statusCode : fallback

const getUserFacingManifestError = (
  error: any,
  fallback = 'Failed to generate manifest. Please try again.',
) => {
  const rawMessage = typeof error?.message === 'string' ? error.message.trim() : ''
  if (!rawMessage) {
    return fallback
  }

  if (/non serviceable pincode/i.test(rawMessage)) {
    return rawMessage
  }

  if (/destination pincode .* not serviceable/i.test(rawMessage)) {
    return rawMessage
  }

  if (/pickup pincode .* not serviceable/i.test(rawMessage)) {
    return rawMessage
  }

  if (/invoice_number/i.test(rawMessage) || /hsn/i.test(rawMessage)) {
    return rawMessage
  }

  return rawMessage
}

const summarizeManifestRefs = (values: Array<string | null | undefined>, maxVisible = 5) => {
  const normalized = values.map((value) => String(value ?? '').trim()).filter(Boolean)
  if (normalized.length <= maxVisible) {
    return normalized.join(', ')
  }

  return `${normalized.slice(0, maxVisible).join(', ')} +${normalized.length - maxVisible} more`
}

const getManifestFailureRefundReason = (orderNumber: string | null | undefined) =>
  `Refund for manifest failed order #${String(orderNumber || '').trim() || 'unknown'}`

const isProductionEnvironment = () => {
  const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase()
  const appEnv = String(process.env.APP_ENV || '').trim().toLowerCase()
  return nodeEnv === 'production' || appEnv === 'production'
}

const isShipmozoLiveBookingAllowedInCurrentEnvironment = () => {
  const disabled =
    String(process.env.SHIPMOZO_DISABLE_LIVE_BOOKING || '').trim().toLowerCase() === 'true'
  if (disabled) return false

  if (isProductionEnvironment()) return true
  const legacyOverride =
    String(process.env.SHIPMOZO_ALLOW_LIVE_BOOKING_IN_TEST || '').trim().toLowerCase() === 'true'
  const nonProdOverride =
    String(process.env.SHIPMOZO_ALLOW_LIVE_BOOKING_NON_PROD || '').trim().toLowerCase() ===
    'true'
  const genericOverride =
    String(process.env.SHIPMOZO_ALLOW_LIVE_BOOKING || '').trim().toLowerCase() === 'true'
  if (legacyOverride || nonProdOverride || genericOverride) return true

  const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase()
  const appEnv = String(process.env.APP_ENV || '').trim().toLowerCase()
  const isCi = String(process.env.CI || '').trim().toLowerCase() === 'true'
  const isTestLike = nodeEnv === 'test' || appEnv === 'test' || isCi
  return !isTestLike
}

const normalizeIntegrationTypeAlias = (value?: string | null) => {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
  if (!normalized) return ''
  if (normalized === 'icaarry') return 'icarry'
  return normalized
}

const normalizeCountryIso2 = (value?: string | null) => {
  const normalized = String(value || '').trim().toUpperCase()
  if (!normalized || ['INDIA', 'IN', 'IND'].includes(normalized)) return 'IN'
  return normalized.length === 2 ? normalized : normalized.slice(0, 2)
}

const resolveIndianStateCode = (value?: string | null) => {
  const normalized = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/&/g, 'AND')
    .replace(/[^A-Z ]+/g, ' ')
    .replace(/\s+/g, ' ')
  if (/^[A-Z]{2}$/.test(normalized)) return normalized

  const stateCodes: Record<string, string> = {
    'ANDHRA PRADESH': 'AP',
    'ARUNACHAL PRADESH': 'AR',
    ASSAM: 'AS',
    BIHAR: 'BR',
    CHHATTISGARH: 'CG',
    CHATTISGARH: 'CG',
    GOA: 'GA',
    GUJARAT: 'GJ',
    HARYANA: 'HR',
    'HIMACHAL PRADESH': 'HP',
    'JAMMU AND KASHMIR': 'JK',
    JHARKHAND: 'JH',
    KARNATAKA: 'KA',
    KERALA: 'KL',
    'MADHYA PRADESH': 'MP',
    MAHARASHTRA: 'MH',
    MANIPUR: 'MN',
    MEGHALAYA: 'ML',
    MIZORAM: 'MZ',
    NAGALAND: 'NL',
    ODISHA: 'OD',
    ORISSA: 'OD',
    PUNJAB: 'PB',
    RAJASTHAN: 'RJ',
    SIKKIM: 'SK',
    'TAMIL NADU': 'TN',
    TELANGANA: 'TS',
    TRIPURA: 'TR',
    'UTTAR PRADESH': 'UP',
    UTTARAKHAND: 'UK',
    UTTARANCHAL: 'UK',
    'WEST BENGAL': 'WB',
    DELHI: 'DL',
    'NEW DELHI': 'DL',
    'DELHI NCR': 'DL',
    CHANDIGARH: 'CH',
    PUDUCHERRY: 'PY',
    PONDICHERRY: 'PY',
    LADAKH: 'LA',
    LAKSHADWEEP: 'LD',
    'ANDAMAN AND NICOBAR ISLANDS': 'AN',
    'DADRA AND NAGAR HAVELI AND DAMAN AND DIU': 'DN',
    'DAMAN AND DIU': 'DD',
  }

  return stateCodes[normalized] || normalized.slice(0, 2)
}

const buildShipmozoDeferredManifestPayload = (params: ShipmentParams, providerCourierCost: number | null) => ({
  shipmentData: {
    provider: 'shipmozo',
    deferred_manifest: true,
    booking_state: 'pending_manifest',
  },
  shipmentMeta: {
    shipment_id: params.order_number,
    awb_number: undefined as string | undefined,
    courier_name:
      params.courier_partner || params.integration_type || 'Shipmozo (Pending Manifest)',
    courier_id: params.courier_id ? Number(params.courier_id) : null,
    label: undefined as string | undefined,
    manifest: undefined as string | undefined,
    courier_cost: providerCourierCost,
    sort_code: null as string | null,
  },
})

const normalizeShipmozoText = (value: unknown) => String(value ?? '').trim()

const normalizeShipmozoName = (value: unknown, fallback = 'Customer') => {
  const normalized = normalizeShipmozoText(value)
    .replace(/[^A-Za-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return normalized || fallback
}

const normalizeShipmozoWarehouseText = (value: unknown) =>
  normalizeShipmozoText(value).toLowerCase()

const isShipmozoInvalidWarehouseError = (message: unknown) =>
  typeof message === 'string' &&
  /selected\s+warehouse\s+id\s+is\s+invalid|warehouse\s+id\s+is\s+invalid/i.test(message)

const isShipmozoDuplicateOrderError = (message: unknown) =>
  typeof message === 'string' &&
  /already\s+exist|already\s+exists|duplicate\s+order|order\s+id.*exist/i.test(message)

const extractShipmozoOrderId = (response: any, fallbackOrderId?: string | null) =>
  normalizeShipmozoText(
    response?.data?.order_id ??
      response?.data?.reference_id ??
      response?.data?.refrence_id ??
      response?.order_id ??
      response?.reference_id ??
      response?.refrence_id ??
      fallbackOrderId,
  )

const normalizeShipmozoObjectKey = (value: unknown) =>
  normalizeShipmozoText(value).toLowerCase().replace(/[\s_-]+/g, '')

const findShipmozoValueByKeys = (
  source: any,
  keys: Set<string>,
  depth = 0,
): string => {
  if (source == null || depth > 6) return ''

  if (Array.isArray(source)) {
    for (const item of source) {
      const found = findShipmozoValueByKeys(item, keys, depth + 1)
      if (found) return found
    }
    return ''
  }

  if (typeof source !== 'object') return ''

  for (const [key, value] of Object.entries(source)) {
    if (!keys.has(normalizeShipmozoObjectKey(key))) continue
    if (value != null && typeof value !== 'object') {
      const normalized = normalizeShipmozoText(value)
      if (normalized) return normalized
    }
    const nested = findShipmozoValueByKeys(value, keys, depth + 1)
    if (nested) return nested
  }

  for (const value of Object.values(source)) {
    const found = findShipmozoValueByKeys(value, keys, depth + 1)
    if (found) return found
  }

  return ''
}

const SHIPMOZO_AWB_KEYS = new Set([
  'awb',
  'awbno',
  'awbnumber',
  'waybill',
  'waybillno',
  'waybillnumber',
  'trackingid',
  'trackingnumber',
  'lr',
  'lrnumber',
  'lrno',
  'docket',
  'docketnumber',
  'docketno',
  'consignmentnumber',
  'consignmentno',
  'airwaybill',
  'airwaybillno',
  'airwaybillnumber',
])

const SHIPMOZO_COURIER_NAME_KEYS = new Set([
  'courier',
  'couriername',
  'couriercompany',
  'couriercompanyservice',
  'carrier',
  'carriername',
  'shippingpartner',
  'shippingpartnername',
])

const extractShipmozoAwbNumber = (...sources: any[]) => {
  for (const source of sources) {
    const found = findShipmozoValueByKeys(source, SHIPMOZO_AWB_KEYS)
    if (found) return found
  }
  return ''
}

const extractShipmozoCourierName = (...sources: any[]) => {
  for (const source of sources) {
    const found = findShipmozoValueByKeys(source, SHIPMOZO_COURIER_NAME_KEYS)
    if (found) return found
  }
  return ''
}

const isShipmozoAlreadyAssignedError = (message: unknown) =>
  typeof message === 'string' &&
  /already\s+(assigned|allocated)|courier\s+already|awb\s+already|waybill\s+already/i.test(message)

const isShipmozoPickupAlreadyScheduledError = (message: unknown) =>
  typeof message === 'string' &&
  /already\s+(scheduled|manifested|picked|pickup)|pickup\s+already|manifest\s+already/i.test(message)

const normalizeShipmozoPositiveNumber = (value: unknown, fallback = 1) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const buildShipmozoProductDetail = (items: any[], fallbackAmount: unknown) => {
  const products = (Array.isArray(items) ? items : [])
    .map((item) => {
      const name = normalizeShipmozoText(item?.name || item?.productName || item?.title)
      const unitPrice = normalizeShipmozoPositiveNumber(item?.price || item?.unit_price, 1)
      return {
        name: name || 'Item',
        sku_number: normalizeShipmozoText(item?.sku || item?.sku_number),
        quantity: normalizeShipmozoPositiveNumber(item?.qty || item?.quantity, 1),
        discount: normalizeShipmozoText(item?.discount ?? ''),
        hsn: normalizeShipmozoText(item?.hsn || item?.hsnCode),
        unit_price: unitPrice,
        product_category: normalizeShipmozoText(item?.product_category) || 'Other',
      }
    })
    .filter((item) => item.name)

  if (products.length) return products

  return [
    {
      name: 'Item',
      sku_number: '',
      quantity: 1,
      discount: '',
      hsn: '',
      unit_price: normalizeShipmozoPositiveNumber(fallbackAmount, 1),
      product_category: 'Other',
    },
  ]
}

const findShipmozoWarehouseId = async ({
  shipmozo,
  pickup,
  explicitWarehouseId,
  excludeWarehouseId,
}: {
  shipmozo: ShipmozoService
  pickup?: any
  explicitWarehouseId?: string | number | null
  excludeWarehouseId?: string | number | null
}) => {
  const configuredDefaultWarehouseId = normalizeShipmozoText(
    await shipmozo.getDefaultWarehouseId(),
  )
  const explicitId = normalizeShipmozoText(explicitWarehouseId || pickup?.warehouse_id)
  const excludedId = normalizeShipmozoText(excludeWarehouseId)
  const pickupWarehouseName = normalizeShipmozoWarehouseText(
    pickup?.warehouse_name || pickup?.address_title || pickup?.name,
  )
  const pickupPincode = normalizeShipmozoText(pickup?.pincode)
  const pickupPhone = normalizePhoneDigits(pickup?.phone)

  let warehouses: any[] = []
  try {
    const response = await shipmozo.getWarehouses()
    warehouses = Array.isArray(response?.data) ? response.data : []
  } catch (warehouseErr: any) {
    console.warn(
      '⚠️ [Shipmozo] Failed to fetch warehouses while resolving warehouse_id:',
      warehouseErr?.message || warehouseErr,
    )
  }

  const usableWarehouses = warehouses.filter((warehouse) => {
    const id = normalizeShipmozoText(warehouse?.id)
    if (!id || id === excludedId) return false
    const status = normalizeShipmozoWarehouseText(warehouse?.status)
    return !status || status === 'active' || status === '1' || status === 'true'
  })

  const warehouseById = new Map(
    usableWarehouses.map((warehouse) => [normalizeShipmozoText(warehouse?.id), warehouse] as const),
  )

  if (explicitId && (warehouseById.has(explicitId) || warehouses.length === 0)) {
    return explicitId
  }

  if (pickupWarehouseName) {
    const matchedByName = usableWarehouses.find((warehouse) => {
      const name = normalizeShipmozoWarehouseText(warehouse?.name)
      const title = normalizeShipmozoWarehouseText(warehouse?.address_title)
      return (name && name === pickupWarehouseName) || (title && title === pickupWarehouseName)
    })
    const matchedByNameId = normalizeShipmozoText(matchedByName?.id)
    if (matchedByNameId) return matchedByNameId
  }

  if (pickupPincode) {
    const matchedByPincodeAndPhone = usableWarehouses.find((warehouse) => {
      const warehousePincode = normalizeShipmozoText(warehouse?.pincode)
      const warehousePhone = normalizePhoneDigits(warehouse?.phone)
      return warehousePincode === pickupPincode && (!pickupPhone || warehousePhone === pickupPhone)
    })
    const matchedByPincodeAndPhoneId = normalizeShipmozoText(matchedByPincodeAndPhone?.id)
    if (matchedByPincodeAndPhoneId) return matchedByPincodeAndPhoneId

    const matchedByPincode = usableWarehouses.find(
      (warehouse) => normalizeShipmozoText(warehouse?.pincode) === pickupPincode,
    )
    const matchedByPincodeId = normalizeShipmozoText(matchedByPincode?.id)
    if (matchedByPincodeId) return matchedByPincodeId
  }

  if (configuredDefaultWarehouseId && warehouseById.has(configuredDefaultWarehouseId)) {
    return configuredDefaultWarehouseId
  }

  const defaultWarehouse = usableWarehouses.find((warehouse) => {
    const normalizedDefault = normalizeShipmozoWarehouseText(warehouse?.default)
    return normalizedDefault === 'yes' || normalizedDefault === '1' || normalizedDefault === 'true'
  })
  const defaultWarehouseId = normalizeShipmozoText(defaultWarehouse?.id)
  if (defaultWarehouseId) return defaultWarehouseId

  const activeWarehouseId = normalizeShipmozoText(usableWarehouses[0]?.id)
  if (activeWarehouseId) return activeWarehouseId

  if (configuredDefaultWarehouseId && configuredDefaultWarehouseId !== excludedId) {
    return configuredDefaultWarehouseId
  }

  return ''
}

const buildShipmozoForwardOrderPayload = async (
  shipmozo: ShipmozoService,
  params: ShipmentParams,
  warehouseIdOverride?: string | number | null,
): Promise<ShipmozoPushOrderRequest> => {
  const pickup = params.pickup || ({} as ShipmentParams['pickup'])
  const consignee = params.consignee || ({} as ShipmentParams['consignee'])
  const paymentType = String(params.payment_type || '').toLowerCase() === 'cod' ? 'COD' : 'PREPAID'
  const orderAmount = normalizeShipmozoPositiveNumber(params.order_amount, 1)
  const warehouseId =
    normalizeShipmozoText(warehouseIdOverride) ||
    (await findShipmozoWarehouseId({
      shipmozo,
      pickup,
      explicitWarehouseId: params.pickup_location_id || (pickup as any)?.warehouse_id,
    }))

  if (!warehouseId) {
    throw new HttpError(
      400,
      `Shipmozo order creation failed for order ${params.order_number}: pickup warehouse is missing.`,
    )
  }

  return {
    order_id: normalizeShipmozoText(params.order_number),
    order_date: toDateOnly(params.invoice_date || params.order_date),
    order_type: 'ESSENTIALS',
    consignee_name: normalizeShipmozoName(consignee.name),
    consignee_phone: normalizePhoneDigits(consignee.phone),
    consignee_alternate_phone: normalizePhoneDigits((consignee as any).alternate_phone),
    consignee_email: normalizeShipmozoText(consignee.email),
    consignee_address_line_one: normalizeShipmozoText(consignee.address),
    consignee_address_line_two: normalizeShipmozoText(consignee.address_2),
    consignee_pin_code: normalizeShipmozoText(consignee.pincode),
    consignee_city: normalizeShipmozoText(consignee.city),
    consignee_state: normalizeShipmozoText(consignee.state),
    product_detail: buildShipmozoProductDetail(params.order_items || [], params.order_amount),
    payment_type: paymentType,
    cod_amount: paymentType === 'COD' ? String(orderAmount) : '',
    weight: normalizeShipmozoPositiveNumber(params.package_weight ?? params.weight, 1),
    length: normalizeShipmozoPositiveNumber(params.package_length ?? params.length, 1),
    width: normalizeShipmozoPositiveNumber(params.package_breadth ?? params.breadth, 1),
    height: normalizeShipmozoPositiveNumber(params.package_height ?? params.height, 1),
    warehouse_id: warehouseId,
    gst_ewaybill_number: normalizeShipmozoText((params as any).gst_ewaybill_number),
    gstin_number: normalizeShipmozoText(params.company?.gst || pickup.gst_number),
  }
}

const pushShipmozoForwardOrder = async (
  shipmozo: ShipmozoService,
  payload: ShipmozoPushOrderRequest,
  pickup?: any,
) => {
  try {
    return await shipmozo.pushOrder(payload)
  } catch (error: any) {
    const message = String(error?.message || '')

    if (isShipmozoDuplicateOrderError(message)) {
      console.warn('[Shipmozo] push-order reported an existing order; reusing order id', {
        order_id: payload.order_id,
        message,
      })
      return {
        result: '1',
        message,
        data: { order_id: payload.order_id },
      }
    }

    if (!isShipmozoInvalidWarehouseError(message)) {
      throw error
    }

    const retryWarehouseId = await findShipmozoWarehouseId({
      shipmozo,
      pickup,
      explicitWarehouseId: '',
      excludeWarehouseId: payload.warehouse_id,
    })
    if (!retryWarehouseId || retryWarehouseId === normalizeShipmozoText(payload.warehouse_id)) {
      throw new HttpError(
        400,
        `Shipmozo order creation failed for order ${payload.order_id}: invalid warehouse_id and no alternate active warehouse found.`,
      )
    }

    return shipmozo.pushOrder({
      ...payload,
      warehouse_id: retryWarehouseId,
    })
  }
}

const buildIcarryDeferredManifestPayload = (params: ShipmentParams, providerCourierCost: number | null) => ({
  shipmentData: {
    provider: 'icarry',
    deferred_manifest: true,
    booking_state: 'pending_manifest',
  },
  shipmentMeta: {
    shipment_id: undefined as string | undefined,
    awb_number: undefined as string | undefined,
    courier_name: params.courier_partner || 'iCarry (Pending Manifest)',
    courier_id: params.courier_id ? Number(params.courier_id) : null,
    label: undefined as string | undefined,
    manifest: undefined as string | undefined,
    courier_cost: providerCourierCost,
    sort_code: null as string | null,
  },
})

const buildTruxcargoDeferredManifestPayload = (
  params: ShipmentParams,
  providerCourierCost: number | null,
) => ({
  shipmentData: {
    provider: 'truxcargo',
    deferred_manifest: true,
    booking_state: 'pending_manifest',
  },
  shipmentMeta: {
    shipment_id: undefined as string | undefined,
    awb_number: undefined as string | undefined,
    courier_name: params.courier_partner || 'Truxcargo (Pending Manifest)',
    courier_id: params.courier_id ? Number(params.courier_id) : null,
    label: undefined as string | undefined,
    manifest: undefined as string | undefined,
    courier_cost: providerCourierCost,
    sort_code: null as string | null,
  },
})

const isTruxcargoDuplicateOrderError = (value: unknown) =>
  /duplicate\s*order|order\s*id.*duplicate|duplicate\s*order\s*id/i.test(String(value || ''))

const getFirstTruxcargoValue = (source: any, keys: string[]): any => {
  if (!source || typeof source !== 'object') return undefined
  for (const key of keys) {
    const direct = source[key]
    if (direct !== undefined && direct !== null && String(direct).trim() !== '') return direct
  }
  const loweredKeys = new Set(keys.map((key) => key.toLowerCase()))
  for (const [key, value] of Object.entries(source)) {
    if (loweredKeys.has(key.toLowerCase()) && value !== undefined && value !== null) {
      const trimmed = String(value).trim()
      if (trimmed) return value
    }
  }
  return undefined
}

const flattenTruxcargoObjects = (value: any, depth = 0): any[] => {
  if (!value || depth > 6) return []
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenTruxcargoObjects(item, depth + 1))
  }
  if (typeof value !== 'object') return []

  const nested = Object.values(value).flatMap((item) => flattenTruxcargoObjects(item, depth + 1))
  return [value, ...nested]
}

const extractTruxcargoShipmentIdentifiers = (source: any) => {
  const row = source?.data && typeof source.data === 'object' && !Array.isArray(source.data)
    ? { ...source, ...source.data }
    : source
  const awb =
    getFirstTruxcargoValue(row, [
      'waybill',
      'waybill_number',
      'awb_number',
      'awb',
      'tracking_id',
      'tracking_number',
      'tracking_no',
      'lr_number',
      'wbn',
      'cn_number',
    ]) ?? null
  const shipmentId =
    getFirstTruxcargoValue(row, [
      'shipment_id',
      'shipmentId',
      'order_id',
      'orderId',
      'order_number',
      'orderNumber',
      'reference_id',
      'tracking_id',
    ]) ?? awb
  const label =
    getFirstTruxcargoValue(row, ['label', 'label_url', 'label_link', 'packaging_slip']) ?? null
  const manifest =
    getFirstTruxcargoValue(row, ['manifest', 'manifest_url', 'manifest_link', 'packaging_slip']) ??
    null
  const courierName =
    getFirstTruxcargoValue(row, ['courier_name', 'courier', 'courier_partner', 'partner_name']) ??
    'Truxcargo'
  const sortCode = getFirstTruxcargoValue(row, ['sort_code', 'sortCode', 'destination_code']) ?? null
  const courierCost =
    Number(
      getFirstTruxcargoValue(row, [
        'rate',
        'shipping_charges',
        'freight_charges',
        'total_charges',
        'amount',
      ]) ?? 0,
    ) || null

  return {
    awb: awb ? String(awb).trim() : '',
    shipmentId: shipmentId ? String(shipmentId).trim() : '',
    label: label ? String(label).trim() : undefined,
    manifest: manifest ? String(manifest).trim() : undefined,
    courierName: courierName ? String(courierName).trim() : 'Truxcargo',
    sortCode: sortCode ? String(sortCode).trim() : null,
    courierCost,
    raw: row,
  }
}

const findTruxcargoOrderInResponse = (response: any, orderNumber: string) => {
  const normalizedOrderNumber = orderNumber.trim().toLowerCase()
  const objects = flattenTruxcargoObjects(response)

  return objects.find((row) => {
    const ids = [
      getFirstTruxcargoValue(row, [
        'order_id',
        'orderId',
        'order_number',
        'orderNumber',
        'client_order_id',
        'reference_id',
      ]),
      getFirstTruxcargoValue(row, [
        'seller_order_id',
        'customer_order_id',
        'merchant_order_id',
        'seller_invoice_no',
        'invoice_no',
      ]),
    ]
      .map((value) => String(value || '').trim().toLowerCase())
      .filter(Boolean)

    return ids.includes(normalizedOrderNumber)
  })
}

const getFirstIcarryValue = (source: any, keys: string[]): any => {
  if (!source || typeof source !== 'object') return undefined
  for (const key of keys) {
    const direct = source[key]
    if (direct !== undefined && direct !== null && String(direct).trim() !== '') return direct
  }

  const loweredKeys = new Set(keys.map((key) => key.toLowerCase()))
  for (const [key, value] of Object.entries(source)) {
    if (loweredKeys.has(key.toLowerCase()) && value !== undefined && value !== null) {
      const trimmed = String(value).trim()
      if (trimmed) return value
    }
  }

  return undefined
}

const flattenIcarryObjects = (value: any, depth = 0): any[] => {
  if (!value || depth > 6) return []
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenIcarryObjects(item, depth + 1))
  }
  if (typeof value !== 'object') return []

  const nested = Object.values(value).flatMap((item) => flattenIcarryObjects(item, depth + 1))
  return [value, ...nested]
}

const extractIcarryShipmentIdentifiers = (source: any) => {
  const objects = flattenIcarryObjects(source)
  const firstByKeys = (keys: string[]) => {
    for (const row of objects) {
      const value = getFirstIcarryValue(row, keys)
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        return String(value).trim()
      }
    }
    return ''
  }

  const shipmentId = firstByKeys([
    'shipment_id',
    'shipmentId',
    'shipment_no',
    'shipmentNo',
    'shipment_number',
    'id',
  ])
  const awb = firstByKeys([
    'awb_number',
    'awb',
    'awb_code',
    'waybill',
    'waybill_number',
    'tracking_id',
    'tracking_number',
    'tracking_no',
    'airway_bill_number',
    'airwaybill',
    'consignment_no',
    'docket_number',
    'cn_number',
  ])
  const label =
    firstByKeys([
      'label',
      'label_url',
      'label_link',
      'label_pdf',
      'label_pdf_url',
      'label_data',
      'label_base64',
      'pdf',
      'pdf_url',
      'shipping_label',
      'shipping_label_url',
      'awb_label',
      'awb_label_url',
      'file',
      'file_url',
      'url',
      'barcode_img',
      'barcode_url',
    ]) || undefined
  const manifest =
    firstByKeys(['manifest', 'manifest_url', 'manifest_link', 'packing_slip']) || undefined
  const courierName = firstByKeys(['courier_name', 'courier', 'courier_partner', 'partner_name'])
  const sortCode = firstByKeys(['sort_code', 'sortCode', 'destination_code'])
  const courierCost = Number(
    firstByKeys([
      'rate',
      'courier_charges',
      'shipping_charges',
      'freight_charges',
      'total_charges',
      'amount',
      'cost_estimate',
    ]) || 0,
  )

  return {
    shipmentId,
    awb,
    label,
    manifest,
    courierName: courierName || 'iCarry',
    sortCode: sortCode || null,
    courierCost: Number.isFinite(courierCost) && courierCost > 0 ? courierCost : null,
  }
}

const buildTruxcargoRemoteOrderId = (orderNumber: unknown, forceUnique = false) => {
  const base =
    String(orderNumber || 'ORD')
      .trim()
      .replace(/[^a-zA-Z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 28) || 'ORD'
  if (!forceUnique) return base.slice(0, 48)
  const uniquePart = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
  return `${base}-TX${uniquePart}`.slice(0, 48)
}

const resolveTruxcargoCreatedShipment = (response: any, expectedOrderIds: string[]) => {
  const payload = response?.data ?? response
  const normalizedExpected = expectedOrderIds
    .map((value) => String(value || '').trim().toLowerCase())
    .filter(Boolean)

  for (const expectedId of normalizedExpected) {
    const matched = findTruxcargoOrderInResponse(payload, expectedId)
    if (matched) return matched
  }

  const directIdentifiers = extractTruxcargoShipmentIdentifiers(payload)
  if (directIdentifiers.awb) {
    const directIds = [
      getFirstTruxcargoValue(directIdentifiers.raw, [
        'order_id',
        'orderId',
        'order_number',
        'orderNumber',
        'client_order_id',
        'reference_id',
      ]),
      getFirstTruxcargoValue(directIdentifiers.raw, [
        'seller_order_id',
        'customer_order_id',
        'merchant_order_id',
        'seller_invoice_no',
        'invoice_no',
      ]),
    ]
      .map((value) => String(value || '').trim().toLowerCase())
      .filter(Boolean)

    if (!directIds.length || directIds.some((id) => normalizedExpected.includes(id))) {
      return directIdentifiers.raw
    }
  }

  return null
}

const TRUXCARGO_INVOICE_KEYS = [
  'seller_invoice_no',
  'seller_invoiceno',
  'sellerinvoiceno',
  'seller_invoiceNo',
  'sellerInvoiceNo',
  'seller_invoice_number',
  'sellerInvoiceNumber',
  'seller_invoice',
  'sellerInvoice',
  'seller_inv_no',
  'seller_inv',
  'seller_invno',
  'sellerInvNo',
  'seller_inv_number',
  'sellerInvNumber',
  'seller_bill_no',
  'seller_bill_number',
  'sellerBillNo',
  'invoice',
  'invoice_no',
  'invoiceNo',
  'inv_no',
  'invNo',
  'invno',
  'bill_no',
  'billNo',
  'bill_number',
] as const

const withTruxcargoRemoteIdentity = (payload: Record<string, any>, remoteOrderId: string) => {
  const nextPayload: Record<string, any> = {
    ...payload,
    order_id: remoteOrderId,
    order_number: remoteOrderId,
  }
  for (const key of TRUXCARGO_INVOICE_KEYS) {
    nextPayload[key] = remoteOrderId
  }
  return nextPayload
}

const extractShiprocketOrderIdentifiers = (source: any) => {
  const rows = flattenTruxcargoObjects(source)
  const findValue = (keys: string[]) => {
    const loweredKeys = new Set(keys.map((key) => key.toLowerCase()))
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      for (const [key, value] of Object.entries(row)) {
        if (!loweredKeys.has(key.toLowerCase())) continue
        const trimmed = String(value ?? '').trim()
        if (trimmed) return trimmed
      }
    }
    return ''
  }

  return {
    orderId: findValue(['order_id', 'id', 'shiprocket_order_id']),
    shipmentId: findValue(['shipment_id', 'shiprocket_shipment_id']),
    awb: findValue(['awb_code', 'awb', 'awb_number', 'tracking_number']),
    courierName: findValue(['courier_name', 'courier_company_name', 'courier']) || 'Shiprocket',
    routingCode: findValue(['routing_code', 'routingCode', 'sort_code']),
  }
}

const extractShiprocketDocumentUrl = (source: any, keys: string[]) => {
  const rows = flattenTruxcargoObjects(source)
  const loweredKeys = new Set(keys.map((key) => key.toLowerCase()))
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    for (const [key, value] of Object.entries(row)) {
      if (!loweredKeys.has(key.toLowerCase())) continue
      const trimmed = String(value ?? '').trim()
      if (trimmed) return trimmed
    }
  }
  return null
}

const getExpectedWalletDebitFromOrder = (order: {
  order_type?: string | null
  freight_charges?: number | string | null
  other_charges?: number | string | null
  cod_charges?: number | string | null
}) => {
  const freightCharges = Number(order.freight_charges ?? 0)
  const otherCharges = Number(order.other_charges ?? 0)
  const codCharges = Number(order.cod_charges ?? 0)
  return String(order.order_type || '').toLowerCase() === 'cod'
    ? freightCharges + otherCharges + codCharges
    : freightCharges + otherCharges
}

const getWalletDebitReasonFromOrder = (orderType: string | null | undefined) =>
  String(orderType || '').toLowerCase() === 'cod'
    ? 'B2C COD Service Charges'
    : 'B2C Prepaid Order Payment'

const shouldSkipWalletDebitForTestRun = () => {
  const argv = Array.isArray(process.argv) ? process.argv.join(' ') : ''
  const runningFromScript = argv.includes('src/scripts/')
  if (runningFromScript && String(process.env.NODE_ENV || '').trim().toLowerCase() !== 'production') {
    return true
  }
  const raw = String(process.env.SKIP_WALLET_DEBIT_FOR_TEST_RUNS || '').trim().toLowerCase()
  const enabled = raw === '1' || raw === 'true' || raw === 'yes'
  if (!enabled) return false
  return String(process.env.NODE_ENV || '').trim().toLowerCase() !== 'production'
}

const getManifestFailureRefundOutstanding = async (
  executor: any,
  walletId: string,
  orderId: string,
  orderNumber: string | null | undefined,
) => {
  const transactions = await executor
    .select({
      amount: walletTransactions.amount,
      type: walletTransactions.type,
      reason: walletTransactions.reason,
    })
    .from(walletTransactions)
    .where(
      and(eq(walletTransactions.wallet_id, walletId), eq(walletTransactions.ref, orderId)),
    )

  const totalOriginalDebit = transactions
    .filter((transaction: any) =>
      transaction.type === 'debit' &&
      ORIGINAL_WALLET_DEBIT_REASONS.includes(String(transaction.reason ?? '')),
    )
    .reduce((sum: number, transaction: any) => sum + Number(transaction.amount ?? 0), 0)

  const totalManifestRefund = transactions
    .filter(
      (transaction: any) =>
        transaction.type === 'credit' &&
        String(transaction.reason ?? '') === getManifestFailureRefundReason(orderNumber),
    )
    .reduce((sum: number, transaction: any) => sum + Number(transaction.amount ?? 0), 0)

  return Math.max(0, totalOriginalDebit - totalManifestRefund)
}

const refundManifestFailureChargeOnce = async ({
  orderId,
  manifestErrorMessage,
}: {
  orderId: string
  manifestErrorMessage: string
}) => {
  await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(b2c_orders)
      .where(eq(b2c_orders.id, orderId))
      .limit(1)

    if (!order) return

    await tx
      .update(b2c_orders)
      .set({
        order_status: 'manifest_failed',
        manifest_error: truncateColumnValue(manifestErrorMessage),
        updated_at: new Date(),
      })
      .where(eq(b2c_orders.id, order.id))

    const [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, order.user_id)).limit(1)
    if (!wallet?.id) {
      return
    }

    const outstandingRefund = await getManifestFailureRefundOutstanding(
      tx,
      wallet.id,
      order.id,
      order.order_number,
    )

    if (outstandingRefund <= 0) {
      return
    }

    await createWalletTransaction({
      walletId: wallet.id,
      amount: outstandingRefund,
      type: 'credit',
      ref: order.id,
      reason: getManifestFailureRefundReason(order.order_number),
      currency: wallet.currency ?? 'INR',
      meta: {
        source: 'manifest_failure',
        order_id: order.id,
        order_number: order.order_number,
        manifest_error: manifestErrorMessage,
      },
      tx: tx as any,
    })
  })
}

const debitManifestSuccessChargeIfNeeded = async ({
  tx,
  order,
}: {
  tx: any
  order: any
}) => {
  const [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, order.user_id)).limit(1)
  if (!wallet?.id) {
    throw new Error(`Wallet not found for user ${order.user_id}`)
  }

  const expectedDebit = getExpectedWalletDebitFromOrder(order)
  if (expectedDebit <= 0) {
    return
  }

  const transactions = await tx
    .select({
      amount: walletTransactions.amount,
      type: walletTransactions.type,
      reason: walletTransactions.reason,
    })
    .from(walletTransactions)
    .where(and(eq(walletTransactions.wallet_id, wallet.id), eq(walletTransactions.ref, order.id)))

  const totalOriginalDebit = transactions
    .filter((transaction: any) =>
      transaction.type === 'debit' &&
      ORIGINAL_WALLET_DEBIT_REASONS.includes(String(transaction.reason ?? '')),
    )
    .reduce((sum: number, transaction: any) => sum + Number(transaction.amount ?? 0), 0)

  const totalManifestRefund = transactions
    .filter(
      (transaction: any) =>
        transaction.type === 'credit' &&
        String(transaction.reason ?? '') === getManifestFailureRefundReason(order.order_number),
    )
    .reduce((sum: number, transaction: any) => sum + Number(transaction.amount ?? 0), 0)

  const netCharged = totalOriginalDebit - totalManifestRefund
  const amountToDebit = Math.max(0, expectedDebit - netCharged)

  if (amountToDebit <= 0) {
    return
  }

  if (shouldSkipWalletDebitForTestRun()) {
    console.log('ℹ️ Skipping manifest-success wallet debit for test run', {
      order_id: order.id,
      order_number: order.order_number,
      amount_to_debit: amountToDebit,
    })
    return
  }

  await createWalletTransaction({
    walletId: wallet.id,
    amount: amountToDebit,
    type: 'debit',
    ref: order.id,
    reason: getWalletDebitReasonFromOrder(order.order_type),
    currency: wallet.currency ?? 'INR',
    meta: {
      order_number: order.order_number,
      payment_type: order.order_type,
      freight_charges: Number(order.freight_charges ?? 0),
      other_charges: Number(order.other_charges ?? 0),
      cod_charges: String(order.order_type || '').toLowerCase() === 'cod' ? Number(order.cod_charges ?? 0) : 0,
      triggered_by: 'manifest_success',
      debit_recovery_after_refund: totalManifestRefund > 0,
      total_wallet_debit: amountToDebit,
    },
    tx: tx as any,
  })
}

interface PickupWarehouseRecord {
  pickupId: string
  addressNickname?: string | null
  addressLine1: string
  addressLine2?: string | null
  city: string
  state: string
  pincode: string
  contactName?: string | null
  contactPhone?: string | null
  gstNumber?: string | null
  country?: string | null
}

const toPositiveIntegerOrNull = (value: unknown): number | null => {
  const normalized = Number(value)
  if (!Number.isFinite(normalized) || normalized <= 0) return null
  return Math.trunc(normalized)
}

let cachedIcarryDefaultPickupAddressId: number | null | undefined

const resolveIcarryDefaultPickupAddressId = async (): Promise<number | null> => {
  if (cachedIcarryDefaultPickupAddressId !== undefined) {
    return cachedIcarryDefaultPickupAddressId
  }

  const envCandidate = toPositiveIntegerOrNull(
    process.env.ICARRY_PICKUP_ADDRESS_ID ||
      (process.env.NODE_ENV === 'production'
        ? undefined
        : process.env.ICARRY_TEST_PICKUP_ADDRESS_ID || process.env.ICARRY_TEST_PICKUP_WAREHOUSE_ID),
  )
  if (envCandidate) {
    cachedIcarryDefaultPickupAddressId = envCandidate
    return envCandidate
  }

  try {
    const cfg = await getEffectiveCourierConfig<IcarryConfig>('icarry', 'b2c')
    const fromClientId = toPositiveIntegerOrNull(cfg?.clientId)
    cachedIcarryDefaultPickupAddressId = fromClientId
    return fromClientId
  } catch {
    cachedIcarryDefaultPickupAddressId = null
    return null
  }
}

const getIcarryPickupZoneId = () =>
  toPositiveIntegerOrNull(process.env.ICARRY_PICKUP_ZONE_ID || process.env.ICARRY_TEST_PICKUP_ZONE_ID) ||
  1489

const extractIcarryPickupWarehouseId = (response: any) =>
  toPositiveIntegerOrNull(
    response?.warehouse_id ??
      response?.data?.warehouse_id ??
      response?.id ??
      response?.data?.id ??
      response?.data?.data?.warehouse_id,
  )

const toIcarryNickname = (value: unknown) => {
  const source = String(value || Date.now())
    .trim()
    .slice(0, 40)
  const nickname = source
    .split('')
    .map((char) => {
      if (/[A-Za-z]/.test(char)) return char
      if (/[0-9]/.test(char)) return String.fromCharCode(65 + Number(char))
      return ''
    })
    .join('')
    .slice(0, 24)

  return nickname || 'PickupAddress'
}

const resolveOrCreateIcarryPickupAddressId = async ({
  explicitCandidate,
  pickupDetails,
  orderRef,
}: {
  explicitCandidate?: unknown
  pickupDetails?: Record<string, any> | null
  orderRef?: string | number | null
}): Promise<number | null> => {
  const explicit =
    toPositiveIntegerOrNull(explicitCandidate) ||
    toPositiveIntegerOrNull(pickupDetails?.icarry_pickup_address_id) ||
    toPositiveIntegerOrNull(pickupDetails?.pickup_address_id) ||
    toPositiveIntegerOrNull(pickupDetails?.pickupAddressId)
  if (explicit) return explicit

  const configuredDefault = await resolveIcarryDefaultPickupAddressId()
  if (configuredDefault) return configuredDefault

  const pickup = pickupDetails || {}
  const phone = String(pickup.phone || pickup.contactPhone || '')
    .replace(/\D/g, '')
    .slice(-10)
  const street1 = String(pickup.address || pickup.addressLine1 || '').trim()
  const city = String(pickup.city || '').trim()
  const pincode = String(pickup.pincode || '').trim()

  if (!street1 || !city || !pincode || !phone) {
    return null
  }

  const warehouseName =
    String(pickup.warehouse_name || pickup.addressNickname || pickup.name || pickup.contactName || '').trim() ||
    `Pickup ${orderRef || Date.now()}`
  const icarry = new IcarryService()
  const response = await icarry.addPickupAddress({
    nickname: toIcarryNickname(`${warehouseName}${orderRef || ''}`),
    name: String(pickup.name || pickup.contactName || warehouseName).trim() || warehouseName,
    email: String(pickup.email || pickup.contactEmail || 'warehouse@example.com').trim(),
    phone,
    alt_phone: '',
    street1,
    street2: String(pickup.address_2 || pickup.addressLine2 || '').trim(),
    locality: String(pickup.landmark || pickup.locality || city).trim(),
    city,
    pincode,
    zone_id: getIcarryPickupZoneId(),
    country_id: '99',
  })

  return extractIcarryPickupWarehouseId(response)
}

async function fetchPickupWarehouseRecord(
  userId: string,
  pickupLocationId?: string,
): Promise<PickupWarehouseRecord | null> {
  if (!pickupLocationId) return null
  const normalizedId = String(pickupLocationId).trim()
  if (!normalizedId) return null

  const [warehouse] = await db
    .select({
      pickupId: pickupAddresses.id,
      addressNickname: addresses.addressNickname,
      addressLine1: addresses.addressLine1,
      addressLine2: addresses.addressLine2,
      city: addresses.city,
      state: addresses.state,
      pincode: addresses.pincode,
      contactName: addresses.contactName,
      contactPhone: addresses.contactPhone,
      gstNumber: addresses.gstNumber,
      country: addresses.country,
    })
    .from(pickupAddresses)
    .innerJoin(addresses, eq(pickupAddresses.addressId, addresses.id))
    .where(
      and(
        eq(pickupAddresses.userId, userId),
        eq(pickupAddresses.id, normalizedId),
        eq(pickupAddresses.isPickupEnabled, true),
      ),
    )
    .limit(1)

  return warehouse ?? null
}

async function ensureUniqueMerchantOrderNumber(
  tx: PgTransaction<any, any, any>,
  userId: string,
  orderNumber?: string | null,
) {
  const normalizedOrderNumber = typeof orderNumber === 'string' ? orderNumber.trim() : ''
  const normalizedOrderNumberKey = normalizedOrderNumber.toLowerCase()

  if (!normalizedOrderNumber) {
    throw new HttpError(400, 'Order ID is required.')
  }

  const [existingB2C, existingB2B] = await Promise.all([
    tx
      .select({ id: b2c_orders.id })
      .from(b2c_orders)
      .where(
        and(
          eq(b2c_orders.user_id, userId),
          sql`lower(trim(${b2c_orders.order_number})) = ${normalizedOrderNumberKey}`,
        ),
      )
      .limit(1),
    tx
      .select({ id: b2b_orders.id })
      .from(b2b_orders)
      .where(
        and(
          eq(b2b_orders.user_id, userId),
          sql`lower(trim(${b2b_orders.order_number})) = ${normalizedOrderNumberKey}`,
        ),
      )
      .limit(1),
  ])

  if (existingB2C[0] || existingB2B[0]) {
    throw new HttpError(
      409,
      `Order ID "${normalizedOrderNumber}" already exists for this merchant. Please use a unique Order ID.`,
    )
  }

  return normalizedOrderNumber
}

export async function checkMerchantOrderNumberAvailability(userId: string, orderNumber?: string | null) {
  const normalizedOrderNumber = typeof orderNumber === 'string' ? orderNumber.trim() : ''
  const normalizedOrderNumberKey = normalizedOrderNumber.toLowerCase()

  if (!normalizedOrderNumber) {
    throw new HttpError(400, 'Order ID is required.')
  }

  const [existingB2C, existingB2B] = await Promise.all([
    db
      .select({ id: b2c_orders.id })
      .from(b2c_orders)
      .where(
        and(
          eq(b2c_orders.user_id, userId),
          sql`lower(trim(${b2c_orders.order_number})) = ${normalizedOrderNumberKey}`,
        ),
      )
      .limit(1),
    db
      .select({ id: b2b_orders.id })
      .from(b2b_orders)
      .where(
        and(
          eq(b2b_orders.user_id, userId),
          sql`lower(trim(${b2b_orders.order_number})) = ${normalizedOrderNumberKey}`,
        ),
      )
      .limit(1),
  ])

  return {
    normalizedOrderNumber,
    available: !(existingB2C[0] || existingB2B[0]),
  }
}

function buildPickupFromWarehouse(
  warehouse: PickupWarehouseRecord,
  previousPickup?: ShipmentParams['pickup'],
  fallbackDate?: string,
  fallbackTime?: string,
): ShipmentParams['pickup'] {
  const addressSegments = [warehouse.addressLine1, warehouse.addressLine2].filter(
    (segment) => typeof segment === 'string' && segment.trim().length,
  )
  const formattedAddress =
    addressSegments.length > 0 ? addressSegments.join(', ') : warehouse.addressLine1

  return {
    warehouse_name: warehouse.addressNickname || warehouse.contactName || 'Warehouse',
    address: formattedAddress,
    address_2: warehouse.addressLine2 ?? undefined,
    city: warehouse.city,
    state: warehouse.state,
    pincode: warehouse.pincode,
    name: warehouse.contactName || 'Dolphin',
    phone: warehouse.contactPhone || '',
    gst_number: previousPickup?.gst_number ?? warehouse.gstNumber ?? '',
    pickup_date: previousPickup?.pickup_date ?? fallbackDate,
    pickup_time: previousPickup?.pickup_time ?? fallbackTime,
  }
}

const getDefaultPickupDate = () => {
  const now = new Date()
  return now.toISOString().split('T')[0]
}

const getTomorrowPickupDate = () => {
  const nextDay = new Date()
  nextDay.setDate(nextDay.getDate() + 1)
  return nextDay.toISOString().split('T')[0]
}

const normalizePickupDateForRetry = (pickupDateRaw: unknown, isManifestRetry: boolean) => {
  const fallbackDate = isManifestRetry ? getTomorrowPickupDate() : getDefaultPickupDate()
  const normalizedInput = String(pickupDateRaw || '').trim().slice(0, 10)

  if (!normalizedInput) {
    return fallbackDate
  }

  if (!isManifestRetry) {
    return normalizedInput
  }

  return normalizedInput < fallbackDate ? fallbackDate : normalizedInput
}

const getDefaultPickupTime = () => {
  const now = new Date(Date.now() + 60 * 60 * 1000)
  return now.toTimeString().split(' ')[0]
}

interface NimbusServiceabilityParams {
  origin: number
  destination: number
  payment_type?: 'cod' | 'prepaid' | 'reverse'
  order_amount?: number
  orderAmount?: number
  weight?: number
  length?: number
  shipment_type?: 'b2b' | 'b2c'
  breadth?: number
  height?: number
  isReverse?: boolean
  preferred_carriers?: number[]
  delivery_type?: number
  extra_info?: boolean
  cost_info?: boolean
  source_pincode?: number
  destination_pincode?: number
  origin_pincode?: number
  pickup_pincode?: number
  delivery_pincode?: number
  pickupId?: string
  // Hint that this call is coming from a rate calculator UI (we can skip heavy live checks)
  isCalculator?: boolean
  service_providers?: string[]
  courier_id?: number | string
}

// Delhivery-only serviceability.

// Assumes same imports / db / eq / tables are available as before.

type LocRow = {
  id: string
  pincode: string
  city?: string | null
  state?: string | null
  country?: string | null
  tags?: string[] | string | null
}

const normalizeTags = (raw: string[] | string | null | undefined): string[] => {
  if (!raw) return []
  if (Array.isArray(raw)) return raw.map((t) => String(t).toLowerCase())
  return String(raw)
    .split(/[;,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

const toDateOnly = (value: unknown, fallback: unknown = new Date()): string => {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10)

  const candidate =
    value instanceof Date
      ? value
      : raw
        ? new Date(raw)
        : fallback instanceof Date
          ? fallback
          : new Date(fallback as any)

  if (!Number.isNaN(candidate.getTime())) return candidate.toISOString().slice(0, 10)

  const fallbackRaw = typeof fallback === 'string' ? fallback.trim() : ''
  if (/^\d{4}-\d{2}-\d{2}/.test(fallbackRaw)) return fallbackRaw.slice(0, 10)

  return new Date().toISOString().slice(0, 10)
}

const fetchLocationByPincode = async (pincode: string): Promise<LocRow | null> => {
  const rows = await db
    .select({
      id: locations.id,
      pincode: locations.pincode,
      city: locations.city,
      state: locations.state,
      country: locations.country,
      tags: locations.tags,
    })
    .from(locations)
    .where(eq(locations.pincode, pincode))
    .limit(1)

  const row = rows[0] as unknown as LocRow | undefined
  if (!row) return null
  return {
    ...row,
    tags: normalizeTags(row.tags),
  }
}

const hasTag = (loc: LocRow | null, tag: string) =>
  !!loc && Array.isArray(loc.tags) && loc.tags.includes(tag.toLowerCase())

/**
 * Determine B2C zone classification for a shipment
 *
 * Priority order (most specific â†’ broadest):
 *  1. Special Zones
 *  2. Within City (city + state must both match)
 *  3. Within State (same state, different city)
 *  4. Metro to Metro (different metro cities, cross-state or same state)
 *  5. Within Region (north/south/east/west)
 *  6. ROI (Rest of India - fallback)
 */
const determineB2CZoneKey = (
  origin: LocRow | null,
  destination: LocRow | null,
): { key: string; reason: string } => {
  if (!origin || !destination) {
    return { key: 'ROI', reason: 'origin or destination missing' }
  }
  // 1. Special Zones (always override)
  if (
    hasTag(origin, 'special_zones') ||
    hasTag(origin, 'special_zone') ||
    hasTag(destination, 'special_zones') ||
    hasTag(destination, 'special_zone') ||
    hasTag(origin, 'special') ||
    hasTag(destination, 'special')
  ) {
    return { key: 'SPECIAL_ZONE', reason: 'special zone tag present' }
  }

  // 2. Within City (requires same city + same state)
  if (
    origin.city &&
    destination.city &&
    origin.state &&
    destination.state &&
    (origin.city ?? '').toLowerCase() === (destination.city ?? '').toLowerCase() &&
    (origin.state ?? '').toLowerCase() === (destination.state ?? '').toLowerCase()
  ) {
    return { key: 'WITHIN_CITY', reason: 'same city + same state' }
  }

  // 3. Within State (same state, but different cities)
  if (
    origin.state &&
    destination.state &&
    (origin.state ?? '').toLowerCase() === (destination.state ?? '').toLowerCase() &&
    (origin.city ?? '').toLowerCase() !== (destination.city ?? '').toLowerCase()
  ) {
    return { key: 'WITHIN_STATE', reason: 'same state (different city)' }
  }

  // 4. Metro to Metro (different metro cities â€” cross-state or within same state)
  if (
    hasTag(origin, 'metros') &&
    hasTag(destination, 'metros') &&
    (origin.city ?? '').toLowerCase() !== (destination.city ?? '').toLowerCase()
  ) {
    return { key: 'METRO_TO_METRO', reason: 'both metros (different cities, cross-state allowed)' }
  }

  // 5. Within Region (north/south/east/west)
  const regions = ['north', 'south', 'east', 'west']
  for (const r of regions) {
    if (hasTag(origin, r) && hasTag(destination, r)) {
      return { key: 'WITHIN_REGION', reason: `both in region ${r}` }
    }
  }

  // 6. Fallback ROI
  return { key: 'ROI', reason: 'fallback Rest of India' }
}

/**
 * Map internal zone key to the DB's zones.code string.
 * Adjust the right-hand values if your zones.code uses different wording.
 */
const ZONE_KEY_TO_DB_CODE: Record<string, string> = {
  METRO_TO_METRO: 'METRO TO METRO',
  ROI: 'ROI',
  SPECIAL_ZONE: 'SPECIAL ZONE',
  WITHIN_CITY: 'WITHIN CITY',
  WITHIN_REGION: 'WITHIN REGION',
  WITHIN_STATE: 'WITHIN STATE',
}

/**
 * Fetch zone row by zones.code; fallback to ROI if not found.
 */
const fetchZoneIdByKey = async (
  key: string,
): Promise<{ id: string; code: string; name?: string }> => {
  const dbCodeRaw = ZONE_KEY_TO_DB_CODE[key] ?? ZONE_KEY_TO_DB_CODE['ROI']
  const dbCode = dbCodeRaw?.trim()

  if (!dbCode) {
    throw new Error('fetchZoneIdByKey called with empty dbCode')
  }

  // console.log('Looking up zone for dbCode:', JSON.stringify(dbCode))

  // Debug: list b2c zones (already working for you)
  // const zonesB2C = await db
  //   .select({
  //     id: zones.id,
  //     code: zones.code,
  //     name: zones.name,
  //     type: zones.business_type,
  //   })
  //   .from(zones)
  //   .where(sql`lower(trim(${zones.business_type})) = 'b2c'`)
  //   .orderBy(zones.id)

  // console.log('--- Zones with type = b2c ---')
  // zonesB2C.forEach((z: any) => {
  //   console.log(
  //     `id=${z.id}, code=${JSON.stringify(z.code)}, name=${JSON.stringify(z.name)}, type=${z.type}`,
  //   )
  // })
  // console.log('--- End b2c zones list ---')

  // Use trimmed, case-insensitive comparisons on DB columns.
  // 1) Try trimmed exact match first (fast)
  const exactTrim = await db
    .select({ id: zones.id, code: zones.code, name: zones.name })
    .from(zones)
    .where(
      sql`trim(${zones.code}) = ${dbCode} AND lower(trim(${zones.business_type})) = 'b2c'`,
    )
    .limit(1)

  if (exactTrim?.[0]?.id) {
    // console.log('Matched by exact trimmed code:', exactTrim[0].code)
    return { id: exactTrim[0].id, code: exactTrim[0].code, name: exactTrim[0].name }
  }

  // 2) Try case-insensitive match using LOWER(TRIM(...)) on the DB column
  const ci = await db
    .select({ id: zones.id, code: zones.code, name: zones.name })
    .from(zones)
    .where(
      sql`lower(trim(${zones.code})) = ${dbCode.toLowerCase()} AND lower(trim(${zones.business_type})) = 'b2c'`,
    )
    .limit(1)

  if (ci?.[0]?.id) {
    // console.log('Matched by ci trimmed code:', ci[0].code)
    return { id: ci[0].id, code: ci[0].code, name: ci[0].name }
  }

  // 3) Try matching against the 'name' column (case-insensitive, trimmed)
  const nameMatch = await db
    .select({ id: zones.id, code: zones.code, name: zones.name })
    .from(zones)
    .where(
      sql`lower(trim(${zones.name})) = ${dbCode.toLowerCase()} AND lower(trim(${zones.business_type})) = 'b2c'`,
    )
    .limit(1)

  if (nameMatch?.[0]?.id) {
    // console.log('Matched by ci trimmed name:', nameMatch[0].name)
    return { id: nameMatch[0].id, code: nameMatch[0].code, name: nameMatch[0].name }
  }

  // 4) Fallback to ROI row (try both code and name, trimmed & lower)
  const roiKeyLower = (ZONE_KEY_TO_DB_CODE['ROI'] ?? 'ROI').toLowerCase().trim()
  const fallback = await db
    .select({ id: zones.id, code: zones.code, name: zones.name })
    .from(zones)
    .where(
      sql`(lower(trim(${zones.code})) = ${roiKeyLower} OR lower(trim(${zones.name})) = ${roiKeyLower}) AND lower(trim(${zones.business_type})) = 'b2c'`,
    )
    .limit(1)

  if (fallback?.[0]?.id) {
    console.log('Falling back to ROI zone:', fallback[0].code)
    return { id: fallback[0].id, code: fallback[0].code, name: fallback[0].name }
  }

  // 5) Last fallback: any B2C zone row (prevents complete serviceability failure if custom zone codes differ)
  const [anyB2CZone] = await db
    .select({ id: zones.id, code: zones.code, name: zones.name })
    .from(zones)
    .where(sql`lower(trim(${zones.business_type})) = 'b2c'`)
    .limit(1)

  if (anyB2CZone?.id) {
    console.warn(
      `Zone lookup failed for key "${key}" (${dbCode}). Falling back to first B2C zone "${anyB2CZone.code}".`,
    )
    return { id: anyB2CZone.id, code: anyB2CZone.code, name: anyB2CZone.name }
  }

  throw new Error(
    'Zone lookup failed: no matching zone found and ROI fallback missing in zones table',
  )
}

/**
 * Compute slab-based B2C freight using rate card data.
 */
export const computeB2CFreightForOrder = async (params: {
  userId: string
  courierId: number | string
  serviceProvider?: string | null
  mode?: string | null
  selectedMaxSlabWeight?: number | null
  zoneIdOverride?: string | null
  destinationPincode: string
  originPincode: string
  weightG: number
  lengthCm: number
  breadthCm: number
  heightCm: number
  isReverse?: boolean
}) => {
  // Resolve active plan
  const [userPlan] = await db
    .select({ planId: userPlans.plan_id })
    .from(userPlans)
    .where(
      and(
        eq(userPlans.userId, params.userId),
        or(eq(userPlans.is_active, true), isNull(userPlans.is_active)),
      ),
    )
    .limit(1)

  const resolvedPlanId =
    userPlan?.planId ??
    (
      await db
        .select({ planId: userPlans.plan_id })
        .from(userPlans)
        .where(eq(userPlans.userId, params.userId))
        .limit(1)
    )[0]?.planId ??
    null

  if (!resolvedPlanId) {
    throw new HttpError(400, 'No active plan found for user to compute freight')
  }

  // Determine zone
  const zoneRow = params.zoneIdOverride
    ? (
        await db
          .select({ id: zones.id, code: zones.code, name: zones.name })
          .from(zones)
          .where(eq(zones.id, params.zoneIdOverride))
          .limit(1)
      )[0]
    : null

  const resolvedZoneRow =
    zoneRow ??
    (await (async () => {
      const [originLoc, destLoc] = await Promise.all([
        fetchLocationByPincode(params.originPincode),
        fetchLocationByPincode(params.destinationPincode),
      ])
      const { key: zoneKey } = determineB2CZoneKey(originLoc, destLoc)
      return fetchZoneIdByKey(zoneKey)
    })())

  const rateType = params.isReverse ? 'rto' : 'forward'
  const resolvedServiceProvider =
    params.serviceProvider?.trim() ||
    (params.courierId !== undefined && params.courierId !== null
      ? (
          await db
            .select({ serviceProvider: couriers.serviceProvider })
            .from(couriers)
            .where(eq(couriers.id, Number(params.courierId)))
            .limit(1)
        )[0]?.serviceProvider ?? null
      : null)

  const [rateCard] = await fetchResolvedB2CRateCards({
    planId: resolvedPlanId,
    zoneId: resolvedZoneRow.id,
    courierId: Number(params.courierId),
    serviceProvider: resolvedServiceProvider,
    mode: params.mode?.trim() || null,
    type: rateType,
  })

  if (!rateCard) {
    throw new HttpError(400, 'No rate card found for selected courier/zone')
  }
  const freightCalc = computeB2CRateCardCharge({
    actual_weight_g: params.weightG,
    length_cm: params.lengthCm,
    width_cm: params.breadthCm,
    height_cm: params.heightCm,
    rateCard,
    selected_max_slab_weight: params.selectedMaxSlabWeight ?? null,
  })

  if (rateCard.slabs.length && freightCalc.freight <= 0) {
    throw new HttpError(400, 'No slab configured for selected courier/zone/weight')
  }

  return {
    ...freightCalc,
    slab_weight: freightCalc.slab_weight,
    base_price: freightCalc.base_price,
    rate_card_id: rateCard.shippingRateId,
    other_charges: rateCard.other_charges,
    cod_charges: rateCard.cod_charges,
    cod_percent: rateCard.cod_percent,
    mode: rateCard.mode,
    zone_id: resolvedZoneRow.id,
    plan_id: resolvedPlanId,
    selected_slab: freightCalc.selected_slab,
  }
}

const convertKgToGrams = (value: unknown) => {
  const numericValue = Number(value ?? 0)
  if (!Number.isFinite(numericValue) || numericValue <= 0) return 0
  return Math.round(numericValue * 1000)
}

const normalizeServiceabilityWeightToGrams = (value: unknown) => {
  const numericValue = Number(value ?? 0)
  if (!Number.isFinite(numericValue) || numericValue <= 0) return 0
  return numericValue > 50 ? Math.round(numericValue) : Math.round(numericValue * 1000)
}

const normalizeWeightToKg = (value: unknown) => {
  const grams = normalizeServiceabilityWeightToGrams(value)
  if (!grams) return 0
  return Number((grams / 1000).toFixed(3))
}

const normalizeTruxcargoPaymentMode = (value: unknown) => {
  const normalized = String(value || '').trim().toLowerCase()
  if (normalized === 'cod') return 'COD'
  if (['prepaid', 'pre-paid', 'paid', 'ppd'].includes(normalized)) return 'PREPAID'
  return normalized.toUpperCase()
}

const getTruxcargoRows = (response: any) => {
  if (Array.isArray(response?.data?.info)) return response.data.info
  if (Array.isArray(response?.data?.records)) return response.data.records
  if (Array.isArray(response?.data)) return response.data
  if (Array.isArray(response?.info)) return response.info
  if (Array.isArray(response?.records)) return response.records
  return []
}

const isTruxcargoRejectedResponse = (response: any) => {
  const payload = response?.data ?? response
  return (
    response?.status === false ||
    response?.success === false ||
    response?.status === 'false' ||
    response?.success === 'false' ||
    payload?.status === false ||
    payload?.success === false ||
    payload?.status === 'false' ||
    payload?.success === 'false'
  )
}

const getTruxcargoRejectionMessage = (response: any, fallback: string) => {
  const payload = response?.data ?? response
  return String(
    response?.message ||
      payload?.message ||
      response?.error ||
      payload?.error ||
      fallback,
  )
}

const resolveTruxcargoWarehouseForPayload = async (
  truxcargo: TruxcargoService,
  input: {
    orderNumber?: string | null
    pickup?: Record<string, any> | null
    pickupLocationId?: string | null
  },
) => {
  const pickup = input.pickup || {}
  let fallbackWarehouse = String(
    pickup?.truxcargo_warehouse ||
      pickup?.warehouse ||
      pickup?.warehouse_name ||
      pickup?.name ||
      input.pickupLocationId ||
      '',
  ).trim()
  let truxProviderWarehouse: any = null

  try {
    const warehouseResp = await truxcargo.getWarehousePoints({})
    const warehouseRows = getTruxcargoRows(warehouseResp)
    const normalizedWarehouse = fallbackWarehouse.toLowerCase()
    const pickupPincode = String(pickup?.pincode || '').trim()
    truxProviderWarehouse =
      warehouseRows.find((row: any) =>
        [row?.warehouse, row?.name, row?.warehouse_name, row?.id, row?.warehouse_id]
          .map((value) => String(value || '').trim().toLowerCase())
          .filter(Boolean)
          .includes(normalizedWarehouse),
      ) ||
      warehouseRows.find((row: any) => String(row?.pincode || '').trim() === pickupPincode) ||
      warehouseRows[0] ||
      null

    const providerWarehouseName = String(
      truxProviderWarehouse?.warehouse ||
        truxProviderWarehouse?.warehouse_name ||
        truxProviderWarehouse?.name ||
        '',
    ).trim()
    if (providerWarehouseName) {
      fallbackWarehouse = providerWarehouseName
    }
  } catch (warehouseErr: any) {
    console.warn(
      `[Truxcargo] Unable to fetch warehouse points for order ${input.orderNumber || 'unknown'}:`,
      warehouseErr?.message || warehouseErr,
    )
  }

  return { warehouse: fallbackWarehouse, providerWarehouse: truxProviderWarehouse }
}

const buildTruxcargoOrderPayload = async (
  truxcargo: TruxcargoService,
  input: {
    orderNumber: string
    remoteOrderId?: string
    courierId?: string | number | null
    pickup?: Record<string, any> | null
    pickupLocationId?: string | null
    consignee: {
      name?: string | null
      phone?: string | null
      address?: string | null
      city?: string | null
      state?: string | null
      pincode?: string | number | null
    }
    paymentType?: string | null
    orderAmount?: string | number | null
    isInsurance?: boolean | number | null
    orderItems?: any[]
    packageWeight?: string | number | null
    packageLength?: string | number | null
    packageBreadth?: string | number | null
    packageHeight?: string | number | null
    company?: Record<string, any> | null
  },
) => {
  const truxPaymentMode = normalizeTruxcargoPaymentMode(input.paymentType)
  if (!truxPaymentMode) {
    throw new HttpError(400, 'Payment mode is required for Truxcargo order creation.')
  }

  const { warehouse, providerWarehouse } = await resolveTruxcargoWarehouseForPayload(truxcargo, {
    orderNumber: input.orderNumber,
    pickup: input.pickup,
    pickupLocationId: input.pickupLocationId,
  })

  const truxItems = Array.isArray(input.orderItems) && input.orderItems.length ? input.orderItems : [{}]
  const itemNames = truxItems
    .map((item: any) =>
      String(item?.name || item?.productName || item?.description || '').trim(),
    )
    .filter(Boolean)
  const truxProductDescription = itemNames.join(', ').slice(0, 250) || 'Product'
  const quantities = truxItems.map((item: any) => Number(item?.qty ?? item?.quantity ?? 1) || 1)
  const prices = truxItems.map(
    (item: any) => Number(item?.price ?? item?.selling_price ?? input.orderAmount ?? 0) || 0,
  )
  const skus = truxItems.map((item: any, index: number) =>
    String(item?.sku || `${input.orderNumber}-${index + 1}`).trim(),
  )
  const hsnCodes = truxItems.map((item: any) =>
    String(item?.hsn || item?.hsnCode || '6201').trim() || '6201',
  )
  const firstQuantity = quantities[0] || 1
  const totalQuantity = quantities.reduce((sum, qty) => sum + qty, 0) || firstQuantity
  const firstUnitPrice = prices[0] || Number(input.orderAmount ?? 0) || 1
  const truxOrderAmount = Number(input.orderAmount ?? firstUnitPrice) || firstUnitPrice || 1
  const truxCodAmount = truxPaymentMode === 'COD' ? Number(input.orderAmount ?? 0) || 0 : 0
  const truxWeightKg = normalizeWeightToKg(input.packageWeight ?? 0)
  const truxLength = Number(input.packageLength ?? 1) || 1
  const truxBreadth = Number(input.packageBreadth ?? 1) || 1
  const truxHeight = Number(input.packageHeight ?? 1) || 1
  const truxConsigneeName = String(input.consignee?.name || 'Customer').trim() || 'Customer'
  const truxConsigneePhone = String(input.consignee?.phone || '').replace(/\D/g, '')
  const truxConsigneePincode = String(input.consignee?.pincode || '').trim()
  const truxMerchantOrderNumber = String(input.orderNumber || '').trim()
  const truxRemoteOrderId =
    input.remoteOrderId || buildTruxcargoRemoteOrderId(truxMerchantOrderNumber)
  const truxProviderInvoiceNumber = truxRemoteOrderId
  const truxSellerName =
    String(
      providerWarehouse?.name ||
        input.pickup?.name ||
        input.pickup?.warehouse_name ||
        input.company?.name ||
        input.company?.brandName ||
        warehouse ||
        'Seller',
    ).trim() || 'Seller'

  return {
    order_id: truxRemoteOrderId,
    order_number: truxRemoteOrderId,
    client_order_id: truxMerchantOrderNumber,
    reference_id: truxMerchantOrderNumber,
    seller_order_id: truxMerchantOrderNumber,
    merchant_order_id: truxMerchantOrderNumber,
    courier_id: input.courierId,
    warehouse,
    payment_type: truxPaymentMode,
    payment_mode: truxPaymentMode,
    paymentmode: truxPaymentMode,
    paymentMode: truxPaymentMode,
    paymentModeType: truxPaymentMode,
    payment_method: truxPaymentMode,
    paymentMethod: truxPaymentMode,
    mode: truxPaymentMode,
    order_type: truxPaymentMode,
    total_amount: truxOrderAmount,
    cod_amount: truxCodAmount,
    collectable_amount: truxCodAmount,
    invoice_value: truxOrderAmount,
    insurance: input.isInsurance ? 'YES' : 'NO',
    product_description: truxProductDescription,
    productDescription: truxProductDescription,
    product_desc: truxProductDescription,
    description: truxProductDescription,
    item_description: truxProductDescription,
    quantity: quantities,
    count: quantities,
    qty: firstQuantity,
    product_quantity: totalQuantity,
    product_price: prices,
    sku: skus,
    hsn: hsnCodes[0],
    hsn_code: hsnCodes,
    hsnCode: hsnCodes[0],
    product_hsn: hsnCodes[0],
    weight: truxWeightKg,
    length: [truxLength],
    breadth: [truxBreadth],
    width: [truxBreadth],
    height: [truxHeight],
    name: truxConsigneeName,
    phone: truxConsigneePhone,
    address: input.consignee?.address || '',
    city: input.consignee?.city || '',
    state: input.consignee?.state || '',
    pincode: truxConsigneePincode,
    pin: truxConsigneePincode,
    pin_code: truxConsigneePincode,
    consignee_pincode: [truxConsigneePincode],
    seller_name: truxSellerName,
    seller_invoice_no: truxProviderInvoiceNumber,
    seller_invoiceno: truxProviderInvoiceNumber,
    sellerinvoiceno: truxProviderInvoiceNumber,
    seller_invoiceNo: truxProviderInvoiceNumber,
    sellerInvoiceNo: truxProviderInvoiceNumber,
    seller_invoice_number: truxProviderInvoiceNumber,
    sellerInvoiceNumber: truxProviderInvoiceNumber,
    seller_invoice: truxProviderInvoiceNumber,
    sellerInvoice: truxProviderInvoiceNumber,
    seller_inv_no: truxProviderInvoiceNumber,
    seller_inv: truxProviderInvoiceNumber,
    seller_invno: truxProviderInvoiceNumber,
    sellerInvNo: truxProviderInvoiceNumber,
    seller_inv_number: truxProviderInvoiceNumber,
    sellerInvNumber: truxProviderInvoiceNumber,
    seller_bill_no: truxProviderInvoiceNumber,
    seller_bill_number: truxProviderInvoiceNumber,
    sellerBillNo: truxProviderInvoiceNumber,
    invoice: truxProviderInvoiceNumber,
    invoice_no: truxProviderInvoiceNumber,
    invoiceNo: truxProviderInvoiceNumber,
    inv_no: truxProviderInvoiceNumber,
    invNo: truxProviderInvoiceNumber,
    invno: truxProviderInvoiceNumber,
    bill_no: truxProviderInvoiceNumber,
    billNo: truxProviderInvoiceNumber,
    bill_number: truxProviderInvoiceNumber,
  }
}

const createTruxcargoOrderWithRecovery = async ({
  truxcargo,
  payload,
  remoteOrderId,
  merchantOrderNumber,
  courierId,
}: {
  truxcargo: TruxcargoService
  payload: Record<string, any>
  remoteOrderId: string
  merchantOrderNumber: string
  courierId?: string | number | null
}): Promise<{ response: any; expectedOrderIds: string[] }> => {
  let activeRemoteOrderId = remoteOrderId
  const getExpectedOrderIds = () =>
    Array.from(
      new Set([activeRemoteOrderId, remoteOrderId, merchantOrderNumber].filter(Boolean)),
    )

  const recoverExistingTruxcargoOrder = async (reason: unknown) => {
    if (!isTruxcargoDuplicateOrderError(reason)) return null

    console.warn('[Truxcargo] Duplicate order detected, attempting remote recovery', {
      order_number: merchantOrderNumber,
      courier_id: courierId,
      reason: String(reason || '').slice(0, 300),
    })

    const lookupIds = getExpectedOrderIds()
    const lookupAttempts = lookupIds.flatMap((lookupOrderId) => [
      () =>
        truxcargo.trackShipment({
          order_id: lookupOrderId,
        }),
      () =>
        truxcargo.fetchAllWaybills({
          order_id: lookupOrderId,
          order_number: lookupOrderId,
        }),
      () =>
        truxcargo.fetchAllWaybills({
          search: lookupOrderId,
        }),
    ])

    for (const lookup of lookupAttempts) {
      try {
        const lookupResp = await lookup()
        const matchedOrder = lookupIds
          .map((lookupId) => findTruxcargoOrderInResponse(lookupResp, lookupId))
          .find(Boolean)
        if (!matchedOrder) {
          console.warn('[Truxcargo] Duplicate recovery lookup returned no exact order match', {
            order_number: merchantOrderNumber,
            lookup_ids: lookupIds,
          })
          continue
        }
        const identifiers = extractTruxcargoShipmentIdentifiers(matchedOrder)
        if (identifiers.awb) {
          console.warn('[Truxcargo] Recovered duplicate remote order', {
            order_number: merchantOrderNumber,
            awb_number: identifiers.awb,
            shipment_id: identifiers.shipmentId,
          })
          return {
            status: true,
            recovered_duplicate: true,
            data: {
              ...identifiers.raw,
              waybill: identifiers.awb,
              awb_number: identifiers.awb,
              shipment_id: identifiers.shipmentId || identifiers.awb,
              courier_name: identifiers.courierName,
              label: identifiers.label,
              manifest: identifiers.manifest,
              sort_code: identifiers.sortCode,
              rate: identifiers.courierCost,
            },
          }
        }
      } catch (lookupErr: any) {
        console.warn('[Truxcargo] Duplicate recovery lookup failed:', lookupErr?.message || lookupErr)
      }
    }

    return null
  }

  const retryWithFreshOrderId = async () => {
    activeRemoteOrderId = buildTruxcargoRemoteOrderId(merchantOrderNumber, true)
    console.warn('[Truxcargo] Retrying with fresh remote order id', {
      order_number: merchantOrderNumber,
      previous_remote_order_id: remoteOrderId,
      retry_remote_order_id: activeRemoteOrderId,
    })
    return truxcargo.createOrder(withTruxcargoRemoteIdentity(payload, activeRemoteOrderId))
  }

  let response: any
  try {
    response = await truxcargo.createOrder(payload)
  } catch (createErr: any) {
    const recovered = await recoverExistingTruxcargoOrder(createErr?.message || createErr)
    response = recovered || (isTruxcargoDuplicateOrderError(createErr?.message || createErr)
      ? await retryWithFreshOrderId()
      : null)
    if (!response) throw createErr
  }

  if (isTruxcargoRejectedResponse(response)) {
    const rejectionMessage = getTruxcargoRejectionMessage(
      response,
      'Truxcargo rejected the order creation request.',
    )
    const recovered = await recoverExistingTruxcargoOrder(rejectionMessage)
    response = recovered || (isTruxcargoDuplicateOrderError(rejectionMessage)
      ? await retryWithFreshOrderId()
      : null)
    if (!response) throw new HttpError(400, rejectionMessage)
  }

  if (isTruxcargoRejectedResponse(response)) {
    throw new HttpError(
      400,
      getTruxcargoRejectionMessage(response, 'Truxcargo rejected the order creation request.'),
    )
  }

  return { response, expectedOrderIds: getExpectedOrderIds() }
}

//ADMIN CALCULATION
export const fetchAvailableCouriersWithRatesAdmin = async (
  params: NimbusServiceabilityParams,
  planId?: string,
) => {
  return fetchAvailableCouriersWithRates(params, {
    planIdOverride: planId ?? null,
  })
}

function parseEddToDays(edd: string | null | undefined): number {
  if (!edd) return Infinity

  // Case 1: valid date (e.g. "2025-09-15")
  const asDate = new Date(edd)
  if (!isNaN(asDate.getTime())) {
    const today = new Date()
    const diffMs = asDate.getTime() - today.getTime()
    return Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)))
  }

  // Case 2: "2-3 Days" or "4 Days"
  const match = edd.match(/(\d+)/)
  if (match) return parseInt(match[1], 10)

  return Infinity
}

/**
 * Filter couriers by business_type
 * Only returns couriers that have the specified business type in their business_type array
 * @param courierList - Array of courier objects with at least an `id` property
 * @param expectedBusinessType - 'b2c' or 'b2b'
 * @returns Filtered array of couriers that support the expected business type
 */
async function filterCouriersByBusinessType(
  courierList: any[],
  expectedBusinessType: 'b2c' | 'b2b',
): Promise<any[]> {
  if (!courierList || courierList.length === 0) {
    return []
  }

  const courierIds = courierList
    .map((c: any) => c.id)
    .filter((id: any) => id !== undefined && id !== null)

  if (courierIds.length === 0) {
    return []
  }

  // Fetch business_type for all couriers
  const courierBusinessTypes = await db
    .select({ id: couriers.id, businessType: couriers.businessType })
    .from(couriers)
    .where(inArray(couriers.id, courierIds))

  const businessTypeMap = new Map(
    courierBusinessTypes.map((c) => [c.id, c.businessType as ('b2c' | 'b2b')[]]),
  )

  // Filter couriers to only include those with the expected business type
  const B2C_PROVIDER_FALLBACK_ALLOWLIST = new Set([
    'delhivery',
    'ekart',
    'xpressbees',
    'shipmozo',
    'shiprocket',
    'truxcargo',
    'icarry',
    'quickpost',
  ])

  const filtered = courierList.filter((c: any) => {
    const types = businessTypeMap.get(c.id) || []
    const hasBusinessType = Array.isArray(types) && types.includes(expectedBusinessType)
    const providerKey = String(c?.integration_type || c?.service_provider || c?.serviceProvider || '')
      .trim()
      .toLowerCase()
    const allowByProviderFallback =
      expectedBusinessType === 'b2c' &&
      !hasBusinessType &&
      B2C_PROVIDER_FALLBACK_ALLOWLIST.has(providerKey)

    if (!hasBusinessType && !allowByProviderFallback) {
      console.log('ðŸš« Removing courier - wrong business_type', {
        courierId: c.id,
        courierName: c.name,
        businessType: types,
        expected: expectedBusinessType,
      })
    }

    return hasBusinessType || allowByProviderFallback
  })

  return filtered
}

type FetchCouriersOptions =
  | string
  | {
      userId?: string
      planIdOverride?: string | null
      planFallbackName?: string | null
    }

export const fetchAvailableCouriersWithRates = async (
  params: NimbusServiceabilityParams & { pickupId?: string },
  userOrOptions?: FetchCouriersOptions,
) => {
  try {
    // âœ… B2C only - B2B should use fetchAvailableCouriersWithRatesB2B
    if (params.shipment_type && params.shipment_type !== 'b2c') {
      throw new Error(
        `fetchAvailableCouriersWithRates is for B2C only. Use fetchAvailableCouriersWithRatesB2B for ${params.shipment_type}`,
      )
    }

    const options =
      typeof userOrOptions === 'string'
        ? {
            userId: userOrOptions,
          }
        : (userOrOptions ?? {})

    const { userId, planIdOverride, planFallbackName } = options

    const isCalculator = params.isCalculator === true

    // ðŸ”¹ Cache key (per user + params)
    const normalizePincode = (value: unknown): number | undefined => {
      const raw =
        typeof value === 'number' && Number.isFinite(value)
          ? String(Math.trunc(value))
          : typeof value === 'string'
            ? value.trim()
            : ''
      if (!/^\d{6}$/.test(raw)) return undefined
      return Number(raw)
    }

    const resolveServiceabilityPincode = (...values: unknown[]) => {
      for (const value of values) {
        const normalized = normalizePincode(value)
        if (normalized !== undefined) return normalized.toString()
      }
      return undefined
    }

    // const isReverseShipment = params.isReverse === true || params.payment_type === 'reverse'

    // Build registry of enabled couriers by service provider
    // Filter by business type: check if business_type JSONB array contains 'b2c'
    const SUPPORTED_PROVIDERS = [
      'delhivery',
      'ekart',
      'xpressbees',
      'shipmozo',
      'shiprocket',
      'truxcargo',
      'icarry',
      'quickpost',
    ]
    const fetchSystemCourierRows = async () =>
      db
        .select({
          id: couriers.id,
          serviceProvider: couriers.serviceProvider,
          name: couriers.name,
          isEnabled: couriers.isEnabled,
          createdAt: couriers.createdAt,
        })
        .from(couriers)

    const upsertProviderSeedRows = async (
      provider: 'shiprocket' | 'truxcargo' | 'icarry',
      rows: Array<{ id: number; name: string; businessType: readonly ('b2c' | 'b2b')[] }>,
    ) => {
      if (!rows.length) return
      await db
        .insert(couriers)
        .values(
          rows.map((row) => ({
            id: row.id,
            name: row.name,
            serviceProvider: provider,
            isEnabled: true,
            businessType: [...row.businessType],
            updatedAt: new Date(),
          })) as any,
        )
        .onConflictDoUpdate({
          target: [couriers.id, couriers.serviceProvider],
          set: {
            name: sql`excluded.name`,
            // Keep manual disable intact where rows already exist.
            isEnabled: sql`${couriers.isEnabled}`,
            businessType: sql`excluded.business_type`,
            updatedAt: new Date(),
          },
        })
    }

    let systemCourierRows = await fetchSystemCourierRows()
    const existingProviders = new Set(
      systemCourierRows
        .map((row) => String(row?.serviceProvider || '').trim().toLowerCase())
        .filter(Boolean),
    )

    // Bootstrap core aggregators so client courier cards are visible even before manual sync.
    if (!existingProviders.has('shiprocket')) {
      await upsertProviderSeedRows('shiprocket', SHIPROCKET_COURIER_SEEDS)
    }
    if (!existingProviders.has('truxcargo')) {
      await upsertProviderSeedRows('truxcargo', TRUXCARGO_COURIER_SEEDS)
    }
    if (!existingProviders.has('icarry')) {
      await upsertProviderSeedRows('icarry', ICARRY_COURIER_SEEDS)
    }

    let quickpostRateRecords: QuickpostRate[] = []
    const quickpostCredentials = await getEffectiveCourierConfig<QuickpostConfig>('quickpost', 'b2c')
    if (quickpostCredentials || (process.env.QUICKPOST_EMAIL && process.env.QUICKPOST_PASSWORD)) {
      const originPincode = resolveServiceabilityPincode(params.origin, params.source_pincode, params.origin_pincode, params.pickup_pincode)
      const destinationPincode = resolveServiceabilityPincode(params.destination, params.destination_pincode, params.delivery_pincode)
      const weightKg = normalizeWeightToKg(params.weight)
      if (originPincode && destinationPincode && weightKg > 0 && !params.isReverse) {
        try {
          quickpostRateRecords = await new QuickpostService().quote({
            pickUpPincode: originPincode, deliveryPincode: destinationPincode,
            applicableWeight: weightKg,
            length: Number(params.length) || 1,
            width: Number(params.breadth) || 1,
            height: Number(params.height) || 1,
            paymentType: params.payment_type === 'cod' ? 'COD' : 'Prepaid',
            declaredValue: Number(params.order_amount ?? params.orderAmount) || 1,
          })
          await syncQuickpostCouriers(quickpostRateRecords)
        } catch (error: any) {
          console.warn('[Courier serviceability] additional courier quote failed:', error?.message)
        }
      }
    }

    // Reload after potential bootstrap so provider buckets include newly seeded rows.
    systemCourierRows = await fetchSystemCourierRows()

    const normalizeProviderKey = (value?: string | null) => normalizeIntegrationTypeAlias(value)

    const makeCourierIdentityKey = (courier: {
      id: number | string
      integration_type?: string | null
      serviceProvider?: string | null
      max_slab_weight?: number | null
    }) =>
      `${String(courier.id)}__${normalizeProviderKey(courier.integration_type || courier.serviceProvider || null)}__${courier.max_slab_weight ?? 'base'}`

    const courierNameAlreadyHasWeight = (name?: string | null) =>
      /\b\d+(\.\d+)?\s*(k\.?\s*g\.?|kg)\b/i.test(String(name || ''))

    const formatCourierOptionName = (courierName: string, slabWeightTo: number | null) => {
      if (courierNameAlreadyHasWeight(courierName)) return courierName
      return formatCourierSlabDisplayName(courierName, slabWeightTo)
    }

    interface CourierRow {
      id: number
      serviceProvider: string | null
      name: string
      isEnabled: boolean | null
      createdAt: Date | null
    }

    interface ProviderBucket {
      rows: CourierRow[]
      idSet: Set<number>
    }

    const providerCourierBuckets = new Map<string, ProviderBucket>()

    for (const row of systemCourierRows) {
      const providerKey = normalizeProviderKey(row.serviceProvider)
      if (!providerKey || !SUPPORTED_PROVIDERS.includes(providerKey)) continue
      const rowEnabled = Boolean((row as any)?.isEnabled)
      if (!rowEnabled) continue
      if (providerKey === 'delhivery' && !DELHIVERY_ALLOWED_COURIER_IDS.includes(Number(row.id))) {
        continue
      }

      if (!providerCourierBuckets.has(providerKey)) {
        providerCourierBuckets.set(providerKey, { rows: [], idSet: new Set<number>() })
      }

      const bucket = providerCourierBuckets.get(providerKey)!
      bucket.rows.push(row)
      bucket.idSet.add(Number(row.id))
    }

    const systemCourierMap = Object.fromEntries(
      [...providerCourierBuckets.entries()].map(([providerKey, bucket]) => [providerKey, bucket.idSet]),
    ) as Record<string, Set<number>>

    const refreshProviderBucketFromDb = async (providerKey: string, courierIds: number[]) => {
      const normalizedProvider = normalizeProviderKey(providerKey)
      const uniqueIds = [
        ...new Set(
          courierIds.map((id) => Number(id)).filter((id) => Number.isFinite(id)),
        ),
      ]
      if (!normalizedProvider || !uniqueIds.length) return

      const enabledRows = await db
        .select({
          id: couriers.id,
          serviceProvider: couriers.serviceProvider,
          name: couriers.name,
          isEnabled: couriers.isEnabled,
          createdAt: couriers.createdAt,
        })
        .from(couriers)
        .where(
          and(
            sql`lower(${couriers.serviceProvider}) = ${normalizedProvider}`,
            eq(couriers.isEnabled, true),
            inArray(couriers.id, uniqueIds),
          ),
        )

      if (!enabledRows.length) {
        providerCourierBuckets.delete(normalizedProvider)
        delete systemCourierMap[normalizedProvider]
        return
      }

      providerCourierBuckets.set(normalizedProvider, {
        rows: enabledRows,
        idSet: new Set<number>(enabledRows.map((row) => Number(row.id))),
      })
      systemCourierMap[normalizedProvider] = new Set<number>(enabledRows.map((row) => Number(row.id)))
    }

    const syncShipmozoCourierRows = async (records: any[]) => {
      const normalizedRows = records
        .map((record) => {
          const courierId = Number(
            record?.courier_id ?? record?.id ?? record?.service_id ?? record?.provider_id ?? NaN,
          )
          const courierName = String(
            record?.courier_company_service ??
              record?.courier_name ??
              record?.courier_company ??
              record?.courier ??
              '',
          ).trim()

          if (!Number.isFinite(courierId) || !courierName) return null

          return {
            id: courierId,
            name: courierName,
            serviceProvider: 'shipmozo',
            isEnabled: true,
            businessType: ['b2c'],
            updatedAt: new Date(),
          }
        })
        .filter((row): row is NonNullable<typeof row> => Boolean(row))

      if (!normalizedRows.length) return

      await db
        .insert(couriers)
        .values(normalizedRows as any)
        .onConflictDoUpdate({
          target: [couriers.id, couriers.serviceProvider],
          set: {
            name: sql`excluded.name`,
            isEnabled: sql`${couriers.isEnabled}`,
            businessType: sql`excluded.business_type`,
            updatedAt: new Date(),
          },
        })

      await refreshProviderBucketFromDb(
        'shipmozo',
        normalizedRows.map((row) => Number(row.id)),
      )
    }

    const syncShiprocketCourierRows = async (records: any[]) => {
      const normalizedRows = records
        .map((record) => {
          const courierId = Number(
            record?.courier_company_id ?? record?.courier_id ?? record?.id ?? NaN,
          )
          const courierName = String(
            record?.courier_name ??
              record?.available_courier_company ??
              record?.name ??
              '',
          ).trim()

          if (!Number.isFinite(courierId) || !courierName) return null

          return {
            id: courierId,
            name: courierName,
            serviceProvider: 'shiprocket',
            isEnabled: true,
            businessType: ['b2c'],
            updatedAt: new Date(),
          }
        })
        .filter((row): row is NonNullable<typeof row> => Boolean(row))

      if (!normalizedRows.length) return

      await db
        .insert(couriers)
        .values(normalizedRows as any)
        .onConflictDoUpdate({
          target: [couriers.id, couriers.serviceProvider],
          set: {
            name: sql`excluded.name`,
            isEnabled: sql`${couriers.isEnabled}`,
            businessType: sql`excluded.business_type`,
            updatedAt: new Date(),
          },
        })

      await refreshProviderBucketFromDb(
        'shiprocket',
        normalizedRows.map((row) => Number(row.id)),
      )
    }

    interface ServiceableProviderMeta {
      providerKey: string
      providerId: string
      providerName?: string
      codAvailable: boolean
      prepaidAvailable: boolean
      edd: string
      raw: any
      matchedCourierIds: Set<number>
    }

    const serviceableProviders = new Map<string, ServiceableProviderMeta>()

    const registerServiceableProvider = (
      providerKeyCandidate: string,
      meta: Omit<ServiceableProviderMeta, 'providerKey' | 'matchedCourierIds'>,
    ) => {
      const normalizedKey = normalizeProviderKey(providerKeyCandidate)
      if (!normalizedKey) return
      serviceableProviders.set(normalizedKey, {
        ...meta,
        providerKey: normalizedKey,
        matchedCourierIds: new Set<number>(),
      })
    }

    const isCourierInSystem = (provider: string | undefined, id: any) => {
      if (!provider) return false
      const normalizedProvider = provider.toLowerCase()
      const set = systemCourierMap[normalizedProvider]
      if (!set) return false
      const numericId = Number(id)
      if (Number.isNaN(numericId)) return false
      return set.has(numericId)
    }

    // Registry of enabled providers (by serviceProvider string)
    const enabledProviders = new Set(Object.keys(systemCourierMap))
    const requestedProviders = Array.isArray(params.service_providers)
      ? params.service_providers
          .map((provider) => normalizeProviderKey(provider))
          .filter((provider): provider is string => Boolean(provider))
      : []
    if (requestedProviders.length) {
      for (const provider of Array.from(enabledProviders)) {
        if (!requestedProviders.includes(provider)) {
          enabledProviders.delete(provider)
        }
      }
    }

    // ðŸ”¹ Start with an empty list of candidate couriers
    let combinedCouriers: any[] = []

    // ðŸŸ¢ Delhivery Serviceability (called for both calculator and non-calculator flows)
    let delhiveryAvailable = false
    let delhiveryOriginServiceable = false
    let delhiveryDestinationServiceable = false
    let delhiveryEDD = '3-5 Days'
    let delhiveryResp: any = null
    const normalizedPaymentType = String(params.payment_type || 'prepaid')
      .trim()
      .toLowerCase()
    const delhiveryRequiresCOD = normalizedPaymentType === 'cod'

    if (enabledProviders.has('delhivery')) {
      const delhivery = new DelhiveryService()
      const originPincode = resolveServiceabilityPincode(
        params.origin,
        params.source_pincode,
        params.origin_pincode,
        params.pickup_pincode,
      )
      const destinationPincode = resolveServiceabilityPincode(
        params.destination,
        params.destination_pincode,
        params.delivery_pincode,
      )

      console.log('[Serviceability] Delhivery pincode check start', {
        mode: isCalculator ? 'calculator' : 'standard',
        origin: originPincode,
        destination: destinationPincode,
      })

      if (originPincode && destinationPincode) {
        try {
          const [originResp, destinationResp] = await Promise.all([
            delhivery.checkServiceability(originPincode),
            delhivery.checkServiceability(destinationPincode),
          ])
          delhiveryResp = destinationResp

          const originService = originResp?.delivery_codes?.[0]?.postal_code
          const destinationService = destinationResp?.delivery_codes?.[0]?.postal_code

          delhiveryOriginServiceable =
            Boolean(originResp?.delivery_codes?.length) && originService?.pickup === 'Y'
          delhiveryDestinationServiceable =
            Boolean(destinationResp?.delivery_codes?.length) &&
            (delhiveryRequiresCOD
              ? destinationService?.cod === 'Y'
              : destinationService?.pre_paid === 'Y')

          console.log('[Serviceability] Delhivery pincode check result', {
            mode: isCalculator ? 'calculator' : 'standard',
            origin: originPincode,
            destination: destinationPincode,
            paymentType: normalizedPaymentType,
            requiresCOD: delhiveryRequiresCOD,
            originAvailableRecords: originResp?.delivery_codes?.length ?? 0,
            destinationAvailableRecords: destinationResp?.delivery_codes?.length ?? 0,
            originPickup: originService?.pickup,
            destinationPrePaid: destinationService?.pre_paid,
            destinationCod: destinationService?.cod,
            destinationRemark: destinationService?.remark ?? '',
          })

          delhiveryAvailable = delhiveryOriginServiceable && delhiveryDestinationServiceable

          // Keep calculator path lighter: serviceability is required, TAT is optional.
          if (delhiveryAvailable && !isCalculator) {
            const tatResp = await delhivery.getExpectedTAT(
              originPincode,
              destinationPincode,
              'S',
              'B2C',
            )
            if (tatResp && Number.isFinite(Number(tatResp)) && Number(tatResp) > 0) {
              delhiveryEDD = `${Number(tatResp)} Days`
            }
            console.log('[Serviceability] Delhivery TAT evaluated', {
              mode: 'standard',
              origin: originPincode,
              destination: destinationPincode,
              tat: tatResp,
              edd: delhiveryEDD,
            })
          }
        } catch (err: any) {
          delhiveryAvailable = false
          delhiveryOriginServiceable = false
          delhiveryDestinationServiceable = false
          console.error('❌ Delhivery serviceability error:', {
            pincode: destinationPincode,
            status: err?.response?.status ?? err?.statusCode ?? null,
            data: err?.response?.data ?? null,
            message: err?.message || 'Failed to fetch Delhivery serviceability',
          })
        }
      } else {
        console.log('[Serviceability] Delhivery pincode validation skipped (missing input)', {
          mode: isCalculator ? 'calculator' : 'standard',
          origin: originPincode,
          destination: destinationPincode,
        })
      }
    }

    if (delhiveryAvailable) {
      registerServiceableProvider('delhivery', {
        providerId: 'delhivery',
        providerName: 'Delhivery',
        codAvailable: delhiveryResp?.delivery_codes?.[0]?.postal_code?.cod === 'Y',
        prepaidAvailable: delhiveryResp?.delivery_codes?.[0]?.postal_code?.pre_paid === 'Y',
        edd: delhiveryEDD,
        raw: delhiveryResp,
      })
    }

    console.log('[Serviceability] Delhivery candidate couriers prepared', {
      mode: isCalculator ? 'calculator' : 'standard',
      destination: params.destination?.toString(),
      available: delhiveryAvailable,
      originServiceable: delhiveryOriginServiceable,
      destinationServiceable: delhiveryDestinationServiceable,
      candidates: providerCourierBuckets.get('delhivery')?.rows.length ?? 0,
    })

    // ðŸŸ¢ Ekart Serviceability V3
    let ekartAvailable = false
    let ekartResp: any = null
    let ekartEDD = '3-5 Days'
    if (enabledProviders.has('ekart')) {
      const ekart = new EkartService()
      const originPincode = resolveServiceabilityPincode(
        params.origin,
        params.source_pincode,
        params.origin_pincode,
        params.pickup_pincode,
      )
      const destinationPincode = resolveServiceabilityPincode(
        params.destination,
        params.destination_pincode,
        params.delivery_pincode,
      )
      const orderAmountValue = Number(params.order_amount ?? params.orderAmount ?? 0)
      const invoiceAmountAvailable = orderAmountValue > 0

      if (!invoiceAmountAvailable) {
        console.warn('âš ï¸ Skipping Ekart serviceability: positive order_amount required', {
          originPincode,
          destinationPincode,
          order_amount: params.order_amount ?? params.orderAmount ?? null,
        })
      }

      if (originPincode && destinationPincode && invoiceAmountAvailable) {
        try {
          ekartResp = await ekart.checkServiceability({
            pickupPincode: originPincode,
            dropPincode: destinationPincode,
            length: String(params.length ?? 0),
            height: String(params.height ?? 0),
            width: String(params.breadth ?? 0),
            weight: String(Number(params.weight ?? 0) / 1000), // grams â†’ kg
            paymentType: params.payment_type === 'cod' ? 'COD' : 'Prepaid',
            invoiceAmount: String(orderAmountValue),
            codAmount: params.payment_type === 'cod' ? String(orderAmountValue) : undefined,
          })
          ekartAvailable = ekartResp.serviceable === true
          console.log('[Serviceability] Ekart response', {
            serviceable: ekartResp.serviceable,
            records: ekartResp.records?.length ?? null,
            availability: ekartResp.availability,
          })
          if (ekartResp?.tat) {
            ekartEDD = `${ekartResp.tat} Days`
          }
        } catch (err: any) {
          console.error(
            'âŒ Ekart serviceability error:',
            err?.response?.data || err?.message || err,
          )
        }
      }
    }

    const getFirstNonEmptyString = (...values: Array<string | undefined | null>) => {
      for (const value of values) {
        if (typeof value === 'string' && value.trim()) {
          return value.trim()
        }
      }
      return null
    }

    if (ekartAvailable) {
      const ekartProviderIdentifier =
        getFirstNonEmptyString(
          ekartResp?.availability?.service_type,
          ekartResp?.availability?.courier_id,
        ) ?? 'ekart'

      registerServiceableProvider(ekartProviderIdentifier, {
        providerId: ekartProviderIdentifier,
        providerName: 'Ekart Logistics',
        codAvailable: ekartResp?.codAvailable ?? true,
        prepaidAvailable: ekartResp?.prepaidAvailable ?? true,
        edd: ekartEDD,
        raw: ekartResp,
      })

      console.log('[Serviceability] Ekart candidate couriers prepared', {
        mode: isCalculator ? 'calculator' : 'standard',
        destination: params.destination?.toString(),
        available: ekartAvailable,
        records: ekartResp?.records?.length ?? 0,
        candidates: providerCourierBuckets.get('ekart')?.rows.length ?? 0,
      })
    }

    let xpressbeesAvailable = false
    let xpressbeesResp: any = null
    if (enabledProviders.has('xpressbees')) {
      const xpressbees = new XpressbeesService()
      const originPincode = resolveServiceabilityPincode(
        params.origin,
        params.source_pincode,
        params.origin_pincode,
        params.pickup_pincode,
      )
      const destinationPincode = resolveServiceabilityPincode(
        params.destination,
        params.destination_pincode,
        params.delivery_pincode,
      )
      const orderAmountValue = Number(params.order_amount ?? params.orderAmount ?? 0)

      if (originPincode && destinationPincode && orderAmountValue > 0) {
        try {
          xpressbeesResp = await xpressbees.checkServiceability({
            origin: originPincode,
            destination: destinationPincode,
            payment_type: params.payment_type === 'cod' ? 'cod' : 'prepaid',
            order_amount: String(orderAmountValue),
            weight: String(Number(params.weight ?? 0)),
            length: String(Number(params.length ?? 0)),
            breadth: String(Number(params.breadth ?? 0)),
            height: String(Number(params.height ?? 0)),
          })
          xpressbeesAvailable = xpressbeesResp.serviceable === true
          console.log('[Serviceability] Xpressbees response', {
            serviceable: xpressbeesResp.serviceable,
            records: xpressbeesResp.records?.length ?? 0,
          })
        } catch (err: any) {
          console.error(
            'âŒ Xpressbees serviceability error:',
            err?.response?.data || err?.message || err,
          )
        }
      }
    }

    if (xpressbeesAvailable) {
      registerServiceableProvider('xpressbees', {
        providerId: 'xpressbees',
        providerName: 'Xpressbees',
        codAvailable: xpressbeesResp?.codAvailable ?? true,
        prepaidAvailable: xpressbeesResp?.prepaidAvailable ?? true,
        edd: '3-5 Days',
        raw: xpressbeesResp,
      })

      console.log('[Serviceability] Xpressbees candidate couriers prepared', {
        mode: isCalculator ? 'calculator' : 'standard',
        destination: params.destination?.toString(),
        available: xpressbeesAvailable,
        records: xpressbeesResp?.records?.length ?? 0,
        candidates: providerCourierBuckets.get('xpressbees')?.rows.length ?? 0,
      })
    }

    let shiprocketAvailable = false
    let shiprocketResp: any = null
    let shiprocketRateRecords: any[] = []
    if (enabledProviders.has('shiprocket')) {
      const shiprocket = new ShiprocketCourierService()
      const originPincode = resolveServiceabilityPincode(
        params.origin,
        params.source_pincode,
        params.origin_pincode,
        params.pickup_pincode,
      )
      const destinationPincode = resolveServiceabilityPincode(
        params.destination,
        params.destination_pincode,
        params.delivery_pincode,
      )
      const orderAmountValue = Number(params.order_amount ?? params.orderAmount ?? 0)
      const weightKg = normalizeWeightToKg(params.weight)

      if (originPincode && destinationPincode && weightKg > 0) {
        try {
          shiprocketResp = await shiprocket.checkCourierServiceability({
            pickup_postcode: Number(originPincode),
            delivery_postcode: Number(destinationPincode),
            cod: params.payment_type === 'cod' ? 1 : 0,
            weight: weightKg,
            length: Number(params.length ?? 0) || undefined,
            breadth: Number(params.breadth ?? 0) || undefined,
            height: Number(params.height ?? 0) || undefined,
            declared_value: orderAmountValue > 0 ? orderAmountValue : undefined,
            is_return: params.payment_type === 'reverse' || params.isReverse === true ? 1 : 0,
          })

          shiprocketRateRecords = Array.isArray(shiprocketResp?.data?.available_courier_companies)
            ? shiprocketResp.data.available_courier_companies
            : Array.isArray(shiprocketResp?.available_courier_companies)
              ? shiprocketResp.available_courier_companies
              : []
          shiprocketAvailable = shiprocketRateRecords.length > 0

          console.log('[Serviceability] Shiprocket response', {
            available: shiprocketAvailable,
            records: shiprocketRateRecords.length,
          })

          if (shiprocketAvailable) {
            await syncShiprocketCourierRows(shiprocketRateRecords)
            registerServiceableProvider('shiprocket', {
              providerId: 'shiprocket',
              providerName: 'Shiprocket',
              codAvailable: true,
              prepaidAvailable: true,
              edd: '3-5 Days',
              raw: shiprocketResp,
            })
          }
        } catch (err: any) {
          console.error('âŒ Shiprocket serviceability error:', err?.message || err)
        }
      }
    }

    if (shiprocketAvailable) {
      console.log('[Serviceability] Shiprocket candidate couriers prepared', {
        mode: isCalculator ? 'calculator' : 'standard',
        destination: params.destination?.toString(),
        available: shiprocketAvailable,
        records: shiprocketRateRecords?.length ?? 0,
        candidates: providerCourierBuckets.get('shiprocket')?.rows.length ?? 0,
      })
    }

    let shipmozoAvailable = false
    let shipmozoResp: any = null
    let shipmozoRateRecords: any[] = []
    let shipmozoPincodeResponse: any = null
    if (enabledProviders.has('shipmozo')) {
      const shipmozo = new ShipmozoService()
      const originPincode = resolveServiceabilityPincode(
        params.origin,
        params.source_pincode,
        params.origin_pincode,
        params.pickup_pincode,
      )
      const destinationPincode = resolveServiceabilityPincode(
        params.destination,
        params.destination_pincode,
        params.delivery_pincode,
      )
      const orderAmountValue = Number(params.order_amount ?? params.orderAmount ?? 0)

      if (originPincode && destinationPincode) {
        try {
          const serviceabilityResp = await shipmozo.checkPincodeServiceability({
            pickup_pincode: originPincode,
            delivery_pincode: destinationPincode,
          })
          shipmozoPincodeResponse = serviceabilityResp

          const shipmozoServiceabilityPayload = serviceabilityResp as any
          const rawShipmozoServiceable =
            shipmozoServiceabilityPayload?.data?.serviceable ??
            shipmozoServiceabilityPayload?.serviceable ??
            shipmozoServiceabilityPayload?.data?.is_serviceable ??
            shipmozoServiceabilityPayload?.is_serviceable
          shipmozoAvailable =
            rawShipmozoServiceable === true ||
            rawShipmozoServiceable === 1 ||
            String(rawShipmozoServiceable).toLowerCase() === 'true' ||
            String(rawShipmozoServiceable).toLowerCase() === 'yes'
          console.log('[Serviceability] Shipmozo pincode response', {
            serviceable: shipmozoAvailable,
            originPincode,
            destinationPincode,
          })

          if (
            Number(params.weight ?? 0) > 0 &&
            Number(params.length ?? 0) > 0 &&
            Number(params.breadth ?? 0) > 0 &&
            Number(params.height ?? 0) > 0
          ) {
            shipmozoResp = await shipmozo.rateCalculator({
              order_id: '',
              pickup_pincode: Number(originPincode),
              delivery_pincode: Number(destinationPincode),
              payment_type: params.payment_type === 'cod' ? 'COD' : 'PREPAID',
              shipment_type:
                params.payment_type === 'reverse' || params.isReverse === true ? 'RETURN' : 'FORWARD',
              order_amount: orderAmountValue > 0 ? orderAmountValue : 1,
              type_of_package: 'SPS',
              rov_type: 'ROV_OWNER',
              cod_amount: params.payment_type === 'cod' ? String(orderAmountValue) : '',
              weight: Number(params.weight ?? 0),
              dimensions: [
                {
                  no_of_box: '1',
                  length: String(Number(params.length ?? 0)),
                  width: String(Number(params.breadth ?? 0)),
                  height: String(Number(params.height ?? 0)),
                },
              ],
            })

            shipmozoRateRecords = Array.isArray(shipmozoResp?.data)
              ? shipmozoResp.data
              : Array.isArray(shipmozoResp?.data?.rates)
                ? shipmozoResp.data.rates
                : Array.isArray(shipmozoResp?.data?.couriers)
                  ? shipmozoResp.data.couriers
                  : []

            if (shipmozoRateRecords.length) {
              shipmozoAvailable = true
              await syncShipmozoCourierRows(shipmozoRateRecords)
              registerServiceableProvider('shipmozo', {
                providerId: 'shipmozo',
                providerName: 'Shipmozo',
                codAvailable: true,
                prepaidAvailable: true,
                edd: '3-7 Days',
                raw: shipmozoResp,
              })
            }
          }

          if (shipmozoAvailable && !serviceableProviders.has('shipmozo')) {
            registerServiceableProvider('shipmozo', {
              providerId: 'shipmozo',
              providerName: 'Shipmozo',
              codAvailable: true,
              prepaidAvailable: true,
              edd: '3-7 Days',
              raw: shipmozoResp ?? shipmozoPincodeResponse,
            })
            console.log('[Serviceability] Shipmozo fallback enabled from pincode serviceability', {
              originPincode,
              destinationPincode,
              hasRateRecords: shipmozoRateRecords.length > 0,
            })
          }
        } catch (err: any) {
          console.error('âŒ Shipmozo serviceability error:', err?.message || err)
        }
      }
    }

    if (shipmozoAvailable) {
      console.log('[Serviceability] Shipmozo candidate couriers prepared', {
        mode: isCalculator ? 'calculator' : 'standard',
        destination: params.destination?.toString(),
        available: shipmozoAvailable,
        records: shipmozoRateRecords?.length ?? 0,
        candidates: providerCourierBuckets.get('shipmozo')?.rows.length ?? 0,
      })
    }

    let truxcargoAvailable = false
    let truxcargoResp: any = null
    let truxcargoRateRecords: any[] = []
    if (enabledProviders.has('truxcargo')) {
      const truxcargo = new TruxcargoService()
      const originPincode = resolveServiceabilityPincode(
        params.origin,
        params.source_pincode,
        params.origin_pincode,
        params.pickup_pincode,
      )
      const destinationPincode = resolveServiceabilityPincode(
        params.destination,
        params.destination_pincode,
        params.delivery_pincode,
      )
      const orderAmountValue = Number(params.order_amount ?? params.orderAmount ?? 0)
      const weightKg = normalizeWeightToKg(params.weight)

      if (originPincode && destinationPincode && weightKg > 0) {
        try {
          const truxPaymentMode = params.payment_type === 'cod' ? 'COD' : 'PREPAID'
          const truxPartner = String(
            params.courier_id || TRUXCARGO_COURIER_SEEDS[0]?.id || '701',
          ).trim()
          truxcargoResp = await truxcargo.checkPincodeServiceability({
            partner: truxPartner,
            origin: originPincode,
            destination: destinationPincode,
            mode: truxPaymentMode,
            invoice_value: orderAmountValue > 0 ? orderAmountValue : undefined,
            cod_amount: params.payment_type === 'cod' ? orderAmountValue : 0,
            pickup_pincode: originPincode,
            delivery_pincode: destinationPincode,
            payment_type: params.payment_type === 'cod' ? 'cod' : 'prepaid',
            weight: weightKg,
            length: Number(params.length ?? 0) || undefined,
            breadth: Number(params.breadth ?? 0) || undefined,
            height: Number(params.height ?? 0) || undefined,
            order_amount: orderAmountValue > 0 ? orderAmountValue : undefined,
          })

          truxcargoRateRecords = Array.isArray(truxcargoResp?.data)
            ? truxcargoResp.data
            : Array.isArray(truxcargoResp?.data?.records)
              ? truxcargoResp.data.records
              : Array.isArray(truxcargoResp?.records)
                ? truxcargoResp.records
                : []
          const truxStatusText = String(
            truxcargoResp?.status ?? truxcargoResp?.data?.status ?? '',
          )
            .trim()
            .toLowerCase()
          truxcargoAvailable =
            truxcargoRateRecords.length > 0 ||
            truxcargoResp?.success === true ||
            truxcargoResp?.status === true ||
            ['yes', 'true', 'serviceable'].includes(truxStatusText)

          if (truxcargoAvailable) {
            registerServiceableProvider('truxcargo', {
              providerId: 'truxcargo',
              providerName: 'Truxcargo',
              codAvailable: true,
              prepaidAvailable: true,
              edd: '3-6 Days',
              raw: truxcargoResp,
            })
          }
        } catch (err: any) {
          console.error('❌ Truxcargo serviceability error:', err?.message || err)
        }
      }
    }

    let icarryAvailable = false
    let icarryResp: any = null
    let icarryRateRecords: any[] = []
    if (enabledProviders.has('icarry')) {
      const icarry = new IcarryService()
      const originPincode = resolveServiceabilityPincode(
        params.origin,
        params.source_pincode,
        params.origin_pincode,
        params.pickup_pincode,
      )
      const destinationPincode = resolveServiceabilityPincode(
        params.destination,
        params.destination_pincode,
        params.delivery_pincode,
      )
      const orderAmountValue = Number(params.order_amount ?? params.orderAmount ?? 0)
      const weightKg = normalizeWeightToKg(params.weight)

      if (originPincode && destinationPincode && weightKg > 0) {
        try {
          icarryResp = await icarry.getEstimateSingleShipment({
            origin_pincode: originPincode,
            destination_pincode: destinationPincode,
            origin_country_code: 'IN',
            destination_country_code: 'IN',
            shipment_mode: 'S',
            shipment_type: 'P',
            shipment_value: orderAmountValue > 0 ? orderAmountValue : 1,
            weight: Math.max(1, Math.round(weightKg * 1000)),
            length: Number(params.length ?? 0) || 1,
            breadth: Number(params.breadth ?? 0) || 1,
            height: Number(params.height ?? 0) || 1,
          } as any)

          icarryRateRecords = Array.isArray((icarryResp as any)?.estimate)
            ? (icarryResp as any).estimate
            : Array.isArray((icarryResp as any)?.data?.estimate)
              ? (icarryResp as any).data.estimate
              : Array.isArray((icarryResp as any)?.data)
                ? (icarryResp as any).data
                : []
          icarryAvailable = icarryRateRecords.length > 0

          if (icarryAvailable) {
            registerServiceableProvider('icarry', {
              providerId: 'icarry',
              providerName: 'iCarry',
              codAvailable: true,
              prepaidAvailable: true,
              edd: '3-6 Days',
              raw: icarryResp,
            })
          }
        } catch (err: any) {
          console.error('❌ iCarry serviceability error:', err?.message || err)
        }
      }
    }

    if (quickpostRateRecords.length) {
      registerServiceableProvider('quickpost', {
        providerId: 'quickpost', codAvailable: true, prepaidAvailable: true,
        edd: '3-6 Days', raw: quickpostRateRecords,
      })
    }

    for (const [providerKey, bucket] of providerCourierBuckets.entries()) {
      const providerMeta = serviceableProviders.get(providerKey)
      if (!providerMeta) continue

      for (const courier of bucket.rows) {
        const xpressbeesRecord =
          providerKey === 'xpressbees'
            ? xpressbeesResp?.records?.find(
                (record: any) => String(record?.id || '').trim() === String(courier.id).trim(),
              )
            : null
        const shipmozoRecord =
          providerKey === 'shipmozo'
            ? shipmozoRateRecords?.find(
                (record: any) =>
                  String(
                    record?.courier_id ??
                      record?.id ??
                      record?.service_id ??
                      record?.provider_id ??
                      '',
                  ).trim() === String(courier.id).trim(),
              )
            : null
        const shiprocketRecord =
          providerKey === 'shiprocket'
            ? shiprocketRateRecords?.find(
                (record: any) =>
                  String(record?.courier_company_id ?? record?.courier_id ?? record?.id ?? '').trim() ===
                  String(courier.id).trim(),
              )
            : null
        const truxcargoRecord =
          providerKey === 'truxcargo'
            ? truxcargoRateRecords?.find(
                (record: any) =>
                  String(
                    record?.courier_id ?? record?.id ?? record?.service_id ?? record?.provider_id ?? '',
                  ).trim() === String(courier.id).trim(),
              )
            : null
        const icarryRecord =
          providerKey === 'icarry'
            ? icarryRateRecords?.find(
                (record: any) =>
                  String(
                    record?.courier_id ?? record?.courierId ?? record?.id ?? record?.service_id ?? '',
                  ).trim() === String(courier.id).trim(),
              )
            : null
        const quickpostRecord = providerKey === 'quickpost'
          ? quickpostRateRecords.find((record) => quickpostLocalCourierId(
              String(record.courierId || ''), String(record.courierServiceName || ''),
            ) === Number(courier.id))
          : null
        if (providerKey === 'quickpost' && !quickpostRecord) continue
        providerMeta.matchedCourierIds.add(Number(courier.id))
        combinedCouriers.push({
          id: courier.id,
          name: courier.name,
          integration_type: providerKey,
          serviceProvider: courier.serviceProvider ?? providerKey,
          cod: providerMeta.codAvailable,
          prepaid: providerMeta.prepaidAvailable,
          edd:
            shiprocketRecord?.etd ??
            shipmozoRecord?.expected_delivery_date ??
            (shipmozoRecord?.estimated_delivery_days
              ? `${shipmozoRecord.estimated_delivery_days} Days`
              : providerMeta.edd),
          approxZone: null,
          createdAt: courier.createdAt,
          courier_cost_estimate:
            shiprocketRecord?.rate ??
            shiprocketRecord?.freight_charge ??
            shipmozoRecord?.total_charges ??
            shipmozoRecord?.shipping_charges ??
            shipmozoRecord?.amount ??
            truxcargoRecord?.rate ??
            truxcargoRecord?.freight_charges ??
            truxcargoRecord?.shipping_charges ??
            icarryRecord?.rate ??
            icarryRecord?.courier_charges ??
            icarryRecord?.shipping_charges ??
            quickpostRecord?.forward?.finalCharges ??
            xpressbeesRecord?.total_charges ??
            xpressbeesRecord?.freight_charges ??
            null,
          rateEstimate:
            shiprocketRecord?.rate ??
            shiprocketRecord?.freight_charge ??
            shipmozoRecord?.total_charges ??
            shipmozoRecord?.shipping_charges ??
            shipmozoRecord?.amount ??
            truxcargoRecord?.rate ??
            truxcargoRecord?.freight_charges ??
            truxcargoRecord?.shipping_charges ??
            icarryRecord?.rate ??
            icarryRecord?.courier_charges ??
            icarryRecord?.shipping_charges ??
            quickpostRecord?.forward?.finalCharges ??
            null,
          freight_charges:
            shiprocketRecord?.freight_charge ??
            truxcargoRecord?.freight_charges ??
            icarryRecord?.courier_charges ??
            quickpostRecord?.forward?.charges ??
            xpressbeesRecord?.freight_charges ??
            null,
          cod_charges:
            shiprocketRecord?.cod_charges ??
            shipmozoRecord?.cod_charges ??
            truxcargoRecord?.cod_charges ??
            icarryRecord?.cod_charges ??
            quickpostRecord?.codCharges ??
            xpressbeesRecord?.cod_charges ??
            null,
          total_charges:
            shiprocketRecord?.rate ??
            shiprocketRecord?.freight_charge ??
            shipmozoRecord?.total_charges ??
            shipmozoRecord?.shipping_charges ??
            shipmozoRecord?.amount ??
            truxcargoRecord?.rate ??
            truxcargoRecord?.total_charges ??
            truxcargoRecord?.shipping_charges ??
            icarryRecord?.rate ??
            icarryRecord?.courier_charges ??
            icarryRecord?.shipping_charges ??
            quickpostRecord?.forward?.finalCharges ??
            xpressbeesRecord?.total_charges ??
            null,
          chargeable_weight: xpressbeesRecord?.chargeable_weight ?? null,
          provider_serviceability:
            shiprocketRecord ??
            shipmozoRecord ??
            truxcargoRecord ??
            icarryRecord ??
            quickpostRecord ??
            xpressbeesRecord ??
            null,
          shipping_mode:
            (shiprocketRecord?.is_surface === true || shiprocketRecord?.is_surface === 1
              ? 'Surface'
              : shiprocketRecord?.air_max_weight
                ? 'Air'
                : null) ??
            shipmozoRecord?.courier_company_service ??
            shipmozoRecord?.service_type ??
            null,
        })
      }
    }

    const providerMappings = Array.from(serviceableProviders.values()).map((meta) => ({
      providerId: meta.providerId,
      providerKey: meta.providerKey,
      matchedCourierIds: Array.from(meta.matchedCourierIds),
    }))
    if (providerMappings.length) {
      console.log('[Serviceability] Provider-to-courier mapping', { providerMappings })
      const unmatchedProviders = providerMappings.filter((mapping) => mapping.matchedCourierIds.length === 0)
      if (unmatchedProviders.length) {
        console.warn('[Serviceability] Serviceable providers missing DB configuration', { unmatchedProviders })
      }
    }

    // Delhivery-only mode: no non-Delhivery live serviceability checks.

    // Include enabled providers that rely on local rate cards or fallback cards when live
    // provider serviceability/rates are unavailable in this request.
    const addLocalOnlyProviderCouriers = (providerKey: string) => {
      if (!enabledProviders.has(providerKey)) return
      const bucket = providerCourierBuckets.get(providerKey)
      if (!bucket?.rows?.length) return

      for (const courier of bucket.rows) {
        const alreadyPresent = combinedCouriers.some(
          (existing: any) =>
            Number(existing?.id) === Number(courier.id) &&
            normalizeProviderKey(
              existing?.integration_type ||
                existing?.service_provider ||
                existing?.serviceProvider ||
                null,
            ) === providerKey,
        )
        if (alreadyPresent) continue

        combinedCouriers.push({
          id: courier.id,
          name: courier.name,
          serviceProvider: providerKey,
          service_provider: providerKey,
          integration_type: providerKey,
          cod: true,
          prepaid: true,
          edd: '3-6 Days',
          approxZone: null,
          createdAt: courier.createdAt,
          courier_cost_estimate: null,
          rateEstimate: null,
          freight_charges: null,
          cod_charges: null,
          total_charges: null,
          chargeable_weight: null,
          provider_serviceability: null,
          shipping_mode: null,
        })
      }
    }

    addLocalOnlyProviderCouriers('shiprocket')
    addLocalOnlyProviderCouriers('truxcargo')
    addLocalOnlyProviderCouriers('icarry')

    // âœ… Local rate & zone logic - Fetch for ALL service providers
    let localRates: any[] = []
    let approxZone: { id: string; code: string; name?: string } | null = null

    if (params.shipment_type === 'b2c') {
      const originPincode = resolveServiceabilityPincode(
        params.origin,
        params.source_pincode,
        params.origin_pincode,
        params.pickup_pincode,
      )
      const destinationPincode = resolveServiceabilityPincode(
        params.destination,
        params.destination_pincode,
        params.delivery_pincode,
      )

      const [originLoc, destLoc] = await Promise.all([
        originPincode ? fetchLocationByPincode(originPincode) : null,
        destinationPincode ? fetchLocationByPincode(destinationPincode) : null,
      ])

      const { key: zoneKey, reason: zoneReason } = determineB2CZoneKey(originLoc, destLoc)
      const zoneRow = await fetchZoneIdByKey(zoneKey)
      approxZone = { id: zoneRow.id, code: zoneRow.code, name: zoneRow.name }

      console.log('[RateCalculator] B2C zone resolved', {
        originPincode,
        destinationPincode,
        originFound: Boolean(originLoc),
        destinationFound: Boolean(destLoc),
        zoneKey,
        zoneReason,
        zoneCode: zoneRow.code,
      })

      let activePlanId: string | null | undefined = planIdOverride ?? null

      if (!activePlanId && userId) {
        const [returnedUser] = await db
          .select({ planId: userPlans.plan_id })
          .from(userPlans)
          .where(and(eq(userPlans.userId, userId), eq(userPlans.is_active, true)))
          .limit(1)
        activePlanId = returnedUser?.planId ?? null
      }

      if (!activePlanId && planFallbackName) {
        const normalizedFallback = planFallbackName.toLowerCase()
        const [fallbackPlan] = await db
          .select({ id: plans.id })
          .from(plans)
          .where(sql`lower(${plans.name}) = ${normalizedFallback}`)
          .limit(1)
        activePlanId = fallbackPlan?.id ?? null
      }

      if (!activePlanId) {
        const [firstActivePlan] = await db
          .select({ id: plans.id })
          .from(plans)
          .where(eq(plans.is_active, true))
          .limit(1)
        activePlanId = firstActivePlan?.id ?? null
      }

      if (!activePlanId) {
        const [firstAnyPlan] = await db.select({ id: plans.id }).from(plans).limit(1)
        activePlanId = firstAnyPlan?.id ?? null
      }

      if (activePlanId) {
        localRates = await fetchResolvedB2CRateCards({
          planId: activePlanId,
          zoneId: zoneRow.id,
        })
      }
    }

    // ðŸ”¹ Calculate chargeable weight if dimensions are provided
    // Calculator mode should quote saved rate cards even when live provider APIs are unavailable.
    const findEnabledCourierRowForRateCard = (rateCard: any): CourierRow | null => {
      const rateProviderKey = normalizeProviderKey(rateCard?.service_provider)
      const courierId = Number(rateCard?.courier_id)
      if (!Number.isFinite(courierId)) return null

      if (rateProviderKey) {
        return (
          providerCourierBuckets
            .get(rateProviderKey)
            ?.rows.find((row) => Number(row.id) === courierId) ?? null
        )
      }

      const matches = Array.from(providerCourierBuckets.values())
        .flatMap((bucket) => bucket.rows)
        .filter((row) => Number(row.id) === courierId)

      return matches.length === 1 ? matches[0] : null
    }

    const getRateCardProviderKey = (rateCard: any) => {
      const explicitProviderKey = normalizeProviderKey(rateCard?.service_provider)
      if (explicitProviderKey) return explicitProviderKey

      const enabledCourier = findEnabledCourierRowForRateCard(rateCard)
      return normalizeProviderKey(enabledCourier?.serviceProvider || null)
    }

    const rateCardMatchesCourier = (rateCard: any, courier: any, providerKey: string) => {
      const courierId = Number(courier?.id)
      const rateCourierId = Number(rateCard?.courier_id)
      if (!Number.isFinite(courierId) || !Number.isFinite(rateCourierId)) return false
      if (courierId !== rateCourierId) return false

      const rateProviderKey = getRateCardProviderKey(rateCard)
      if (!rateProviderKey || rateProviderKey !== providerKey) return false

      return isCourierInSystem(rateProviderKey, courierId)
    }

    if (localRates.length) {
      const beforeCount = localRates.length
      localRates = localRates.filter((rateCard) => {
        const courierId = Number(rateCard?.courier_id)
        const providerKey = getRateCardProviderKey(rateCard)
        return Boolean(
          providerKey && Number.isFinite(courierId) && isCourierInSystem(providerKey, courierId),
        )
      })

      if (beforeCount !== localRates.length) {
        console.warn('[RateCalculator] Ignored rate cards for disabled or ambiguous couriers', {
          beforeCount,
          usableCount: localRates.length,
          skippedCount: beforeCount - localRates.length,
        })
      }
    }

    const addLocalRateCardCouriers = () => {
      if (!isCalculator || !localRates.length) return

      const seen = new Set(
        combinedCouriers.map((courier: any) =>
          makeCourierIdentityKey({
            id: courier.id,
            integration_type: courier.integration_type || courier.service_provider || null,
            serviceProvider: courier.serviceProvider || null,
          }),
        ),
      )

      for (const rateCard of localRates) {
        const courierId = Number(rateCard?.courier_id)
        if (!Number.isFinite(courierId)) continue

        const enabledCourier = findEnabledCourierRowForRateCard(rateCard)
        const providerKey = getRateCardProviderKey(rateCard)

        if (!providerKey || !isCourierInSystem(providerKey, courierId)) continue

        const identityKey = makeCourierIdentityKey({
          id: courierId,
          integration_type: providerKey,
          serviceProvider: providerKey,
        })
        if (seen.has(identityKey)) continue
        seen.add(identityKey)

        combinedCouriers.push({
          id: courierId,
          name: enabledCourier?.name || rateCard?.courier_name || `Courier ${courierId}`,
          serviceProvider: providerKey,
          service_provider: providerKey,
          integration_type: providerKey,
          cod: true,
          prepaid: true,
          edd: null,
          approxZone: null,
          createdAt: enabledCourier?.createdAt ?? null,
          courier_cost_estimate: null,
          rateEstimate: null,
          freight_charges: null,
          cod_charges: null,
          total_charges: null,
          chargeable_weight: null,
          provider_serviceability: { source: 'rate_card' },
          shipping_mode: null,
        })
      }
    }

    addLocalRateCardCouriers()

    const serviceabilityWeightG = normalizeServiceabilityWeightToGrams(params.weight)
    let chargeableWeight: number | null = null
    if (
      params.length &&
      params.breadth &&
      params.height &&
      params.length > 0 &&
      params.breadth > 0 &&
      params.height > 0
    ) {
      try {
        const weightCalc = calculateOrderWeights({
          actualWeight: serviceabilityWeightG > 0 ? serviceabilityWeightG / 1000 : undefined,
          dimensions: {
            length: params.length,
            breadth: params.breadth,
            height: params.height,
          },
        })
        chargeableWeight = Math.round(weightCalc.chargedWeight * 1000) // Convert back to grams and round
        console.log('âœ… Calculated chargeable weight:', {
          actualWeight: serviceabilityWeightG,
          dimensions: { length: params.length, breadth: params.breadth, height: params.height },
          chargeableWeight,
          volumetricWeight: weightCalc.volumetricWeight * 1000,
        })
      } catch (error) {
        console.error('âŒ Error calculating chargeable weight:', error)
      }
    } else {
      console.log('âš ï¸ Skipping chargeable weight calculation - missing dimensions:', {
        length: params.length,
        breadth: params.breadth,
        height: params.height,
      })
    }

    // ðŸ”¹ Merge local rates with couriers
    // Match couriers with local rates by courier_id
    // Include ALL couriers (even if they don't have local rates) - they have service provider response data
    const isReverseShipment = params.isReverse === true || params.payment_type === 'reverse'

    const buildServiceabilityRateOptions = (rateCard: any) => {
      const computed = computeB2CRateCardCharge({
        actual_weight_g: serviceabilityWeightG,
        length_cm: Number(params.length ?? 0),
        width_cm: Number(params.breadth ?? 0),
        height_cm: Number(params.height ?? 0),
        rateCard,
      })

      if (!rateCard?.slabs?.length) {
        return computed.freight > 0
          ? [
              {
                rate: computed.freight,
                cod_charges: rateCard.cod_charges,
                cod_percent: rateCard.cod_percent,
                other_charges: rateCard.other_charges,
                mode: rateCard.mode,
                min_weight: rateCard.min_weight,
                slabs: rateCard.slabs,
                selected_slab: computed.selected_slab,
                slab_weight: computed.slab_weight,
                chargeable_weight: computed.chargeable_weight,
                volumetric_weight: computed.volumetric_weight,
                slab_count: computed.slabs,
                max_slab_weight: computed.max_slab_weight,
                matched_by: computed.matched_by,
              },
            ]
          : []
      }

      const chargeableWeightKg = computed.chargeable_weight / 1000
      const matchedIndex = findMatchingSlabIndex(computed.chargeable_weight, rateCard.slabs)

      if (matchedIndex >= 0) {
        return rateCard.slabs.slice(matchedIndex).map((slab: any) => ({
          rate: Number(slab.rate),
          cod_charges: rateCard.cod_charges,
          cod_percent: rateCard.cod_percent,
          other_charges: rateCard.other_charges,
          mode: rateCard.mode,
          min_weight: rateCard.min_weight,
          slabs: rateCard.slabs,
          selected_slab: slab,
          slab_weight: null,
          chargeable_weight: computed.chargeable_weight,
          volumetric_weight: computed.volumetric_weight,
          slab_count: null,
          max_slab_weight: slab.weight_to,
          matched_by: 'slab',
        }))
      }

      const lastFiniteSlab = [...rateCard.slabs].reverse().find((slab: any) => slab.weight_to !== null) || null
      if (
        lastFiniteSlab &&
        chargeableWeightKg > lastFiniteSlab.weight_to &&
        lastFiniteSlab.extra_rate !== null &&
        lastFiniteSlab.extra_weight_unit !== null
      ) {
        const extraUnits = Math.ceil(
          (chargeableWeightKg - lastFiniteSlab.weight_to) / lastFiniteSlab.extra_weight_unit,
        )
        return [
          {
            rate: Number(lastFiniteSlab.rate) + extraUnits * Number(lastFiniteSlab.extra_rate),
            cod_charges: rateCard.cod_charges,
            cod_percent: rateCard.cod_percent,
            other_charges: rateCard.other_charges,
            mode: rateCard.mode,
            min_weight: rateCard.min_weight,
            slabs: rateCard.slabs,
            selected_slab: lastFiniteSlab,
            slab_weight: lastFiniteSlab.extra_weight_unit * 1000,
            chargeable_weight: computed.chargeable_weight,
            volumetric_weight: computed.volumetric_weight,
            slab_count: null,
            max_slab_weight: lastFiniteSlab.weight_to,
            matched_by: 'last_slab_extra',
          },
        ]
      }

      return []
    }

    let combined = combinedCouriers
      ?.flatMap((courier: any) => {
        const providerKey = String(courier.integration_type || courier.service_provider || '')
          .toLowerCase()
          .trim()
        const providerMode =
          normalizeB2CShippingMode(
            courier?.shipping_mode ??
              courier?.service_mode ??
              courier?.provider_serviceability?.shipping_mode ??
              courier?.provider_serviceability?.service_mode ??
              courier?.provider_serviceability?.mode ??
              courier?.mode,
          ) ||
          (providerKey === 'delhivery'
            ? normalizeB2CShippingMode(getDelhiveryShippingModeByCourierId(courier?.id))
            : '')
        // Find local rates for this courier
        const courierRates = localRates.filter((rateCard) =>
          rateCardMatchesCourier(rateCard, courier, providerKey),
        )

        const matchedCourierRates = providerMode
          ? courierRates.filter((r) => normalizeB2CShippingMode(r.mode) === providerMode)
          : courierRates
        const blankModeCourierRates = courierRates.filter((r) => !normalizeB2CShippingMode(r.mode))
        const effectiveCourierRates = providerMode
          ? matchedCourierRates.length
            ? matchedCourierRates
            : blankModeCourierRates
          : courierRates

        // Build localRates object from matching rates
        // Compute slabbed freight if we have a matching rate
        const rateType = isReverseShipment ? 'rto' : 'forward'
        const applicableRateCards = effectiveCourierRates.filter((r) => r.type === rateType)
        const applicableRateOptions = applicableRateCards.flatMap((r) => buildServiceabilityRateOptions(r))

        if (!applicableRateOptions.length) {
          return [
            {
              ...courier,
              displayName: courier.name,
              localRates: {},
              approxZone,
              courier_cost_estimate:
                courier?.courier_cost_estimate ||
                courier?.rateEstimate ||
                courier?.freight_charges ||
                courier?.charge ||
                courier?.cost ||
                null,
              chargeable_weight: chargeableWeight,
              volumetric_weight: null,
              slabs: null,
              rate: courier.rate,
              max_slab_weight: null,
            },
          ]
        }

        return applicableRateOptions.map((applicableRate: any) => ({
          ...courier,
          courier_option_key: makeCourierIdentityKey({
            id: courier.id,
            integration_type: courier.integration_type || courier.service_provider || null,
            serviceProvider: courier.serviceProvider || null,
            max_slab_weight: applicableRate.max_slab_weight ?? null,
          }),
          name:
            applicableRate.matched_by !== 'legacy'
              ? formatCourierOptionName(courier.name, applicableRate.max_slab_weight)
              : courier.name,
          displayName:
            applicableRate.matched_by !== 'legacy'
              ? formatCourierOptionName(courier.name, applicableRate.max_slab_weight)
              : courier.name,
          localRates: { [rateType]: applicableRate },
          approxZone,
          courier_cost_estimate:
            courier?.courier_cost_estimate ||
            courier?.rateEstimate ||
            courier?.freight_charges ||
            courier?.charge ||
            courier?.cost ||
            null,
          chargeable_weight: applicableRate.chargeable_weight ?? chargeableWeight,
          volumetric_weight: applicableRate.volumetric_weight,
          slabs: applicableRate.slab_count,
          rate: applicableRate.rate,
          max_slab_weight: applicableRate.max_slab_weight ?? null,
        }))
      })
      // Only filter out null/undefined, not couriers without local rates
      .filter((c) => c !== null && c !== undefined)

    const requireLocalRates = true
    combined = combined.filter((c: any) => {
      const providerKey = normalizeProviderKey(
        c.integration_type || c.service_provider || c.serviceProvider || null,
      )
      const inSystem = isCourierInSystem(providerKey, c.id)
      const requiredRateType = isReverseShipment ? 'rto' : 'forward'
      const hasLocalRate = Boolean(c.localRates?.[requiredRateType])
      const localRatesAvailable = !requireLocalRates || hasLocalRate

      if (!inSystem || !localRatesAvailable) {
        console.log('ðŸš« Removing courier from final list', {
          courierId: c.id,
          providerKey,
          inSystem,
          localRatesAvailable,
        })
      }

      return inSystem && localRatesAvailable
    })

    // âœ… Final filter: Ensure all couriers have correct business_type
    combined = await filterCouriersByBusinessType(combined, 'b2c')

    // Non-B2C utility views may show a provider card without a local rate.
    // B2C serviceability must only return couriers backed by Dolphin rate cards.
    const ensureProviderCardPresent = (providerKey: string) => {
      const hasProviderCard = combined.some(
        (row: any) =>
          String(
            row?.integration_type || row?.service_provider || row?.serviceProvider || '',
          ).toLowerCase() === providerKey,
      )
      if (hasProviderCard) return

      const bucket = providerCourierBuckets.get(providerKey)
      const seedRow = bucket?.rows?.[0]
      if (!seedRow) return

      combined.push({
        id: seedRow.id,
        name: seedRow.name,
        displayName: seedRow.name,
        serviceProvider: providerKey,
        service_provider: providerKey,
        integration_type: providerKey,
        cod: true,
        prepaid: true,
        edd: '3-6 Days',
        approxZone,
        createdAt: seedRow.createdAt,
        courier_cost_estimate: null,
        rateEstimate: null,
        freight_charges: null,
        cod_charges: null,
        total_charges: null,
        chargeable_weight: chargeableWeight,
        volumetric_weight: null,
        slabs: null,
        rate: null,
        max_slab_weight: null,
        localRates: {},
        provider_serviceability: null,
        shipping_mode: null,
      })
    }

    if (!requireLocalRates) {
      ;['shipmozo', 'shiprocket', 'truxcargo', 'icarry'].forEach(ensureProviderCardPresent)
    }

    // ðŸ”¹ Sorting and tagging
    if (userId && combined?.length) {
      const [profile] = await db
        .select()
        .from(courierPriorityProfiles)
        .where(eq(courierPriorityProfiles.user_id, userId))

      if (profile) {
        if (profile.name === 'personalised' && profile.personalised_order) {
          const courierMap: Record<string, any> = {}
          combined.forEach((c: any) => {
            courierMap[makeCourierIdentityKey(c)] = c
          })

          const ordered: any[] = []
          profile.personalised_order.forEach((p) => {
            const personalisedKey = `${String(p.courierId)}__${normalizeProviderKey((p as any).serviceProvider || (p as any).integration_type || null)}`
            const fallbackMatches = combined.filter((c: any) => String(c.id) === String(p.courierId))
            const matchedCourier =
              courierMap[personalisedKey] ||
              (fallbackMatches.length === 1 ? fallbackMatches[0] : null)
            if (matchedCourier) {
              const personalisedDisplayName =
                matchedCourier.max_slab_weight != null
                  ? formatCourierSlabDisplayName(p.name, matchedCourier.max_slab_weight)
                  : p.name
              ordered.push({
                ...matchedCourier,
                displayName: personalisedDisplayName,
              })
            }
          })
          combined.forEach((c: any) => {
            const alreadyIncluded = ordered.some(
              (existing) => makeCourierIdentityKey(existing) === makeCourierIdentityKey(c),
            )
            if (!alreadyIncluded) ordered.push(c)
          })
          combined = ordered
        } else if (profile.name === 'fastest') {
          combined = combined.sort(
            (a: any, b: any) => parseEddToDays(a.edd) - parseEddToDays(b.edd),
          )
        } else if (profile.name === 'economy') {
          combined = combined.sort(
            (a: any, b: any) =>
              (a.localRates.forward?.rate ?? Infinity) - (b.localRates.forward?.rate ?? Infinity),
          )
        } else {
          combined = combined.sort(
            (a: any, b: any) =>
              (a.localRates.forward?.rate ?? Infinity) - (b.localRates.forward?.rate ?? Infinity),
          )
        }
      }

      // Tag fastest and cheapest
      let fastestCourierId: string | null = null
      let cheapestCourierId: string | null = null

      const sortedByEdd = [...combined].sort(
        (a, b) => parseEddToDays(a.edd) - parseEddToDays(b.edd),
      )
      if (sortedByEdd.length) fastestCourierId = makeCourierIdentityKey(sortedByEdd[0])

      const sortedByRate = [...combined].sort(
        (a, b) =>
          (a.localRates.forward?.rate ?? Infinity) - (b.localRates.forward?.rate ?? Infinity),
      )
      if (sortedByRate.length) cheapestCourierId = makeCourierIdentityKey(sortedByRate[0])

      combined = combined.map((c: any) => {
        let tag = ''
        const identityKey = makeCourierIdentityKey(c)
        if (identityKey === fastestCourierId) tag = 'fastest'
        else if (identityKey === cheapestCourierId) tag = 'economy'
        return { ...c, tag }
      })
    }

    // Cache the final combined list before returning
    return combined
  } catch (error: any) {
    const message = error?.message || 'Failed to fetch combined courier rates'
    console.error('Error fetching combined courier rates:', message)
    throw new Error(message)
  }
}
export const fetchAvailableCouriersForGuest = async (params: NimbusServiceabilityParams) => {
  return fetchAvailableCouriersWithRates(params, {
    planFallbackName: 'Basic',
  })
}

// =================== B2B Courier Fetching ===================

export const fetchAvailableCouriersWithRatesB2B = async (
  params: NimbusServiceabilityParams & { pickupId?: string },
  userOrOptions?: FetchCouriersOptions,
) => {
  try {
    // âœ… B2B only
    if (params.shipment_type && params.shipment_type !== 'b2b') {
      throw new Error(
        `fetchAvailableCouriersWithRatesB2B is for B2B only. Use fetchAvailableCouriersWithRates for ${params.shipment_type}`,
      )
    }

    const options =
      typeof userOrOptions === 'string'
        ? {
            userId: userOrOptions,
          }
        : (userOrOptions ?? {})

    const { userId, planIdOverride, planFallbackName } = options

    const normalizePincode = (value: unknown): string | undefined => {
      if (typeof value === 'number' && !Number.isNaN(value)) {
        return String(value)
      }
      if (typeof value === 'string' && value.trim()) {
        return value.trim()
      }
      return undefined
    }

    // Step 1: Get origin zone from pickupId
    let originPincode: string | undefined = undefined
    let originZoneId: string | null = null

    if (params.pickupId) {
      const [pickupRow] = await db
        .select({ pincode: addresses.pincode })
        .from(pickupAddresses)
        .innerJoin(addresses, eq(pickupAddresses.addressId, addresses.id))
        .where(eq(pickupAddresses.id, params.pickupId))
        .limit(1)

      if (pickupRow?.pincode) {
        originPincode = pickupRow.pincode

        // Lookup zone from b2bPincodes
        const [originZoneRow] = await db
          .select({ zoneId: b2bPincodes.zone_id })
          .from(b2bPincodes)
          .where(eq(b2bPincodes.pincode, originPincode))
          .limit(1)

        originZoneId = originZoneRow?.zoneId ?? null
      }
    } else {
      // Fallback: use origin pincode directly if pickupId not provided
      originPincode = normalizePincode(params.source_pincode) ?? normalizePincode(params.origin)

      if (originPincode) {
        const [originZoneRow] = await db
          .select({ zoneId: b2bPincodes.zone_id })
          .from(b2bPincodes)
          .where(eq(b2bPincodes.pincode, originPincode))
          .limit(1)

        originZoneId = originZoneRow?.zoneId ?? null
      }
    }

    // Step 2: Get destination zone from destination pincode
    const destinationPincode =
      normalizePincode(params.destination_pincode) ?? normalizePincode(params.destination)

    let destinationZoneId: string | null = null

    if (destinationPincode) {
      const [destZoneRow] = await db
        .select({ zoneId: b2bPincodes.zone_id })
        .from(b2bPincodes)
        .where(eq(b2bPincodes.pincode, destinationPincode))
        .limit(1)

      destinationZoneId = destZoneRow?.zoneId ?? null
    }

    // Step 3: Validate we have both zones
    if (!originZoneId || !destinationZoneId) {
      console.error('B2B Zone lookup failed:', {
        originPincode,
        originZoneId,
        destinationPincode,
        destinationZoneId,
      })
      throw new Error(
        `B2B zone lookup failed. Origin zone: ${
          originZoneId ? 'found' : 'not found'
        }, Destination zone: ${destinationZoneId ? 'found' : 'not found'}`,
      )
    }

    console.log('âœ… B2B Zone lookup successful:', {
      originPincode,
      originZoneId,
      destinationPincode,
      destinationZoneId,
    })

    // Step 4: Get active plan (similar to B2C flow)
    let activePlanId: string | null | undefined = planIdOverride ?? null

    if (!activePlanId && userId) {
      const [returnedUser] = await db
        .select({ planId: userPlans.plan_id })
        .from(userPlans)
        .where(eq(userPlans.userId, userId))
      activePlanId = returnedUser?.planId ?? null
    }

    if (!activePlanId && planFallbackName) {
      const normalizedFallback = planFallbackName.toLowerCase()
      const [fallbackPlan] = await db
        .select({ id: plans.id })
        .from(plans)
        .where(sql`lower(${plans.name}) = ${normalizedFallback}`)
        .limit(1)
      activePlanId = fallbackPlan?.id ?? null
    }

    // Step 5: Fetch B2B zone-to-zone rates
    // Get enabled couriers first - filter by business type for B2B
    const systemCourierRows = await db
      .select({ id: couriers.id, serviceProvider: couriers.serviceProvider })
      .from(couriers)
      .where(and(eq(couriers.isEnabled, true), sql`${couriers.businessType} @> '["b2b"]'::jsonb`))

    const systemCourierMap = systemCourierRows.reduce<Record<string, Set<number>>>((acc, row) => {
      const providerKey = (row.serviceProvider || '').toLowerCase()
      if (!providerKey) return acc
      if (!acc[providerKey]) acc[providerKey] = new Set<number>()
      acc[providerKey].add(Number(row.id))
      return acc
    }, {})

    // Fetch zone-to-zone rates for all enabled couriers
    const effectiveDate = new Date()
    const rateConditions: any[] = [
      eq(b2bZoneToZoneRates.origin_zone_id, originZoneId),
      eq(b2bZoneToZoneRates.destination_zone_id, destinationZoneId),
      eq(b2bZoneToZoneRates.is_active, true),
      or(
        isNull(b2bZoneToZoneRates.effective_from),
        lte(b2bZoneToZoneRates.effective_from, effectiveDate),
      ),
      or(
        isNull(b2bZoneToZoneRates.effective_to),
        gte(b2bZoneToZoneRates.effective_to, effectiveDate),
      ),
    ]

    // Filter by plan if available
    if (activePlanId) {
      rateConditions.push(
        or(eq(b2bZoneToZoneRates.plan_id, activePlanId), isNull(b2bZoneToZoneRates.plan_id)),
      )
    } else {
      rateConditions.push(isNull(b2bZoneToZoneRates.plan_id))
    }

    const zoneToZoneRates = await db
      .select({
        id: b2bZoneToZoneRates.id,
        courierId: b2bZoneToZoneRates.courier_id,
        serviceProvider: b2bZoneToZoneRates.service_provider,
        ratePerKg: b2bZoneToZoneRates.rate_per_kg,
        volumetricFactor: b2bZoneToZoneRates.volumetric_factor,
      })
      .from(b2bZoneToZoneRates)
      .where(and(...rateConditions))
      .orderBy(desc(b2bZoneToZoneRates.effective_from))

    // Step 6: Build courier list with rates
    const courierMap = new Map<number, any>()
    const chargeableWeightGrams = Math.max(Number(params.weight || 0), 1000)
    const chargeableWeightKg = chargeableWeightGrams / 1000

    for (const rate of zoneToZoneRates) {
      if (!rate.courierId) continue

      // Check if courier is enabled
      const providerKey = (rate.serviceProvider || '').toLowerCase()
      const isEnabled = providerKey && systemCourierMap[providerKey]?.has(Number(rate.courierId))

      if (!isEnabled) continue

      // Get or create courier entry
      if (!courierMap.has(rate.courierId)) {
        const [courierRow] = await db
          .select()
          .from(couriers)
          .where(eq(couriers.id, rate.courierId))
          .limit(1)

        if (!courierRow) continue

        courierMap.set(rate.courierId, {
          id: courierRow.id,
          name: courierRow.name,
          integration_type: rate.serviceProvider?.toLowerCase() || 'unknown',
          serviceProvider: rate.serviceProvider?.toLowerCase(),
          chargeable_weight: chargeableWeightGrams,
          localRates: {},
          approxZone: {
            originZoneId,
            destinationZoneId,
          },
          createdAt: courierRow.createdAt,
        })
      }

      // Add rate to courier
      const courier = courierMap.get(rate.courierId)!
      const ratePerKg = Number(rate.ratePerKg || 0)
      const totalRate = Number((ratePerKg * chargeableWeightKg).toFixed(2))
      courier.rate = totalRate
      courier.localRates.forward = {
        rate: totalRate,
        ratePerKg,
        volumetricFactor: rate.volumetricFactor,
      }
    }

    // Step 7: Convert map to array and filter couriers with rates
    let combined = Array.from(courierMap.values()).filter(
      (c) => c.localRates && Object.keys(c.localRates).length > 0,
    )

    // âœ… Final filter: Ensure all couriers have correct business_type for B2B
    combined = await filterCouriersByBusinessType(combined, 'b2b')

    // Step 8: Apply sorting and tagging (similar to B2C)
    if (userId && combined?.length) {
      const [profile] = await db
        .select()
        .from(courierPriorityProfiles)
        .where(eq(courierPriorityProfiles.user_id, userId))

      if (profile) {
        if (profile.name === 'personalised' && profile.personalised_order) {
          const personalisedIds = profile.personalised_order.map((p) => p.courierId)
          const courierMapObj: Record<string, any> = {}
          combined.forEach((c: any) => {
            courierMapObj[c.id] = c
          })

          const ordered: any[] = []
          profile.personalised_order.forEach((p) => {
            if (courierMapObj[p.courierId]) {
              ordered.push({
                ...courierMapObj[p.courierId],
                displayName: p.name,
              })
            }
          })
          combined.forEach((c: any) => {
            if (!personalisedIds.includes(c.id)) ordered.push(c)
          })
          combined = ordered
        } else if (profile.name === 'fastest') {
          // For B2B, we might not have EDD, so skip fastest sorting
          combined = combined.sort((a: any, b: any) => (a.name || '').localeCompare(b.name || ''))
        } else if (profile.name === 'economy') {
          combined = combined.sort((a: any, b: any) => {
            const aRate = a.localRates.forward?.ratePerKg ?? Infinity
            const bRate = b.localRates.forward?.ratePerKg ?? Infinity
            return aRate - bRate
          })
        }
      }
    }

    return combined
  } catch (error: any) {
    console.error('Error fetching combined courier rates (B2B):', error.message)
    throw error
  }
}

// =================== Create Shipment & Update Order ===================

export interface ShipmentParams {
  order_number: string // corresponds to b2c_orders.id
  payment_type?: 'cod' | 'prepaid' | 'reverse' | 'replacement'
  package_weight?: number
  package_length?: number
  package_breadth?: number
  package_height?: number
  integration_type?: 'delhivery' | 'ekart' | string
  provider_code?: string // Opaque provider code (alternative to integration_type)
  request_auto_pickup?: 'yes' | 'no'
  shipping_charges?: number
  other_charges?: number // Other charges from courier serviceability API (e.g. fuel surcharge, handling, etc.)
  freight_charges?: number // What platform charges seller (based on rate card)
  courier_cost?: number // Estimated courier cost from serviceability response (can be updated later via webhook)
  boxes?: any
  prepaid_amount?: string
  transaction_fee?: number
  order_date: Date
  pickup_date?: string
  pickup_time?: string
  delivery_location?: string
  zone?: string
  zone_id?: string
  selected_max_slab_weight?: number
  courier_option_key?: string

  cod_charges?: number
  discount?: number
  order_amount?: number
  // Additional optional fields used across flows
  pickup_details?: any
  pickup_location_id?: string
  origin?: number | string
  destination?: number | string
  pickup_pincode?: number | string
  destination_pincode?: number | string
  source_pincode?: number | string
  weight?: number
  length?: number
  breadth?: number
  height?: number
  isReverse?: boolean
  transport_speed?: string
  address_type?: string
  ewbn?: string
  ewb?: string
  ewbn_number?: string
  ewaybill_number?: string
  dangerous_good?: boolean | string | number
  fragile_shipment?: boolean | string | number
  plastic_packaging?: boolean | string | number
  quantity?: string | number
  country?: string
  consignee: {
    name: string
    company_name?: string
    address: string
    address_2?: string
    city: string
    state: string
    country?: string
    pincode: string
    phone: string
    gstin?: string
    email?: string
  }
  pickup: {
    warehouse_name: string
    name: string
    address: string
    address_2?: string
    city: string
    state: string
    country?: string
    pincode: string
    phone: string
    gst_number?: string
    pickup_date?: string
    pickup_time?: string
    addressNickname?: string
  }
  is_rto_different?: 'yes' | 'no'
  rto?: {
    warehouse_name: string
    name: string
    address: string
    address_2?: string
    city: string
    state: string
    country?: string
    pincode: string
    phone: string
    addressNickname?: string
  }
  company: { name?: string; gst?: string }
  pickup_location_alias?: string
  return_location_alias?: string
  templateName?: string
  preferred_dispatch_date?: string
  delayed_dispatch?: boolean
  mps?: boolean
  obd_shipment?: boolean
  qc_details?: any
  category_of_goods?: string
  order_items?: {
    name: string
    sku: string
    qty: number
    quantity?: number
    price: number
    hsn: string
    hsnCode?: string
    discount: number
    tax_rate: number
  }[]
  courier_id?: number
  courier_partner?: string
  invoice_number?: string
  invoice_date?: string
  invoice_amount?: string | number
  is_insurance?: 0 | 1
  gift_wrap?: string
  tags?: string
  original_order_id?: string
  order_id?: string
}

export interface InsertB2COrderParams {
  tx: PgTransaction<any, any, any>
  params: any
  shipmentData?: any
  userId: string
  shippingCharges?: number // What seller charges customer (total shipping including other_charges)
  otherCharges?: number // Other charges from courier serviceability API
  freightCharges?: number // What platform charges seller (based on rate card)
  courierCost?: number | null // What platform pays courier (actual courier cost)
  transactionFee?: number
  giftWrap?: number
  discount?: number
  status?: string
  integration_type: 'delhivery' | 'ekart' | string
  is_external_api?: boolean // true if created via external API, false if created locally
  volumetricWeight?: number
  chargedWeight?: number
  chargedSlabs?: number
  shippingMode?: string | null
  selectedMaxSlabWeight?: number | null
  manifestError?: string | null
}

export async function createB2COrder({
  tx,
  params,
  shipmentData,
  userId,
  shippingCharges = 0,
  otherCharges = 0,
  freightCharges = 0,
  courierCost,
  transactionFee = 0,
  status,
  giftWrap = 0,
  discount = 0,
  integration_type,
  is_external_api = false,
  shippingMode,
  selectedMaxSlabWeight,
  manifestError,
}: InsertB2COrderParams) {
  const toNullableTrimmedString = (value: unknown) => {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length ? trimmed : null
  }
  const toVarcharBounded = (value: unknown, maxLen: number) => {
    const trimmed = toNullableTrimmedString(value)
    if (!trimmed) return null
    return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed
  }
  const normalizeStoredLabel = (value: unknown) => {
    const trimmed = toNullableTrimmedString(value)
    if (!trimmed) return null
    // Avoid storing large inline base64 payloads in order rows.
    if (/^data:/i.test(trimmed)) return null
    return trimmed
  }

  const orderAmount = Number(params.order_amount ?? 0)
  const normalizedOrderNumber = await ensureUniqueMerchantOrderNumber(tx, userId, params.order_number)
  const normalizeJsonValue = (value: unknown) => {
    if (!value) return null

    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed) return null
      try {
        return JSON.parse(trimmed)
      } catch (err) {
        console.warn('âš ï¸ Unable to parse JSON string in createB2COrder:', trimmed)
        return null
      }
    }

    if (typeof value === 'object') {
      const keys = Object.keys(value as Record<string, unknown>).filter((key) => {
        const v = (value as Record<string, unknown>)[key]
        if (v === undefined || v === null) return false
        if (typeof v === 'string') return v.trim().length > 0
        return true
      })

      return keys.length ? value : null
    }

    return null
  }

  const pickupDetails = normalizeJsonValue(params.pickup) ?? {}
  const rtoDetails = normalizeJsonValue(params.rto)
  const isCodOrder = params.payment_type === 'cod'
  const storedCodCharges = isCodOrder ? Number(params?.cod_charges ?? 0) : 0

  try {
    const [newOrder] = await tx
      .insert(b2c_orders)
      .values({
        user_id: userId,

        // Order info
        order_number: normalizedOrderNumber,
        order_id: shipmentData?.data?.order_id ?? shipmentData?.order_id ?? null,
        order_date: toDateOnly(params.order_date), // 'YYYY-MM-DD'
        order_amount: orderAmount,
        cod_charges: storedCodCharges,
        integration_type: params?.integration_type,

        // Buyer info
        buyer_name: params.consignee?.name ?? '',
        buyer_phone: params.consignee?.phone ?? '',
        buyer_email: params.consignee?.email || null,
        address: params.consignee?.address ?? '',
        city: params.consignee?.city ?? '',
        state: params.consignee?.state ?? '',
        country: 'India',
        pincode: params.consignee?.pincode ?? '',

        // Product info
        products: Array.isArray(params.order_items) ? params.order_items : [],
        weight: Number(params.package_weight ?? 0),
        length: Number(params.package_length ?? 0),
        breadth: Number(params.package_breadth ?? 0),
        height: Number(params.package_height ?? 0),

        // Charges
        order_type: params.payment_type,
        prepaid_amount: Number(params.prepaid_amount ?? 0),
        shipping_charges: shippingCharges, // What seller charges customer (total shipping including other_charges)
        other_charges: otherCharges, // Other charges from courier serviceability API
        freight_charges: freightCharges || shippingCharges, // What platform charges seller (based on rate card)
        courier_cost: courierCost ?? null, // What platform pays courier (actual courier cost - can be null initially, updated via webhook)
        transaction_fee: transactionFee,
        gift_wrap: giftWrap,
        discount: discount,
        volumetric_weight: params.volumetricWeight ?? null,
        charged_weight: params.chargedWeight ?? null,
        weight_discrepancy: false,
        charged_slabs: params.chargedSlabs ?? null,

        order_status: status ?? 'booked',

        is_rto_different: params.is_rto_different === 'yes',

        // Courier info
        courier_partner: shipmentData?.courier_name ?? null,
        delivery_location: params.delivery_location ?? params.zone ?? null,
        courier_id: params.courier_id ? Number(params.courier_id) : null,
        shipping_mode: shippingMode ?? null,
        selected_max_slab_weight: selectedMaxSlabWeight ?? null,
        shipment_id: toVarcharBounded(shipmentData?.shipment_id?.toString(), 100),
        awb_number: toVarcharBounded(shipmentData?.awb_number, 100),
        // Store courier-provided label key/identifier if available
        label: normalizeStoredLabel(shipmentData?.label),
        manifest: toNullableTrimmedString(shipmentData?.manifest),

        manifest_error: manifestError ?? null,

        // Routing / sort code from courier label
        sort_code:
          toVarcharBounded((shipmentData as any)?.sort_code, 100) ||
          toVarcharBounded((shipmentData as any)?.sortCode, 100),

        // Pickup & RTO info
        pickup_location_id: toVarcharBounded(
          params.pickup_location_id ?? params.pickup?.warehouse_name,
          50,
        ),
        pickup_details: pickupDetails,
        rto_details: rtoDetails,

        // Order source flag
        is_external_api: is_external_api ?? false,

        // Tags / meta
        tags: toVarcharBounded(params.tags, 200),
        invoice_link: toVarcharBounded(shipmentData?.invoice_link, 300),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returning({ id: b2c_orders.id })

    return newOrder
  } catch (err: any) {
    console.error('âŒ Failed to insert B2C order:', err)
    console.error('âŒ Failed to insert B2C order (details):', {
      message: err?.message,
      detail: err?.detail,
      code: err?.code,
      stack: err?.stack,
    })
    throw err
  }
}
// Main service function
export const createB2CShipmentService = async (
  params: ShipmentParams,
  userId: string,
  is_external_api: boolean = false,
) => {
  await requireMerchantOrderReadinessWithOptions(userId, { requireApproval: false })

  // ðŸ”¹ Handle provider_code: Convert provider_code to integration_type if provided
  // Users can send either integration_type (direct) or provider_code (opaque code from serviceability API)
  if (!params.integration_type && params.provider_code) {
    // Dynamic import to avoid circular dependencies
    const { getIntegrationTypeFromProviderCode } = await import('../../utils/externalApiHelpers')
    const integrationTypeFromCode = getIntegrationTypeFromProviderCode(params.provider_code)

    if (integrationTypeFromCode) {
      params.integration_type = integrationTypeFromCode
      console.log(
        `âœ… Converted provider_code: ${params.provider_code} to integration_type: ${params.integration_type}`,
      )
    } else {
      throw new HttpError(
        400,
        `Invalid provider_code: ${params.provider_code}. Please provide a valid provider_code from the serviceability API response (XC7K9).`,
      )
    }
  }

  console.log('ðŸš€ Creating shipment for integration_type:', params.integration_type)

  const normalizePincode = (value: unknown): string | undefined => {
    if (typeof value === 'number' && !Number.isNaN(value)) {
      return String(value).trim()
    }
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
    return undefined
  }

  let delhiveryService: DelhiveryService | null = null

  const ensureDelhiveryServiceable = async ({
    delhivery,
    originPin,
    destinationPin,
    paymentType,
    orderNumber,
  }: {
    delhivery: DelhiveryService
    originPin: string
    destinationPin: string
    paymentType?: ShipmentParams['payment_type']
    orderNumber?: string
  }) => {
    const requiresCOD = (paymentType || 'prepaid').toLowerCase() === 'cod'
    try {
      const [originResp, destinationResp] = await Promise.all([
        delhivery.checkServiceability(originPin),
        delhivery.checkServiceability(destinationPin),
      ])

      const originPostalCode = originResp?.delivery_codes?.[0]?.postal_code
      if (!originPostalCode?.pickup || originPostalCode.pickup !== 'Y') {
        throw new HttpError(
          400,
          `Delhivery pickup pincode ${originPin} is not serviceable for order ${orderNumber ?? 'unknown'}. Please update the pickup location.`,
        )
      }

      const destinationPostalCode = destinationResp?.delivery_codes?.[0]?.postal_code
      const isDestinationReady =
        requiresCOD === true
          ? destinationPostalCode?.cod === 'Y'
          : destinationPostalCode?.pre_paid === 'Y'
      if (!isDestinationReady) {
        throw new HttpError(
          400,
          `Delhivery destination pincode ${destinationPin} is not serviceable for ${
            requiresCOD ? 'COD' : 'Prepaid'
          } orders. Please confirm availability before booking.`,
        )
      }

      console.log('[Delhivery] Serviceability pre-check passed', {
        order_number: orderNumber,
        origin_pin: originPin,
        destination_pin: destinationPin,
        requires_cod: requiresCOD,
        origin_pickup_flag: originPostalCode.pickup,
        destination_cod_flag: destinationPostalCode.cod,
        destination_prepaid_flag: destinationPostalCode.pre_paid,
      })

      return { originResp, destinationResp }
    } catch (error: any) {
      if (error instanceof HttpError) {
        throw error
      }
      console.error('âŒ Delhivery serviceability validation failed:', error?.message || error)
      throw new HttpError(
        502,
        `Delhivery serviceability validation failed. ${error?.message || 'Please try again later.'}`,
      )
    }
  }

  let selectedDelhiveryCourierId: number | null = null
  let selectedDelhiveryShippingMode: 'Express' | 'Surface' | null = null
  const parseSelectedMaxSlabWeight = (value: unknown, courierOptionKey: unknown) => {
    const directValue = Number(value)
    if (Number.isFinite(directValue) && directValue > 0) {
      return directValue
    }

    const rawOptionKey = String(courierOptionKey || '')
    if (!rawOptionKey) return null

    const parts = rawOptionKey.split('__')
    const lastPart = parts[parts.length - 1]
    if (!lastPart || lastPart === 'base') return null

    const parsedValue = Number(lastPart)
    return Number.isFinite(parsedValue) && parsedValue > 0 ? parsedValue : null
  }

  // ðŸ”¹ Derive integration_type from courier_id if not provided
  // IMPORTANT: courier_id and courier_name are NOT unique across service providers
  // The composite key in the database is (courier_id, serviceProvider)
  // Since both can be duplicated, we cannot accurately identify a courier without integration_type
  // The serviceability API returns integration_type with each courier - it should be included in the request
  if (!params.integration_type && params.courier_id) {
    try {
      console.log(
        `âš ï¸ integration_type not provided, attempting to derive from courier_id: ${
          params.courier_id
        }${params.courier_partner ? `, courier_partner: ${params.courier_partner}` : ''}`,
      )

      // First, get all couriers matching the courier_id
      const matchingCouriers = await db
        .select({
          serviceProvider: couriers.serviceProvider,
          name: couriers.name,
          id: couriers.id,
        })
        .from(couriers)
        .where(and(eq(couriers.id, Number(params.courier_id)), eq(couriers.isEnabled, true)))

      if (matchingCouriers.length === 0) {
        // No courier found - require integration_type to be explicitly provided
        throw new HttpError(
          400,
          `Courier with id ${params.courier_id} not found. Please provide integration_type or provider_code along with courier_id for accurate matching.`,
        )
      } else if (matchingCouriers.length === 1) {
        // Only one courier with this ID - use it directly
        const matchedCourier = matchingCouriers[0]
        const serviceProvider = matchedCourier.serviceProvider?.toLowerCase().trim()
        if (serviceProvider === 'delhivery') {
          params.integration_type = 'delhivery'
          console.log(
            `âœ… Derived integration_type: ${params.integration_type} from courier_id: ${params.courier_id} (courier: ${matchedCourier.name})`,
          )
        } else if (serviceProvider === 'ekart') {
          params.integration_type = 'ekart'
          console.log(
            `âœ… Derived integration_type: ${params.integration_type} from courier_id: ${params.courier_id} (courier: ${matchedCourier.name})`,
          )
        } else if (serviceProvider === 'shipmozo') {
          params.integration_type = 'shipmozo'
          console.log(
            `âœ… Derived integration_type: ${params.integration_type} from courier_id: ${params.courier_id} (courier: ${matchedCourier.name})`,
          )
        } else if (serviceProvider === 'xpressbees') {
          params.integration_type = 'xpressbees'
          console.log(
            `Ã¢Å“â€¦ Derived integration_type: ${params.integration_type} from courier_id: ${params.courier_id} (courier: ${matchedCourier.name})`,
          )
        } else if (serviceProvider === 'shiprocket') {
          params.integration_type = 'shiprocket'
          console.log(
            `Ã¢Å“â€¦ Derived integration_type: ${params.integration_type} from courier_id: ${params.courier_id} (courier: ${matchedCourier.name})`,
          )
        } else if (serviceProvider === 'truxcargo') {
          params.integration_type = 'truxcargo'
          console.log(
            `✅ Derived integration_type: ${params.integration_type} from courier_id: ${params.courier_id} (courier: ${matchedCourier.name})`,
          )
        } else if (serviceProvider === 'icarry' || serviceProvider === 'icaarry') {
          params.integration_type = 'icarry'
          console.log(
            `✅ Derived integration_type: ${params.integration_type} from courier_id: ${params.courier_id} (courier: ${matchedCourier.name})`,
          )
        } else if (serviceProvider === 'quickpost') {
          params.integration_type = 'quickpost'
        } else {
          throw new HttpError(
            400,
            `Unsupported serviceProvider: ${serviceProvider}. Supported providers: delhivery, ekart, xpressbees, shipmozo, shiprocket, truxcargo, icarry.`,
          )
        }
      } else {
        // Multiple couriers with same ID (different service providers)
        // Since courier names can also be duplicated across providers, we cannot accurately match
        // without integration_type. The composite key is (courier_id, serviceProvider).
        const availableProviders = matchingCouriers.map((c) => c.serviceProvider).join(', ')
        const uniqueCourierNames = [...new Set(matchingCouriers.map((c) => c.name))].join(', ')

        throw new HttpError(
          400,
          `Multiple couriers found with id ${params.courier_id} across different service providers: [${availableProviders}]. ` +
            `Since courier IDs and names can both be duplicated across service providers, ` +
            `integration_type or provider_code is REQUIRED for accurate matching. ` +
            `Please include either integration_type or provider_code from the serviceability API response. ` +
            `Found courier names: ${uniqueCourierNames}`,
        )
      }
    } catch (error: any) {
      // If it's already an HttpError, re-throw it
      if (error instanceof HttpError) {
        throw error
      }
      // Otherwise, log and throw a generic error requiring integration_type
      console.error(`âŒ Error looking up courier_id ${params.courier_id}:`, error.message)
      throw new HttpError(
        500,
        `Error looking up courier: ${error.message}. Please provide integration_type or provider_code along with courier_id.`,
      )
    }
  }

  // If still no integration_type (and no courier_id was provided to derive it), default to 'delhivery'
  // Note: This fallback is only for backward compatibility when neither integration_type nor courier_id is provided
  // When courier_id is provided without integration_type, an error is thrown above if it cannot be determined
  if (!params.integration_type) {
    console.warn(
      `âš ï¸ integration_type not provided and courier_id not available, defaulting to 'delhivery'`,
    )
    params.integration_type = 'delhivery'
  }

  params.integration_type = normalizeIntegrationTypeAlias(params.integration_type)

  const hasSelectedCourierId =
    params.courier_id !== undefined &&
    params.courier_id !== null &&
    String(params.courier_id).trim() !== ''

  if (hasSelectedCourierId) {
    const selectedCourierId = Number(params.courier_id)
    if (!Number.isFinite(selectedCourierId)) {
      throw new HttpError(400, 'Invalid courier_id. Please select a valid enabled courier.')
    }

    const [selectedCourier] = await db
      .select({
        id: couriers.id,
        name: couriers.name,
        serviceProvider: couriers.serviceProvider,
        isEnabled: couriers.isEnabled,
      })
      .from(couriers)
      .where(
        and(
          eq(couriers.id, selectedCourierId),
          sql`lower(${couriers.serviceProvider}) = ${params.integration_type}`,
        ),
      )
      .limit(1)

    if (!selectedCourier) {
      throw new HttpError(
        400,
        `Selected courier is unavailable. Please refresh courier selection and choose an enabled courier.`,
      )
    }

    if (!selectedCourier.isEnabled) {
      throw new HttpError(
        400,
        `Courier ${selectedCourier.name} (${selectedCourierId}) is disabled. Please select an enabled courier.`,
      )
    }
  }

  if (String(params.integration_type || '').toLowerCase() === 'delhivery') {
    selectedDelhiveryCourierId = normalizeCourierId(params.courier_id)
    if (selectedDelhiveryCourierId === null) {
      throw new HttpError(
        400,
        'Delhivery courier_id is required to lock the selected Surface/Express service (use 99 for Surface or 100 for Express).',
      )
    }
    if (!isSupportedDelhiveryCourierId(selectedDelhiveryCourierId)) {
      throw new HttpError(
        400,
        `Invalid Delhivery courier_id: ${selectedDelhiveryCourierId}. Allowed IDs are 100 (Express) and 99 (Surface).`,
      )
    }
    const shippingMode = getDelhiveryShippingModeByCourierId(selectedDelhiveryCourierId)
    if (!shippingMode) {
      throw new HttpError(
        500,
        `Unable to resolve Delhivery shipping mode for courier_id: ${selectedDelhiveryCourierId}.`,
      )
    }
    selectedDelhiveryShippingMode = shippingMode
    console.log('ðŸ§­ Delhivery service selected (panel)', {
      order_number: params.order_number,
      courier_id: selectedDelhiveryCourierId,
      shipping_mode: selectedDelhiveryShippingMode,
    })
  }

  const selectedMaxSlabWeight = parseSelectedMaxSlabWeight(
    params.selected_max_slab_weight,
    params.courier_option_key,
  )

  let resolvedPickupWarehouse: PickupWarehouseRecord | null = null
  if (params.pickup_location_id) {
    resolvedPickupWarehouse = await fetchPickupWarehouseRecord(userId, params.pickup_location_id)
    if (!resolvedPickupWarehouse) {
      throw new HttpError(
        400,
        'Pickup warehouse not found or not enabled. Please select a valid pickup location.',
      )
    }

    params.pickup = buildPickupFromWarehouse(
      resolvedPickupWarehouse,
      params.pickup,
      params.pickup_date,
      params.pickup_time,
    )

    const resolvedPincode = resolvedPickupWarehouse.pincode?.trim()
    if (resolvedPincode) {
      params.origin = resolvedPincode
      params.source_pincode = resolvedPincode
      params.pickup_pincode = resolvedPincode as any
    }

    console.log('ðŸ“ Resolved pickup warehouse for Delhivery order', {
      order_number: params.order_number,
      pickup_location_id: params.pickup_location_id,
      pickup_id: resolvedPickupWarehouse.pickupId,
      warehouse_name: params.pickup?.warehouse_name,
      city: resolvedPickupWarehouse.city,
      state: resolvedPickupWarehouse.state,
      pincode: resolvedPickupWarehouse.pincode,
    })
  }

  // âœ… Ensure pickup details are present (especially for Delhivery)
  const isMissingPickupField = (val?: string) => !val || val.toString().trim().length === 0
  const pickup = params.pickup || ({} as ShipmentParams['pickup'])
  const pickupIncomplete =
    !pickup ||
    isMissingPickupField(pickup.warehouse_name) ||
    isMissingPickupField(pickup.address) ||
    isMissingPickupField(pickup.city) ||
    isMissingPickupField(pickup.state) ||
    isMissingPickupField(pickup.pincode) ||
    isMissingPickupField(pickup.phone)

  if (pickupIncomplete) {
    try {
      const searchTerm = pickup?.warehouse_name?.trim()
      const conditions: any[] = [eq(pickupAddresses.userId, userId)]
      if (searchTerm) {
        conditions.push(
          or(
            ilike(addresses.addressNickname, `%${searchTerm}%`),
            ilike(addresses.contactName, `%${searchTerm}%`),
          ),
        )
      }

      const [pickupRow] = await db
        .select({
          addressNickname: addresses.addressNickname,
          addressLine1: addresses.addressLine1,
          addressLine2: addresses.addressLine2,
          city: addresses.city,
          state: addresses.state,
          pincode: addresses.pincode,
          contactName: addresses.contactName,
          contactPhone: addresses.contactPhone,
          gstNumber: addresses.gstNumber,
        })
        .from(pickupAddresses)
        .innerJoin(addresses, eq(pickupAddresses.addressId, addresses.id))
        .where(and(...conditions))
        .orderBy(desc(pickupAddresses.isPrimary))
        .limit(1)

      if (pickupRow) {
        params.pickup = {
          warehouse_name: pickup.warehouse_name || pickupRow.addressNickname || '',
          address: pickup.address || pickupRow.addressLine1 || '',
          address_2: pickup.address_2 || pickupRow.addressLine2 || undefined,
          city: pickup.city || pickupRow.city || '',
          state: pickup.state || pickupRow.state || '',
          pincode: pickup.pincode || pickupRow.pincode || '',
          phone: pickup.phone || pickupRow.contactPhone || '',
          name: pickup.name || pickupRow.contactName || '',
          gst_number: pickup.gst_number || pickupRow.gstNumber || undefined,
          pickup_date: pickup.pickup_date,
          pickup_time: pickup.pickup_time,
        }
      }
    } catch (err: any) {
      console.warn('âš ï¸ Failed to resolve pickup address from DB:', err?.message || err)
    }
  }

  const requiredConsigneeFields = ['name', 'address', 'city', 'state', 'pincode', 'phone'] as const
  const consignee = params.consignee || ({} as ShipmentParams['consignee'])
  const missingConsigneeFields = requiredConsigneeFields.filter(
    (field) => !consignee[field] || String(consignee[field]).trim().length === 0,
  )
  if (missingConsigneeFields.length > 0) {
    throw new HttpError(
      400,
      `Consignee details incomplete. Missing fields: ${missingConsigneeFields.join(
        ', ',
      )}. Please provide full buyer information before booking.`,
    )
  }

  const normalizedPaymentType = params.payment_type?.trim().toLowerCase()
  if (!normalizedPaymentType || !['cod', 'prepaid', 'reverse'].includes(normalizedPaymentType)) {
    throw new HttpError(
      400,
      'payment_type is required and must be either cod, prepaid, or reverse when booking with Delhivery.',
    )
  }
  params.payment_type = normalizedPaymentType as ShipmentParams['payment_type']

  const orderAmount = Number(params.order_amount ?? 0)
  if (!orderAmount || Number.isNaN(orderAmount)) {
    throw new HttpError(
      400,
      'order_amount is required and must be greater than 0 for Delhivery bookings.',
    )
  }

  const invoiceNumber = String(params.invoice_number ?? '').trim()
  // if (!invoiceNumber) {
  //   throw new HttpError(
  //     400,
  //     'invoice_number is mandatory for Delhivery B2C manifests. Provide the seller invoice number before booking.',
  //   )
  // }
  params.invoice_number = invoiceNumber

  const orderItems = Array.isArray(params.order_items) ? params.order_items : []
  const hsnCodes = orderItems
    .map((item) => (item?.hsn || item?.hsnCode || '').toString().trim())
    .filter((code) => code.length > 0)
  // if (hsnCodes.length === 0) {
  //   throw new HttpError(
  //     400,
  //     'At least one HSN code is required for Delhivery shipments (per official API requirements). Please include HSN/SAC for your products.',
  //   )
  // }

  // Fill seller/company metadata from user profile (if not explicitly provided).
  // Delhivery UI uses this for "Seller Details" and GST visibility.
  try {
    const [profile] = await db
      .select({
        brandName: sql<string>`(${userProfiles.companyInfo} ->> 'brandName')`,
        businessName: sql<string>`(${userProfiles.companyInfo} ->> 'businessName')`,
        companyGst: sql<string>`COALESCE((${userProfiles.companyInfo} ->> 'companyGst'), (${userProfiles.companyInfo} ->> 'companyGST'), '')`,
        gstin: sql<string>`COALESCE((${userProfiles.companyInfo} ->> 'gstin'), (${userProfiles.companyInfo} ->> 'GSTIN'), '')`,
      })
      .from(userProfiles)
      .where(eq(userProfiles.userId, userId))
      .limit(1)

    const resolvedCompanyName =
      params.company?.name ||
      profile?.businessName ||
      profile?.brandName ||
      params.pickup?.name ||
      ''
    const resolvedCompanyGst =
      params.company?.gst ||
      profile?.companyGst ||
      profile?.gstin ||
      params.pickup?.gst_number ||
      ''

    params.company = {
      ...(params.company || {}),
      name: resolvedCompanyName || 'Dolphin',
      gst: resolvedCompanyGst || '',
    }

    if (!params.pickup?.name && resolvedCompanyName) {
      params.pickup = {
        ...(params.pickup || ({} as ShipmentParams['pickup'])),
        name: resolvedCompanyName,
      }
    }
  } catch (profileErr: any) {
    console.warn(
      'âš ï¸ Failed to resolve company metadata for shipment:',
      profileErr?.message || profileErr,
    )
  }

  // Hard validation: do not call Delhivery with incomplete pickup details.
  // Otherwise Delhivery may accept booking but show null pickup address/seller fields.
  const requiredPickupFields: Array<keyof ShipmentParams['pickup']> = [
    'warehouse_name',
    'address',
    'city',
    'state',
    'pincode',
    'phone',
  ]
  const missingPickupFields = requiredPickupFields.filter((key) =>
    isMissingPickupField(params.pickup?.[key] as string | undefined),
  )
  if (missingPickupFields.length > 0) {
    throw new HttpError(
      400,
      `Pickup details incomplete. Missing fields: ${missingPickupFields.join(', ')}. Please select a valid pickup address and retry.`,
    )
  }
  // ðŸ’° PRE-CHECK: Validate wallet balance BEFORE creating shipments with service providers
  const bookingPickupPincode = normalizePincode(
    params.origin ??
      params.pickup?.pincode ??
      params.pickup_pincode ??
      params.source_pincode ??
      undefined,
  )
  const bookingDestinationPincode = normalizePincode(
    params.destination ?? params.consignee?.pincode ?? params.destination_pincode,
  )

  if (!bookingPickupPincode || !bookingDestinationPincode) {
    throw new HttpError(400, 'Pickup and destination pincodes are required to book with Delhivery.')
  }

  let otherCharges = Number(params?.other_charges ?? 0)
  const shippingCharges = Number(params?.shipping_charges ?? 0)
  let totalShippingCharges = shippingCharges + otherCharges
  let freightCharges = Number(params?.freight_charges ?? totalShippingCharges)
  const isCodOrder = params.payment_type === 'cod'
  let codCharges = isCodOrder ? Number(params?.cod_charges ?? 0) : 0
  const discount = Number(params?.discount ?? 0)
  const giftWrap = Number(params?.gift_wrap ?? 0)
  const transactionFee = Number(params?.transaction_fee ?? 0)
  const prepaidAmt = Number(params?.prepaid_amount ?? 0)
  const isReverseShipment = params.isReverse === true || params.payment_type === 'reverse'

  const courierIdForRate =
    selectedDelhiveryCourierId ?? (params.courier_id ? Number(params.courier_id) : null)

  let slabbedFreight: {
    freight: number
    volumetric_weight: number | null
    chargeable_weight: number | null
    slabs: number | null
    other_charges?: number
    cod_charges?: number
    cod_percent?: number
    rate_card_id?: string
  } = {
    freight: freightCharges,
    volumetric_weight: null,
    chargeable_weight: null,
    slabs: null,
  }

  if (!courierIdForRate || !Number.isFinite(Number(courierIdForRate))) {
    throw new HttpError(400, 'Courier ID is required to compute Dolphin rate-card freight before booking.')
  }

  try {
    const computedFreight = await computeB2CFreightForOrder({
      userId,
      courierId: courierIdForRate,
      serviceProvider: params.integration_type ?? null,
      mode: selectedDelhiveryShippingMode ?? null,
      selectedMaxSlabWeight,
      zoneIdOverride: params.zone_id ?? null,
      destinationPincode: bookingDestinationPincode,
      originPincode: bookingPickupPincode,
      weightG: normalizeServiceabilityWeightToGrams(params.package_weight ?? params.weight ?? 0),
      lengthCm: Number(params.package_length ?? params.length ?? 0),
      breadthCm: Number(params.package_breadth ?? params.breadth ?? 0),
      heightCm: Number(params.package_height ?? params.height ?? 0),
      isReverse: isReverseShipment,
    })
    if (computedFreight?.freight !== undefined) {
      slabbedFreight = computedFreight
      freightCharges = Number(computedFreight.freight)
      otherCharges = Number(computedFreight.other_charges ?? 0)
      codCharges = isCodOrder ? Number(computedFreight.cod_charges ?? 0) : 0
      totalShippingCharges = shippingCharges + otherCharges
      params.freight_charges = freightCharges
      params.other_charges = otherCharges
      params.cod_charges = codCharges
    }
  } catch (freightErr: any) {
    console.error('âŒ Failed to compute Dolphin rate-card freight; aborting shipment creation', {
      order_number: params.order_number,
      error: freightErr?.message || freightErr,
      pickup_pincode: bookingPickupPincode,
      destination_pincode: bookingDestinationPincode,
      courier_id: courierIdForRate,
    })
    if (freightErr instanceof HttpError) {
      throw freightErr
    }
    throw new HttpError(
      400,
      freightErr?.message || 'Unable to compute Dolphin freight for selected courier/zone',
    )
  }

  let estimatedWalletDebit = 0
  if (!isReverseShipment) {
    if (params.payment_type === 'prepaid') {
      estimatedWalletDebit = freightCharges + otherCharges
    } else if (params.payment_type === 'cod') {
      estimatedWalletDebit = freightCharges + otherCharges + codCharges
    }

    if (estimatedWalletDebit > 0) {
      const [userWallet] = await db
        .select()
        .from(wallets)
        .where(eq(wallets.userId, userId))
        .limit(1)
      if (!userWallet) {
        throw new Error('Wallet not found')
      }
      const walletBalance = Number(userWallet?.balance ?? 0)

      console.log('ðŸ’³ Pre-checking wallet balance before shipment creation:', {
        order_number: params.order_number,
        payment_type: params.payment_type,
        wallet_balance: walletBalance,
        estimated_wallet_debit: estimatedWalletDebit,
        freight_charges: freightCharges,
        other_charges: otherCharges,
        cod_charges: isCodOrder ? codCharges : 0,
      })

      if (walletBalance < estimatedWalletDebit) {
        const errorMessage =
          params.payment_type === 'prepaid'
            ? 'Insufficient wallet balance for prepaid order'
            : 'Insufficient wallet balance for COD service charges'
        console.error('âŒ Wallet balance check failed:', {
          wallet_balance: walletBalance,
          required_amount: estimatedWalletDebit,
          shortfall: estimatedWalletDebit - walletBalance,
        })
        throw new Error(errorMessage)
      }
    }
  }

  const persistManifestFailureOrder = async (failure: DelhiveryManifestError) => {
    try {
      await db.transaction(async (tx) => {
        const failureDetails = failure.details || {}
        const failureShipmentData = {
          courier_name: 'Delhivery',
          courier_id: params.courier_id ? Number(params.courier_id) : null,
          manifest: failureDetails.upload_wbn ?? failureDetails.shipment_id ?? null,
          shipment_id: failureDetails.shipment_id ?? failureDetails.upload_wbn ?? null,
          sort_code: failureDetails.sort_code ?? null,
        }

        const failureOrder = await createB2COrder({
          tx,
          params,
          shipmentData: failureShipmentData,
          userId,
          shippingCharges: totalShippingCharges,
          otherCharges,
          freightCharges,
          courierCost: null,
          transactionFee,
          giftWrap,
          discount,
          status: 'manifest_failed',
          manifestError: failure.message,
          integration_type: params?.integration_type!,
          is_external_api,
          volumetricWeight: slabbedFreight.volumetric_weight ?? undefined,
          chargedWeight: slabbedFreight.chargeable_weight ?? undefined,
          chargedSlabs: slabbedFreight.slabs ?? undefined,
          shippingMode: selectedDelhiveryShippingMode ?? null,
          selectedMaxSlabWeight,
        })
        console.log('âš ï¸ Delhivery manifest failure stored as order', {
          order_id: failureOrder?.id,
        })
      })
    } catch (err: any) {
      console.error('âŒ Failed to persist manifest failure order:', err?.message || err)
    }
  }

  let shipmentData: any = null
  let shipmentMeta: {
    order_id?: string
    shipment_id?: string
    awb_number?: string
    courier_name?: string
    courier_id?: string | number | null
    label?: string
    manifest?: string
    courier_cost?: number | null // Actual courier cost from API response
    sort_code?: string | null
  } = {}

  const rollbackActions: Array<() => Promise<void>> = []

  // Check if this is a reverse shipment
  const originalOrderId = params.original_order_id || params.order_id

  try {
    // 1ï¸âƒ£ CREATE SHIPMENT
    const requestedIntegrationType = normalizeIntegrationTypeAlias(params.integration_type)
    params.integration_type = requestedIntegrationType
    const allowedIntegrationTypes = [
      'delhivery',
      'ekart',
      'xpressbees',
      'shipmozo',
      'shiprocket',
      'truxcargo',
      'icarry',
      'quickpost',
    ]
    if (!requestedIntegrationType || !allowedIntegrationTypes.includes(requestedIntegrationType)) {
      throw new Error(
        `Invalid integration_type: ${params.integration_type}. Supported values: delhivery, ekart, xpressbees, shipmozo, shiprocket, truxcargo, icarry.`,
      )
    }

    const integrationType = requestedIntegrationType as
      | 'delhivery'
      | 'ekart'
      | 'xpressbees'
      | 'shipmozo'
      | 'shiprocket'
      | 'truxcargo'
      | 'icarry'
      | 'quickpost'
    const providerName =
      integrationType === 'delhivery'
        ? 'Delhivery'
      : integrationType === 'ekart'
          ? 'Ekart Logistics'
          : integrationType === 'xpressbees'
            ? 'Xpressbees'
            : integrationType === 'shipmozo'
              ? 'Shipmozo'
              : integrationType === 'truxcargo'
                ? 'Truxcargo'
                : integrationType === 'icarry'
                  ? 'iCarry'
                  : integrationType === 'quickpost'
                    ? 'Courier'
                  : 'Shiprocket'

    let manifestFailure: DelhiveryManifestError | null = null
    let shipmentSuccessPackage: any = null
    let providerCourierCost: number | null = null
    let providerSortCode: string | null = null

    if (integrationType === 'delhivery') {
      console.log(
        isReverseShipment
          ? 'â†’ Using Delhivery Reverse Shipment API...'
          : 'â†’ Using Delhivery API...',
      )
      const delhivery = new DelhiveryService()
      delhiveryService = delhivery

      if (isReverseShipment) {
        if (!originalOrderId) {
          throw new Error('Original order ID is required for reverse shipment')
        }

        const [originalOrder] = await db
          .select()
          .from(b2c_orders)
          .where(eq(b2c_orders.id, originalOrderId))
          .limit(1)

        if (!originalOrder) {
          throw new Error('Original order not found for reverse shipment')
        }

        shipmentData = await delhivery.createReverseShipment({
          originalAwb: originalOrder.awb_number || '',
          originalOrderId: originalOrder.order_number || undefined,
          consignee: params.consignee,
          pickup: params.pickup,
          rto: params.rto,
          order_amount: params.order_amount,
          package_weight: params.package_weight,
          package_length: params.package_length,
          package_breadth: params.package_breadth,
          package_height: params.package_height,
          order_items: params.order_items,
        })
      } else {
        const originPin = bookingPickupPincode
        const destinationPin = bookingDestinationPincode

        await ensureDelhiveryServiceable({
          delhivery,
          originPin,
          destinationPin,
          paymentType: params.payment_type,
          orderNumber: params.order_number,
        })

        shipmentData = {
          success: true,
          deferred_manifest: true,
          shipping_mode: selectedDelhiveryShippingMode ?? null,
          packages: [],
        }
      }

      if (isReverseShipment) {
        if (!shipmentData?.awb_number && !shipmentData?.packages?.length) {
          console.error('âŒ Invalid Delhivery reverse shipment:', shipmentData)
          throw new HttpError(500, 'Delhivery reverse shipment creation failed')
        }
      } else {
        if (!shipmentData?.success) {
          console.error('âŒ Invalid Delhivery shipment:', shipmentData)
          throw new HttpError(500, 'Delhivery shipment creation failed')
        }
      }

      shipmentSuccessPackage = isReverseShipment
        ? shipmentData.packages?.[0] || { waybill: shipmentData.awb_number }
        : shipmentData.packages[0]

      providerCourierCost =
        shipmentSuccessPackage?.charge ||
        shipmentSuccessPackage?.amount ||
        shipmentData?.charge ||
        shipmentData?.amount ||
        params?.courier_cost ||
        null

      providerSortCode =
        shipmentSuccessPackage?.sort_code ??
        shipmentSuccessPackage?.sortCode ??
        shipmentData?.packages?.[0]?.sort_code ??
        null

      shipmentMeta = {
        shipment_id: shipmentData.upload_wbn ?? shipmentData.shipment_id ?? undefined,
        awb_number: shipmentSuccessPackage?.waybill ?? shipmentData.awb_number ?? undefined,
        courier_name: 'Delhivery',
        courier_id: params.courier_id ? Number(params.courier_id) : null,
        label: undefined,
        manifest: shipmentData?.upload_wbn ?? shipmentData?.manifest ?? undefined,
        courier_cost: providerCourierCost,
        sort_code: providerSortCode,
      }
    } else if (integrationType === 'ekart') {
      if (isReverseShipment) {
        throw new HttpError(400, 'Ekart reverse shipments are not supported')
      }

      console.log('â†’ Using Ekart API...')
      const ekart = new EkartService()
      shipmentData = await ekart.createShipment(params)

      const ekartWaybill =
        shipmentData?.awb_number ??
        shipmentData?.tracking_id ??
        shipmentData?.vendor_waybill ??
        null

      if (!ekartWaybill) {
        console.error('âŒ Invalid Ekart shipment:', shipmentData)
        throw new HttpError(500, 'Ekart shipment creation failed')
      }

      shipmentSuccessPackage = {
        waybill: ekartWaybill,
        charge: shipmentData?.courier_cost ?? null,
        amount: shipmentData?.amount ?? null,
        shipping_mode: shipmentData?.shipping_mode ?? null,
        service_mode: shipmentData?.service_mode ?? null,
        service_type: shipmentData?.service_type ?? null,
        mode: shipmentData?.mode ?? null,
      }

      providerCourierCost = shipmentData?.courier_cost ?? params?.courier_cost ?? null
      providerSortCode = null

      shipmentMeta = {
        shipment_id:
          shipmentData?.shipment_id ??
          shipmentData?.tracking_id ??
          shipmentData?.awb_number ??
          shipmentData?.vendor_waybill ??
          undefined,
        awb_number: ekartWaybill,
        courier_name: 'Ekart Logistics',
        courier_id: params.courier_id ? Number(params.courier_id) : null,
        label: undefined,
        manifest: undefined,
        courier_cost: providerCourierCost,
        sort_code: providerSortCode,
      }
    } else if (integrationType === 'xpressbees') {
      console.log(
        isReverseShipment
          ? 'â†’ Using Xpressbees Reverse Shipment API...'
          : 'â†’ Using Xpressbees API...',
      )

      const xpressbees = new XpressbeesService()
      const xpressParams = params as ShipmentParams & {
        collectable_amount?: number
        categories?: string
        qccheck?: string | number
        uploadedimage?: string
        uploadedimage_2?: string
        uploadedimage_3?: string
        uploadedimage_4?: string
        product_usage?: string | number
        product_damage?: string | number
        brandname?: string | number
        brandnametype?: string
        productsize?: string | number
        productsizetype?: string
        productcolor?: string | number
        productcolourtype?: string
        consignee?: ShipmentParams['consignee'] & { alternate_phone?: string }
      }

      if (isReverseShipment) {
        if (!originalOrderId) {
          throw new Error('Original order ID is required for reverse shipment')
        }

        const [originalOrder] = await db
          .select()
          .from(b2c_orders)
          .where(eq(b2c_orders.id, originalOrderId))
          .limit(1)

        if (!originalOrder) {
          throw new Error('Original order not found for reverse shipment')
        }

        shipmentData = await xpressbees.createReverseShipment({
          order_id: originalOrder.order_number || params.order_number,
          request_auto_pickup: params.request_auto_pickup || 'yes',
          consignee: {
            name: xpressParams?.consignee?.name,
            address: xpressParams?.consignee?.address,
            address_2: xpressParams?.consignee?.address_2,
            city: xpressParams?.consignee?.city,
            state: xpressParams?.consignee?.state,
            pincode: xpressParams?.consignee?.pincode,
            phone: xpressParams?.consignee?.phone,
            alternate_phone: xpressParams?.consignee?.alternate_phone,
          },
          pickup: params.pickup,
          categories: xpressParams?.categories || 'General',
          product_name: xpressParams?.order_items?.[0]?.name || 'Return Item',
          product_qty: xpressParams?.order_items?.[0]?.qty || 1,
          product_amount: xpressParams?.order_items?.[0]?.price || xpressParams?.order_amount || 0,
          package_weight: params.package_weight,
          package_length: params.package_length,
          package_breadth: params.package_breadth,
          package_height: params.package_height,
          qccheck: xpressParams?.qccheck || '0',
          uploadedimage: xpressParams?.uploadedimage || '',
          uploadedimage_2: xpressParams?.uploadedimage_2 || '',
          uploadedimage_3: xpressParams?.uploadedimage_3 || '',
          uploadedimage_4: xpressParams?.uploadedimage_4 || '',
          product_usage: xpressParams?.product_usage || '0',
          product_damage: xpressParams?.product_damage || '0',
          brandname: xpressParams?.brandname || '0',
          brandnametype: xpressParams?.brandnametype || '',
          productsize: xpressParams?.productsize || '0',
          productsizetype: xpressParams?.productsizetype || '',
          productcolor: xpressParams?.productcolor || '0',
          productcolourtype: xpressParams?.productcolourtype || '',
        })
      } else {
        shipmentData = await xpressbees.createShipment({
          ...xpressParams,
          collectable_amount:
            params.payment_type === 'cod'
              ? Number(xpressParams.collectable_amount ?? params.order_amount ?? 0)
              : 0,
        })
      }

      const xpressbeesPackage = shipmentData?.data || shipmentData
      const xpressbeesWaybill = xpressbeesPackage?.awb_number ?? null

      if (!xpressbeesPackage?.status && shipmentData?.status !== true) {
        console.error('âŒ Invalid Xpressbees shipment:', shipmentData)
        throw new HttpError(500, 'Xpressbees shipment creation failed')
      }

      if (!xpressbeesWaybill) {
        console.error('âŒ Missing Xpressbees AWB:', shipmentData)
        throw new HttpError(500, 'Xpressbees did not return an AWB number')
      }

      shipmentSuccessPackage = {
        waybill: xpressbeesWaybill,
        label: xpressbeesPackage?.label ?? null,
        manifest: xpressbeesPackage?.manifest ?? null,
        courier_name: xpressbeesPackage?.courier_name ?? 'Xpressbees',
        courier_id: xpressbeesPackage?.courier_id ?? params?.courier_id ?? null,
        status: xpressbeesPackage?.status ?? null,
        sort_code: xpressbeesPackage?.fwd_destination_code ?? null,
      }

      providerCourierCost = params?.courier_cost ?? null
      providerSortCode = xpressbeesPackage?.fwd_destination_code ?? null

      shipmentMeta = {
        shipment_id:
          xpressbeesPackage?.shipment_id ??
          xpressbeesPackage?.order_id ??
          xpressbeesWaybill ??
          undefined,
        awb_number: xpressbeesWaybill,
        courier_name: xpressbeesPackage?.courier_name ?? 'Xpressbees',
        courier_id: xpressbeesPackage?.courier_id
          ? Number(xpressbeesPackage.courier_id)
          : params.courier_id
            ? Number(params.courier_id)
            : null,
        label: isReverseShipment ? xpressbeesPackage?.label ?? undefined : undefined,
        manifest: isReverseShipment ? xpressbeesPackage?.manifest ?? undefined : undefined,
        courier_cost: providerCourierCost,
        sort_code: providerSortCode,
      }
    } else if (integrationType === 'shipmozo') {
      if (isReverseShipment) {
        const shipmozo = new ShipmozoService()
        shipmentData = await shipmozo.pushReturnOrder({
          order_id: params.order_number,
          order_date: toDateOnly(params.invoice_date || params.order_date),
          order_type: 'ESSENTIALS',
          pickup_name: params.pickup?.name || params.pickup?.warehouse_name,
          pickup_phone: Number(params.pickup?.phone || 0),
          pickup_email: params.company?.name ? undefined : params.consignee?.email,
          pickup_address_line_one: params.pickup?.address,
          pickup_address_line_two: params.pickup?.address_2 || '',
          pickup_pin_code: Number(params.pickup?.pincode || 0),
          pickup_city: params.pickup?.city,
          pickup_state: params.pickup?.state,
          product_detail: (params.order_items || []).map((item) => ({
            name: item.name,
            sku_number: item.sku || '',
            quantity: item.qty || item.quantity || 1,
            discount: String(item.discount ?? ''),
            hsn: item.hsn || item.hsnCode || '',
            unit_price: item.price,
            product_category: 'Other',
          })),
          payment_type: 'PREPAID',
          weight: Number(params.package_weight ?? params.weight ?? 0) / 1000,
          length: Number(params.package_length ?? params.length ?? 0),
          width: Number(params.package_breadth ?? params.breadth ?? 0),
          height: Number(params.package_height ?? params.height ?? 0),
          warehouse_id: '',
          return_reason_id: 14,
          customer_request: 'REFUND',
          reason_comment: '',
        })
        shipmentSuccessPackage = shipmentData?.data || shipmentData
        shipmentMeta = {
          shipment_id: shipmentSuccessPackage?.reference_id ?? params.order_number,
          awb_number: undefined,
          courier_name: 'Shipmozo Return',
          courier_id: params.courier_id ? Number(params.courier_id) : null,
          label: undefined,
          manifest: undefined,
          courier_cost: null,
          sort_code: null,
        }
      } else {
        await ensureUniqueMerchantOrderNumber(db as any, userId, params.order_number)

        // Create the order in Shipmozo now so it is visible in their dashboard, but do not
        // assign a courier, generate AWB, schedule pickup, or debit wallet until manifest.
        providerCourierCost = Number(params?.courier_cost ?? 0) || null
        const shipmozo = new ShipmozoService()
        const pushPayload = await buildShipmozoForwardOrderPayload(shipmozo, params)
        const pushResp = await pushShipmozoForwardOrder(shipmozo, pushPayload, params.pickup)
        const shipmozoOrderId = extractShipmozoOrderId(pushResp, params.order_number)
        if (!shipmozoOrderId) {
          throw new HttpError(
            502,
            `Shipmozo did not return a valid order id for order ${params.order_number}.`,
          )
        }

        shipmentData = {
          provider: 'shipmozo',
          deferred_manifest: true,
          booking_state: 'pending_manifest',
          remote_order_created: true,
          order_id: shipmozoOrderId,
          reference_id: pushResp?.data?.reference_id ?? (pushResp?.data as any)?.refrence_id ?? null,
        }
        shipmentSuccessPackage = shipmentData
        shipmentMeta = {
          shipment_id: shipmozoOrderId,
          awb_number: undefined,
          courier_name: params.courier_partner || 'Shipmozo (Pending Manifest)',
          courier_id: params.courier_id ? Number(params.courier_id) : null,
          label: undefined,
          manifest: undefined,
          courier_cost: providerCourierCost,
          sort_code: null,
        }
      }
    } else if (integrationType === 'truxcargo') {
      if (isReverseShipment) {
        throw new HttpError(400, 'Truxcargo reverse shipments are not supported in this flow yet')
      }

      const truxPaymentMode = normalizeTruxcargoPaymentMode(params?.payment_type)
      if (!truxPaymentMode) {
        throw new HttpError(400, 'Payment mode is required for Truxcargo order creation.')
      }
      if (!params.courier_id) {
        throw new HttpError(
          400,
          'Truxcargo booking requires courier_id. Please pass courier_id from serviceability response.',
        )
      }

      const deferTruxcargoBookingUntilManifest = true
      if (deferTruxcargoBookingUntilManifest) {
        params.pickup = {
          ...(params.pickup || ({} as ShipmentParams['pickup'])),
          truxcargo_requested_courier_id: String(params.courier_id),
          truxcargo_payment_mode: truxPaymentMode,
          truxcargo_manifest_deferred: true,
        } as ShipmentParams['pickup'] & Record<string, unknown>

        providerCourierCost = Number(params?.courier_cost ?? 0) || null
        const deferredPayload = buildTruxcargoDeferredManifestPayload(params, providerCourierCost)
        shipmentData = deferredPayload.shipmentData
        shipmentSuccessPackage = shipmentData
        providerSortCode = null
        shipmentMeta = deferredPayload.shipmentMeta
      } else {
      const truxcargo = new TruxcargoService()
      const paymentTypeRaw = String(params?.payment_type || '').trim().toLowerCase()
      const truxPaymentMode =
        paymentTypeRaw === 'cod'
          ? 'COD'
          : paymentTypeRaw === 'prepaid'
            ? 'PREPAID'
            : paymentTypeRaw.toUpperCase()
      if (!truxPaymentMode) {
        throw new HttpError(400, 'Payment mode is required for Truxcargo order creation.')
      }
      const warehouseName = String(
        params?.pickup?.warehouse_name ||
          params?.pickup?.name ||
          (params as any)?.warehouse_name ||
          (params as any)?.warehouse ||
          '',
      ).trim()
      let fallbackWarehouse = warehouseName || String(params?.pickup_location_id || '').trim()
      let truxProviderWarehouse: any = null
      try {
        const warehouseResp = await truxcargo.getWarehousePoints({})
        const warehouseRows =
          Array.isArray(warehouseResp?.data?.info)
            ? warehouseResp.data.info
            : Array.isArray(warehouseResp?.data)
              ? warehouseResp.data
              : Array.isArray(warehouseResp?.info)
                ? warehouseResp.info
                : []
        const normalizedWarehouse = fallbackWarehouse.toLowerCase()
        const pickupPincode = String(params.pickup?.pincode || params.pickup_pincode || '').trim()
        truxProviderWarehouse =
          warehouseRows.find((row: any) =>
            [row?.warehouse, row?.name]
              .map((value) => String(value || '').trim().toLowerCase())
              .filter(Boolean)
              .includes(normalizedWarehouse),
          ) ||
          warehouseRows.find((row: any) => String(row?.pincode || '').trim() === pickupPincode) ||
          warehouseRows[0] ||
          null
        const providerWarehouseName = String(truxProviderWarehouse?.warehouse || '').trim()
        if (providerWarehouseName) {
          fallbackWarehouse = providerWarehouseName
        }
      } catch (warehouseErr: any) {
        console.warn(
          `⚠️ [Truxcargo] Unable to fetch warehouse points for order ${params.order_number}:`,
          warehouseErr?.message || warehouseErr,
        )
      }
      const truxItems = Array.isArray(params.order_items) ? params.order_items : []
      const truxFirstItem: any = truxItems[0] || {}
      const truxProductDescription =
        String(
          truxFirstItem?.name ||
            truxFirstItem?.productName ||
            truxFirstItem?.description ||
            (params as any)?.product_description ||
            'Product',
        ).trim() || 'Product'
      const truxQuantity = Number(truxFirstItem?.qty ?? truxFirstItem?.quantity ?? 1) || 1
      const truxUnitPrice =
        Number(truxFirstItem?.price ?? truxFirstItem?.selling_price ?? params.order_amount ?? 0) || 0
      const truxHsn = String(truxFirstItem?.hsn || truxFirstItem?.hsnCode || '6201').trim() || '6201'
      const truxOrderAmount = Number(params.order_amount ?? truxUnitPrice) || truxUnitPrice || 1
      const truxCodAmount = truxPaymentMode === 'COD' ? Number(params.order_amount ?? 0) || 0 : 0
      const truxWeightKg = normalizeWeightToKg(params.package_weight ?? params.weight ?? 0)
      const truxLength = Number(params.package_length ?? params.length ?? 1) || 1
      const truxBreadth = Number(params.package_breadth ?? params.breadth ?? 1) || 1
      const truxHeight = Number(params.package_height ?? params.height ?? 1) || 1
      const truxConsigneeName = String(params.consignee?.name || 'Customer').trim() || 'Customer'
      const truxConsigneePhone = String(params.consignee?.phone || '').replace(/\D/g, '')
      const truxConsigneeAddress = params.consignee?.address || ''
      const truxConsigneeCity = params.consignee?.city || ''
      const truxConsigneeState = params.consignee?.state || ''
      const truxConsigneePincode = String(params.consignee?.pincode || '')
      const truxSellerName =
        String(
          truxProviderWarehouse?.name ||
            params.pickup?.name ||
            params.pickup?.warehouse_name ||
            (params.company as any)?.name ||
            (params.company as any)?.brandName ||
            fallbackWarehouse ||
            'Seller',
        ).trim() || 'Seller'
      const truxMerchantOrderNumber = String(params.order_number || '').trim()
      const truxRemoteOrderId = buildTruxcargoRemoteOrderId(truxMerchantOrderNumber)
      const truxProviderInvoiceNumber = truxRemoteOrderId
      const truxProviderPayload: Record<string, any> = {
        order_id: truxRemoteOrderId,
        order_number: truxRemoteOrderId,
        client_order_id: truxMerchantOrderNumber,
        reference_id: truxMerchantOrderNumber,
        seller_order_id: truxMerchantOrderNumber,
        merchant_order_id: truxMerchantOrderNumber,
        courier_id: params.courier_id,
        warehouse: fallbackWarehouse,
        payment_type: truxPaymentMode,
        payment_mode: truxPaymentMode,
        paymentmode: truxPaymentMode,
        paymentMode: truxPaymentMode,
        paymentModeType: truxPaymentMode,
        payment_method: truxPaymentMode,
        paymentMethod: truxPaymentMode,
        mode: truxPaymentMode,
        order_type: truxPaymentMode,
        total_amount: truxOrderAmount,
        cod_amount: truxCodAmount,
        collectable_amount: truxCodAmount,
        invoice_value: truxOrderAmount,
        insurance: params.is_insurance ? 'YES' : 'NO',
        product_description: truxProductDescription,
        productDescription: truxProductDescription,
        product_desc: truxProductDescription,
        description: truxProductDescription,
        item_description: truxProductDescription,
        quantity: [truxQuantity],
        count: [truxQuantity],
        qty: truxQuantity,
        product_quantity: truxQuantity,
        product_price: [truxUnitPrice],
        sku: [truxFirstItem?.sku || truxMerchantOrderNumber || truxRemoteOrderId],
        hsn: truxHsn,
        hsn_code: [truxHsn],
        hsnCode: truxHsn,
        product_hsn: truxHsn,
        weight: truxWeightKg,
        length: [truxLength],
        breadth: [truxBreadth],
        width: [truxBreadth],
        height: [truxHeight],
        name: truxConsigneeName,
        phone: truxConsigneePhone,
        address: truxConsigneeAddress,
        city: truxConsigneeCity,
        state: truxConsigneeState,
        pincode: truxConsigneePincode,
        pin: truxConsigneePincode,
        pin_code: truxConsigneePincode,
        consignee_pincode: [truxConsigneePincode],
        seller_name: truxSellerName,
        seller_invoice_no: truxProviderInvoiceNumber,
        seller_invoiceno: truxProviderInvoiceNumber,
        sellerinvoiceno: truxProviderInvoiceNumber,
        seller_invoiceNo: truxProviderInvoiceNumber,
        sellerInvoiceNo: truxProviderInvoiceNumber,
        seller_invoice_number: truxProviderInvoiceNumber,
        sellerInvoiceNumber: truxProviderInvoiceNumber,
        seller_invoice: truxProviderInvoiceNumber,
        sellerInvoice: truxProviderInvoiceNumber,
        seller_inv_no: truxProviderInvoiceNumber,
        seller_inv: truxProviderInvoiceNumber,
        seller_invno: truxProviderInvoiceNumber,
        sellerInvNo: truxProviderInvoiceNumber,
        seller_inv_number: truxProviderInvoiceNumber,
        sellerInvNumber: truxProviderInvoiceNumber,
        seller_bill_no: truxProviderInvoiceNumber,
        seller_bill_number: truxProviderInvoiceNumber,
        sellerBillNo: truxProviderInvoiceNumber,
        invoice: truxProviderInvoiceNumber,
        invoice_no: truxProviderInvoiceNumber,
        invoiceNo: truxProviderInvoiceNumber,
        inv_no: truxProviderInvoiceNumber,
        invNo: truxProviderInvoiceNumber,
        invno: truxProviderInvoiceNumber,
        bill_no: truxProviderInvoiceNumber,
        billNo: truxProviderInvoiceNumber,
        bill_number: truxProviderInvoiceNumber,
      }

      const recoverExistingTruxcargoOrder = async (reason: unknown) => {
        if (!isTruxcargoDuplicateOrderError(reason)) return null

        console.warn('[Truxcargo] Duplicate order detected, attempting remote recovery', {
          order_number: params.order_number,
          courier_id: params.courier_id,
          reason: String(reason || '').slice(0, 300),
        })

        const lookupIds = Array.from(new Set([truxRemoteOrderId, truxMerchantOrderNumber].filter(Boolean)))
        const lookupAttempts = lookupIds.flatMap((lookupOrderId) => [
          () =>
            truxcargo.trackShipment({
              order_id: lookupOrderId,
            }),
          () =>
            truxcargo.fetchAllWaybills({
              order_id: lookupOrderId,
              order_number: lookupOrderId,
            }),
          () =>
            truxcargo.fetchAllWaybills({
              search: lookupOrderId,
            }),
        ])

        for (const lookup of lookupAttempts) {
          try {
            const lookupResp = await lookup()
            const matchedOrder =
              findTruxcargoOrderInResponse(lookupResp, truxRemoteOrderId) ||
              findTruxcargoOrderInResponse(lookupResp, truxMerchantOrderNumber)
            if (!matchedOrder) {
              console.warn('[Truxcargo] Duplicate recovery lookup returned no exact order match', {
                order_number: params.order_number,
                lookup_ids: lookupIds,
              })
              continue
            }
            const identifiers = extractTruxcargoShipmentIdentifiers(matchedOrder)
            if (identifiers.awb) {
              console.warn('[Truxcargo] Recovered duplicate remote order', {
                order_number: params.order_number,
                awb_number: identifiers.awb,
                shipment_id: identifiers.shipmentId,
              })
              return {
                status: true,
                recovered_duplicate: true,
                data: {
                  ...identifiers.raw,
                  waybill: identifiers.awb,
                  awb_number: identifiers.awb,
                  shipment_id: identifiers.shipmentId || identifiers.awb,
                  courier_name: identifiers.courierName,
                  label: identifiers.label,
                  manifest: identifiers.manifest,
                  sort_code: identifiers.sortCode,
                  rate: identifiers.courierCost,
                },
              }
            }
          } catch (lookupErr: any) {
            console.warn('[Truxcargo] Duplicate recovery lookup failed:', lookupErr?.message || lookupErr)
          }
        }

        return null
      }

      let createOrderResp: any
      try {
        createOrderResp = await truxcargo.createOrder(truxProviderPayload)
      } catch (createErr: any) {
        const recovered = await recoverExistingTruxcargoOrder(createErr?.message || createErr)
        if (recovered) {
          createOrderResp = recovered
        } else if (isTruxcargoDuplicateOrderError(createErr?.message || createErr)) {
          const retryRemoteOrderId = buildTruxcargoRemoteOrderId(truxMerchantOrderNumber, true)
          console.warn('[Truxcargo] Duplicate recovery failed; retrying with fresh remote order id', {
            order_number: truxMerchantOrderNumber,
            previous_remote_order_id: truxRemoteOrderId,
            retry_remote_order_id: retryRemoteOrderId,
          })
          createOrderResp = await truxcargo.createOrder(
            withTruxcargoRemoteIdentity(truxProviderPayload, retryRemoteOrderId),
          )
        } else {
          throw createErr
        }
      }
      const truxPayload = createOrderResp?.data ?? createOrderResp
      const truxRejected =
        createOrderResp?.status === false ||
        createOrderResp?.success === false ||
        createOrderResp?.status === 'false' ||
        createOrderResp?.success === 'false' ||
        truxPayload?.status === false ||
        truxPayload?.success === false ||
        truxPayload?.status === 'false' ||
        truxPayload?.success === 'false'
      if (truxRejected) {
        const rejectionMessage = String(
          createOrderResp?.message ||
            truxPayload?.message ||
            createOrderResp?.error ||
            truxPayload?.error ||
            'Truxcargo rejected the order creation request.',
        )
        const recovered = await recoverExistingTruxcargoOrder(rejectionMessage)
        if (recovered) {
          createOrderResp = recovered
        } else if (isTruxcargoDuplicateOrderError(rejectionMessage)) {
          const retryRemoteOrderId = buildTruxcargoRemoteOrderId(truxMerchantOrderNumber, true)
          console.warn('[Truxcargo] Duplicate rejection recovery failed; retrying with fresh remote order id', {
            order_number: truxMerchantOrderNumber,
            previous_remote_order_id: truxRemoteOrderId,
            retry_remote_order_id: retryRemoteOrderId,
          })
          createOrderResp = await truxcargo.createOrder(
            withTruxcargoRemoteIdentity(truxProviderPayload, retryRemoteOrderId),
          )
        } else {
          throw new HttpError(400, rejectionMessage)
        }
      }

      const recoveredPayload = createOrderResp?.data ?? createOrderResp
      if (
        createOrderResp?.status === false ||
        createOrderResp?.success === false ||
        createOrderResp?.status === 'false' ||
        createOrderResp?.success === 'false' ||
        recoveredPayload?.status === false ||
        recoveredPayload?.success === false ||
        recoveredPayload?.status === 'false' ||
        recoveredPayload?.success === 'false'
      ) {
        throw new HttpError(
          400,
          String(
            createOrderResp?.message ||
              recoveredPayload?.message ||
              createOrderResp?.error ||
              recoveredPayload?.error ||
              'Truxcargo rejected the order creation request.',
          ),
        )
      }
      const finalTruxPayload = resolveTruxcargoCreatedShipment(createOrderResp, [
        truxRemoteOrderId,
        truxMerchantOrderNumber,
      ])
      if (!finalTruxPayload) {
        throw new HttpError(
          502,
          'Truxcargo order creation did not return an AWB tied to this order. Refusing to store an unrelated waybill.',
        )
      }
      const truxWaybill =
        finalTruxPayload?.waybill ??
        finalTruxPayload?.awb_number ??
        finalTruxPayload?.awb ??
        finalTruxPayload?.tracking_id ??
        finalTruxPayload?.lr_number ??
        null

      if (!truxWaybill) {
        throw new HttpError(
          500,
          String(createOrderResp?.message || 'Truxcargo order creation did not return waybill/AWB'),
        )
      }

      const truxShipmentId =
        finalTruxPayload?.shipment_id ??
        finalTruxPayload?.order_id ??
        finalTruxPayload?.tracking_id ??
        finalTruxPayload?.reference_id ??
        truxWaybill

      shipmentData = createOrderResp
      shipmentSuccessPackage = finalTruxPayload
      providerCourierCost =
        Number(
          finalTruxPayload?.rate ??
            finalTruxPayload?.shipping_charges ??
            finalTruxPayload?.freight_charges ??
            params?.courier_cost ??
            0,
        ) || null
      providerSortCode = finalTruxPayload?.sort_code ?? finalTruxPayload?.destination_code ?? null

      shipmentMeta = {
        shipment_id: String(truxShipmentId || truxWaybill) || undefined,
        awb_number: String(truxWaybill),
        courier_name: finalTruxPayload?.courier_name ?? 'Truxcargo',
        courier_id: params.courier_id ? Number(params.courier_id) : null,
        label: finalTruxPayload?.label ?? undefined,
        manifest: finalTruxPayload?.manifest ?? undefined,
        courier_cost: providerCourierCost,
        sort_code: providerSortCode,
      }
      }
    } else if (integrationType === 'icarry') {
      if (isReverseShipment) {
        throw new HttpError(400, 'iCarry reverse shipments are not supported in this flow yet')
      }

      const pickupAddressIdRaw =
        (params as any)?.pickup_address_id ??
        (params as any)?.pickupAddressId ??
        (params as any)?.pickup_id ??
        (params as any)?.pickupId ??
        null
      const pickupAddressId = await resolveOrCreateIcarryPickupAddressId({
        explicitCandidate: pickupAddressIdRaw,
        pickupDetails: params.pickup as any,
        orderRef: params.order_number,
      })

      const requestedCourierId = String(params.courier_id ?? '').trim()
      if (!requestedCourierId) {
        throw new HttpError(
          400,
          'iCarry booking requires courier_id. Please pass courier_id from serviceability response.',
        )
      }

      const deferIcarryBookingUntilManifest = true
      if (deferIcarryBookingUntilManifest) {
        params.pickup = {
          ...(params.pickup || ({} as ShipmentParams['pickup'])),
          ...(pickupAddressId ? { icarry_pickup_address_id: pickupAddressId } : {}),
          icarry_requested_courier_id: requestedCourierId,
          icarry_manifest_endpoint: requestedCourierId === '9102' ? 'air' : 'surface',
        } as ShipmentParams['pickup'] & Record<string, unknown>

        providerCourierCost = Number(params?.courier_cost ?? 0) || null
        const deferredPayload = buildIcarryDeferredManifestPayload(params, providerCourierCost)
        shipmentData = deferredPayload.shipmentData
        shipmentSuccessPackage = shipmentData
        providerSortCode = null
        shipmentMeta = deferredPayload.shipmentMeta
      } else {
      const icarry = new IcarryService()
      if (!pickupAddressId) {
        throw new HttpError(400, 'iCarry pickup_address_id could not be resolved.')
      }
      const shipmentWeightKg = normalizeWeightToKg(params.package_weight ?? params.weight ?? 0)
      const firstItem = Array.isArray(params.order_items) && params.order_items.length > 0
        ? params.order_items[0]
        : null
      const itemDescription = String(firstItem?.name || 'Parcel').trim() || 'Parcel'
      const orderValue = Number(params.order_amount ?? 0) > 0 ? Number(params.order_amount) : 1
      const destinationCountryCode = normalizeCountryIso2(params.consignee?.country)
      const isDomesticIndiaShipment = destinationCountryCode === 'IN'
      const parcelType = params.payment_type === 'cod' ? 'COD' : 'Prepaid'
      const packageDimensions = {
        length: Number(params.package_length ?? params.length ?? 1) || 1,
        breadth: Number(params.package_breadth ?? params.breadth ?? 1) || 1,
        height: Number(params.package_height ?? params.height ?? 1) || 1,
        unit: 'cm' as const,
      }
      const packageWeight = {
        weight: Math.max(1, Math.round(shipmentWeightKg * 1000)),
        unit: 'gm' as const,
      }
      const consigneePhone = String(params.consignee?.phone || '').replace(/\D/g, '')
      const isInternalIcarryCourierSeed =
        requestedCourierId === '9101' || requestedCourierId === '9102'
      const domesticEndpoint = requestedCourierId === '9102' ? 'air' : 'surface'

      let createOrderResp: any
      if (isDomesticIndiaShipment) {
        createOrderResp = await icarry.bookDomesticShipment({
          endpoint: domesticEndpoint,
          pickup_address_id: pickupAddressId,
          courier_id: isInternalIcarryCourierSeed ? undefined : requestedCourierId,
          client_order_id: params.order_number,
          parcel: {
            type: parcelType,
            value: orderValue,
            contents: itemDescription,
            dimensions: packageDimensions,
            weight: packageWeight,
          },
          consignee: {
            name: params.consignee?.name || 'Customer',
            mobile: consigneePhone,
            address: params.consignee?.address || '',
            city: params.consignee?.city || '',
            pincode: params.consignee?.pincode || '',
            state: resolveIndianStateCode(params.consignee?.state),
            country: 'IN',
          },
        })
      } else {
        if (params.payment_type === 'cod') {
          throw new HttpError(400, 'iCarry international shipments support prepaid parcels only.')
        }
        createOrderResp = await icarry.bookInternationalShipment({
          pickup_address_id: pickupAddressId,
          courier_id: requestedCourierId,
          client_order_id: params.order_number,
          parcel: {
            type: 'Prepaid' as const,
            value: orderValue,
            currency: 'INR' as const,
            contents: itemDescription,
            dimensions: packageDimensions,
            weight: packageWeight,
          },
          consignee: {
            name: params.consignee?.name || 'Customer',
            mobile: consigneePhone,
            address: params.consignee?.address || '',
            city: params.consignee?.city || '',
            pincode: params.consignee?.pincode || '',
            state: params.consignee?.state || '',
            country_code: destinationCountryCode,
          },
        } as any)
      }
      const icarryPayload =
        createOrderResp?.data ??
        createOrderResp?.shipment ??
        createOrderResp?.result ??
        createOrderResp

      const extractFirstNumeric = (...values: Array<any>): string | null => {
        for (const value of values) {
          if (value === undefined || value === null) continue
          const normalized = String(value).trim()
          if (normalized && /^\d+$/.test(normalized)) return normalized
        }
        return null
      }

      const icarryShipmentId =
        extractFirstNumeric(
          icarryPayload?.shipment_id,
          icarryPayload?.shipmentId,
          icarryPayload?.id,
          createOrderResp?.shipment_id,
          createOrderResp?.shipmentId,
          createOrderResp?.id,
        ) || null

      if (!icarryShipmentId) {
        throw new HttpError(
          500,
          String(
            createOrderResp?.message ||
              createOrderResp?.error ||
              'iCarry booking did not return shipment_id',
          ),
        )
      }

      let labelUrl: string | undefined
      try {
        const labelResp: any = await icarry.printShipmentLabel({
          shipment_id: Number(icarryShipmentId),
        })
        const rawLabel =
          labelResp?.data?.label ??
          labelResp?.label ??
          labelResp?.data?.label_url ??
          labelResp?.label_url ??
          labelResp?.data?.barcode_img ??
          labelResp?.barcode_img ??
          null
        if (typeof rawLabel === 'string' && rawLabel.trim()) labelUrl = rawLabel.trim()
      } catch (labelErr: any) {
        console.warn(
          `⚠️ [iCarry] Label generation failed for order ${params.order_number}:`,
          labelErr?.message || labelErr,
        )
      }

      shipmentData = createOrderResp
      shipmentSuccessPackage = icarryPayload
      providerCourierCost =
        Number(
          icarryPayload?.rate ??
            icarryPayload?.courier_charges ??
            icarryPayload?.shipping_charges ??
            icarryPayload?.cost_estimate ??
            params?.courier_cost ??
            0,
        ) || null
      providerSortCode = icarryPayload?.sort_code ?? icarryPayload?.destination_code ?? null

      shipmentMeta = {
        shipment_id: icarryShipmentId,
        awb_number:
          String(
            icarryPayload?.awb_number ??
              icarryPayload?.awb ??
              icarryPayload?.tracking_id ??
              icarryPayload?.awb_code ??
              icarryShipmentId,
          ) || undefined,
        courier_name: icarryPayload?.courier_name ?? 'iCarry',
        courier_id: params.courier_id ? Number(params.courier_id) : null,
        label: undefined,
        manifest: undefined,
        courier_cost: providerCourierCost,
        sort_code: providerSortCode,
      }
      }
    } else if (integrationType === 'quickpost') {
      if (isReverseShipment) throw new HttpError(400, 'Reverse shipments are unavailable for this courier')
      const [selected] = await db.select({ id: couriers.id, name: couriers.name })
        .from(couriers).where(and(
          eq(couriers.id, Number(params.courier_id)),
          eq(couriers.serviceProvider, 'quickpost'),
          eq(couriers.isEnabled, true),
        )).limit(1)
      if (!selected) throw new HttpError(400, 'Selected courier service is unavailable')

      const onlyPhone = (value: unknown) => String(value || '').replace(/\D/g, '').slice(-10)
      const pickup = params.pickup || ({} as ShipmentParams['pickup'])
      const consignee = params.consignee || ({} as ShipmentParams['consignee'])
      const pickupAddress = {
        contactName: String(pickup.name || pickup.warehouse_name || 'Seller').trim(),
        email: String((pickup as any).email || '').trim() || undefined,
        phoneNumber: onlyPhone(pickup.phone),
        address: String(pickup.address || '').trim(),
        pinCode: String(pickup.pincode || params.pickup_pincode || '').trim(),
        city: String(pickup.city || '').trim(), state: String(pickup.state || '').trim(),
      }
      const receiverAddress = {
        contactName: String(consignee.name || '').trim(),
        email: String(consignee.email || '').trim() || undefined,
        phoneNumber: onlyPhone(consignee.phone),
        address: String(consignee.address || '').trim(),
        pinCode: String(consignee.pincode || '').trim(),
        city: String(consignee.city || '').trim(), state: String(consignee.state || '').trim(),
      }
      for (const address of [pickupAddress, receiverAddress]) {
        if (!address.contactName || !/^\d{10}$/.test(address.phoneNumber) || !address.address ||
            !/^\d{6}$/.test(address.pinCode) || !address.city || !address.state) {
          throw new HttpError(400, 'Complete pickup and delivery contact details are required')
        }
      }

      const products = (Array.isArray(params.order_items) ? params.order_items : []).map((item: any, index) => ({
        id: index + 1,
        name: String(item?.name || item?.productName || item?.description || 'Product').trim(),
        sku: String(item?.sku || '').trim() || undefined,
        quantity: Number(item?.qty ?? item?.quantity ?? 1),
        unitPrice: Number(item?.price ?? item?.selling_price ?? 0),
      }))
      if (!products.length || products.some((item) => !item.name || item.quantity <= 0 || item.unitPrice < 0)) {
        throw new HttpError(400, 'Valid order items are required for courier booking')
      }
      const orderAmount = Number(params.order_amount)
      if (!Number.isFinite(orderAmount) || orderAmount <= 0) throw new HttpError(400, 'Order value is required')
      const productTotal = products.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0)
      const deadWeight = normalizeWeightToKg(params.package_weight ?? params.weight)
      const length = Number(params.package_length ?? params.length) || 1
      const width = Number(params.package_breadth ?? params.breadth) || 1
      const height = Number(params.package_height ?? params.height) || 1
      if (deadWeight <= 0) throw new HttpError(400, 'Package weight is required')
      const quickpost = new QuickpostService()
      const shipmentId = `S1${createHash('sha256').update(`${userId}|${params.order_number}`).digest('hex').slice(0, 30)}`
      const createResponse = await quickpost.createOrder({
        shipmentId, pickupAddress, receiverAddress, productDetails: products,
        packageDetails: { deadWeight, applicableWeight: Math.max(deadWeight, length * width * height / 5000),
          volumetricWeight: { length, width, height, calculatedWeight: length * width * height / 5000 } },
        paymentDetails: { method: params.payment_type === 'cod' ? 'COD' : 'Prepaid',
          amount: orderAmount, totalDiscount: Math.max(0, productTotal - orderAmount),
          otherCharges: Math.max(0, orderAmount - productTotal) },
      })
      const remoteOrderId = createResponse?.data?.orderId
      if (!remoteOrderId) throw new HttpError(502, 'Courier did not return an order ID')
      const availableRates = await quickpost.orderRates(remoteOrderId)
      const selectedRate = availableRates.find((rate) => rate.serviceable !== false &&
        quickpostLocalCourierId(String(rate.courierId || ''), String(rate.courierServiceName || '')) === selected.id &&
        rate.courierServiceName?.trim() === selected.name)
      if (!selectedRate) throw new HttpError(400, 'Selected courier is unavailable for this order')
      const bookResponse = await quickpost.book(remoteOrderId,
        String(selectedRate.courierId), selectedRate.courierServiceName)
      const awb = String(bookResponse?.data?.awb_number || '').trim()
      if (!awb) throw new HttpError(502, 'Courier booking did not return an AWB')
      providerCourierCost = Number(selectedRate.forward?.finalCharges || 0)
      shipmentData = { provider: selected.name,
        deferred_manifest: true, booking_state: 'pending_manifest' }
      shipmentSuccessPackage = bookResponse?.data
      shipmentMeta = { order_id: String(remoteOrderId), shipment_id: String(remoteOrderId),
        awb_number: awb, courier_name: selected.name, courier_id: selected.id,
        courier_cost: providerCourierCost, label: undefined, manifest: undefined }
    } else if (integrationType === 'shiprocket') {
      if (isReverseShipment) {
        throw new HttpError(400, 'Shiprocket reverse shipments are not supported in this flow yet')
      }

      const shiprocket = new ShiprocketCourierService()
      let pickupLocation =
        String(
          params.pickup_location_alias ||
            params.pickup?.warehouse_name ||
            params.pickup?.name ||
            params.pickup_location_id ||
            shiprocket.getDefaultPickupLocation() ||
            '',
        ).trim() || null

      if (!pickupLocation) {
        throw new HttpError(
          400,
          'Shiprocket pickup location is missing. Select or create a pickup address before booking.',
        )
      }

      const buildShiprocketPickupPayload = () => {
        const pickupDetails = params.pickup
        const pickupName =
          String(
            pickupLocation ||
              pickupDetails.warehouse_name ||
              pickupDetails.name ||
              pickupDetails.addressNickname ||
              'Default Pickup',
          ).trim() || `Pickup-${Date.now()}`
        const contactName = String(pickupDetails.name || pickupName).trim() || pickupName
        const phone = String(pickupDetails.phone || '').replace(/\D/g, '')
        const pinCode = String(pickupDetails.pincode || params.pickup_pincode || params.source_pincode || '').trim()
        const address = String(pickupDetails.address || '').trim()
        const email = 'no-reply@dolphin.com'

        if (!phone || !pinCode || !address || !pickupDetails.city || !pickupDetails.state) {
          return null
        }

        return {
          pickup_location: pickupName,
          name: contactName,
          email,
          phone,
          address,
          address_2: String(pickupDetails.address_2 || '').trim(),
          city: String(pickupDetails.city || '').trim(),
          state: String(pickupDetails.state || '').trim(),
          country: 'India',
          pin_code: Number(pinCode),
        }
      }

      const extractPickupLocationNames = (input: any): string[] => {
        const queue: any[] = [input]
        const discovered = new Set<string>()
        const pickupKeys = [
          'pickup_location',
          'pickup_location_name',
          'warehouse_name',
          'address_title',
          'location_name',
          'name',
        ]
        const collectionKeys = [
          'data',
          'pickup_address',
          'pickup_locations',
          'shipping_address',
          'addresses',
          'locations',
        ]

        while (queue.length) {
          const current = queue.shift()
          if (current == null) continue

          if (typeof current === 'string') {
            const value = current.trim()
            if (value) discovered.add(value)
            continue
          }

          if (Array.isArray(current)) {
            for (const item of current) queue.push(item)
            continue
          }

          if (typeof current === 'object') {
            const obj = current as Record<string, any>
            for (const key of pickupKeys) {
              const value = obj[key]
              if (typeof value === 'string' && value.trim()) discovered.add(value.trim())
            }
            for (const [key, value] of Object.entries(obj)) {
              if (value == null) continue
              if (collectionKeys.includes(String(key).toLowerCase()) || typeof value === 'object') {
                queue.push(value)
              }
            }
          }
        }

        return Array.from(discovered)
      }

      const loadAvailablePickupNames = async (): Promise<string[]> => {
        try {
          const pickupLocationsResp: any = await shiprocket.getPickupLocations()
          return extractPickupLocationNames(pickupLocationsResp)
        } catch (pickupListErr: any) {
          console.warn(
            'Unable to fetch Shiprocket pickup locations before booking:',
            pickupListErr?.message || pickupListErr,
          )
          return []
        }
      }

      // Validate pickup location against Shiprocket saved pickup addresses to avoid
      // generic downstream failures like missing order_id/shipment_id.
      let availablePickupNames: string[] = await loadAvailablePickupNames()

      const ensureShiprocketPickupLocation = async () => {
        const matchedPickup = availablePickupNames.find(
          (name) => name.toLowerCase() === String(pickupLocation).toLowerCase(),
        )
        if (matchedPickup) {
          pickupLocation = matchedPickup
          return
        }

        const pickupPayload = buildShiprocketPickupPayload()
        if (!pickupPayload) {
          if (availablePickupNames.length) {
            const fallbackDefault = String(shiprocket.getDefaultPickupLocation() || '').trim()
            const matchedDefault = availablePickupNames.find(
              (name) => name.toLowerCase() === fallbackDefault.toLowerCase(),
            )
            pickupLocation = matchedDefault || availablePickupNames[0]
            console.warn(
              `Requested Shiprocket pickup not found and local pickup details are incomplete. Falling back to "${pickupLocation}".`,
            )
            return
          }
          throw new HttpError(
            400,
            'Shiprocket pickup location does not exist and local pickup details are incomplete. Add phone, pincode, city, state and address to the pickup address.',
          )
        }

        console.warn(`Shiprocket pickup "${pickupLocation}" not found. Creating it from local pickup address.`)
        await shiprocket.addPickupLocation(pickupPayload)
        pickupLocation = pickupPayload.pickup_location
        availablePickupNames = await loadAvailablePickupNames()
      }

      await ensureShiprocketPickupLocation()

      const defaultChannelId = shiprocket.getDefaultChannelId()
      const shipmentWeightKg = normalizeWeightToKg(params.package_weight ?? params.weight ?? 0)
      const orderItems = (params.order_items || []).map((item) => ({
        name: item.name,
        sku: item.sku || item.name || 'SKU',
        units: Number(item.qty || item.quantity || 1),
        selling_price: Number(item.price || 0),
        discount: Number(item.discount || 0),
        tax: Number(item.tax_rate || 0),
        hsn: item.hsn || item.hsnCode || '',
      }))
      const subTotal = orderItems.reduce(
        (sum, item) => sum + Number(item.selling_price || 0) * Number(item.units || 0),
        0,
      )

      const createOrderPayload = {
        order_id: params.order_number,
        order_date:
          params.invoice_date ||
          new Date(params.order_date || new Date()).toISOString().slice(0, 16).replace('T', ' '),
        pickup_location: pickupLocation,
        channel_id: defaultChannelId ? Number(defaultChannelId) : undefined,
        comment: '',
        billing_customer_name: params.consignee?.name || 'Customer',
        billing_last_name: '',
        billing_address: params.consignee?.address || '',
        billing_address_2: params.consignee?.address_2 || '',
        billing_city: params.consignee?.city || '',
        billing_pincode: Number(params.consignee?.pincode || 0),
        billing_state: params.consignee?.state || '',
        billing_country: 'India',
        billing_email: params.consignee?.email || 'no-reply@example.com',
        billing_phone: Number(params.consignee?.phone || 0),
        shipping_is_billing: true,
        order_items: orderItems,
        payment_method: params.payment_type === 'cod' ? 'COD' : 'Prepaid',
        shipping_charges: 0,
        giftwrap_charges: 0,
        transaction_charges: 0,
        total_discount: 0,
        sub_total: Number(params.order_amount ?? subTotal ?? 0),
        length: Number(params.package_length ?? params.length ?? 1),
        breadth: Number(params.package_breadth ?? params.breadth ?? 1),
        height: Number(params.package_height ?? params.height ?? 1),
        weight: shipmentWeightKg > 0 ? shipmentWeightKg : 0.5,
      }

      const extractShiprocketSuggestedPickupNames = (providerResponse: any): string[] =>
        extractPickupLocationNames(providerResponse)

      let createOrderResp: any
      try {
        createOrderResp = defaultChannelId
          ? await shiprocket.createChannelSpecificOrder(createOrderPayload)
          : await shiprocket.createCustomOrder(createOrderPayload)
      } catch (shiprocketCreateErr: any) {
        const providerMessage = String(shiprocketCreateErr?.message || '').toLowerCase()
        const providerResponse = shiprocketCreateErr?.response ?? null
        const looksLikeDuplicateOrder =
          providerMessage.includes('already exists') ||
          providerMessage.includes('duplicate') ||
          providerMessage.includes('order id')
        const looksLikeWrongPickup = providerMessage.includes('wrong pickup location')
        const suggestedPickupNames = extractShiprocketSuggestedPickupNames(providerResponse)
        if (!availablePickupNames.length) {
          availablePickupNames = await loadAvailablePickupNames()
        }

        const retryPickupName =
          suggestedPickupNames.find((name) =>
            availablePickupNames.some((available) => available.toLowerCase() === name.toLowerCase()),
          ) ||
          availablePickupNames.find((name) =>
            suggestedPickupNames.some((suggested) => suggested.toLowerCase() === name.toLowerCase()),
          ) ||
          availablePickupNames[0] ||
          null

        if (looksLikeWrongPickup && retryPickupName) {
          console.warn(
            `âš ï¸ Shiprocket rejected pickup "${pickupLocation}". Retrying once with suggested pickup "${retryPickupName}".`,
          )
          createOrderPayload.pickup_location = retryPickupName
          pickupLocation = retryPickupName
          createOrderResp = defaultChannelId
            ? await shiprocket.createChannelSpecificOrder(createOrderPayload)
            : await shiprocket.createCustomOrder(createOrderPayload)
        } else if (looksLikeDuplicateOrder) {
          console.warn('⚠️ Shiprocket order already exists remotely; attempting recovery', {
            order_number: params.order_number,
            channel_id: defaultChannelId || null,
          })
          const recoveredOrder = await shiprocket.trackByOrderId({
            order_id: String(params.order_number || '').trim(),
            channel_id: defaultChannelId ? Number(defaultChannelId) : undefined,
          })
          const recovered = extractShiprocketOrderIdentifiers(recoveredOrder)
          if (!recovered.orderId && !recovered.shipmentId) {
            throw shiprocketCreateErr
          }
          createOrderResp = {
            recovered_duplicate: true,
            order_id: recovered.orderId,
            shipment_id: recovered.shipmentId,
            courier_name: recovered.courierName,
            awb_code: recovered.awb,
            raw: recoveredOrder,
          }
        } else {
          throw shiprocketCreateErr
        }
      }

      const createIdentifiers = extractShiprocketOrderIdentifiers(createOrderResp)
      const shiprocketOrderId =
        createOrderResp?.order_id ??
        createOrderResp?.data?.order_id ??
        createOrderResp?.id ??
        createIdentifiers.orderId
      const shiprocketShipmentId =
        createOrderResp?.shipment_id ??
        createOrderResp?.data?.shipment_id ??
        createIdentifiers.shipmentId ??
        null

      if (!shiprocketOrderId || !shiprocketShipmentId) {
        const providerMessage = String(
          createOrderResp?.message ||
            createOrderResp?.error ||
            createOrderResp?.data?.message ||
            '',
        )
        if (providerMessage.toLowerCase().includes('wrong pickup location')) {
          throw new HttpError(
            400,
            availablePickupNames.length
              ? `Shiprocket rejected pickup location "${pickupLocation}". Available locations: ${availablePickupNames
                  .slice(0, 8)
                  .join(', ')}${availablePickupNames.length > 8 ? ' ...' : ''}`
              : `Shiprocket rejected pickup location "${pickupLocation}". Please choose a valid Shiprocket pickup location from your account settings.`,
          )
        }
        throw new HttpError(
          500,
          providerMessage || 'Shiprocket order creation did not return order_id/shipment_id',
        )
      }

      let assignResp: any
      try {
        assignResp = await shiprocket.assignAwb({
          shipment_id: Number(shiprocketShipmentId),
          courier_id: params.courier_id ? Number(params.courier_id) : undefined,
        })
      } catch (assignErr: any) {
        const assignMessage = String(assignErr?.message || '').toLowerCase()
        if (
          !assignMessage.includes('already') &&
          !assignMessage.includes('assigned') &&
          !assignMessage.includes('awb')
        ) {
          throw assignErr
        }
        console.warn('⚠️ Shiprocket AWB assignment appears already completed; recovering via tracking', {
          order_number: params.order_number,
          shipment_id: shiprocketShipmentId,
        })
        assignResp = await shiprocket.trackByShipmentId(shiprocketShipmentId)
      }
      const assignIdentifiers = extractShiprocketOrderIdentifiers(assignResp)

      const awbNumber =
        assignResp?.response?.data?.awb_code ??
        assignResp?.awb_code ??
        assignResp?.data?.awb_code ??
        assignIdentifiers.awb ??
        createIdentifiers.awb ??
        undefined

      const courierName =
        assignResp?.response?.data?.courier_name ??
        assignResp?.courier_name ??
        assignResp?.data?.courier_name ??
        assignIdentifiers.courierName ??
        'Shiprocket'

      if (!String(awbNumber || '').trim()) {
        throw new HttpError(
          502,
          'Shiprocket AWB assignment did not return a trackable AWB number. Please retry after confirming courier serviceability.',
        )
      }

      // Manifest-first flow for Shiprocket:
      // create + assign AWB on booking, then pickup/manifest/docs only via manifest action.
      shipmentData = {
        create: createOrderResp,
        assign: assignResp,
        provider: 'shiprocket',
        deferred_manifest: true,
        booking_state: 'pending_manifest',
        data: {
          order_id: String(shiprocketOrderId),
          shipment_id: String(shiprocketShipmentId),
        },
      }
      shipmentSuccessPackage = assignResp?.response?.data || assignResp?.data || assignResp || {}
      providerCourierCost = Number(params?.courier_cost ?? 0) || null
      providerSortCode =
        assignResp?.response?.data?.routing_code ??
        assignResp?.routing_code ??
        assignResp?.data?.routing_code ??
        assignIdentifiers.routingCode ??
        null

      shipmentMeta = {
        order_id: String(shiprocketOrderId),
        shipment_id: String(shiprocketShipmentId),
        awb_number: awbNumber,
        courier_name: courierName,
        courier_id: params.courier_id ? Number(params.courier_id) : null,
        label: undefined,
        manifest: undefined,
        courier_cost: providerCourierCost,
        sort_code: providerSortCode,
      }
    } else {
      throw new Error(`Unsupported integration_type: ${integrationType}`)
    }

    console.log(`ðŸ“¦ ${providerName} shipment response:`, shipmentData)

    if (integrationType === 'delhivery' && shipmentSuccessPackage) {
      const responseShippingMode =
        shipmentData?.shipping_mode ??
        shipmentSuccessPackage?.shipping_mode ??
        shipmentSuccessPackage?.service_mode ??
        shipmentSuccessPackage?.service_type ??
        shipmentSuccessPackage?.mode ??
        null

      console.log('ðŸ“¤ Delhivery API response service', {
        order: params.order_number,
        requested_shipping_mode: selectedDelhiveryShippingMode,
        response_shipping_mode: responseShippingMode,
        response_package_keys: Object.keys(shipmentSuccessPackage || {}),
      })

      console.log(`âœ… Delhivery shipment created with AWB: ${shipmentSuccessPackage?.waybill}`)
      console.log(`ðŸ’° Delhivery courier cost captured:`, {
        awb: shipmentSuccessPackage?.waybill,
        cost: providerCourierCost,
        source: providerCourierCost
          ? shipmentSuccessPackage?.charge
            ? 'pkg.charge'
            : shipmentSuccessPackage?.amount
              ? 'pkg.amount'
              : shipmentData?.charge
                ? 'shipmentData.charge'
                : shipmentData?.amount
                  ? 'shipmentData.amount'
                  : 'params.courier_cost'
          : 'none',
        pkg_fields: Object.keys(shipmentSuccessPackage || {}),
        shipment_fields: Object.keys(shipmentData || {}),
      })
    }


    // ðŸ”¹ Recalculate freight using slab pricing (ignore incoming freight_charges)
    const pickupPincode =
      (params.pickup as any)?.pincode ||
      (params.pickup_details as any)?.pincode ||
      params.pickup_location_id ||
      params.origin ||
      params.pickup_pincode ||
      params.source_pincode

    const destinationPincode = params?.consignee?.pincode

    if (!pickupPincode || !destinationPincode) {
      throw new HttpError(400, 'Pickup and destination pincodes are required to compute freight')
    }

    const courierIdForRate = params.courier_id ?? shipmentMeta?.courier_id
    if (courierIdForRate === undefined || courierIdForRate === null) {
      throw new HttpError(400, 'Courier ID is required to compute freight')
    }

    let slabbedFreight: {
      freight: number
      volumetric_weight: number | null
      chargeable_weight: number | null
      slabs: number | null
      other_charges?: number
      cod_charges?: number
      cod_percent?: number
      rate_card_id?: string
    } = {
      freight: Number(params?.freight_charges ?? params?.shipping_charges ?? 0),
      volumetric_weight: null,
      chargeable_weight: null,
      slabs: null,
    }

    try {
      slabbedFreight = await computeB2CFreightForOrder({
        userId,
        courierId: courierIdForRate,
        serviceProvider: params.integration_type ?? null,
        mode: selectedDelhiveryShippingMode ?? null,
        selectedMaxSlabWeight,
        zoneIdOverride: params.zone_id ?? null,
        originPincode: String(pickupPincode),
        destinationPincode: String(destinationPincode),
        weightG: normalizeServiceabilityWeightToGrams(params.package_weight ?? params.weight ?? 0),
        lengthCm: Number(params.package_length ?? params.length ?? 0),
        breadthCm: Number(params.package_breadth ?? params.breadth ?? 0),
        heightCm: Number(params.package_height ?? params.height ?? 0),
        isReverse: params.isReverse === true || params.payment_type === 'reverse',
      })
      params.freight_charges = Number(slabbedFreight.freight)
      params.other_charges = Number(slabbedFreight.other_charges ?? 0)
      params.cod_charges =
        params.payment_type === 'cod' ? Number(slabbedFreight.cod_charges ?? 0) : 0
      codCharges = Number(params.cod_charges ?? 0)
    } catch (freightErr: any) {
      console.error('Dolphin rate-card freight recompute failed after provider booking', {
        order_number: params.order_number,
        error: freightErr?.message || freightErr,
        courier_id: courierIdForRate,
      })
      throw freightErr
    }

    // 2ï¸âƒ£ INSERT LOCAL ORDER + WALLET TRANSACTION
    const result = await db.transaction(async (tx) => {
      const userWallet = await walletOfUser(userId, tx)
      const walletBalance = Number(userWallet?.balance ?? 0)

      const orderAmount = Number(params?.order_amount ?? 0)
      const otherCharges = Number(params?.other_charges ?? 0) // Other charges from courier serviceability API
      const shippingCharges = Number(params?.shipping_charges ?? 0) // What seller charges customer (base shipping)
      // Total shipping charges = base shipping + other charges (from serviceability API)
      const totalShippingCharges = shippingCharges + otherCharges
      const freightCharges = Number(
        slabbedFreight?.freight ?? params?.freight_charges ?? totalShippingCharges,
      ) // What platform charges seller (based on rate card)
      // Extract courier_cost from shipment response or use estimated from params
      const courierCost =
        shipmentMeta?.courier_cost !== undefined && shipmentMeta?.courier_cost !== null
          ? Number(shipmentMeta.courier_cost)
          : params?.courier_cost
            ? Number(params.courier_cost)
            : null // Use estimated cost from serviceability if available

      console.log('ðŸ’° Courier Cost Summary:', {
        order_number: params.order_number,
        integration_type: params.integration_type,
        from_shipment_response: shipmentMeta?.courier_cost,
        from_params: params?.courier_cost,
        final_courier_cost: courierCost,
        freight_charges: freightCharges, // What platform charges seller
        shipping_charges: shippingCharges, // Base shipping (what seller charges customer)
        other_charges: otherCharges, // Other charges from serviceability API
        total_shipping_charges: totalShippingCharges, // Total shipping (base + other)
      })
      const discount = Number(params?.discount ?? 0)
      const giftWrap = Number(params?.gift_wrap ?? 0)
      const transactionFee = Number(params?.transaction_fee ?? 0)
      const prepaidAmt = Number(params?.prepaid_amount ?? 0)

      // Calculate total amount (customer-facing) - includes other_charges in shipping
      const totalAmount =
        orderAmount +
        totalShippingCharges + // Includes other_charges
        transactionFee +
        giftWrap +
        (isCodOrder ? codCharges : 0) -
        discount -
        prepaidAmt

      console.log('ðŸ’° Order Charges Summary:', {
        order_number: params.order_number,
        payment_type: params.payment_type,
        order_amount: orderAmount,
        shipping_charges: shippingCharges, // Base shipping
        other_charges: otherCharges, // Other charges from serviceability API
        total_shipping_charges: totalShippingCharges, // Base + other
        transaction_fee: transactionFee,
        gift_wrap: giftWrap,
        cod_charges: isCodOrder ? codCharges : 0,
        discount: discount,
        prepaid_amount: prepaidAmt,
        total_amount: totalAmount,
        freight_charges: freightCharges, // What platform charges seller
        courier_cost: courierCost, // What platform pays courier
      })

      let walletDebit = 0
      if (params.payment_type === 'prepaid') {
        // Prepaid: Seller wallet debited for freight charges + other charges (all courier costs)
        // Customer pays: order_amount + shipping + transaction_fee + gift_wrap - discount - prepaid
        // Seller wallet debited: freight_charges (courier shipping cost) + other_charges (fuel surcharge, handling, etc.)
        walletDebit = freightCharges + otherCharges

        // Validate that otherCharges are included
        if (otherCharges > 0) {
          console.log('âœ… Other charges included in wallet debit:', otherCharges)
        } else if (otherCharges === 0 && params?.other_charges === undefined) {
          console.warn(
            'âš ï¸ other_charges not provided in params - defaulting to 0. Ensure other charges are included if applicable.',
          )
        }

        console.log('ðŸ’³ Prepaid Wallet Deduction:', {
          order_number: params.order_number,
          wallet_balance: walletBalance,
          freight_charges: freightCharges,
          other_charges: otherCharges,
          wallet_debit: walletDebit,
          breakdown: `freight (${freightCharges}) + other (${otherCharges}) = ${walletDebit}`,
          reason: 'B2C Prepaid Order Payment',
        })

        if (walletBalance < walletDebit) {
          throw new Error('Insufficient wallet balance for prepaid order')
        }
      } else {
        // COD: Seller wallet debited for freight charges + other charges + COD charges
        // Customer pays: order_amount + shipping + COD + transaction_fee + gift_wrap - discount
        // Seller wallet debited: freight_charges (courier shipping) + other_charges (fuel surcharge, handling, etc.) + cod_charges (courier COD fee)
        walletDebit = freightCharges + otherCharges + codCharges

        // Validate that otherCharges are included
        if (otherCharges > 0) {
          console.log('âœ… Other charges included in wallet debit:', otherCharges)
        } else if (otherCharges === 0 && params?.other_charges === undefined) {
          console.warn(
            'âš ï¸ other_charges not provided in params - defaulting to 0. Ensure other charges are included if applicable.',
          )
        }

        console.log('ðŸ’³ COD Wallet Deduction:', {
          order_number: params.order_number,
          wallet_balance: walletBalance,
          freight_charges: freightCharges,
          other_charges: otherCharges,
          cod_charges: codCharges,
          wallet_debit: walletDebit,
          breakdown: `freight (${freightCharges}) + other (${otherCharges}) + cod (${codCharges}) = ${walletDebit}`,
          reason: 'B2C COD Service Charges',
        })

        if (walletBalance < walletDebit) {
          throw new Error('Insufficient wallet balance for COD service charges')
        }
      }

      // 3ï¸âƒ£ CREATE LOCAL ORDER ENTRY (no seller insurance for B2C â€“ platform liability only)
      const orderStatus = 'booked'
      const manifestErrorMessage = null

      const newOrder = await createB2COrder({
        tx,
        params,
        shipmentData: shipmentMeta,
        userId,
        shippingCharges: totalShippingCharges, // Total shipping (base + other charges)
        otherCharges, // Store other_charges separately
        freightCharges,
        courierCost: courierCost ?? undefined, // Save courier cost (actual from API or estimated from serviceability)
        transactionFee,
        giftWrap,
        discount,
        status: orderStatus,
        manifestError: manifestErrorMessage,
        integration_type: params?.integration_type!,
        is_external_api,
        volumetricWeight: slabbedFreight.volumetric_weight ?? undefined,
        chargedWeight: slabbedFreight.chargeable_weight ?? undefined,
        chargedSlabs: slabbedFreight.slabs ?? undefined,
        shippingMode: selectedDelhiveryShippingMode ?? null,
        selectedMaxSlabWeight,
      })

      if (selectedDelhiveryShippingMode && selectedDelhiveryCourierId !== null) {
        console.log('ðŸ’¾ Delhivery service persisted with order record', {
          order_number: params.order_number,
          order_id: newOrder.id,
          courier_id: selectedDelhiveryCourierId,
          shipping_mode: selectedDelhiveryShippingMode,
        })
      }

      // 4ï¸âƒ£ WALLET TRANSACTION
      // Delhivery forward orders use deferred manifest generation, so charge only after manifest succeeds.
      const shouldDeferWalletDebit =
        (integrationType === 'delhivery' ||
          integrationType === 'shipmozo' ||
          integrationType === 'shiprocket' ||
          integrationType === 'truxcargo' ||
          integrationType === 'icarry') &&
        !isReverseShipment &&
        shipmentData?.deferred_manifest === true
      const finalWalletDebit = walletDebit ?? 0
      if (shouldDeferWalletDebit) {
        console.log(`â„¹ï¸ Deferring wallet debit until manifest success for ${providerName} order`, {
          order_number: params.order_number,
          deferred_wallet_debit: finalWalletDebit,
        })
      } else if (finalWalletDebit <= 0) {
        console.warn('âš ï¸ Wallet debit is 0 or negative, skipping wallet transaction')
      } else if (shouldSkipWalletDebitForTestRun()) {
        console.log('ℹ️ Skipping wallet debit for test run', {
          order_number: params.order_number,
          integration_type: params.integration_type,
          skipped_wallet_debit: finalWalletDebit,
        })
      } else {
        await createWalletTransaction({
          walletId: userWallet?.id,
          amount: finalWalletDebit,
          currency: 'INR',
          type: 'debit',
          reason:
            params.payment_type === 'prepaid'
              ? 'B2C Prepaid Order Payment'
              : 'B2C COD Service Charges',
          ref: newOrder?.id?.toString(),
          meta: {
            order_number: params.order_number,
            shipment_id: shipmentMeta.shipment_id,
            awb_number: shipmentMeta.awb_number,
            courier_name: shipmentMeta.courier_name,
            integration_type: params.integration_type,
            boxes: params.order_items,
            payment_type: params.payment_type,
            freight_charges: freightCharges,
            other_charges: otherCharges,
            cod_charges: isCodOrder ? codCharges : 0,
            charged_weight: slabbedFreight.chargeable_weight,
            volumetric_weight: slabbedFreight.volumetric_weight,
            charged_slabs: slabbedFreight.slabs,
            total_wallet_debit: finalWalletDebit,
          },
          tx: tx as any,
        })
        console.log('âœ… Wallet transaction created:', {
          order_number: params.order_number,
          wallet_debit: finalWalletDebit,
          breakdown: {
            freight_charges: freightCharges,
            other_charges: otherCharges,
            cod_charges: isCodOrder ? codCharges : 0,
          },
          charged_weight: slabbedFreight.chargeable_weight,
          volumetric_weight: slabbedFreight.volumetric_weight,
          charged_slabs: slabbedFreight.slabs,
        })
      }

      // ðŸ§¾ Download CourierCart label URL and save to R2, or generate platform label
      if (params.integration_type === 'couriercart' || !params.integration_type) {
        try {
          const [freshOrder] = await tx
            .select()
            .from(b2c_orders)
            .where(eq(b2c_orders.id, newOrder.id))

          if (freshOrder) {
            // Try to download CourierCart label URL first if available
            const courierCartLabelUrl = shipmentMeta?.label

            if (
              courierCartLabelUrl &&
              typeof courierCartLabelUrl === 'string' &&
              courierCartLabelUrl.startsWith('http')
            ) {
              try {
                console.log(`ðŸ“¥ Downloading CourierCart label from URL: ${courierCartLabelUrl}`)

                // Download label PDF from CourierCart URL
                const labelResponse = await axios.get(courierCartLabelUrl, {
                  responseType: 'arraybuffer',
                  timeout: 30000,
                })

                const labelBuffer = Buffer.from(labelResponse.data)

                // Upload to R2
                const { uploadUrl, key } = await presignUpload({
                  filename: `label-${params.order_number}.pdf`,
                  contentType: 'application/pdf',
                  userId,
                  folderKey: 'labels',
                })

                const putUrl = Array.isArray(uploadUrl) ? uploadUrl[0] : uploadUrl
                await axios.put(putUrl, labelBuffer, {
                  headers: { 'Content-Type': 'application/pdf' },
                })

                const labelKey = Array.isArray(key) ? key[0] : key

                // Update order with R2 key
                await tx
                  .update(b2c_orders)
                  .set({
                    label: labelKey,
                    updated_at: new Date(),
                  })
                  .where(eq(b2c_orders.id, newOrder.id))

                console.log(`âœ… CourierCart label downloaded and saved to R2: ${labelKey}`)
              } catch (downloadErr: any) {
                console.error(
                  `âŒ Failed to download CourierCart label from URL: ${courierCartLabelUrl}`,
                  downloadErr?.message || downloadErr,
                )
                console.log(`ðŸ”„ Falling back to generating custom label for ${params.order_number}`)

                // Fallback to generating custom label
                const labelKey = await generateLabelForOrder(freshOrder, userId, tx)
                if (labelKey) {
                  await tx
                    .update(b2c_orders)
                    .set({
                      label: labelKey,
                      updated_at: new Date(),
                    })
                    .where(eq(b2c_orders.id, newOrder.id))
                  console.log(`âœ… CourierCart custom label generated and saved: ${labelKey}`)
                }
              }
            } else {
              // No CourierCart label URL - generate custom label
              console.log(
                `ðŸ”„ No CourierCart label URL, generating custom label for ${params.order_number}`,
              )
              const labelKey = await generateLabelForOrder(freshOrder, userId, tx)
              if (labelKey) {
                await tx
                  .update(b2c_orders)
                  .set({
                    label: labelKey,
                    updated_at: new Date(),
                  })
                  .where(eq(b2c_orders.id, newOrder.id))
                console.log(`âœ… CourierCart custom label generated and saved: ${labelKey}`)
              } else {
                console.warn(
                  `âš ï¸ CourierCart label generator returned empty result for ${params.order_number}`,
                )
              }
            }
          }
        } catch (labelErr: any) {
          console.error(
            `âŒ Failed to process CourierCart label for ${params.order_number}:`,
            labelErr?.message || labelErr,
          )
        }
      }
      console.log(
        `âœ… Local order ${newOrder.id} created via ${params.integration_type} (AWB: ${shipmentMeta.awb_number})`,
      )

      // ðŸ”” Send webhook event for order creation (async, don't wait)
      const shouldHidePreManifestShipmentArtifacts =
        !isReverseShipment &&
        [
          'delhivery',
          'ekart',
          'xpressbees',
          'shipmozo',
          'shiprocket',
          'truxcargo',
          'icarry',
          'quickpost',
        ].includes(integrationType)
      const customerShipmentData = shouldHidePreManifestShipmentArtifacts
        ? {
            ...(shipmentData || {}),
            awb_number: null,
            label: null,
            invoice_link: null,
            manifest: null,
            packages: [],
          }
        : shipmentData

      const webhookStatus = 'booked'

      sendWebhookEvent(userId, 'order.created', {
        order_id: newOrder.id,
        order_number: params.order_number,
        awb_number: shouldHidePreManifestShipmentArtifacts ? null : shipmentMeta.awb_number,
        status: webhookStatus,
        courier_partner: shipmentMeta.courier_name,
        courier_id: shipmentMeta.courier_id,
        shipment_id: shipmentMeta.shipment_id,
        integration_type: params.integration_type,
        payment_type: params.payment_type,
        created_at: new Date().toISOString(),
      }).catch((err) => {
        console.error('Failed to send order.created webhook:', err)
        // Don't fail the main flow if webhook fails
      })

      return { order: newOrder, shipment: customerShipmentData }
    })

    rollbackActions.length = 0
    return result
  } catch (error) {
    for (const action of rollbackActions.reverse()) {
      await action().catch((err) => {
        console.error('âŒ Failed during rollback action:', err?.response?.data || err?.message)
      })
    }

    throw error
  }
}

//B2B

export const createB2BShipmentService = async (
  params: ShipmentParams,
  userId: string,
  is_external_api: boolean = false,
) => {
  await requireMerchantOrderReadiness(userId)

  // Helper function to normalize JSON values (similar to B2C)
  const normalizeJsonValue = (value: unknown) => {
    if (!value) return null

    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed) return null
      try {
        return JSON.parse(trimmed)
      } catch (err) {
        console.warn('âš ï¸ Unable to parse JSON string in createB2BShipmentService:', trimmed)
        return null
      }
    }

    if (typeof value === 'object') {
      const keys = Object.keys(value as Record<string, unknown>).filter((key) => {
        const v = (value as Record<string, unknown>)[key]
        if (v === undefined || v === null) return false
        if (typeof v === 'string') return v.trim().length > 0
        return true
      })

      return keys.length ? value : null
    }

    return null
  }

  const pickupDetails = normalizeJsonValue(params.pickup) ?? {}
  const rtoDetails = normalizeJsonValue(params.rto)
  const normalizedOrderNumber = await ensureUniqueMerchantOrderNumber(db as any, userId, params.order_number)

  const invoiceValue = Number(params.invoice_amount ?? params.order_amount ?? 0)

  // Derive actual courier + service provider + user's active plan for ROV
  const courierId =
    params.courier_id !== undefined && params.courier_id !== null
      ? Number(params.courier_id)
      : undefined
  const serviceProvider = params.integration_type ?? undefined

  let activePlanId: string | null = null
  try {
    const [userPlan] = await db
      .select({ planId: userPlans.plan_id })
      .from(userPlans)
      .where(eq(userPlans.userId, userId))
    activePlanId = userPlan?.planId ?? null
  } catch (planErr) {
    console.error('âš ï¸ Failed to fetch B2B user plan for ROV:', planErr)
  }

  const rovCharge =
    params.is_insurance === 1
      ? await computeRovChargeForOrder({
          invoiceValue,
          isInsurance: true,
          courierId,
          serviceProvider,
          planId: activePlanId ?? undefined,
        })
      : 0

  // Compute B2B rate breakdown (using admin overhead config)
  let chargesBreakdown: {
    baseFreight: number
    overheads: {
      id: string
      code?: string
      name: string
      type: string
      amount: number
      description?: string
    }[]
    demurrage: number
    total: number
  } | null = null

  try {
    const rateResult = await calculateB2BRate({
      originPincode: params.pickup?.pincode ?? '',
      destinationPincode: params.consignee.pincode,
      weightKg: Number(params.package_weight ?? 0),
      length: Number(params.package_length ?? 0) || undefined,
      width: Number(params.package_breadth ?? 0) || undefined,
      height: Number(params.package_height ?? 0) || undefined,
      invoiceValue,
      paymentMode: (params.payment_type ?? 'prepaid').toUpperCase() === 'COD' ? 'COD' : 'PREPAID',
      courierScope: {
        courierId: params.courier_id ? Number(params.courier_id) : undefined,
        serviceProvider: params.integration_type ?? undefined,
      },
      pickupDate: params.pickup?.pickup_date,
      deliveryAddress: params.consignee.address,
      planId: activePlanId ?? undefined,
    })

    if (rateResult?.charges) {
      chargesBreakdown = {
        baseFreight: rateResult.charges.baseFreight,
        overheads: rateResult.charges.overheads,
        demurrage: rateResult.charges.demurrage,
        total: rateResult.charges.total,
      }
    }
  } catch (err) {
    console.error('âš ï¸ Failed to compute B2B charges breakdown for order', params.order_number, err)
    chargesBreakdown = null
  }

  // 1ï¸âƒ£ Insert local B2B order as 'pending'
  const [pendingOrder] = await db
    .insert(b2b_orders)
    .values({
      order_number: normalizedOrderNumber,
      order_date: params?.order_date,
      order_amount: params?.order_amount,
      user_id: userId,
      company_name: params.consignee?.company_name ?? '',
      company_gst: params.consignee?.gstin ?? '',
      buyer_name: params.consignee.name,
      buyer_phone: params.consignee.phone ?? '',
      buyer_email: params.consignee.email ?? '',
      address: params.consignee.address,
      city: params.consignee.city,
      state: params.consignee.state,
      country: 'India',
      pincode: params.consignee.pincode,
      packages: params.boxes ? JSON.stringify(params.boxes) : null,
      order_type: params.payment_type,
      order_status: 'pending',
      invoice_number: params?.invoice_number,
      invoice_date: params?.invoice_date,
      invoice_amount: params?.invoice_amount ? String(params.invoice_amount) : null,
      is_insurance: params.is_insurance === 1,
      declared_value: params.is_insurance === 1 ? invoiceValue : null,
      rov_charge: params.is_insurance === 1 ? rovCharge : null,
      charges_breakdown: chargesBreakdown,
      shipping_charges: params.shipping_charges ?? 0,
      freight_charges: params.freight_charges ?? params.shipping_charges ?? 0, // What platform charges seller
      courier_cost: params.courier_cost ?? null, // What platform pays courier (will be updated via webhook)
      transaction_fee: params.transaction_fee ?? 0,
      discount: params.discount ?? 0,
      gift_wrap: params.gift_wrap ? Number(params.gift_wrap) : 0,
      products: params?.order_items ?? [],
      delivery_location: params.delivery_location ?? params.zone ?? null,
      pickup_location_id: params.pickup_location_id ?? params.pickup?.warehouse_name ?? null,
      pickup_details: pickupDetails,
      rto_details: rtoDetails,
      is_rto_different: params.is_rto_different === 'yes',
      is_external_api: is_external_api ?? false,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .returning({ id: b2b_orders.id })

  // 2ï¸âƒ£ Calculate package weight and dimensions
  const boxes = params?.order_items ?? []

  const totalDeadWeight = boxes.reduce((sum: number, b: any) => sum + Number(b.weight ?? 0), 0)
  const totalVolumetricWeight = boxes.reduce(
    (sum: number, b: any) =>
      sum + (Number(b.length ?? 0) * Number(b.breadth ?? 0) * Number(b.height ?? 0)) / 5000,
    0,
  )

  const package_weight = Math.ceil(Math.max(totalDeadWeight, totalVolumetricWeight))
  const package_length = Math.max(...boxes.map((b: any) => Number(b.length ?? 0)))
  const package_breadth = Math.max(...boxes.map((b: any) => Number(b.breadth ?? 0)))
  const package_height = Math.max(...boxes.map((b: any) => Number(b.height ?? 0)))

  // 3ï¸âƒ£ Prepare payload for Delhivery
  const payload: ShipmentParams = {
    ...params,
    payment_type: params.payment_type === 'prepaid' ? 'prepaid' : 'cod',
    request_auto_pickup: params.request_auto_pickup ?? 'no',
    is_insurance: params.is_insurance ?? 0,
    is_rto_different: params.is_rto_different ?? 'no',
    package_weight,
    package_length,
    package_breadth,
    package_height,
    order_items: boxes?.map((b: any) => ({
      name: b.box_name,
      sku: b.sku ?? 'NA',
      qty: b.quantity ?? 1,
      price: Number(b.price),
      hsn: b.hsnCode ?? '',
      discount: Number(b.discount ?? 0),
      tax_rate: Number(b.tax_rate ?? 0),
    })),
  }

  // console.log('payload', payload)

  let shipmentData

  // try {
  //   // 4ï¸âƒ£ Call courier API
  //   // const res = await axios.post(`${process.env.NIMBUSPOST_API_BASE}/shipments`, payload, {
  //   //   headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  //   //   timeout: 15000,
  //   // })
  //   shipmentData = res.data
  // } catch (err) {
  //   // Mark order as failed if API call fails
  //   await db
  //     .update(b2b_orders)
  //     .set({ order_status: 'failed', updated_at: new Date() })
  //     .where(eq(b2b_orders.id, pendingOrder.id))
  //   console.error('Courier API failed:', err)
  //   throw new Error('B2B Shipment creation failed')
  // }
  // if (shipmentData?.status === false) {
  //   throw new HttpError(500, `Order Creation Failed: ${shipmentData?.message ?? ''}`)
  // }

  // console.log('shipment dsata', shipmentData)
  // 5ï¸âƒ£ Update local order and deduct wallet in a transaction
  // await db.transaction(async (tx) => {
  //   const userWallet = await walletOfUser(userId, tx)
  //   if (!userWallet?.[0]) throw new Error('Wallet not found')

  //   const wallet = userWallet[0]

  //   // 2ï¸âƒ£ Check sufficient balance
  //   if ((wallet.balance ?? 0) < Number(params.order_amount)) {
  //     throw new Error('Insufficient wallet balance for prepaid B2B order')
  //   }

  //   await createWalletTransaction({
  //     walletId: wallet.id,
  //     amount: params.order_amount ?? 0,
  //     currency: 'INR',
  //     type: 'debit',
  //     reason: 'B2B Order Payment',
  //     ref: pendingOrder.id?.toString(),
  //     meta: {
  //       order_number: params.order_number,
  //       shipment_id: shipmentData?.shipment?.id ?? null,
  //       boxes: params.order_items,
  //     },
  //     tx: tx as any,
  //   })

  //   // Extract courier cost from response for B2B
  //   const courierCostFromResponse =
  //     shipmentData?.data?.freight_charges ||
  //     shipmentData?.data?.charge ||
  //     shipmentData?.data?.cost ||
  //     shipmentData?.freight_charges ||
  //     shipmentData?.charge ||
  //     params?.courier_cost ||
  //     null

  //   await tx
  //     .update(b2b_orders)
  //     .set({
  //       order_status: 'booked',
  //       shipment_id: shipmentData.data.shipment_id?.toString() ?? '',
  //       awb_number: shipmentData.data.awb_number ?? '',
  //       courier_partner: shipmentData.data.courier_name ?? '',
  //       courier_id: shipmentData.data.courier_id ?? null,
  //       label: shipmentData.data.label ?? '',
  //       manifest: shipmentData.data.manifest ?? '',
  //       courier_cost: courierCostFromResponse, // Save courier cost from shipment response
  //       updated_at: new Date(),
  //     })
  //     .where(eq(b2b_orders.id, pendingOrder.id))
  // })

  console.log(`B2B Order ${pendingOrder.id} successfully booked with Delhivery shipment.`)
  return shipmentData
}

export const getAllB2COrdersService = async () => {
  const orders = await db.select().from(b2c_orders).orderBy(desc(b2c_orders.updated_at)) // âœ… FIX
  return orders
}

// âœ… Get all B2B orders
export const getAllB2BOrdersService = async () => {
  const orders = await db.select().from(b2b_orders).orderBy(desc(b2b_orders.created_at)) // âœ… FIX
  return orders
}

interface OrderFilters {
  status?: string | string[] // support single or multiple statuses
  type?: string
  courier?: string
  warehouse?: string
  fromDate?: string
  toDate?: string
  search?: string
  sortBy?: 'created_at'
  sortOrder?: 'asc' | 'desc'
}

export const getB2COrdersByUserService = async (
  userId: string,
  page: number = 1,
  limit: number = 10,
  filters: OrderFilters = {},
) => {
  const offset = (page - 1) * limit

  // Build conditions array (explicit type)
  const conditions: SQL<unknown>[] = [eq(b2c_orders.user_id, userId)]

  // ðŸ”¹ Status filter (single or multiple)
  if (filters.status) {
    if (Array.isArray(filters.status)) {
      conditions.push(inArray(b2c_orders.order_status, filters.status))
    } else {
      conditions.push(eq(b2c_orders.order_status, filters.status))
    }
  }

  // ðŸ”¹ Type filter (COD / Prepaid)
  if (filters.type) {
    conditions.push(eq(b2c_orders.order_type, filters.type))
  }

  // ðŸ”¹ Courier filter
  if (filters.courier) {
    const courierId = Number(filters.courier)
    if (!isNaN(courierId) && courierId > 0) {
      // Match by courier_id (numeric)
      conditions.push(eq(b2c_orders.courier_id, courierId))
    } else {
      // If not a valid number, try matching by courier_partner name
      conditions.push(ilike(b2c_orders.courier_partner, `%${filters.courier}%`))
    }
  }

  // ðŸ”¹ Warehouse filter - check both pickup_location_id and pickup_details JSONB
  if (filters.warehouse && filters.warehouse.trim()) {
    const warehouseFilter = `%${filters.warehouse.trim()}%`
    const warehouseConditions: any[] = [ilike(b2c_orders.pickup_location_id, warehouseFilter)]

    // Also check JSONB fields in pickup_details
    warehouseConditions.push(
      sql`COALESCE(${b2c_orders.pickup_details}->>'warehouse_name', '') ILIKE ${warehouseFilter}`,
    )
    warehouseConditions.push(
      sql`COALESCE(${b2c_orders.pickup_details}->>'name', '') ILIKE ${warehouseFilter}`,
    )

    conditions.push(or(...warehouseConditions) as any)
  }

  // ðŸ”¹ Date filters
  if (filters.fromDate) {
    // Start of day for fromDate
    const fromDate = new Date(filters.fromDate)
    fromDate.setHours(0, 0, 0, 0)
    conditions.push(gte(b2c_orders.created_at, fromDate))
  }
  if (filters.toDate) {
    // End of day for toDate to include the entire day
    const toDate = new Date(filters.toDate)
    toDate.setHours(23, 59, 59, 999)
    conditions.push(lte(b2c_orders.created_at, toDate))
  }

  if (filters.search && filters.search.trim()) {
    const search = filters.search.trim()

    // try parse number safely
    const searchAsNumber = Number(search)
    const isNumericSearch = !isNaN(searchAsNumber) && search.length > 0

    const searchConditions: any[] = [
      ilike(b2c_orders.order_number, `%${search}%`),
      ilike(b2c_orders.buyer_name, `%${search}%`),
      ilike(b2c_orders.buyer_phone, `%${search}%`),
      ilike(b2c_orders.awb_number, `%${search}%`),
      ilike(b2c_orders.buyer_email, `%${search}%`),
    ]

    if (isNumericSearch) {
      // Match exact order amount
      searchConditions.push(eq(b2c_orders.order_amount, searchAsNumber))
      // Also search in order amount as text for partial matches
      searchConditions.push(
        sql`CAST(${b2c_orders.order_amount} AS TEXT) ILIKE ${'%' + search + '%'}`,
      )
    }

    // Search in city, state, and pincode
    searchConditions.push(ilike(b2c_orders.city, `%${search}%`))
    searchConditions.push(ilike(b2c_orders.state, `%${search}%`))
    searchConditions.push(ilike(b2c_orders.pincode, `%${search}%`))

    conditions.push(or(...searchConditions) as any)
  }

  // Combine conditions safely
  const whereCondition = conditions.length === 1 ? conditions[0] : and(...conditions)

  // Count total rows
  const totalResult = await db
    .select({ value: count().as('value') })
    .from(b2c_orders)
    .where(whereCondition)

  const total = Number(totalResult[0]?.value ?? 0)

  if (total === 0) {
    return { orders: [], totalCount: 0, totalPages: 0 }
  }

  // Fetch paginated results
  const sortBy = filters.sortBy || 'created_at'
  const sortOrder = filters.sortOrder === 'asc' ? 'asc' : 'desc'
  const orderByClause =
    sortBy === 'created_at' && sortOrder === 'asc'
      ? asc(b2c_orders.created_at)
      : desc(b2c_orders.created_at)

  const ordersRaw = await db
    .select({
      ...getTableColumns(b2c_orders),
      totalAmount: sql<number>`
        (
          COALESCE(${b2c_orders.order_amount}, 0)
          + COALESCE(${b2c_orders.shipping_charges}, 0)
          + COALESCE(${b2c_orders.transaction_fee}, 0)
          + COALESCE(${b2c_orders.gift_wrap}, 0)
          + CASE WHEN ${b2c_orders.order_type} = 'cod' THEN COALESCE(${b2c_orders.cod_charges}, 0) ELSE 0 END
          - COALESCE(${b2c_orders.discount}, 0)
          - COALESCE(${b2c_orders.prepaid_amount}, 0)
        ) as "totalAmount"
      `,
    })
    .from(b2c_orders)
    .where(whereCondition)
    .orderBy(orderByClause)
    .limit(limit)
    .offset(offset)

  // Sanitize orders - remove internal platform fields (courier_cost)
  const { sanitizeOrdersForCustomer } = await import('../../utils/orderSanitizer')
  const orders = await sanitizeOrdersForCustomer(ordersRaw)

  return {
    orders,
    totalCount: total,
    totalPages: Math.ceil(total / limit),
  }
}

export const getB2BOrdersByUserService = async (
  userId: string,
  page: number = 1,
  limit: number = 10,
  filters: OrderFilters = {},
) => {
  const offset = (page - 1) * limit

  const conditions: any[] = [sql`${b2b_orders.user_id} = ${userId}::uuid`]

  // if (filters.status) conditions.push(eq(b2b_orders.order_status, filters.status))
  if (filters.fromDate)
    conditions.push(
      gte(b2b_orders.order_date, new Date(filters.fromDate).toISOString().slice(0, 10)),
    )
  if (filters.toDate)
    conditions.push(lte(b2b_orders.order_date, new Date(filters.toDate).toISOString().slice(0, 10)))

  if (filters.search) {
    conditions.push(
      or(
        ilike(b2b_orders.order_number, `%${filters.search}%`),
        ilike(b2b_orders.buyer_name, `%${filters.search}%`),
        ilike(b2b_orders.buyer_phone, `%${filters.search}%`),
        ilike(b2b_orders.awb_number, `%${filters.search}%`),
      ),
    )
  }

  const whereCondition = conditions.length === 1 ? conditions[0] : and(...conditions)

  const totalResult = await db
    .select({ value: count().as('value') })
    .from(b2b_orders)
    .where(whereCondition)

  const total = Number(totalResult[0]?.value ?? 0)

  if (total === 0) return { orders: [], totalCount: 0, totalPages: 0 }

  const ordersRaw = await db
    .select()
    .from(b2b_orders)
    .where(whereCondition)
    .orderBy(desc(b2b_orders.order_date))
    .limit(limit)
    .offset(offset)

  // Sanitize orders - remove internal platform fields (courier_cost)
  const { sanitizeOrdersForCustomer } = await import('../../utils/orderSanitizer')
  const orders = await sanitizeOrdersForCustomer(ordersRaw)

  return {
    orders,
    totalCount: total,
    totalPages: Math.ceil(total / limit),
  }
}

// // ðŸ”¹ Get all B2B orders for a user
// export const getB2BOrdersByUserService = async (userId: string) => {
//   const orders = await db
//     .select()
//     .from(b2b_orders)
//     .where(eq(b2b_orders.user_id, userId))
//     .orderBy(desc(b2b_orders.created_at))

//   return orders
// }
interface UpdateB2COrderParams {
  awb_number?: string // identify order by AWB
  order_id?: string // or by internal order ID
  updates: Partial<{
    manifest: string
    order_status: string
    courier_partner: string
    updated_at: Date
    [key: string]: any // for any other dynamic field
  }>
}

export const updateB2COrderService = async (params: UpdateB2COrderParams) => {
  try {
    const { awb_number, order_id, updates } = params

    if (!awb_number && !order_id) {
      throw new Error('Either awb_number or order_id must be provided')
    }

    const condition = awb_number
      ? eq(b2c_orders.awb_number, awb_number)
      : eq(b2c_orders.order_id, order_id!)

    const updated = await db
      .update(b2c_orders)
      .set({ ...updates, updated_at: new Date() })
      .where(condition)
      .returning({ id: b2c_orders.id, awb_number: b2c_orders.awb_number })

    return updated
  } catch (error: any) {
    console.error('Update B2C order error:', error.message)
    throw new Error(`Failed to update order: ${error.message}`)
  }
}

type OrderType = 'b2c' | 'b2b'

type ManifestPickupSchedule = {
  pickupDate: string
  pickupTime: string
}

const normalizeManifestPickupDate = (value: unknown): string | null => {
  const raw = String(value ?? '').trim()
  if (!raw) return null

  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  const indianMatch = raw.match(/^(\d{2})-(\d{2})-(\d{4})$/)
  const normalized = isoMatch
    ? raw
    : indianMatch
      ? `${indianMatch[3]}-${indianMatch[2]}-${indianMatch[1]}`
      : null

  if (!normalized) {
    throw new HttpError(400, 'Pickup date must be a valid date.')
  }

  const [year, month, day] = normalized.split('-').map((part) => Number(part))
  const parsedDate = new Date(Date.UTC(year, month - 1, day))
  if (
    parsedDate.getUTCFullYear() !== year ||
    parsedDate.getUTCMonth() !== month - 1 ||
    parsedDate.getUTCDate() !== day
  ) {
    throw new HttpError(400, 'Pickup date must be a valid date.')
  }

  return normalized
}

const normalizeManifestPickupTime = (value: unknown): string | null => {
  const raw = String(value ?? '').trim()
  if (!raw) return null

  const match = raw.match(/^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/)
  if (!match) {
    throw new HttpError(400, 'Pickup time must be a valid 24-hour time.')
  }

  return `${match[1]}:${match[2]}:${match[3] || '00'}`
}

const getManifestPickupScheduleOrThrow = (
  order: any,
  requested: { pickupDate?: unknown; pickupTime?: unknown },
): ManifestPickupSchedule => {
  const pickupDetails = normalizePickupDetails(order?.pickup_details) as any
  const pickupDate =
    normalizeManifestPickupDate(requested.pickupDate) ||
    normalizeManifestPickupDate(
      pickupDetails?.pickup_date || pickupDetails?.pickupDate || order?.pickup_date,
    )
  const pickupTime =
    normalizeManifestPickupTime(requested.pickupTime) ||
    normalizeManifestPickupTime(
      pickupDetails?.pickup_time || pickupDetails?.pickupTime || order?.pickup_time,
    )

  if (!pickupDate || !pickupTime) {
    const orderRef = String(order?.order_number || order?.awb_number || 'this order').trim()
    throw new HttpError(
      400,
      `Confirm Pickup Before Manifest. Set the pickup date and time for ${orderRef} before generating the manifest.`,
    )
  }

  return { pickupDate, pickupTime }
}

// ----------------------
// Generate Manifest
// ----------------------
export const generateManifestService = async (params: {
  awbs: string[]
  type: 'b2c' | 'b2b'
  userId?: string
  pickupDate?: string
  pickupTime?: string
  pickup_date?: string
  pickup_time?: string
}): Promise<{
  manifest_id: string | null
  manifest_url: string | null
  manifest_key: string | null
  warnings?: string[]
}> => {
  const table = params.type === 'b2c' ? b2c_orders : b2b_orders

  return await db.transaction(
    async (
      tx,
    ): Promise<{
      manifest_id: string | null
      manifest_url: string | null
      manifest_key: string | null
      warnings?: string[]
    }> => {
      let manifestFailureOrderIds: string[] = []

      try {
        const normalizedRefs = Array.from(
          new Set((params.awbs || []).map((value) => String(value ?? '').trim()).filter(Boolean)),
        )

        if (normalizedRefs.length === 0) {
          throw new Error('No order numbers or AWBs provided for manifest generation')
        }

        const orderLookupColumns =
          params.type === 'b2c'
            ? {
                id: b2c_orders.id,
                user_id: b2c_orders.user_id,
                order_number: b2c_orders.order_number,
                awb_number: b2c_orders.awb_number,
                integration_type: b2c_orders.integration_type,
                order_status: b2c_orders.order_status,
                manifest: b2c_orders.manifest,
              }
            : {
                id: b2b_orders.id,
                user_id: b2b_orders.user_id,
                order_number: b2b_orders.order_number,
                awb_number: b2b_orders.awb_number,
                order_status: b2b_orders.order_status,
                manifest: b2b_orders.manifest,
              }

        const orderMatchCondition = or(
          inArray(table.awb_number, normalizedRefs),
          inArray(table.order_number, normalizedRefs),
        )

        const scopedOrderCondition = params.userId
          ? and(orderMatchCondition, eq(table.user_id, params.userId))
          : orderMatchCondition

        const orders = await tx
          .select(orderLookupColumns as any)
          .from(table)
          .where(scopedOrderCondition as any)

        if (!orders.length) {
          throw new HttpError(404, 'No orders found for the selected manifest request.')
        }

        const matchedRefs = new Set<string>()
        orders.forEach((order) => {
          const awbNumber = String(order.awb_number ?? '').trim()
          const orderNumber = String(order.order_number ?? '').trim()
          if (awbNumber) matchedRefs.add(awbNumber)
          if (orderNumber) matchedRefs.add(orderNumber)
        })

        const missingRefs = normalizedRefs.filter((ref) => !matchedRefs.has(ref))
        if (missingRefs.length > 0) {
          throw new HttpError(
            404,
            `Manifest could not be started for: ${summarizeManifestRefs(missingRefs)}.`,
          )
        }

        const manifestableStatuses = new Set([
          'pending',
          'booked',
          'shipment_created',
          'manifest_failed',
        ])
        const alreadyManifestedStatuses = new Set([
          'pickup_initiated',
          'manifest_generated',
          'in_transit',
          'out_for_delivery',
          'delivered',
          'ndr',
          'undelivered',
          'rto',
          'rto_in_transit',
          'rto_delivered',
        ])
        const blockedManifestOrders = orders
          .map((order) => {
            const status = String((order as any).order_status || '').trim().toLowerCase()
            const manifestValue = String((order as any).manifest || '').trim()
            const orderRef = String((order as any).order_number || (order as any).awb_number || '').trim()

            if (status === 'cancelled') {
              return `${orderRef || 'order'} is cancelled`
            }
            if ((manifestValue && status !== 'manifest_failed') || alreadyManifestedStatuses.has(status)) {
              return `${orderRef || 'order'} is already manifested`
            }
            if (!manifestableStatuses.has(status)) {
              return `${orderRef || 'order'} is ${status || 'not ready'}`
            }
            return null
          })
          .filter((message): message is string => Boolean(message))

        if (blockedManifestOrders.length > 0) {
          throw new HttpError(
            400,
            `Manifest can only be generated for booked, pending, or failed-manifest orders. ${blockedManifestOrders.join('; ')}.`,
          )
        }

        const orderUserIds = Array.from(
          new Set(orders.map((order) => String((order as { user_id?: string }).user_id ?? '').trim()).filter(Boolean)),
        )

        if (orderUserIds.length > 1) {
          throw new HttpError(400, 'Manifest can only be generated for one merchant at a time.')
        }

        const integrationTypes =
          params.type === 'b2c'
            ? Array.from(
                new Set(
                  orders.map((order) =>
                    String(
                      (order as (typeof orders)[0] & { integration_type?: string })
                        ?.integration_type ?? 'delhivery',
                    )
                      .trim()
                      .toLowerCase() || 'delhivery',
                  ),
                ),
              )
            : ['delhivery']

        if (params.type === 'b2c' && integrationTypes.length > 1) {
          throw new HttpError(
            400,
            'Select orders from only one courier at a time for manifesting.',
          )
        }

        const integrationType = integrationTypes[0] || 'delhivery'

        if (
          integrationType === 'xpressbees' ||
          integrationType === 'ekart' ||
          integrationType === 'shipmozo' ||
          integrationType === 'shiprocket' ||
          integrationType === 'truxcargo' ||
          integrationType === 'icarry' ||
          integrationType === 'quickpost'
        ) {
          if (params.type !== 'b2c') {
            throw new Error('This manifest flow is only supported for B2C orders')
          }

          const fetchedOrders: any[] = []
          for (const order of orders) {
            const [fullOrder] = await tx.select().from(b2c_orders).where(eq(b2c_orders.id, order.id))
            if (fullOrder) fetchedOrders.push(fullOrder)
          }

          if (!fetchedOrders.length) {
            throw new Error('Unable to load selected orders for manifest generation')
          }

          manifestFailureOrderIds = fetchedOrders.map((order) => order.id)

          const providerName =
            integrationType === 'ekart'
              ? 'Ekart'
              : integrationType === 'shipmozo'
                ? 'Shipmozo'
                : integrationType === 'shiprocket'
                  ? 'Shiprocket'
                  : integrationType === 'truxcargo'
                    ? 'Truxcargo'
                    : integrationType === 'icarry'
                      ? 'iCarry'
                    : integrationType === 'quickpost'
                      ? 'Courier'
                      : 'Xpressbees'

          const normalizeDetails = (value: any) => {
            if (!value) return {}
            if (typeof value === 'string') {
              try {
                return JSON.parse(value)
              } catch {
                return {}
              }
            }
            return value
          }

          const requestedPickupSchedule = {
            pickupDate: params.pickupDate ?? params.pickup_date,
            pickupTime: params.pickupTime ?? params.pickup_time,
          }
          const confirmedPickupAt = new Date().toISOString()
          for (const order of fetchedOrders) {
            const schedule = getManifestPickupScheduleOrThrow(order, requestedPickupSchedule)
            const pickupDetails = normalizeDetails(order.pickup_details)
            const nextPickupDetails = {
              ...pickupDetails,
              pickup_date: schedule.pickupDate,
              pickup_time: schedule.pickupTime,
              manifest_pickup_confirmed_at: confirmedPickupAt,
            }

            await tx
              .update(b2c_orders)
              .set({
                pickup_details: nextPickupDetails,
                updated_at: new Date(),
              })
              .where(eq(b2c_orders.id, order.id))

            order.pickup_details = nextPickupDetails
          }

          if (integrationType === 'shipmozo') {
            // Safety policy:
            // Live Shipmozo booking is allowed for deployed runtimes, but blocked
            // for tests/CI or when explicitly disabled.
            if (!isShipmozoLiveBookingAllowedInCurrentEnvironment()) {
              throw new HttpError(
                403,
                'Shipmozo live manifesting is disabled for this runtime. Set SHIPMOZO_ALLOW_LIVE_BOOKING=true (or SHIPMOZO_ALLOW_LIVE_BOOKING_NON_PROD=true) only with explicit approval.',
              )
            }

            const shipmozo = new ShipmozoService()
            const isShipmozoWalletError = (message: unknown) =>
              typeof message === 'string' &&
              /insufficient\s+wallet\s+balance|recharge\s+your\s+wallet/i.test(message)
            const configuredDefaultWarehouseId = String(
              (await shipmozo.getDefaultWarehouseId()) || '',
            ).trim()
            let shipmozoWarehouseCache: any[] | null = null
            const normalizeWarehouseText = (value: unknown) => String(value ?? '').trim().toLowerCase()
            const getShipmozoWarehouses = async () => {
              if (shipmozoWarehouseCache) return shipmozoWarehouseCache
              try {
                const response = await shipmozo.getWarehouses()
                shipmozoWarehouseCache = Array.isArray(response?.data) ? response.data : []
              } catch (warehouseErr: any) {
                console.warn(
                  '⚠️ [Shipmozo] Failed to fetch warehouses while resolving warehouse_id:',
                  warehouseErr?.message || warehouseErr,
                )
                shipmozoWarehouseCache = []
              }
              return shipmozoWarehouseCache
            }
            const resolveShipmozoWarehouseId = async (order: any, pickup: any) => {
              const explicitWarehouseId = String(order.pickup_location_id || pickup?.warehouse_id || '').trim()
              const pickupWarehouseName = String(pickup?.warehouse_name || '').trim()
              const warehouses = await getShipmozoWarehouses()
              const warehouseById = new Map(
                warehouses
                  .map((warehouse: any) => [String(warehouse?.id ?? '').trim(), warehouse] as const)
                  .filter(([id]) => id.length > 0),
              )

              if (explicitWarehouseId && warehouseById.has(explicitWarehouseId)) {
                return explicitWarehouseId
              }

              if (pickupWarehouseName) {
                const targetName = normalizeWarehouseText(pickupWarehouseName)
                const matchedWarehouse = warehouses.find((warehouse: any) => {
                  const name = normalizeWarehouseText(warehouse?.name)
                  const title = normalizeWarehouseText(warehouse?.address_title)
                  return (name && name === targetName) || (title && title === targetName)
                })
                if (matchedWarehouse?.id != null && String(matchedWarehouse.id).trim()) {
                  return String(matchedWarehouse.id).trim()
                }
              }

              if (configuredDefaultWarehouseId && warehouseById.has(configuredDefaultWarehouseId)) {
                return configuredDefaultWarehouseId
              }

              const defaultWarehouse = warehouses.find((warehouse: any) => {
                const normalizedDefault = String(warehouse?.default ?? '')
                  .trim()
                  .toLowerCase()
                return normalizedDefault === '1' || normalizedDefault === 'true'
              })
              const defaultWarehouseId = String(defaultWarehouse?.id ?? '').trim()
              if (defaultWarehouseId) return defaultWarehouseId

              const activeWarehouse = warehouses.find((warehouse: any) => {
                const status = String(warehouse?.status ?? '')
                  .trim()
                  .toLowerCase()
                return !status || status === 'active' || status === '1' || status === 'true'
              })
              const activeWarehouseId = String(activeWarehouse?.id ?? '').trim()
              if (activeWarehouseId) return activeWarehouseId

              if (warehouses.length === 0 && configuredDefaultWarehouseId) {
                return configuredDefaultWarehouseId
              }
              return ''
            }

            for (const order of fetchedOrders) {
              if (String(order.awb_number || '').trim()) continue

              const pickup = normalizeDetails(order.pickup_details)
              const products = Array.isArray(order.products) ? order.products : []
              let shipmozoOrderId = normalizeShipmozoText(order.shipment_id || order.order_number)

              if (shipmozoOrderId) {
                try {
                  await shipmozo.getOrderDetail(shipmozoOrderId)
                } catch (detailErr: any) {
                  console.warn('[Shipmozo] Existing local order id was not confirmed before manifest; push-order will be retried.', {
                    order_number: order.order_number,
                    shipment_id: order.shipment_id,
                    message: detailErr?.message || detailErr,
                  })
                  shipmozoOrderId = ''
                }
              }

              if (!shipmozoOrderId) {
                const shipmozoParams = {
                  order_number: order.order_number,
                  order_date: order.order_date || order.created_at || new Date(),
                  invoice_date: order.invoice_date || undefined,
                  payment_type: String(order.order_type || '').toLowerCase() === 'cod' ? 'cod' : 'prepaid',
                  order_amount: Number(order.order_amount ?? 0),
                  package_weight: Number(order.weight ?? 0),
                  package_length: Number(order.length ?? 0),
                  package_breadth: Number(order.breadth ?? 0),
                  package_height: Number(order.height ?? 0),
                  pickup_location_id: order.pickup_location_id || undefined,
                  pickup: {
                    warehouse_name: pickup?.warehouse_name || pickup?.address_title || '',
                    name: pickup?.name || pickup?.warehouse_name || '',
                    address: pickup?.address || pickup?.address_line_one || '',
                    address_2: pickup?.address_2 || pickup?.address_line_two || '',
                    city: pickup?.city || '',
                    state: pickup?.state || '',
                    pincode: pickup?.pincode || '',
                    phone: pickup?.phone || '',
                    gst_number: pickup?.gst_number || '',
                  },
                  consignee: {
                    name: order.buyer_name,
                    address: order.address,
                    address_2: '',
                    city: order.city,
                    state: order.state,
                    pincode: order.pincode,
                    phone: order.buyer_phone,
                    email: order.buyer_email || '',
                  },
                  order_items: products.map((item: any) => ({
                    name: item?.name || item?.productName || 'Item',
                    sku: item?.sku || '',
                    qty: Number(item?.qty || item?.quantity || 1),
                    quantity: Number(item?.qty || item?.quantity || 1),
                    discount: Number(item?.discount ?? 0),
                    hsn: item?.hsn || item?.hsnCode || '',
                    hsnCode: item?.hsnCode || item?.hsn || '',
                    price: Number(item?.price || 1),
                    tax_rate: Number(item?.tax_rate || item?.taxRate || 0),
                  })),
                  company: { gst: pickup?.gst_number || '' },
                } as ShipmentParams

                const pushPayload = await buildShipmozoForwardOrderPayload(shipmozo, shipmozoParams)
                const pushResp = await pushShipmozoForwardOrder(shipmozo, pushPayload, pickup)
                shipmozoOrderId = extractShipmozoOrderId(pushResp, order.order_number)
              }

              if (!shipmozoOrderId) {
                throw new HttpError(
                  502,
                  `Shipmozo did not return a valid provider order id for order ${order.order_number}.`,
                )
              }

              const requestedCourierId = Number(order.courier_id || 0)
              let assignResp: any = null
              let autoAssignResp: any = null
              const autoAssignShipmozoOrder = async () => {
                try {
                  return await shipmozo.autoAssignOrder({ order_id: shipmozoOrderId })
                } catch (autoAssignError: any) {
                  const autoAssignErrorMessage = String(autoAssignError?.message || '')
                  if (isShipmozoAlreadyAssignedError(autoAssignErrorMessage)) {
                    console.warn('[Shipmozo] Courier already assigned; continuing manifest.', {
                      order_number: order.order_number,
                      order_id: shipmozoOrderId,
                      message: autoAssignErrorMessage,
                    })
                    return null
                  }
                  throw autoAssignError
                }
              }

              if (requestedCourierId > 0) {
                try {
                  assignResp = await shipmozo.assignCourier({
                    order_id: shipmozoOrderId,
                    courier_id: requestedCourierId,
                  })
                } catch (assignError: any) {
                  const assignErrorMessage = String(assignError?.message || '')
                  if (isShipmozoWalletError(assignErrorMessage)) {
                    autoAssignResp = await autoAssignShipmozoOrder()
                  } else if (isShipmozoAlreadyAssignedError(assignErrorMessage)) {
                    console.warn('[Shipmozo] Courier already assigned; continuing manifest.', {
                      order_number: order.order_number,
                      order_id: shipmozoOrderId,
                      message: assignErrorMessage,
                    })
                  } else {
                    throw assignError
                  }
                }
              } else {
                autoAssignResp = await autoAssignShipmozoOrder()
              }

              let scheduleResp: any = null
              try {
                scheduleResp = await shipmozo.schedulePickup({ order_id: shipmozoOrderId })
              } catch (scheduleError: any) {
                const scheduleErrorMessage = String(scheduleError?.message || '')
                if (isShipmozoPickupAlreadyScheduledError(scheduleErrorMessage)) {
                  console.warn('[Shipmozo] Pickup already scheduled; continuing manifest.', {
                    order_number: order.order_number,
                    order_id: shipmozoOrderId,
                    message: scheduleErrorMessage,
                  })
                } else {
                  throw scheduleError
                }
              }
              const detailResp = await shipmozo.getOrderDetail(shipmozoOrderId)
              const awbNumber = extractShipmozoAwbNumber(
                assignResp,
                autoAssignResp,
                scheduleResp,
                detailResp,
              )

              if (!awbNumber) {
                throw new HttpError(
                  502,
                  `Shipmozo did not return an AWB/LR number for order ${order.order_number}. Please check the order in Shipmozo and retry manifest.`,
                )
              }

              const uploadShipmozoDocumentFromUrl = async (
                rawUrl: unknown,
                opts: { folderKey: 'labels' | 'invoices'; filenamePrefix: 'label' | 'invoice' },
              ): Promise<string | null> => {
                if (typeof rawUrl !== 'string') return null
                const sourceUrl = rawUrl.trim()
                if (!sourceUrl || /^data:/i.test(sourceUrl)) return null
                if (!/^https?:\/\//i.test(sourceUrl)) return sourceUrl
                try {
                  const docResponse = await axios.get(sourceUrl, {
                    responseType: 'arraybuffer',
                    timeout: 60000,
                  })
                  const docBuffer = Buffer.from(docResponse.data)
                  if (!docBuffer.length) return sourceUrl

                  const { uploadUrl, key } = await presignUpload({
                    filename: `${opts.filenamePrefix}-${order.order_number || order.id}.pdf`,
                    contentType: 'application/pdf',
                    userId: order.user_id,
                    folderKey: opts.folderKey,
                  })
                  const putUrl = Array.isArray(uploadUrl) ? uploadUrl[0] : uploadUrl
                  await axios.put(putUrl, docBuffer, {
                    headers: { 'Content-Type': 'application/pdf' },
                    timeout: 60000,
                  })
                  const finalKey = Array.isArray(key) ? key[0] : key
                  if (typeof finalKey === 'string' && finalKey.trim()) return finalKey.trim()
                } catch (docErr: any) {
                  console.warn(
                    `⚠️ [Shipmozo] Failed to persist ${opts.filenamePrefix} document for order ${order.order_number}:`,
                    docErr?.message || docErr,
                  )
                }
                return sourceUrl
              }

              let labelToStore: string | null = null
              let invoiceToStore: string | null = null
              if (awbNumber) {
                try {
                  const labelResp = await shipmozo.getOrderLabel(String(awbNumber))
                  const labelRow = Array.isArray(labelResp?.data) ? labelResp.data[0] : null
                  const rawLabel =
                    labelRow?.label ?? labelRow?.label_url ?? labelRow?.label_link ?? null
                  const rawInvoice =
                    labelRow?.invoice ??
                    labelRow?.invoice_url ??
                    labelRow?.invoice_link ??
                    labelRow?.invoiceLabel ??
                    null

                  labelToStore = await uploadShipmozoDocumentFromUrl(rawLabel, {
                    folderKey: 'labels',
                    filenamePrefix: 'label',
                  })
                  invoiceToStore = await uploadShipmozoDocumentFromUrl(rawInvoice, {
                    folderKey: 'invoices',
                    filenamePrefix: 'invoice',
                  })

                  if (typeof labelToStore === 'string' && !labelToStore.trim()) {
                    labelToStore = null
                  }
                  if (typeof invoiceToStore === 'string' && !invoiceToStore.trim()) {
                    invoiceToStore = null
                  }
                } catch (labelErr: any) {
                  console.warn(
                    `⚠️ [Shipmozo] Label fetch failed for order ${order.order_number}:`,
                    labelErr?.message || labelErr,
                  )
                }
              }

              const pickedCourierName =
                extractShipmozoCourierName(assignResp, autoAssignResp, scheduleResp, detailResp) ||
                order.courier_partner ||
                'Shipmozo'

              await tx
                .update(b2c_orders)
                .set({
                  shipment_id: shipmozoOrderId,
                  awb_number: awbNumber ? String(awbNumber) : null,
                  courier_partner: pickedCourierName,
                  label: labelToStore,
                  invoice_link: invoiceToStore,
                  order_status: 'booked',
                  manifest_error: null,
                  updated_at: new Date(),
                })
                .where(eq(b2c_orders.id, order.id))

              order.shipment_id = shipmozoOrderId
              order.awb_number = awbNumber ? String(awbNumber) : null
              order.courier_partner = pickedCourierName
              if (labelToStore) order.label = labelToStore
              if (invoiceToStore) order.invoice_link = invoiceToStore
            }
          }

          const providerManifestIds =
            integrationType === 'ekart' ||
            integrationType === 'shiprocket' ||
            integrationType === 'truxcargo' ||
            integrationType === 'icarry'
              ? fetchedOrders
                  .map((order) =>
                    String(order.shipment_id || order.awb_number || order.order_number || '').trim(),
                  )
                  .filter(Boolean)
              : fetchedOrders
                  .map((order) => String(order.awb_number || '').trim())
                  .filter(Boolean)

          if (!providerManifestIds.length) {
            throw new Error(`No ${providerName} identifiers found for manifest generation`)
          }

          const providerDocumentByOrderId = new Map<
            string,
            { label?: string | null; invoice?: string | null; manifest?: string | null }
          >()

          const inferProviderDocumentContentType = (buffer: Buffer, fallback: string) => {
            const leadingText = buffer.subarray(0, 1024).toString('latin1')
            if (leadingText.includes('%PDF')) return 'application/pdf'
            if (
              buffer.length >= 8 &&
              buffer[0] === 0x89 &&
              buffer[1] === 0x50 &&
              buffer[2] === 0x4e &&
              buffer[3] === 0x47
            ) {
              return 'image/png'
            }
            if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
              return 'image/jpeg'
            }
            const trimmedText = buffer.subarray(0, 512).toString('utf8').trim().toLowerCase()
            if (
              trimmedText.startsWith('<!doctype') ||
              trimmedText.startsWith('<html') ||
              trimmedText.includes('<html') ||
              trimmedText.includes('cloudflare') ||
              trimmedText.includes('access denied')
            ) {
              return ''
            }

            const normalizedFallback = String(fallback || '').trim().toLowerCase()
            if (normalizedFallback.includes('image/')) return normalizedFallback
            return ''
          }

          const decodeBase64ProviderDocument = (value: string, fallbackContentType: string) => {
            const compact = value.replace(/\s+/g, '')
            if (compact.length < 80 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null

            try {
              const buffer = Buffer.from(compact, 'base64')
              if (!buffer.length) return null
              const contentType = inferProviderDocumentContentType(buffer, '')
              if (!contentType) return null
              return {
                buffer,
                contentType: contentType || fallbackContentType,
              }
            } catch {
              return null
            }
          }

          const getPdfDocumentReference = (value: unknown) => {
            if (typeof value !== 'string') return null
            const source = value.trim()
            if (!source) return null
            if (/^data:application\/pdf;base64,/i.test(source)) return source

            if (/^https?:\/\//i.test(source)) {
              const isR2Url =
                source.includes('.r2.cloudflarestorage.com') ||
                (process.env.R2_ENDPOINT ? source.startsWith(process.env.R2_ENDPOINT) : false)
              if (!isR2Url) return null
            }

            return /\.pdf(?:$|\?)/i.test(source) ? source : null
          }

          const persistProviderDocument = async (
            rawValue: unknown,
            order: any,
            opts: {
              folderKey: 'labels' | 'invoices' | 'manifests'
              filenamePrefix: 'label' | 'invoice' | 'manifest'
              fallbackContentType?: string
            },
          ): Promise<string | null> => {
            if (typeof rawValue !== 'string') return null
            const source = rawValue.trim()
            if (!source) return null

            const base64Document = decodeBase64ProviderDocument(
              source,
              opts.fallbackContentType || 'application/pdf',
            )

            if (!/^data:/i.test(source) && !/^https?:\/\//i.test(source) && !base64Document) {
              return source
            }

            try {
              let documentBuffer: Buffer | null = null
              let contentType = opts.fallbackContentType || 'application/pdf'

              if (base64Document) {
                documentBuffer = base64Document.buffer
                contentType = base64Document.contentType
              } else if (/^data:/i.test(source)) {
                const match = source.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/i)
                if (!match) return null
                contentType = match[1] || contentType
                documentBuffer = match[2]
                  ? Buffer.from(match[3], 'base64')
                  : Buffer.from(decodeURIComponent(match[3]), 'utf8')
                contentType = inferProviderDocumentContentType(documentBuffer, contentType)
              } else {
                const docResponse = await axios.get(source, {
                  responseType: 'arraybuffer',
                  timeout: 60000,
                })
                documentBuffer = Buffer.from(docResponse.data)
                const responseContentType = String(docResponse.headers?.['content-type'] || '').trim()
                if (responseContentType) contentType = responseContentType
                contentType = inferProviderDocumentContentType(documentBuffer, contentType)
              }

              if (!documentBuffer?.length) return null
              if (!contentType) {
                console.warn(
                  `[Manifest] ${opts.filenamePrefix} document for order ${order.order_number} was not a PDF/image; skipping provider document.`,
                )
                return null
              }

              const extension = contentType.includes('png')
                ? 'png'
                : contentType.includes('jpeg') || contentType.includes('jpg')
                  ? 'jpg'
                  : 'pdf'
              const { uploadUrl, key } = await presignUpload({
                filename: `${opts.filenamePrefix}-${order.order_number || order.id}.${extension}`,
                contentType,
                userId: order.user_id,
                folderKey: opts.folderKey,
              })
              const putUrl = Array.isArray(uploadUrl) ? uploadUrl[0] : uploadUrl
              await axios.put(putUrl, documentBuffer, {
                headers: { 'Content-Type': contentType },
                timeout: 60000,
              })
              const finalKey = Array.isArray(key) ? key[0] : key
              return typeof finalKey === 'string' && finalKey.trim() ? finalKey.trim() : null
            } catch (docErr: any) {
              console.warn(
                `⚠️ [Manifest] Failed to persist ${opts.filenamePrefix} document for order ${order.order_number}:`,
                docErr?.message || docErr,
              )
              return null
            }
          }

          if (integrationType === 'ekart') {
            const ekart = new EkartService()
            await ekart.generateManifest(providerManifestIds)
          } else if (integrationType === 'xpressbees') {
            const xpressbees = new XpressbeesService()
            await xpressbees.generateManifest(providerManifestIds)
          } else if (integrationType === 'quickpost') {
            const service = new QuickpostService()
            const awbs = fetchedOrders.map((order) => String(order.awb_number || '').trim()).filter(Boolean)
            if (awbs.length !== fetchedOrders.length) throw new HttpError(400, 'Every order needs an AWB before manifesting')
            const manifestResult = await service.manifest(awbs)
            if (manifestResult?.success === false) throw new HttpError(502, 'Courier manifest request failed')
            const results = Array.isArray(manifestResult?.results) ? manifestResult.results : []
            if (results.length && awbs.some((awb) => !results.some((result: any) =>
              String(result.awb || '').trim() === awb && String(result.manifest || '').trim()))) {
              throw new HttpError(502, 'Courier manifest is incomplete for selected orders')
            }
          } else if (integrationType === 'shiprocket') {
            const shiprocket = new ShiprocketCourierService()
            const shipmentIds = providerManifestIds
              .map((id) => Number(id))
              .filter((id) => Number.isFinite(id) && id > 0)
            if (!shipmentIds.length) {
              throw new HttpError(400, 'No valid Shiprocket shipment IDs found for manifest.')
            }
            try {
              await Promise.all(
                shipmentIds.map((shipmentId) =>
                  shiprocket.generatePickup({ shipment_id: [shipmentId] }),
                ),
              )
            } catch (pickupErr: any) {
              const pickupMessage = String(pickupErr?.message || '').toLowerCase()
              if (
                !pickupMessage.includes('already') &&
                !pickupMessage.includes('pickup') &&
                !pickupMessage.includes('generated')
              ) {
                throw pickupErr
              }
              console.warn('⚠️ [Shiprocket] Pickup already generated or accepted; continuing manifest', {
                shipment_ids: shipmentIds,
                message: pickupErr?.message || pickupErr,
              })
            }

            const manifestResp = await shiprocket.generateManifest({ shipment_id: shipmentIds })
            const manifestMessage = String(manifestResp?.message || '').toLowerCase()
            if (
              manifestMessage.includes('not generated') ||
              manifestResp?.status === false ||
              manifestResp?.success === false
            ) {
              throw new HttpError(
                400,
                manifestResp?.message || 'Shiprocket manifest was not generated for the selected shipments.',
              )
            }

            let printedManifestUrl: string | null = null
            try {
              const orderIds = fetchedOrders
                .map((order) => Number(order.order_id || 0))
                .filter((id) => Number.isFinite(id) && id > 0)
              const printManifestResp = await shiprocket.printManifest(
                orderIds.length ? { order_ids: orderIds } : { shipment_id: shipmentIds },
              )
              printedManifestUrl = extractShiprocketDocumentUrl(printManifestResp, [
                'manifest_url',
                'manifest',
                'download_url',
                'url',
              ])
            } catch (printErr: any) {
              console.warn('⚠️ [Shiprocket] Manifest print URL fetch failed:', printErr?.message || printErr)
            }

            for (const order of fetchedOrders) {
              const shipmentId = Number(order.shipment_id || 0)
              if (!Number.isFinite(shipmentId) || shipmentId <= 0) continue
              const docs: { label?: string | null; invoice?: string | null; manifest?: string | null } = {
                manifest: printedManifestUrl,
              }
              try {
                const labelResp = await shiprocket.generateLabel({ shipment_id: [shipmentId] })
                docs.label = extractShiprocketDocumentUrl(labelResp, [
                  'label_url',
                  'label',
                  'download_url',
                  'url',
                ])
              } catch (labelErr: any) {
                console.warn(
                  `⚠️ [Shiprocket] Label generation failed for order ${order.order_number}:`,
                  labelErr?.message || labelErr,
                )
              }
              try {
                const invoiceOrderId = Number(order.order_id || 0)
                const invoiceResp = await shiprocket.generateInvoice({
                  ids: [Number.isFinite(invoiceOrderId) && invoiceOrderId > 0 ? invoiceOrderId : shipmentId],
                })
                docs.invoice = extractShiprocketDocumentUrl(invoiceResp, [
                  'invoice_url',
                  'invoice',
                  'download_url',
                  'url',
                ])
              } catch (invoiceErr: any) {
                console.warn(
                  `⚠️ [Shiprocket] Invoice print failed for order ${order.order_number}:`,
                  invoiceErr?.message || invoiceErr,
                )
              }
              providerDocumentByOrderId.set(String(order.id), docs)
            }
          } else if (integrationType === 'truxcargo') {
            const truxcargo = new TruxcargoService()
            for (const order of fetchedOrders) {
              let awbNumber = String(order.awb_number || '').trim()

              if (!awbNumber) {
                const pickup = normalizeDetails(order.pickup_details)
                const requestedCourierId = String(
                  pickup?.truxcargo_requested_courier_id || order.courier_id || '',
                ).trim()
                if (!requestedCourierId) {
                  throw new HttpError(
                    400,
                    `Truxcargo manifest failed for order ${order.order_number}: courier_id is missing.`,
                  )
                }

                const remoteOrderId = buildTruxcargoRemoteOrderId(order.order_number)
                const createPayload = await buildTruxcargoOrderPayload(truxcargo, {
                  orderNumber: String(order.order_number || '').trim(),
                  remoteOrderId,
                  courierId: requestedCourierId,
                  pickup,
                  pickupLocationId: order.pickup_location_id,
                  consignee: {
                    name: order.buyer_name,
                    phone: order.buyer_phone,
                    address: order.address,
                    city: order.city,
                    state: order.state,
                    pincode: order.pincode,
                  },
                  paymentType: order.order_type,
                  orderAmount: order.order_amount,
                  isInsurance: order.is_insurance,
                  orderItems: Array.isArray(order.products) ? order.products : [],
                  packageWeight: order.weight,
                  packageLength: order.length,
                  packageBreadth: order.breadth,
                  packageHeight: order.height,
                })

                const { response: createOrderResp, expectedOrderIds } =
                  await createTruxcargoOrderWithRecovery({
                    truxcargo,
                    payload: createPayload,
                    remoteOrderId,
                    merchantOrderNumber: String(order.order_number || '').trim(),
                    courierId: requestedCourierId,
                  })

                const finalTruxPayload = resolveTruxcargoCreatedShipment(
                  createOrderResp,
                  expectedOrderIds,
                )
                if (!finalTruxPayload) {
                  throw new HttpError(
                    502,
                    `Truxcargo did not return an AWB tied to order ${order.order_number}.`,
                  )
                }

                const identifiers = extractTruxcargoShipmentIdentifiers(finalTruxPayload)
                awbNumber = identifiers.awb
                if (!awbNumber) {
                  throw new HttpError(
                    502,
                    `Truxcargo did not return a waybill/AWB for order ${order.order_number}.`,
                  )
                }

                const updatePayload: Record<string, any> = {
                  shipment_id: identifiers.shipmentId || awbNumber,
                  awb_number: awbNumber,
                  courier_partner: identifiers.courierName || order.courier_partner || 'Truxcargo',
                  manifest_error: null,
                  updated_at: new Date(),
                }
                if (identifiers.sortCode) updatePayload.sort_code = identifiers.sortCode
                if (identifiers.courierCost) updatePayload.courier_cost = identifiers.courierCost

                const persistedCreateLabel = await persistProviderDocument(identifiers.label, order, {
                  folderKey: 'labels',
                  filenamePrefix: 'label',
                  fallbackContentType: /^data:image\//i.test(String(identifiers.label || ''))
                    ? 'image/png'
                    : 'application/pdf',
                })
                const persistedCreateManifest = await persistProviderDocument(
                  identifiers.manifest,
                  order,
                  {
                    folderKey: 'manifests',
                    filenamePrefix: 'manifest',
                    fallbackContentType: /^data:image\//i.test(String(identifiers.manifest || ''))
                      ? 'image/png'
                      : 'application/pdf',
                  },
                )
                if (persistedCreateLabel) updatePayload.label = persistedCreateLabel
                if (persistedCreateManifest) updatePayload.manifest = persistedCreateManifest

                await tx.update(b2c_orders).set(updatePayload).where(eq(b2c_orders.id, order.id))

                order.shipment_id = updatePayload.shipment_id
                order.awb_number = awbNumber
                order.courier_partner = updatePayload.courier_partner
                if (identifiers.sortCode) order.sort_code = identifiers.sortCode
                if (identifiers.courierCost) order.courier_cost = identifiers.courierCost
                if (persistedCreateLabel) order.label = persistedCreateLabel
                if (persistedCreateManifest) order.manifest = persistedCreateManifest

                if (persistedCreateLabel || persistedCreateManifest) {
                  providerDocumentByOrderId.set(String(order.id), {
                    label: persistedCreateLabel,
                    invoice: null,
                    manifest: persistedCreateManifest,
                  })
                }
              }

              try {
                const packagingResp = await truxcargo.createPackagingSlip({
                  waybill: awbNumber,
                  order_id: String(order.shipment_id || order.order_number || '').trim(),
                })
                const packagingData = packagingResp?.data ?? packagingResp
                const packagingLabel =
                  packagingData?.label || packagingData?.label_url || packagingData?.label_link || null
                const packagingInvoice =
                  packagingData?.invoice || packagingData?.invoice_url || packagingData?.invoice_link || null
                const packagingUrl =
                  packagingData?.label ||
                  packagingData?.label_url ||
                  packagingData?.label_link ||
                  packagingData?.invoice ||
                  packagingData?.invoice_url ||
                  packagingData?.invoice_link ||
                  null
                if (typeof packagingUrl === 'string' && packagingUrl.trim()) {
                  const persistedLabel = await persistProviderDocument(packagingLabel, order, {
                    folderKey: 'labels',
                    filenamePrefix: 'label',
                    fallbackContentType: /^data:image\//i.test(String(packagingLabel || ''))
                      ? 'image/png'
                      : 'application/pdf',
                  })
                  const persistedInvoice = await persistProviderDocument(packagingInvoice, order, {
                    folderKey: 'invoices',
                    filenamePrefix: 'invoice',
                    fallbackContentType: 'application/pdf',
                  })
                  const persistedManifest = await persistProviderDocument(packagingUrl, order, {
                    folderKey: 'manifests',
                    filenamePrefix: 'manifest',
                    fallbackContentType: /^data:image\//i.test(packagingUrl)
                      ? 'image/png'
                      : 'application/pdf',
                  })
                  const existingManifestValue = String(order.manifest || '').trim()
                  if (!existingManifestValue && persistedManifest) {
                    order.manifest = persistedManifest
                  }
                  const existingDocs = providerDocumentByOrderId.get(String(order.id)) || {}
                  providerDocumentByOrderId.set(String(order.id), {
                    label: persistedLabel || existingDocs.label || null,
                    invoice: persistedInvoice || existingDocs.invoice || null,
                    manifest: persistedManifest || existingDocs.manifest || null,
                  })
                }
              } catch (truxManifestErr: any) {
                console.warn(
                  `⚠️ [Truxcargo] Packaging slip generation failed for order ${order.order_number}:`,
                  truxManifestErr?.message || truxManifestErr,
                )
              }
            }
          } else if (integrationType === 'icarry') {
            const icarry = new IcarryService()
            for (const order of fetchedOrders) {
              let pendingIcarryShipmentId = toPositiveIntegerOrNull(order.shipment_id)
              if (!pendingIcarryShipmentId) {
                const pickup = normalizeDetails(order.pickup_details)
                const requestedCourierId = String(
                  pickup?.icarry_requested_courier_id || order.courier_id || '',
                ).trim()
                const pickupAddressId = await resolveOrCreateIcarryPickupAddressId({
                  explicitCandidate: null,
                  pickupDetails: pickup,
                  orderRef: order.order_number,
                })

                if (!pickupAddressId) {
                  throw new HttpError(
                    400,
                    `iCarry manifest failed for order ${order.order_number}: pickup_address_id is missing.`,
                  )
                }
                if (!requestedCourierId) {
                  throw new HttpError(
                    400,
                    `iCarry manifest failed for order ${order.order_number}: courier_id is missing.`,
                  )
                }

                const products = Array.isArray(order.products) ? order.products : []
                const firstItem = products[0] || {}
                const itemDescription =
                  String(firstItem?.name || firstItem?.productName || 'Parcel').trim() || 'Parcel'
                const orderValue = Number(order.order_amount ?? 0) > 0 ? Number(order.order_amount) : 1
                const shipmentWeightKg = normalizeWeightToKg(order.weight ?? 0)
                const packageDimensions = {
                  length: Number(order.length ?? 1) || 1,
                  breadth: Number(order.breadth ?? 1) || 1,
                  height: Number(order.height ?? 1) || 1,
                  unit: 'cm' as const,
                }
                const packageWeight = {
                  weight: Math.max(1, Math.round(shipmentWeightKg * 1000)),
                  unit: 'gm' as const,
                }
                const consigneePhone = String(order.buyer_phone || '').replace(/\D/g, '')
                const destinationCountryCode = normalizeCountryIso2(order.country)
                const parcelType =
                  String(order.order_type || '').toLowerCase() === 'cod' ? 'COD' : 'Prepaid'
                const isInternalIcarryCourierSeed =
                  requestedCourierId === '9101' || requestedCourierId === '9102'

                let createOrderResp: any
                if (destinationCountryCode === 'IN') {
                  createOrderResp = await icarry.bookDomesticShipment({
                    endpoint:
                      String(pickup?.icarry_manifest_endpoint || '').toLowerCase() === 'air' ||
                      requestedCourierId === '9102'
                        ? 'air'
                        : 'surface',
                    pickup_address_id: pickupAddressId,
                    courier_id: isInternalIcarryCourierSeed ? undefined : requestedCourierId,
                    client_order_id: order.order_number,
                    parcel: {
                      type: parcelType,
                      value: orderValue,
                      contents: itemDescription,
                      dimensions: packageDimensions,
                      weight: packageWeight,
                    },
                    consignee: {
                      name: order.buyer_name || 'Customer',
                      mobile: consigneePhone,
                      address: order.address || '',
                      city: order.city || '',
                      pincode: order.pincode || '',
                      state: resolveIndianStateCode(order.state),
                      country: 'IN',
                    },
                  })
                } else {
                  if (String(order.order_type || '').toLowerCase() === 'cod') {
                    throw new HttpError(
                      400,
                      `iCarry manifest failed for order ${order.order_number}: international COD is not supported.`,
                    )
                  }
                  createOrderResp = await icarry.bookInternationalShipment({
                    pickup_address_id: pickupAddressId,
                    courier_id: requestedCourierId,
                    client_order_id: order.order_number,
                    parcel: {
                      type: 'Prepaid' as const,
                      value: orderValue,
                      currency: 'INR' as const,
                      contents: itemDescription,
                      dimensions: packageDimensions,
                      weight: packageWeight,
                    },
                    consignee: {
                      name: order.buyer_name || 'Customer',
                      mobile: consigneePhone,
                      address: order.address || '',
                      city: order.city || '',
                      pincode: order.pincode || '',
                      state: order.state || '',
                      country_code: destinationCountryCode,
                    },
                  } as any)
                }

                const createIdentifiers = extractIcarryShipmentIdentifiers(createOrderResp)
                pendingIcarryShipmentId = toPositiveIntegerOrNull(createIdentifiers.shipmentId)
                if (!pendingIcarryShipmentId) {
                  throw new HttpError(
                    502,
                    `iCarry did not return a numeric shipment_id for order ${order.order_number}.`,
                  )
                }

                let trackResp: any = null
                let labelResp: any = null
                try {
                  trackResp = await icarry.trackShipment({ shipment_id: pendingIcarryShipmentId })
                } catch (trackErr: any) {
                  console.warn(
                    `âš ï¸ [iCarry] Tracking sync failed for order ${order.order_number}:`,
                    trackErr?.message || trackErr,
                  )
                }
                try {
                  labelResp = await icarry.printShipmentLabel({ shipment_id: pendingIcarryShipmentId })
                } catch (labelErr: any) {
                  console.warn(
                    `âš ï¸ [iCarry] Label generation failed for order ${order.order_number}:`,
                    labelErr?.message || labelErr,
                  )
                }

                const trackIdentifiers = extractIcarryShipmentIdentifiers(trackResp)
                const labelIdentifiers = extractIcarryShipmentIdentifiers(labelResp)
                const awbNumber =
                  trackIdentifiers.awb ||
                  labelIdentifiers.awb ||
                  createIdentifiers.awb ||
                  String(pendingIcarryShipmentId)
                const rawLabel = labelIdentifiers.label || createIdentifiers.label
                const persistedLabel = await persistProviderDocument(rawLabel, order, {
                  folderKey: 'labels',
                  filenamePrefix: 'label',
                  fallbackContentType: /^https?:\/\/.*\.(png|jpe?g)(?:\?|$)/i.test(String(rawLabel || ''))
                    ? 'image/png'
                    : 'application/pdf',
                })
                const persistedPdfLabel = getPdfDocumentReference(persistedLabel)
                const courierName =
                  trackIdentifiers.courierName ||
                  labelIdentifiers.courierName ||
                  createIdentifiers.courierName ||
                  order.courier_partner ||
                  'iCarry'
                const sortCode =
                  labelIdentifiers.sortCode || trackIdentifiers.sortCode || createIdentifiers.sortCode || null
                const courierCost =
                  createIdentifiers.courierCost || trackIdentifiers.courierCost || labelIdentifiers.courierCost

                const updatePayload: Record<string, any> = {
                  shipment_id: String(pendingIcarryShipmentId),
                  awb_number: awbNumber,
                  courier_partner: courierName,
                  pickup_details: {
                    ...pickup,
                    ...(pickupAddressId ? { icarry_pickup_address_id: pickupAddressId } : {}),
                    ...(requestedCourierId ? { icarry_requested_courier_id: requestedCourierId } : {}),
                  },
                  manifest_error: null,
                  updated_at: new Date(),
                }
                if (persistedPdfLabel) updatePayload.label = persistedPdfLabel
                if (sortCode) updatePayload.sort_code = String(sortCode)
                if (courierCost) updatePayload.courier_cost = courierCost

                await tx.update(b2c_orders).set(updatePayload).where(eq(b2c_orders.id, order.id))

                order.shipment_id = String(pendingIcarryShipmentId)
                order.awb_number = awbNumber
                order.courier_partner = courierName
                if (persistedPdfLabel) order.label = persistedPdfLabel
                if (sortCode) order.sort_code = String(sortCode)

                providerDocumentByOrderId.set(String(order.id), {
                  label: persistedPdfLabel,
                  invoice: null,
                  manifest: createIdentifiers.manifest || labelIdentifiers.manifest || null,
                })
                continue
              }

              const shipmentId = String(order.shipment_id || '').trim()
              if (!shipmentId) {
                console.warn(`⚠️ [iCarry] Missing shipment_id for order ${order.order_number}; skipping provider docs.`)
                continue
              }

              try {
                const trackResp = await icarry.trackShipment({ shipment_id: shipmentId })
                const labelResp = await icarry.printShipmentLabel({ shipment_id: shipmentId })
                const labelData = labelResp?.data ?? labelResp
                const labelIdentifiers = extractIcarryShipmentIdentifiers(labelResp)
                const rawLabel =
                  labelIdentifiers.label ||
                  labelData?.label ||
                  labelData?.label_url ||
                  labelData?.label_link ||
                  labelData?.label_pdf ||
                  labelData?.label_pdf_url ||
                  labelData?.pdf ||
                  labelData?.pdf_url ||
                  labelData?.shipping_label ||
                  labelData?.shipping_label_url ||
                  labelData?.barcode_img ||
                  null

                const persistedLabel = await persistProviderDocument(rawLabel, order, {
                  folderKey: 'labels',
                  filenamePrefix: 'label',
                  fallbackContentType: /^https?:\/\/.*\.(png|jpe?g)(?:\?|$)/i.test(String(rawLabel || ''))
                    ? 'image/png'
                    : 'application/pdf',
                })
                const persistedPdfLabel = getPdfDocumentReference(persistedLabel)

                const trackData = trackResp?.data ?? trackResp
                const trackIdentifiers = extractIcarryShipmentIdentifiers(trackResp)
                if (trackData?.courier_name && !order.courier_partner) {
                  order.courier_partner = String(trackData.courier_name)
                }
                const nextAwb =
                  trackIdentifiers.awb ||
                  labelIdentifiers.awb ||
                  String(order.awb_number || '').trim() ||
                  shipmentId
                const sortCode = labelData?.sort_code ?? null
                if (sortCode || nextAwb !== String(order.awb_number || '').trim()) {
                  await tx
                    .update(b2c_orders)
                    .set({
                      ...(sortCode ? { sort_code: String(sortCode) } : {}),
                      ...(nextAwb ? { awb_number: nextAwb } : {}),
                      updated_at: new Date(),
                    })
                    .where(eq(b2c_orders.id, order.id))
                  if (sortCode) order.sort_code = String(sortCode)
                  if (nextAwb) order.awb_number = nextAwb
                }

                providerDocumentByOrderId.set(String(order.id), {
                  label: persistedPdfLabel,
                  invoice: null,
                  manifest: null,
                })
              } catch (icarryManifestErr: any) {
                console.warn(
                  `⚠️ [iCarry] Tracking/label sync failed for order ${order.order_number}:`,
                  icarryManifestErr?.message || icarryManifestErr,
                )
              }
            }
          }

          const pickupDetails = normalizeDetails(fetchedOrders[0]?.pickup_details)

          const createManifestCard = (order: any) => ({
            width: '48%',
            margin: [0, 0, 0, 12],
            stack: [
              {
                canvas: [
                  {
                    type: 'rect',
                    x: 0,
                    y: 0,
                    w: 245,
                    h: 118,
                    r: 8,
                    lineColor: '#d8deee',
                    fillColor: '#fbfcff',
                    lineWidth: 1,
                  },
                ],
              },
              {
                margin: [12, -108, 12, 0],
                stack: [
                  {
                    columns: [
                      {
                        text: order.order_number ?? '-',
                        bold: true,
                        fontSize: 11,
                        color: '#1f2a44',
                      },
                      {
                        text: (order.order_type ?? '').toUpperCase() || '-',
                        fontSize: 8,
                        bold: true,
                        color: '#4c67a1',
                        alignment: 'right',
                      },
                    ],
                  },
                  {
                    text: `AWB: ${order.awb_number ?? '-'}`,
                    fontSize: 9,
                    color: '#42506b',
                    margin: [0, 6, 0, 0],
                  },
                  {
                    text: `Consignee: ${order.buyer_name ?? '-'}`,
                    fontSize: 9,
                    color: '#42506b',
                    margin: [0, 4, 0, 0],
                  },
                  {
                    columns: [
                      {
                        text: `Pincode: ${order.pincode ?? '-'}`,
                        fontSize: 9,
                        color: '#42506b',
                      },
                      {
                        text: `Weight: ${Number(order.weight ?? 0).toFixed(0)} g`,
                        fontSize: 9,
                        color: '#42506b',
                        alignment: 'right',
                      },
                    ],
                    margin: [0, 4, 0, 0],
                  },
                  {
                    text: `City: ${order.city ?? '-'}${order.state ? `, ${order.state}` : ''}`,
                    fontSize: 9,
                    color: '#42506b',
                    margin: [0, 4, 0, 0],
                  },
                  {
                    text: `Address: ${order.address ?? '-'}`,
                    fontSize: 8,
                    color: '#667085',
                    margin: [0, 8, 0, 0],
                  },
                ],
              },
            ],
          })

          const manifestCards = fetchedOrders.reduce((rows: any[], order, index) => {
            if (index % 2 === 0) {
              rows.push({
                columns: [
                  createManifestCard(order),
                  fetchedOrders[index + 1]
                    ? createManifestCard(fetchedOrders[index + 1])
                    : { width: '48%', text: '' },
                ],
                columnGap: 12,
              })
            }
            return rows
          }, [])

          const printer = new PdfPrinter(pdfFonts)
          const manifestBranding = await loadManifestBranding()
          const docDefinition: any = {
            defaultStyle: { font: 'Helvetica' },
            pageSize: 'A4',
            pageMargins: [30, 40, 30, 40],
            ...(manifestBranding.images ? { images: manifestBranding.images } : {}),
            content: [
              manifestBranding.header,
              {
                columns: [
                  {
                    stack: [
                      { text: `Generated On: ${new Date().toLocaleString()}`, fontSize: 9 },
                      {
                        text: `Total Shipments: ${fetchedOrders.length}`,
                        fontSize: 9,
                        margin: [0, 4, 0, 0],
                      },
                    ],
                  },
                  {
                    stack: [
                      {
                        text: `User ID: ${fetchedOrders[0].user_id}`,
                        fontSize: 9,
                        alignment: 'right',
                      },
                      {
                        text: `Pickup Location: ${pickupDetails?.warehouse_name ?? '-'}`,
                        fontSize: 9,
                        alignment: 'right',
                        margin: [0, 4, 0, 0],
                      },
                    ],
                  },
                ],
                margin: [0, 0, 0, 12],
              },
              {
                text: 'Shipments',
                fontSize: 11,
                bold: true,
                color: '#24324d',
                margin: [0, 0, 0, 10],
              },
              ...manifestCards,
            ],
          }

          const pdfDoc = printer.createPdfKitDocument(docDefinition)
          const chunks: Buffer[] = []
          const pdfBuffer = await new Promise<Buffer>((resolve, reject) => {
            pdfDoc.on('data', (chunk) => chunks.push(chunk))
            pdfDoc.on('end', () => resolve(Buffer.concat(chunks)))
            pdfDoc.on('error', (err) => reject(err))
            pdfDoc.end()
          })

          let manifestKey: string
          let manifestDownloadUrl: string | null
          try {
            const { uploadUrl, key } = await presignUpload({
              filename: `manifest-${integrationType}-${Date.now()}.pdf`,
              contentType: 'application/pdf',
              userId: fetchedOrders[0].user_id,
              folderKey: 'manifests',
            })
            const putUrl = Array.isArray(uploadUrl) ? uploadUrl[0] : uploadUrl
            await axios.put(putUrl, pdfBuffer, {
              headers: { 'Content-Type': 'application/pdf' },
              timeout: 60000,
            })
            manifestKey = Array.isArray(key) ? key[0] : key
            const signedManifestUrl = await presignDownload(manifestKey)
            manifestDownloadUrl = Array.isArray(signedManifestUrl)
              ? (signedManifestUrl[0] ?? null)
              : signedManifestUrl
          } catch (manifestUploadErr: any) {
            const message = String(manifestUploadErr?.message || '')
            console.warn(
              `⚠️ [Manifest] Storage unavailable; using inline generated manifest PDF for ${integrationType}.`,
            )
            if (message) console.warn('[Manifest] Storage upload error:', message)
            manifestKey = `data:application/pdf;base64,${pdfBuffer.toString('base64')}`
            manifestDownloadUrl = manifestKey
          }
          const manifestWarnings: string[] = []
          const invoiceResults = await Promise.allSettled(
            fetchedOrders.map((order) =>
              generateInvoiceForOrder(order).catch((err) => {
                console.error(
                  `❌ [Manifest] Invoice generation failed for order ${order.order_number}:`,
                  err?.message || err,
                )
                return null
              }),
            ),
          )

          const orderUpdatePromises = fetchedOrders.map(async (order, index) => {
            const [freshOrder] = await tx
              .select()
              .from(b2c_orders)
              .where(eq(b2c_orders.id, order.id))

            if (!freshOrder) {
              console.warn(`âš ï¸ ${providerName} order ${order.order_number} not found in database`)
              return
            }

            const preferPlatformGeneratedLabel =
              integrationType === 'icarry' || integrationType === 'truxcargo' || integrationType === 'quickpost'
            const existingPdfLabel = getPdfDocumentReference(freshOrder.label)
            const providerDocuments = providerDocumentByOrderId.get(String(freshOrder.id))
            const providerPdfLabel = getPdfDocumentReference(providerDocuments?.label)
            let nextLabel = preferPlatformGeneratedLabel ? null : existingPdfLabel
            if (!nextLabel && providerPdfLabel) {
              nextLabel = providerPdfLabel
            }
            if ((preferPlatformGeneratedLabel || !nextLabel) && freshOrder.awb_number) {
              try {
                const generatedLabel = await generateLabelForOrder(freshOrder, freshOrder.user_id, tx)
                if (generatedLabel && typeof generatedLabel === 'string' && generatedLabel.trim()) {
                  nextLabel = generatedLabel.trim()
                }
              } catch (labelErr: any) {
                console.warn(
                  `⚠️ [Manifest] Label generation failed for order ${freshOrder.order_number}:`,
                  labelErr?.message || labelErr,
                )
              }
            }
            if (!nextLabel) {
              nextLabel = existingPdfLabel || providerPdfLabel
            }

            let normalizedLabel: string | null = null
            if (typeof nextLabel === 'string' && nextLabel.trim()) {
              normalizedLabel = normalizeToR2Key(nextLabel.trim())
            }

            const invoiceResult =
              invoiceResults[index]?.status === 'fulfilled'
                ? (invoiceResults[index]?.value as
                    | {
                        key: string
                        invoiceNumber?: string
                        invoiceDate?: string
                        invoiceAmount?: number
                      }
                    | null)
                : null
            const normalizedInvoice =
              invoiceResult?.key && invoiceResult.key.trim()
                ? normalizeToR2Key(invoiceResult.key.trim())
                : providerDocuments?.invoice
                  ? normalizeToR2Key(providerDocuments.invoice)
                  : null

            const updatePayload: Record<string, any> = {
              order_status: 'pickup_initiated',
              updated_at: new Date(),
            }
            const generatedManifestKey = normalizeToR2Key(manifestKey)
            const providerManifestKey = normalizeToR2Key(providerDocuments?.manifest)
            const preferGeneratedManifest =
              integrationType === 'truxcargo' || integrationType === 'icarry'
            const normalizedManifestKey = preferGeneratedManifest
              ? generatedManifestKey || providerManifestKey
              : providerManifestKey || generatedManifestKey
            if (normalizedManifestKey) updatePayload.manifest = normalizedManifestKey
            if (normalizedLabel) updatePayload.label = normalizedLabel
            if (normalizedInvoice) {
              updatePayload.invoice_link = normalizedInvoice
              updatePayload.invoice_number = invoiceResult?.invoiceNumber ?? undefined
              updatePayload.invoice_date = invoiceResult?.invoiceDate ?? undefined
              updatePayload.invoice_amount = invoiceResult?.invoiceAmount ?? undefined
            }

            await tx
              .update(b2c_orders)
              .set(updatePayload)
              .where(eq(b2c_orders.id, freshOrder.id))

            await debitManifestSuccessChargeIfNeeded({ tx, order: freshOrder })
          })

          await Promise.all(orderUpdatePromises)

          const uniqueWarnings = Array.from(new Set(manifestWarnings))

          return {
            manifest_id: manifestKey,
            manifest_url: manifestDownloadUrl,
            manifest_key: manifestKey,
            warnings: uniqueWarnings.length > 0 ? uniqueWarnings : undefined,
          }
        }

        if (integrationType !== 'delhivery') {
          throw new Error('Only Delhivery is supported for manifest generation')
        }

        async function resolveManifestUrl(value: string | null): Promise<string | null> {
          if (!value) return null
          if (/^https?:\/\//i.test(value)) return value
          try {
            const signed = await presignDownload(value)
            return Array.isArray(signed) ? (signed[0] ?? null) : signed
          } catch (err) {
            console.error('âš ï¸ Failed to presign manifest URL:', err)
            return null
          }
        }

        // Helper function to normalize URLs to R2 keys
        // Ensures we always store R2 keys (not full Cloudflare URLs) in the database
        function normalizeToR2Key(value: string | null | undefined): string | null {
          if (!value || typeof value !== 'string' || !value.trim()) {
            return null
          }

          const trimmed = value.trim()

          // Inline data URIs are document payloads, not durable storage keys.
          // They may be returned in the API response when storage is unavailable,
          // but writing them into order rows can exceed live DB column limits.
          if (/^data:/i.test(trimmed)) {
            return null
          }

          // If it's already a key (doesn't start with http), return as-is
          if (!/^https?:\/\//i.test(trimmed)) {
            return trimmed
          }

          // If it's a URL, try to extract the R2 key
          try {
            const url = new URL(trimmed)
            const pathParts = url.pathname.split('/').filter(Boolean)
            const bucket = getBucketName()

            // Check if it's an R2 URL with our bucket
            if (pathParts.includes(bucket)) {
              const bucketIndex = pathParts.indexOf(bucket)
              if (bucketIndex !== -1 && bucketIndex < pathParts.length - 1) {
                const key = pathParts.slice(bucketIndex + 1).join('/')
                console.log(`ðŸ”„ Extracted R2 key from URL: ${key}`)
                return key
              }
            }

            // Check if it's an R2 endpoint URL format
            if (process.env.R2_ENDPOINT && trimmed.startsWith(process.env.R2_ENDPOINT)) {
              if (pathParts.length > 1) {
                // Skip bucket name (first part) and get the rest as key
                const key = pathParts.slice(1).join('/')
                console.log(`ðŸ”„ Extracted R2 key from endpoint URL: ${key}`)
                return key
              }
            }

            // If we can't extract a key, it's an external URL - log warning
            console.warn(
              `âš ï¸ Could not extract R2 key from URL, treating as external URL: ${trimmed}`,
            )
            return null // Don't store external URLs as keys
          } catch (err) {
            console.error(`âŒ Failed to parse URL for key extraction: ${trimmed}`, err)
            return null
          }
        }

        // Helper function to generate invoice for an order
        async function generateInvoiceForOrder(
          order: any,
        ): Promise<
          | {
              key: string
              invoiceNumber: string
              invoiceDate: string
              invoiceAmount: number
            }
          | null
        > {
          try {
            console.log(
              `ðŸ§¾ [Manifest] Generating invoice for order ${order.order_number} (ID: ${order.id})`,
            )

            // Use db instead of tx since this runs after transaction completes
            const [prefs] = await db
              .select()
              .from(invoicePreferences)
              .where(eq(invoicePreferences.userId, order.user_id))

            // ðŸ”¹ Fetch user profile for company details
            const [user] = await db
              .select({
                companyName: sql<string>`(${userProfiles.companyInfo} ->> 'brandName')`,
                companyGST: sql<string>`(${userProfiles.companyInfo} ->> 'companyGst')`,
                supportEmail: sql<string>`(${userProfiles.companyInfo} ->> 'companyEmail')`,
                supportPhone: sql<string>`(${userProfiles.companyInfo} ->> 'companyContactNumber')`,
                brandName: sql<string>`(${userProfiles.companyInfo} ->> 'brandName')`,
                companyLogo: sql<string>`(${userProfiles.companyInfo} ->> 'companyLogoUrl')`,
                companyAddress: sql<string>`(${userProfiles.companyInfo} ->> 'companyAddress')`,
                companyState: sql<string>`(${userProfiles.companyInfo} ->> 'state')`,
                panNumber: sql<string>`(${userProfiles.companyInfo} ->> 'panNumber')`,
              })
              .from(userProfiles)
              .where(eq(userProfiles.userId, order.user_id))

            const pickupDetails = normalizePickupDetails(order.pickup_details)
            const pickupPincode = pickupDetails?.pincode

            const { logoBuffer, signatureBuffer } = await loadInvoiceAssets(
              {
                companyLogoKey: prefs?.logoFile || user?.companyLogo || undefined,
                includeSignature: prefs?.includeSignature,
                signatureFile: prefs?.signatureFile ?? undefined,
              },
              order.order_number || String(order.id),
            )

            const serviceType =
              order.service_type ||
              (order as any).serviceType ||
              order.integration_type ||
              order.courier_partner ||
              ''

            // âœ… Always use prefs prefix/suffix
            const invoiceNumber = await resolveInvoiceNumber({
              userId: order.user_id,
              existingInvoiceNumber: (order as any)?.invoice_number,
              prefix: prefs?.prefix ?? undefined,
              suffix: prefs?.suffix ?? undefined,
            })
            const invoiceDateDisplay = dayjs().format('DD MMM YYYY')
            const invoiceDateStored = dayjs().format('YYYY-MM-DD')

            const pickupAddress = formatPickupAddress(pickupDetails)
            const sellerAddress = pickupAddress || user?.companyAddress || ''
            const sellerStateCode = pickupDetails?.state || user?.companyState || ''
            const sellerName =
              pickupDetails?.warehouse_name ||
              user?.companyName ||
              user?.brandName ||
              'Seller'
            const brandName =
              user?.brandName ||
              user?.companyName ||
              pickupDetails?.warehouse_name ||
              ''
            const gstNumber = user?.companyGST || ''
            const panNumber = user?.panNumber || ''
            const supportPhone = pickupDetails?.phone || user?.supportPhone || ''
            const supportEmail = user?.supportEmail || prefs?.supportEmail || ''

            // âœ… COD-safe invoice amount
            const invoiceAmount =
              Number(order.order_amount ?? 0) +
              Number(order.shipping_charges ?? 0) +
              Number(order.gift_wrap ?? 0) +
              Number(order.transaction_fee ?? 0) -
              (Number(order.discount ?? 0) + Number(order.prepaid_amount ?? 0))

            // Validate and normalize products array
            let products: Product[] = []
            try {
              if (order.products) {
                // Handle case where products might be a JSON string
                const productsData =
                  typeof order.products === 'string' ? JSON.parse(order.products) : order.products

                // Ensure it's an array
                if (Array.isArray(productsData)) {
                  products = productsData.map((p: any) => ({
                    name: p.name ?? p.productName ?? p.box_name ?? 'N/A',
                    price: Number(p.price ?? 0),
                    qty: Number(p.qty ?? p.quantity ?? 1),
                    sku: p.sku ?? '',
                    hsn: p.hsn ?? p.hsnCode ?? '',
                    discount: Number(p.discount ?? 0),
                    tax_rate: Number(p.tax_rate ?? p.taxRate ?? 0),
                    box_name: p.box_name ?? p.name ?? p.productName,
                  }))
                } else {
                  console.warn(
                    `âš ï¸ [Manifest] Products is not an array for order ${order.order_number}, using empty array`,
                  )
                  products = []
                }
              } else {
                console.warn(
                  `âš ï¸ [Manifest] Products is null/undefined for order ${order.order_number}, using empty array`,
                )
                products = []
              }
            } catch (productsErr: any) {
              console.error(
                `âŒ [Manifest] Failed to parse products for order ${order.order_number}:`,
                productsErr?.message || productsErr,
              )
              products = []
            }

            // Ensure we have at least one product
            if (products.length === 0) {
              console.warn(
                `âš ï¸ [Manifest] No products found for order ${order.order_number}, creating placeholder product`,
              )
              products = [
                {
                  name: 'Product',
                  price: Number(order.order_amount ?? 0),
                  qty: 1,
                  sku: '',
                  hsn: '',
                  discount: 0,
                  tax_rate: 0,
                },
              ]
            }

            console.log(`ðŸ“„ [Manifest] Generating invoice PDF for order ${order.order_number}...`)

            // Generate invoice PDF
            const invoiceBuffer = await generateInvoicePDF({
              invoiceNumber,
              invoiceDate: invoiceDateDisplay,
              invoiceAmount,
              buyerName: order.buyer_name,
              buyerPhone: order.buyer_phone,
              buyerEmail: order.buyer_email ?? '',
              buyerAddress: order.address,
              buyerCity: order.city,
              buyerState: order.state,
              buyerPincode: order.pincode,
              products: products,
              shippingCharges: Number(order.shipping_charges) ?? 0,
              giftWrap: Number(order.gift_wrap) ?? 0,
              transactionFee: Number(order.transaction_fee) ?? 0,
              discount: Number(order.discount) ?? 0,
              prepaidAmount: Number(order.prepaid_amount) ?? 0,
              courierName: order.courier_partner ?? '',
              courierId: order.courier_id?.toString() ?? '',
              courierProvider: order.integration_type ?? '',
              logoBuffer,
              orderType: order?.order_type as 'prepaid' | 'cod',
              courierCod: order?.order_type === 'cod' ? Number(order?.cod_charges ?? 0) : 0,
              signatureBuffer,
              companyName: sellerName,
              supportEmail,
              supportPhone,
              companyGST: gstNumber,
              sellerName,
              brandName,
              sellerAddress,
              sellerStateCode,
              gstNumber,
              panNumber,
              invoiceNotes: prefs?.invoiceNotes ?? '',
              termsAndConditions: prefs?.termsAndConditions ?? '',
              orderId: order.order_number,
              awbNumber: order.awb_number ?? '',
              courierPartner: order.courier_partner ?? '',
              serviceType,
              pickupPincode: pickupPincode ?? '',
              deliveryPincode: order.pincode ?? '',
              orderDate: order.order_date ?? '',
              rtoCharges: Number((order as any).rto_charges ?? 0),
              layout: (prefs?.template as 'classic' | 'thermal') ?? 'classic',
            })

            if (!invoiceBuffer || invoiceBuffer.length === 0) {
              throw new Error('Invoice PDF buffer is empty')
            }

            console.log(
              `ðŸ“¤ [Manifest] Uploading invoice PDF for order ${order.order_number} (size: ${invoiceBuffer.length} bytes)...`,
            )

            // Upload invoice to R2 when configured. If storage is missing, keep the
            // manifest flow successful and let provider invoice/label fallback handle downloads.
            let uploadUrl: string | string[] | undefined
            let key: string | string[] | undefined
            try {
              const upload = await presignUpload({
                filename: `invoice-${order.id}.pdf`,
                contentType: 'application/pdf',
                userId: order.user_id,
                folderKey: 'invoices',
              })
              uploadUrl = upload.uploadUrl
              key = upload.key
            } catch (uploadInitErr: any) {
              const message = String(uploadInitErr?.message || '')
              if (/Storage is not configured/i.test(message)) {
                console.warn(
                  `⚠️ [Manifest] Storage unavailable; invoice PDF generated but not persisted for order ${order.order_number}.`,
                )
                return null
              }
              throw uploadInitErr
            }

            if (!uploadUrl || !key) {
              throw new Error('Failed to get presigned upload URL for invoice')
            }

            const finalUploadUrl = Array.isArray(uploadUrl) ? uploadUrl[0] : uploadUrl
            const uploadResponse = await axios.put(finalUploadUrl, invoiceBuffer, {
              headers: { 'Content-Type': 'application/pdf' },
              validateStatus: (status) => status >= 200 && status < 300, // Only accept 2xx status codes
              timeout: 60000, // 60 seconds for invoice upload
            })

            // Verify upload succeeded
            if (uploadResponse.status < 200 || uploadResponse.status >= 300) {
              throw new Error(`Upload failed with status ${uploadResponse.status}`)
            }

            const finalKey = Array.isArray(key) ? key[0] : key

            // Validate key is not empty and is a string
            if (!finalKey || typeof finalKey !== 'string' || finalKey.trim().length === 0) {
              throw new Error('Invoice key is invalid or empty after upload')
            }

            // Ensure we store only the R2 key (not a URL), even if Cloudflare returns it in URL format
            const trimmedKey = finalKey.trim()
            const normalizedKey = normalizeToR2Key(trimmedKey) || trimmedKey

            // If normalization failed but it's not a URL, use the original key
            // (normalizeToR2Key returns null for external URLs, but our key should be valid)
            const keyToStore = normalizedKey || (trimmedKey.startsWith('http') ? null : trimmedKey)

            if (!keyToStore) {
              throw new Error(`Invalid invoice key format: ${trimmedKey}`)
            }

            console.log(
              `âœ… [Manifest] Invoice generated and uploaded successfully for order ${order.order_number}: ${keyToStore} (status: ${uploadResponse.status})`,
            )

            return {
              key: keyToStore,
              invoiceNumber,
              invoiceDate: invoiceDateStored,
              invoiceAmount,
            }
          } catch (err: any) {
            console.error(
              `âŒ [Manifest] Failed to generate invoice for order ${order.order_number} (ID: ${order.id}):`,
              {
                error: err?.message || err,
                errorName: err?.name,
                stack: err?.stack,
                orderNumber: order.order_number,
                orderId: order.id,
                hasProducts: !!order.products,
                productsType: typeof order.products,
                productsIsArray: Array.isArray(order.products),
              },
            )
            // Return null so we can continue manifest generation even if invoice fails
            return null
          }
        }
        if (integrationType === 'delhivery') {
          const fetchedOrders: any[] = []
          let expectedPackageCount = 0
          for (const order of orders) {
            const [fullOrder] = await tx.select().from(table).where(eq(table.id, order.id))
            if (fullOrder) fetchedOrders.push(fullOrder)
          }

          if (!fetchedOrders.length) {
            throw new Error('Unable to load Delhivery orders for manifest generation')
          }

          manifestFailureOrderIds = fetchedOrders.map((order) => order.id)

          const delhivery = new DelhiveryService()
          const normalizeDetails = (value: any) => {
            if (!value) return {}
            if (typeof value === 'string') {
              try {
                return JSON.parse(value)
              } catch {
                return {}
              }
            }
            return value
          }

          const requestedPickupSchedule = {
            pickupDate: params.pickupDate ?? params.pickup_date,
            pickupTime: params.pickupTime ?? params.pickup_time,
          }
          const confirmedPickupAt = new Date().toISOString()
          for (const order of fetchedOrders) {
            const schedule = getManifestPickupScheduleOrThrow(order, requestedPickupSchedule)
            const pickupDetails = normalizeDetails(order.pickup_details)
            const nextPickupDetails = {
              ...pickupDetails,
              pickup_date: schedule.pickupDate,
              pickup_time: schedule.pickupTime,
              manifest_pickup_confirmed_at: confirmedPickupAt,
            }

            await tx
              .update(b2c_orders)
              .set({
                pickup_details: nextPickupDetails,
                updated_at: new Date(),
              })
              .where(eq(b2c_orders.id, order.id))

            order.pickup_details = nextPickupDetails
          }

          const normalizeOrderItems = (value: any) => {
            try {
              const raw = typeof value === 'string' ? JSON.parse(value) : value
              if (!Array.isArray(raw) || !raw.length) {
                return [
                  {
                    name: 'Product',
                    sku: 'NA',
                    qty: 1,
                    price: 0,
                    hsn: '',
                    discount: 0,
                    tax_rate: 0,
                  },
                ]
              }

              return raw.map((item: any) => ({
                name: item?.name ?? item?.productName ?? item?.box_name ?? 'Product',
                sku: item?.sku ?? 'NA',
                qty: Number(item?.qty ?? item?.quantity ?? 1) || 1,
                price: Number(item?.price ?? 0) || 0,
                hsn: item?.hsn ?? item?.hsnCode ?? '',
                discount: Number(item?.discount ?? 0) || 0,
                tax_rate: Number(item?.tax_rate ?? item?.taxRate ?? 0) || 0,
              }))
            } catch {
              return [
                {
                  name: 'Product',
                  sku: 'NA',
                  qty: 1,
                  price: 0,
                  hsn: '',
                  discount: 0,
                  tax_rate: 0,
                },
              ]
            }
          }

          for (const order of fetchedOrders) {
            if (order.awb_number) continue

            const pickupDetails = normalizeDetails(order.pickup_details)
            const manifestParams: ShipmentParams = {
              order_number: order.order_number,
              order_date: new Date(order.order_date || order.created_at || new Date()),
              payment_type: order.order_type === 'cod' ? 'cod' : 'prepaid',
              order_amount: Number(order.order_amount ?? 0),
              package_weight: Number(order.weight ?? 0),
              package_length: Number(order.length ?? 0),
              package_breadth: Number(order.breadth ?? 0),
              package_height: Number(order.height ?? 0),
              courier_id: order.courier_id ?? undefined,
              integration_type: 'delhivery',
              invoice_number: order.invoice_number ?? undefined,
              invoice_date: order.invoice_date ?? undefined,
              is_rto_different: order.is_rto_different ? 'yes' : 'no',
              company: {},
              pickup: {
                warehouse_name: pickupDetails?.warehouse_name || '',
                name: pickupDetails?.name || pickupDetails?.warehouse_name || 'Pickup',
                address: pickupDetails?.address || '',
                city: pickupDetails?.city || '',
                state: pickupDetails?.state || '',
                pincode: pickupDetails?.pincode || '',
                phone: pickupDetails?.phone || '',
                gst_number: pickupDetails?.gst_number || '',
              },
              consignee: {
                name: order.buyer_name,
                address: order.address,
                city: order.city,
                state: order.state,
                pincode: order.pincode,
                phone: order.buyer_phone,
                email: order.buyer_email ?? '',
              },
              order_items: normalizeOrderItems(order.products),
            }

            let shipmentData: any
            try {
              shipmentData = await delhivery.createShipment(manifestParams)
            } catch (error: any) {
              const manifestErrorMessage = getUserFacingManifestError(error)
              await refundManifestFailureChargeOnce({
                orderId: order.id,
                manifestErrorMessage,
              })

              throw new HttpError(getErrorStatusCode(error, 502), manifestErrorMessage)
            }
            const shipmentPackage = shipmentData?.packages?.[0] || null
            expectedPackageCount += Math.max(
              1,
              Array.isArray(shipmentData?.packages) ? shipmentData.packages.length : 0,
            )

            await tx
              .update(b2c_orders)
              .set({
                awb_number: shipmentPackage?.waybill ?? shipmentData?.awb_number ?? null,
                shipment_id: shipmentData?.upload_wbn ?? shipmentData?.shipment_id ?? null,
                courier_partner: 'Delhivery',
                shipping_mode:
                  shipmentData?.shipping_mode ??
                  shipmentPackage?.shipping_mode ??
                  shipmentPackage?.service_mode ??
                  shipmentPackage?.service_type ??
                  order.shipping_mode ??
                  null,
                sort_code:
                  shipmentPackage?.sort_code ??
                  shipmentPackage?.sortCode ??
                  shipmentPackage?.routing_code ??
                  shipmentPackage?.routingCode ??
                  null,
                manifest: shipmentData?.upload_wbn ?? shipmentData?.manifest ?? null,
                manifest_error: null,
                order_status:
                  order.order_status === 'pending' || order.order_status === 'manifest_failed'
                    ? 'shipment_created'
                    : order.order_status,
                updated_at: new Date(),
              })
              .where(eq(b2c_orders.id, order.id))

            order.awb_number = shipmentPackage?.waybill ?? shipmentData?.awb_number ?? null
            order.shipment_id = shipmentData?.upload_wbn ?? shipmentData?.shipment_id ?? null
            order.shipping_mode =
              shipmentData?.shipping_mode ??
              shipmentPackage?.shipping_mode ??
              shipmentPackage?.service_mode ??
              shipmentPackage?.service_type ??
              order.shipping_mode ??
              null
            order.sort_code =
              shipmentPackage?.sort_code ??
              shipmentPackage?.sortCode ??
              shipmentPackage?.routing_code ??
              shipmentPackage?.routingCode ??
              null
            order.manifest = shipmentData?.upload_wbn ?? shipmentData?.manifest ?? null
          }

          if (expectedPackageCount === 0) {
            expectedPackageCount = fetchedOrders.reduce(
              (count, order) => count + (order.awb_number ? 1 : 0),
              0,
            )
          }
          if (expectedPackageCount === 0) {
            expectedPackageCount = fetchedOrders.length
          }

          const pickupDetails = normalizeDetails(fetchedOrders[0]?.pickup_details)
          const pickupLocationName = String(pickupDetails?.warehouse_name || '').trim()
          if (!pickupLocationName) {
            throw new Error('Pickup warehouse name is required to create Delhivery pickup request')
          }
          const isManifestRetry = fetchedOrders.some(
            (order) => String(order.order_status || '').toLowerCase() === 'manifest_failed',
          )
          const pickupDateRaw =
            pickupDetails?.pickup_date || fetchedOrders[0]?.order_date || new Date().toISOString()
          const pickupDate = normalizePickupDateForRetry(pickupDateRaw, isManifestRetry)
          const pickupTimeRaw = String(pickupDetails?.pickup_time || '11:00:00').trim()
          const pickupTime = /^\d{2}:\d{2}:\d{2}$/.test(pickupTimeRaw)
            ? pickupTimeRaw
            : /^\d{2}:\d{2}$/.test(pickupTimeRaw)
              ? `${pickupTimeRaw}:00`
              : '11:00:00'

          if (isManifestRetry) {
            console.log('â„¹ï¸ Delhivery manifest retry pickup schedule adjusted', {
              order_number: fetchedOrders[0]?.order_number,
              requested_pickup_date: String(pickupDateRaw).slice(0, 10) || null,
              final_pickup_date: pickupDate,
            })
          }

          for (const order of fetchedOrders) {
            await debitManifestSuccessChargeIfNeeded({ tx, order })
          }

          await delhivery.createPickupRequest({
            pickup_date: pickupDate,
            pickup_time: pickupTime,
            pickup_location: pickupLocationName,
            expected_package_count: expectedPackageCount,
          })

          const createManifestCard = (order: any) => ({
            width: '48%',
            margin: [0, 0, 0, 12],
            stack: [
              {
                canvas: [
                  {
                    type: 'rect',
                    x: 0,
                    y: 0,
                    w: 245,
                    h: 118,
                    r: 8,
                    lineColor: '#d8deee',
                    fillColor: '#fbfcff',
                    lineWidth: 1,
                  },
                ],
              },
              {
                margin: [12, -108, 12, 0],
                stack: [
                  {
                    columns: [
                      {
                        text: order.order_number ?? '-',
                        bold: true,
                        fontSize: 11,
                        color: '#1f2a44',
                      },
                      {
                        text: (order.order_type ?? '').toUpperCase() || '-',
                        fontSize: 8,
                        bold: true,
                        color: '#4c67a1',
                        alignment: 'right',
                      },
                    ],
                  },
                  {
                    text: `AWB: ${order.awb_number ?? '-'}`,
                    fontSize: 9,
                    color: '#42506b',
                    margin: [0, 6, 0, 0],
                  },
                  {
                    text: `Consignee: ${order.buyer_name ?? '-'}`,
                    fontSize: 9,
                    color: '#42506b',
                    margin: [0, 4, 0, 0],
                  },
                  {
                    columns: [
                      {
                        text: `Pincode: ${order.pincode ?? '-'}`,
                        fontSize: 9,
                        color: '#42506b',
                      },
                      {
                        text: `Weight: ${Number(order.weight ?? 0).toFixed(0)} g`,
                        fontSize: 9,
                        color: '#42506b',
                        alignment: 'right',
                      },
                    ],
                    margin: [0, 4, 0, 0],
                  },
                  {
                    text: `City: ${order.city ?? '-'}${order.state ? `, ${order.state}` : ''}`,
                    fontSize: 9,
                    color: '#42506b',
                    margin: [0, 4, 0, 0],
                  },
                  {
                    text: `Address: ${order.address ?? '-'}`,
                    fontSize: 8,
                    color: '#667085',
                    margin: [0, 8, 0, 0],
                  },
                ],
              },
            ],
          })

          const manifestCards = fetchedOrders.reduce((rows: any[], order, index) => {
            if (index % 2 === 0) {
              rows.push({
                columns: [
                  createManifestCard(order),
                  fetchedOrders[index + 1]
                    ? createManifestCard(fetchedOrders[index + 1])
                    : { width: '48%', text: '' },
                ],
                columnGap: 12,
              })
            }
            return rows
          }, [])

          const printer = new PdfPrinter(pdfFonts)
          const manifestBranding = await loadManifestBranding()
          const docDefinition: any = {
            defaultStyle: { font: 'Helvetica' },
            pageSize: 'A4',
            pageMargins: [30, 40, 30, 40],
            ...(manifestBranding.images ? { images: manifestBranding.images } : {}),
            content: [
              manifestBranding.header,
              {
                columns: [
                  {
                    stack: [
                      { text: `Generated On: ${new Date().toLocaleString()}`, fontSize: 9 },
                      {
                        text: `Total Shipments: ${fetchedOrders.length}`,
                        fontSize: 9,
                        margin: [0, 4, 0, 0],
                      },
                    ],
                  },
                  {
                    stack: [
                      {
                        text: `User ID: ${fetchedOrders[0].user_id}`,
                        fontSize: 9,
                        alignment: 'right',
                      },
                      {
                        text: `Pickup Location: ${pickupDetails?.warehouse_name ?? '-'}`,
                        fontSize: 9,
                        alignment: 'right',
                        margin: [0, 4, 0, 0],
                      },
                    ],
                  },
                ],
                margin: [0, 0, 0, 12],
              },
              {
                text: 'Shipments',
                fontSize: 11,
                bold: true,
                color: '#24324d',
                margin: [0, 0, 0, 10],
              },
              ...manifestCards,
            ],
          }

          const pdfDoc = printer.createPdfKitDocument(docDefinition)
          const chunks: Buffer[] = []
          const pdfBuffer = await new Promise<Buffer>((resolve, reject) => {
            pdfDoc.on('data', (chunk) => chunks.push(chunk))
            pdfDoc.on('end', () => resolve(Buffer.concat(chunks)))
            pdfDoc.on('error', (err) => reject(err))
            pdfDoc.end()
          })

          const { uploadUrl, key } = await presignUpload({
            filename: `manifest-delhivery-${Date.now()}.pdf`,
            contentType: 'application/pdf',
            userId: fetchedOrders[0].user_id,
            folderKey: 'manifests',
          })
          const putUrl = Array.isArray(uploadUrl) ? uploadUrl[0] : uploadUrl
          await axios.put(putUrl, pdfBuffer, {
            headers: { 'Content-Type': 'application/pdf' },
            timeout: 60000, // 60 seconds for manifest upload
          })
          const manifestKey = Array.isArray(key) ? key[0] : key

          // Generate invoices in parallel (non-blocking) to avoid timeouts
          const invoicePromisesDel = fetchedOrders.map((order) =>
            generateInvoiceForOrder(order).catch((err) => {
              console.error(
                `âŒ [Manifest] Invoice generation failed for order ${order.order_number}:`,
                err?.message || err,
              )
              return null
            }),
          )

          // Process orders (labels first, then update) - don't wait for invoices
          const orderUpdatePromisesDel = fetchedOrders.map(async (order) => {
            // ðŸ–¨ï¸ Generate label if it doesn't exist and order has AWB
            // Fetch fresh order data to avoid race conditions
            const [freshOrder] = await tx.select().from(table).where(eq(table.id, order.id))
            if (!freshOrder) {
              console.warn(
                `âš ï¸ Order ${order.order_number} not found in database, skipping label generation`,
              )
              return
            }

            const currentLabel = freshOrder.label || null
            const currentAwb = freshOrder.awb_number || null

            console.log(`ðŸ” Checking label generation for order ${order.order_number}:`, {
              order_id: order.id,
              has_label: !!currentLabel,
              label_value: currentLabel,
              has_awb: !!currentAwb,
              awb_value: currentAwb,
            })

            let labelKey: string | null = currentLabel
            if (!labelKey && currentAwb) {
              try {
                console.log(
                  `ðŸ–¨ï¸ [Delhivery] Generating custom label during manifest for order ${order.order_number} (AWB: ${currentAwb})`,
                )

                // Fetch Delhivery packing_slip JSON (pdf=false) to enrich our custom label
                let enrichedOrder: any = freshOrder
                try {
                  const delhivery = new DelhiveryService()
                  const labelResp: any = await delhivery.generateLabel(currentAwb)

                  const pkg = Array.isArray(labelResp?.packages)
                    ? labelResp.packages[0]
                    : labelResp?.packages || labelResp

                  if (pkg) {
                    // Capture sort_code from Delhivery label metadata
                    const sortCode =
                      (pkg.sort_code || pkg.sortCode || pkg.routing_code || pkg.routingCode) ?? null

                    enrichedOrder = {
                      ...freshOrder,
                      // Provider barcodes (data:image/png;base64,...) used by custom label generator
                      barcode_img: pkg.barcode || null,
                      oid_barcode: pkg.oid_barcode || null,
                      // Sort code from courier label API (use existing sort_code from order if available, otherwise from label metadata)
                      sort_code: sortCode || (freshOrder as any).sort_code || null,
                      // Keep raw meta if needed later
                      delhivery_label_meta: pkg,
                    }
                  }
                } catch (metaErr: any) {
                  console.warn(
                    `âš ï¸ [Delhivery] Failed to fetch packing_slip JSON for order ${order.order_number}:`,
                    metaErr?.message || metaErr,
                  )
                }

                // Always generate our own custom label PDF
                labelKey = await generateLabelForOrder(enrichedOrder, enrichedOrder.user_id, tx)

                if (!labelKey) {
                  console.warn(
                    `âš ï¸ [Delhivery] Custom label generation returned null for order ${order.order_number} during manifest`,
                  )
                } else {
                  console.log(
                    `âœ… [Delhivery] Custom label generated for order ${order.order_number} during manifest: ${labelKey}`,
                  )
                }

                // Best-effort: trigger Delhivery packing slip PDF generation as well.
                // This keeps provider-side label state in sync even when we print custom labels.
                try {
                  const delhivery = new DelhiveryService()
                  const providerLabelPdf = await delhivery.generateLabel(currentAwb, {
                    format: 'pdf',
                  })
                  console.log(
                    `âœ… [Delhivery] Provider label PDF fetched for AWB ${currentAwb} (${providerLabelPdf?.length || 0} bytes)`,
                  )
                } catch (providerLabelErr: any) {
                  console.warn(
                    `âš ï¸ [Delhivery] Failed to fetch provider label PDF for AWB ${currentAwb}:`,
                    providerLabelErr?.message || providerLabelErr,
                  )
                }
              } catch (labelErr: any) {
                console.error(
                  `âŒ [Delhivery] Failed to generate custom label for order ${order.order_number} during manifest:`,
                  labelErr?.message || labelErr,
                  labelErr?.stack,
                )
                // Don't throw - continue with manifest generation even if label fails
              }
            } else if (!labelKey) {
              console.warn(
                `âš ï¸ Cannot generate label for order ${order.order_number}: AWB number is missing (AWB: ${currentAwb})`,
              )
            } else {
              console.log(
                `â„¹ï¸ Label already exists for order ${order.order_number}: ${currentLabel}`,
              )
            }

            // Update order with manifest and label first (invoice will be updated separately)
            const updateDataDel: any = {
              manifest: manifestKey,
              manifest_error: null,
              order_status: 'pickup_initiated',
              updated_at: new Date(),
            }

            // Only set label if it was generated and is valid
            // Ensure we store R2 key, not a full URL
            if (labelKey && typeof labelKey === 'string' && labelKey.trim().length > 0) {
              const normalizedLabel = normalizeToR2Key(labelKey.trim())
              if (normalizedLabel) {
                updateDataDel.label = normalizedLabel
                console.log(`âœ… [Delhivery] Normalized label key stored: ${normalizedLabel}`)
              } else {
                console.warn(
                  `âš ï¸ [Delhivery] Could not normalize label, skipping: ${labelKey.trim()}`,
                )
              }
            } else if (
              currentLabel &&
              typeof currentLabel === 'string' &&
              currentLabel.trim().length > 0
            ) {
              // Preserve existing label if new one wasn't generated, but normalize it
              const normalizedLabel = normalizeToR2Key(currentLabel.trim())
              if (normalizedLabel) {
                updateDataDel.label = normalizedLabel
              }
            }

            await tx.update(table).set(updateDataDel).where(eq(table.id, order.id))
          })

          // Wait for order updates to complete
          await Promise.all(orderUpdatePromisesDel)

          // Update invoices in background (fire-and-forget, but wait a bit for initial completion)
          Promise.allSettled(invoicePromisesDel).then((results) => {
            results.forEach((result, index) => {
              const order = fetchedOrders[index]
            if (result.status === 'fulfilled' && result.value) {
              // Validate and update invoice_link in database (use db, not tx, since this runs after transaction)
              // Ensure we store R2 key, not a full URL
              const invoiceResult = result.value as {
                key: string
                invoiceNumber?: string
                invoiceDate?: string
                invoiceAmount?: number
              }
              const invoiceKey = invoiceResult.key
              if (invoiceKey && typeof invoiceKey === 'string' && invoiceKey.trim().length > 0) {
                const normalizedInvoiceKey = normalizeToR2Key(invoiceKey.trim())
                if (normalizedInvoiceKey) {
                  db.update(table)
                      .set({
                        invoice_link: normalizedInvoiceKey,
                        invoice_number: invoiceResult.invoiceNumber ?? undefined,
                        invoice_date: invoiceResult.invoiceDate ?? undefined,
                        invoice_amount:
                          invoiceResult.invoiceAmount !== undefined ? invoiceResult.invoiceAmount : undefined,
                        updated_at: new Date(),
                      })
                    .where(eq(table.id, order.id))
                      .then(() => {
                        console.log(
                          `âœ… [Manifest] Invoice link updated for order ${order.order_number}: ${normalizedInvoiceKey}`,
                        )
                      })
                      .catch((err) => {
                        console.error(
                          `âŒ [Manifest] Failed to update invoice_link for order ${order.order_number}:`,
                          err?.message || err,
                        )
                      })
                  } else {
                    console.warn(
                      `âš ï¸ [Manifest] Could not normalize invoice key for order ${
                        order.order_number
                      }: ${invoiceKey.trim()}`,
                    )
                  }
                } else {
                  console.warn(
                    `âš ï¸ [Manifest] Invoice generation failed for order ${order.order_number}: Invalid key`,
                  )
                }
              } else {
                console.warn(
                  `âš ï¸ [Manifest] Invoice generation failed for order ${order.order_number}`,
                )
              }
            })
          })

          const manifestDownloadUrl = await resolveManifestUrl(manifestKey)

          return {
            manifest_id: manifestKey,
            manifest_url: manifestDownloadUrl,
            manifest_key: manifestKey,
          }
        }

        for (const awb of params.awbs) {
          let order: any = orders.find((o) => o.awb_number === awb)
          if (!order) {
            const [fetched] = await tx.select().from(table).where(eq(table.awb_number, awb))
            order = fetched
          }
          if (!order) continue

          const [prefs] = await tx
            .select()
            .from(invoicePreferences)
            .where(eq(invoicePreferences.userId, order.user_id))

          // ðŸ”¹ Fetch user profile for company details
          const [user] = await tx
            .select({
              companyName: sql<string>`(${userProfiles.companyInfo} ->> 'brandName')`,
              companyGST: sql<string>`(${userProfiles.companyInfo} ->> 'companyGst')`,
              supportEmail: sql<string>`(${userProfiles.companyInfo} ->> 'companyEmail')`,
              brandName: sql<string>`(${userProfiles.companyInfo} ->> 'brandName')`,
              supportPhone: sql<string>`(${userProfiles.companyInfo} ->> 'companyContactNumber')`,
              companyLogo: sql<string>`(${userProfiles.companyInfo} ->> 'companyLogoUrl')`,
              companyAddress: sql<string>`(${userProfiles.companyInfo} ->> 'companyAddress')`,
              companyState: sql<string>`(${userProfiles.companyInfo} ->> 'state')`,
              panNumber: sql<string>`(${userProfiles.companyInfo} ->> 'panNumber')`,
            })
            .from(userProfiles)
            .where(eq(userProfiles.userId, order.user_id))

          const pickupDetails = normalizePickupDetails(order.pickup_details)
          const pickupPincode = pickupDetails?.pincode
          const { logoBuffer, signatureBuffer } = await loadInvoiceAssets(
            {
              companyLogoKey: prefs?.logoFile || user?.companyLogo || undefined,
              includeSignature: prefs?.includeSignature,
              signatureFile: prefs?.signatureFile ?? undefined,
            },
            order.order_number || String(order.id),
          )

          const serviceType =
            (order as any).service_type || order.integration_type || order.courier_partner || ''

          const invoiceNumber = await resolveInvoiceNumber({
            userId: order.user_id,
            existingInvoiceNumber: (order as any)?.invoice_number,
            prefix: prefs?.prefix ?? undefined,
            suffix: prefs?.suffix ?? undefined,
          })
          const invoiceDateDisplay = dayjs().format('DD MMM YYYY')
          const invoiceDateStored = dayjs().format('YYYY-MM-DD')

          const pickupAddress = formatPickupAddress(pickupDetails)
          const sellerAddress = pickupAddress || user?.companyAddress || ''
          const sellerStateCode = pickupDetails?.state || user?.companyState || ''
          const sellerName =
            pickupDetails?.warehouse_name ||
            user?.companyName ||
            user?.brandName ||
            'Seller'
          const brandName =
            user?.brandName ||
            user?.companyName ||
            pickupDetails?.warehouse_name ||
            ''
          const gstNumber = user?.companyGST || ''
          const panNumber = user?.panNumber || ''
          const supportPhone = pickupDetails?.phone || user?.supportPhone || ''
          const supportEmail = user?.supportEmail || prefs?.supportEmail || ''

          // âœ… COD-safe invoice amount
          const invoiceAmount =
            Number(order.order_amount ?? 0) +
            Number(order.shipping_charges ?? 0) +
            Number(order.gift_wrap ?? 0) +
            Number(order.transaction_fee ?? 0) -
            (Number(order.discount ?? 0) + Number(order.prepaid_amount ?? 0))

          // Generate invoice PDF
          const invoiceBuffer = await generateInvoicePDF({
            invoiceNumber,
            invoiceDate: invoiceDateDisplay,
            invoiceAmount,
            buyerName: order.buyer_name,
            buyerPhone: order.buyer_phone,
            buyerEmail: order.buyer_email ?? '',
            buyerAddress: order.address,
            buyerCity: order.city,
            buyerState: order.state,
            buyerPincode: order.pincode,
            products: order.products as Product[],
            shippingCharges: Number(order.shipping_charges) ?? 0,
            giftWrap: Number(order.gift_wrap) ?? 0,
            transactionFee: Number(order.transaction_fee) ?? 0,
            discount: Number(order.discount) ?? 0,
            prepaidAmount: Number(order.prepaid_amount) ?? 0,
            courierName: order.courier_partner ?? '',
            courierId: order.courier_id?.toString() ?? '',
            courierProvider: order.integration_type ?? '',
            logoBuffer,
            orderType: order?.order_type as 'prepaid' | 'cod',
            courierCod: order?.order_type === 'cod' ? Number(order?.cod_charges ?? 0) : 0,
            signatureBuffer,
            companyName: sellerName,
            supportEmail,
            supportPhone,
            companyGST: gstNumber,
            sellerName,
            brandName,
            sellerAddress,
            sellerStateCode,
            gstNumber,
            panNumber,
            invoiceNotes: prefs?.invoiceNotes ?? '',
            termsAndConditions: prefs?.termsAndConditions ?? '',
            orderId: order.order_number,
            awbNumber: order.awb_number ?? '',
            courierPartner: order.courier_partner ?? '',
            serviceType,
            pickupPincode: pickupPincode ?? '',
            deliveryPincode: order.pincode ?? '',
            orderDate: order.order_date ?? '',
              rtoCharges: Number((order as any).rto_charges ?? 0),
            layout: (prefs?.template as 'classic' | 'thermal') ?? 'classic',
          })

          // Upload invoice to S3
          const { uploadUrl, key } = await presignUpload({
            filename: `invoice-${order.id}.pdf`,
            contentType: 'application/pdf',
            userId: order.user_id,
            folderKey: 'invoices',
          })
          await axios.put(Array.isArray(uploadUrl) ? uploadUrl[0] : uploadUrl, invoiceBuffer, {
            headers: { 'Content-Type': 'application/pdf' },
            timeout: 60000, // 60 seconds for invoice upload
          })
          const finalKey = Array.isArray(key) ? key[0] : key

          // Validate key is not empty and is a string
          if (!finalKey || typeof finalKey !== 'string' || finalKey.trim().length === 0) {
            throw new Error('Invoice key is invalid or empty after upload')
          }

          // Ensure we store only the R2 key (not a URL), even if Cloudflare returns it in URL format
          const trimmedKey = finalKey.trim()
          const normalizedInvoiceKey = normalizeToR2Key(trimmedKey) || trimmedKey

          // If normalization failed but it's not a URL, use the original key
          // (normalizeToR2Key returns null for external URLs, but our key should be valid)
          const keyToStore =
            normalizedInvoiceKey || (trimmedKey.startsWith('http') ? null : trimmedKey)

          if (!keyToStore) {
            throw new Error(`Invalid invoice key format: ${trimmedKey}`)
          }

          console.log(`ðŸ“„ Invoice generated and uploaded for order ${order.order_number}:`, {
            invoice_key: keyToStore,
            upload_url: Array.isArray(uploadUrl) ? uploadUrl[0] : uploadUrl,
            invoice_size: invoiceBuffer.length,
          })

          // Update order with manifest + invoice (local manifest only)
          // Ensure we store R2 key, not a full URL
          await tx
            .update(table)
            .set({
              invoice_link: keyToStore,
              invoice_number: invoiceNumber,
              invoice_date: invoiceDateStored,
              invoice_amount: invoiceAmount,
              order_status: 'pickup_initiated',
              updated_at: new Date(),
            })
            .where(eq(table.id, order.id))

          console.log(
            `âœ… Invoice link saved to database for order ${order.order_number}: ${finalKey}`,
          )

          // ðŸ–¨ï¸ Generate label if it doesn't exist and order has AWB
          if (!order.label && order.awb_number) {
            try {
              console.log(
                `ðŸ–¨ï¸ Generating label for order ${order.order_number} during manifest (AWB: ${order.awb_number})`,
              )
              const labelKey = await generateLabelForOrder(order, order.user_id, tx)

              // Validate and save label if generated
              // Ensure we store R2 key, not a full URL
              if (labelKey && typeof labelKey === 'string' && labelKey.trim().length > 0) {
                const normalizedLabelKey = normalizeToR2Key(labelKey.trim())
                if (normalizedLabelKey) {
                  await tx
                    .update(table)
                    .set({
                      label: normalizedLabelKey,
                      updated_at: new Date(),
                    })
                    .where(eq(table.id, order.id))

                  console.log(
                    `âœ… Label generated and saved for order ${order.order_number} during manifest: ${normalizedLabelKey}`,
                  )
                } else {
                  console.warn(
                    `âš ï¸ Could not normalize label key for order ${
                      order.order_number
                    }: ${labelKey.trim()}`,
                  )
                }
              } else {
                console.warn(
                  `âš ï¸ Label generation returned invalid value for order ${order.order_number} during manifest`,
                )
              }
            } catch (labelErr: any) {
              console.error(
                `âŒ Failed to generate label for order ${order.order_number} during manifest:`,
                labelErr?.message || labelErr,
              )
              // Don't throw - continue with manifest generation even if label fails
            }
          } else if (!order.label) {
            console.warn(
              `âš ï¸ Cannot generate label for order ${order.order_number}: AWB number is missing`,
            )
          } else if (order.label) {
            // Ensure existing label is preserved and properly formatted
            const existingLabel = order.label
            if (typeof existingLabel === 'string' && existingLabel.trim().length > 0) {
              await tx
                .update(table)
                .set({
                  label: existingLabel.trim(),
                  updated_at: new Date(),
                })
                .where(eq(table.id, order.id))
            }
          } else {
            console.log(`â„¹ï¸ Label already exists for order ${order.order_number}: ${order.label}`)
          }
        }

        // When using local manifest generation, just resolve and return a pseudo key as manifest info.
        const manifestKey = `manifest-invoice`
        const manifestDownloadUrl = await resolveManifestUrl(manifestKey)

        return {
          manifest_id: manifestKey,
          manifest_url: manifestDownloadUrl,
          manifest_key: manifestKey,
        }
      } catch (error: any) {
        console.error('Generate manifest error:', error)
        if (manifestFailureOrderIds.length > 0) {
          const manifestErrorMessage = getUserFacingManifestError(error)
          await Promise.allSettled(
            manifestFailureOrderIds.map((orderId) =>
              refundManifestFailureChargeOnce({
                orderId,
                manifestErrorMessage,
              }),
            ),
          )
        }
        if (error instanceof HttpError) {
          throw error
        }
        throw new HttpError(
          getErrorStatusCode(error, 500),
          getUserFacingManifestError(error),
        )
      }
    },
  )
}

export const retryFailedManifestService = async (
  orderId: string,
  userId: string,
): Promise<{
  manifest_id: string | null
  manifest_url: string | null
  manifest_key: string | null
  retry_count: number
  retries_remaining: number
  order_status: string | null
}> => {
  const [order] = await db
    .select({
      id: b2c_orders.id,
      user_id: b2c_orders.user_id,
      order_number: b2c_orders.order_number,
      awb_number: b2c_orders.awb_number,
      order_status: b2c_orders.order_status,
      integration_type: b2c_orders.integration_type,
      manifest_retry_count: b2c_orders.manifest_retry_count,
      manifest_error: b2c_orders.manifest_error,
    })
    .from(b2c_orders)
    .where(and(eq(b2c_orders.id, orderId), eq(b2c_orders.user_id, userId)))
    .limit(1)

  if (!order) {
    throw new HttpError(404, 'Order not found.')
  }

  const provider = String(order.integration_type || '').trim().toLowerCase()
  if (provider !== 'delhivery') {
    throw new HttpError(
      400,
      'Manifest retry is currently supported only for Delhivery failed orders.',
    )
  }

  if (String(order.order_status || '').trim().toLowerCase() !== 'manifest_failed') {
    throw new HttpError(400, 'Only orders with manifest_failed status can be retried.')
  }

  if (order.awb_number) {
    throw new HttpError(
      400,
      'This order already has an AWB. Use the normal manifest flow instead of retrying it as failed.',
    )
  }

  const currentRetryCount = Number(order.manifest_retry_count ?? 0)
  if (currentRetryCount >= MAX_MANIFEST_RETRY_ATTEMPTS) {
    throw new HttpError(
      409,
      `Manifest retry limit reached for order ${order.order_number}. You can retry a failed manifest only ${MAX_MANIFEST_RETRY_ATTEMPTS} times.`,
    )
  }

  const nextRetryCount = currentRetryCount + 1
  await db
    .update(b2c_orders)
    .set({
      manifest_retry_count: nextRetryCount,
      manifest_last_retry_at: new Date(),
      updated_at: new Date(),
    })
    .where(eq(b2c_orders.id, order.id))

  try {
    const manifestResult = await generateManifestService({
      awbs: [order.order_number],
      type: 'b2c',
      userId,
    })

    await db
      .update(b2c_orders)
      .set({
        manifest_error: null,
        updated_at: new Date(),
      })
      .where(eq(b2c_orders.id, order.id))

    const [updatedOrder] = await db
      .select({
        order_status: b2c_orders.order_status,
        manifest_retry_count: b2c_orders.manifest_retry_count,
      })
      .from(b2c_orders)
      .where(eq(b2c_orders.id, order.id))
      .limit(1)

    const retryCount = Number(updatedOrder?.manifest_retry_count ?? nextRetryCount)

    return {
      ...manifestResult,
      retry_count: retryCount,
      retries_remaining: Math.max(0, MAX_MANIFEST_RETRY_ATTEMPTS - retryCount),
      order_status: updatedOrder?.order_status ?? null,
    }
  } catch (error: any) {
    const manifestErrorMessage = getUserFacingManifestError(error)

    await db
      .update(b2c_orders)
      .set({
        order_status: 'manifest_failed',
        manifest_error: truncateColumnValue(manifestErrorMessage),
        updated_at: new Date(),
      })
      .where(eq(b2c_orders.id, order.id))

    throw new HttpError(getErrorStatusCode(error, 500), manifestErrorMessage)
  }
}

// export const generateAndSaveManifestService = async (params: GenerateManifestParams) => {
//   console.log('PARAMS!!!', params)
//   const { awbs } = params

//   if (!awbs || awbs?.length === 0) {
//     throw new Error('No AWBs provided')
//   }

//   try {
//     const result = await db.transaction(async (tx) => {
//       // 1ï¸âƒ£ Generate manifest
//       const manifestData = await generateManifestService({ awbs })

//       // 2ï¸âƒ£ Update all local orders with manifest_id
//       // const updatedOrders = await Promise.all(
//       //   awbs.map(async (awb) => {
//       //     const [updated] = await tx
//       //       .update(b2c_orders)
//       //       .set({
//       //         manifest: manifestData.manifest_id,
//       //         order_status: 'pickup_scheduled', // optional: move status to next step
//       //         updated_at: new Date(),
//       //       })
//       //       .where(eq(b2c_orders.awb_number, awb))
//       //       .returning({ id: b2c_orders.id, awb_number: b2c_orders.awb_number })

//       //     return updated
//       //   }),
//       // )

//       return {
//         // manifestData,
//         // updatedOrders,
//       }
//     })

//     console.log('Manifest generated and orders updated:', result)
//     return result
//   } catch (error: any) {
//     console.error('Error generating or saving manifest:', error.message)
//     throw new Error(`Failed to generate/save manifest: ${error.message}`)
//   }
// }

export interface PaginationParams {
  page?: number
  limit?: number
}

export interface IOrderFilters {
  status?: string
  fromDate?: string
  toDate?: string
  search?: string
  userId?: string
  sortBy?: 'created_at'
  sortOrder?: 'asc' | 'desc'
}
export const getAllOrdersService = async (
  userId: string,
  {
    page = 1,
    limit = 10,
    filters = {} as IOrderFilters,
  }: PaginationParams & { filters?: IOrderFilters },
) => {
  const offset = (page - 1) * limit

  // Fetch B2C orders
  const b2cOrdersRaw = await db.select().from(b2c_orders).where(eq(b2c_orders.user_id, userId))

  const b2cOrders = (b2cOrdersRaw ?? []).map((o) => ({ ...o, type: 'b2c' }))

  // Fetch B2B orders
  const b2bOrdersRaw = await db.select().from(b2b_orders).where(eq(b2b_orders.user_id, userId))

  const b2bOrders = (b2bOrdersRaw ?? []).map((o) => ({ ...o, type: 'b2b' }))

  // Combine
  let combinedOrders = [...b2cOrders, ...b2bOrders]

  // âœ… Apply filters safely
  if (filters.status) {
    combinedOrders = combinedOrders.filter((o) => o.order_status === filters.status)
  }

  if (filters.fromDate) {
    combinedOrders = combinedOrders.filter((o) =>
      o.created_at ? new Date(o.created_at) >= new Date(filters.fromDate!) : false,
    )
  }

  if (filters.toDate) {
    combinedOrders = combinedOrders.filter((o) =>
      o.created_at ? new Date(o.created_at) <= new Date(filters.toDate!) : false,
    )
  }

  if (filters.search) {
    const keyword = filters.search.toLowerCase()
    combinedOrders = combinedOrders.filter((o) => {
      return (
        o.order_number?.toLowerCase().includes(keyword) ||
        o.buyer_name?.toLowerCase().includes(keyword) ||
        o.buyer_phone?.includes(keyword) ||
        o.awb_number?.includes(keyword)
      )
    })
  }

  // âœ… Sort safely
  combinedOrders.sort((a, b) => {
    const timeA = a.created_at ? new Date(a.created_at).getTime() : 0
    const timeB = b.created_at ? new Date(b.created_at).getTime() : 0
    return timeB - timeA
  })

  // Counts
  const totalCount = combinedOrders.length
  if (totalCount === 0) {
    return {
      orders: [],
      totalCount: 0,
      totalPages: 0,
    }
  }

  const totalPages = Math.ceil(totalCount / limit)
  const paginatedOrders = combinedOrders.slice(offset, offset + limit)

  // Sanitize orders - remove internal platform fields (courier_cost)
  const { sanitizeOrdersForCustomer } = await import('../../utils/orderSanitizer')
  const sanitizedOrders = await sanitizeOrdersForCustomer(paginatedOrders)

  return {
    orders: sanitizedOrders,
    totalCount,
    totalPages,
  }
}

type TrackingHistoryItem = {
  status_code: string
  location: string
  event_time: string
  message: string
}

interface TrackingServiceResponse {
  id: string
  order_id: string | null
  order_number: string
  awb_number: string
  courier_name: string
  provider: string
  status: string
  status_code: string
  edd: string | null
  history: TrackingHistoryItem[]
  payment_type: string
  shipment_info: string | null
  source: 'courier_api' | 'local_cache'
  stale: boolean
  warning?: string
  last_updated_at: string | null
}

type ProviderNormalizedTracking = {
  history: TrackingHistoryItem[]
  status?: string
  status_code?: string
  edd?: string | null
  courier_name?: string | null
  shipment_info?: string | null
}

type OrderSummary = {
  id: string
  order_id: string | null
  order_number: string
  integration_type: string | null
  courier_partner: string | null
  courier_id: number | null
  awb_number: string
  order_status: string | null
  edd: string | null
  order_type: string | null
  shipment_id: string | null
  delivery_message: string | null
  created_at: Date | null
  updated_at: Date | null
}

const sanitizeString = (value: unknown, fallback = ''): string => {
  if (value === null || value === undefined) return fallback
  const str = String(value).trim()
  return str || fallback
}

const toIsoString = (value: unknown, fallback?: string): string => {
  if (value) {
    const date = value instanceof Date ? value : new Date(value as string)
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString()
    }
  }
  if (fallback) return fallback
  return new Date().toISOString()
}

const pushHistoryEvent = (
  history: TrackingHistoryItem[],
  params: { statusCode?: unknown; message?: unknown; location?: unknown; time?: unknown },
  fallbackTime?: string,
) => {
  const statusCodeCandidate = sanitizeString(params.statusCode)
  const messageCandidate = sanitizeString(params.message)
  const message = messageCandidate || statusCodeCandidate || 'Status Update'
  const statusCode = normalizeTrackingStatusCode(statusCodeCandidate || message)
  history.push({
    status_code: statusCode,
    location: sanitizeString(params.location),
    event_time: toIsoString(params.time, fallbackTime),
    message,
  })
}

const sortHistoryDescending = (history: TrackingHistoryItem[]) => {
  history.sort((a, b) => new Date(b.event_time).getTime() - new Date(a.event_time).getTime())
}

const mapDelhiveryTracking = (raw: any, order: OrderSummary): ProviderNormalizedTracking => {
  const history: TrackingHistoryItem[] = []
  const shipmentWrapper = Array.isArray(raw?.ShipmentData)
    ? raw?.ShipmentData?.[0]
    : (raw?.ShipmentData ?? raw)
  const shipment = shipmentWrapper?.Shipment ?? shipmentWrapper ?? {}
  const statusObj = shipment?.Status ?? shipment?.status ?? {}

  const scans = shipment?.Scans
  if (Array.isArray(scans)) {
    scans.forEach((scanEntry: any) => {
      const detail = scanEntry?.ScanDetail ?? scanEntry
      if (detail) {
        pushHistoryEvent(history, {
          statusCode: detail?.ScanType ?? detail?.StatusCode ?? detail?.Status,
          message: detail?.ScanStatus ?? detail?.Status ?? detail?.Instructions ?? detail?.Remarks,
          location: detail?.ScanLocation ?? detail?.Location,
          time: detail?.ScanDateTime ?? detail?.ScanDate ?? detail?.ScanTime,
        })
      }
    })
  } else if (scans?.ScanDetail) {
    const scanDetails = Array.isArray(scans.ScanDetail) ? scans.ScanDetail : [scans.ScanDetail]
    scanDetails.forEach((detail: any) => {
      pushHistoryEvent(history, {
        statusCode: detail?.ScanType ?? detail?.StatusCode ?? detail?.Status,
        message: detail?.ScanStatus ?? detail?.Status ?? detail?.Instructions ?? detail?.Remarks,
        location: detail?.ScanLocation ?? detail?.Location,
        time: detail?.ScanDateTime ?? detail?.ScanDate ?? detail?.ScanTime,
      })
    })
  }

  if (Object.keys(statusObj).length) {
    pushHistoryEvent(history, {
      statusCode: statusObj?.StatusCode ?? statusObj?.Status,
      message: statusObj?.Status ?? statusObj?.StatusType ?? statusObj?.StatusAction,
      location: statusObj?.StatusLocation ?? statusObj?.StatusLocationName,
      time: statusObj?.StatusDateTime ?? statusObj?.StatusDate,
    })
  }

  const status = sanitizeString(
    statusObj?.Status ?? history[0]?.message ?? order.order_status,
    order.order_status ?? 'In Transit',
  )

  const eddString = sanitizeString(shipment?.ExpectedDeliveryDate ?? shipment?.EDD ?? '')

  const shipmentInfo = sanitizeString(
    statusObj?.Instructions ?? shipment?.Instructions ?? shipment?.Remarks ?? '',
  )

  return {
    history,
    status,
    edd: eddString || undefined,
    shipment_info: shipmentInfo || undefined,
    courier_name: 'Delhivery',
  }
}

const mapShipmozoTracking = (raw: any, order: OrderSummary): ProviderNormalizedTracking => {
  const history: TrackingHistoryItem[] = []
  const data = raw?.data ?? raw ?? {}
  const scans = Array.isArray(data?.scan_detail) ? data.scan_detail : []

  scans.forEach((scan: any) => {
    pushHistoryEvent(history, {
      statusCode: scan?.status_code ?? scan?.current_status ?? scan?.status,
      message: scan?.message ?? scan?.status ?? scan?.current_status,
      location: scan?.location ?? scan?.city ?? '',
      time: scan?.scan_time ?? scan?.event_time ?? scan?.created_at ?? scan?.time,
    })
  })

  if (!history.length) {
    pushHistoryEvent(history, {
      statusCode: data?.current_status ?? order.order_status ?? 'Status Update',
      message: data?.current_status ?? order.order_status ?? 'Status Update',
      location: '',
      time: data?.status_time ?? order.updated_at ?? order.created_at ?? new Date(),
    })
  }

  return {
    history,
    status: sanitizeString(data?.current_status ?? order.order_status, 'In Transit'),
    edd: sanitizeString(data?.expected_delivery_date ?? '', '') || undefined,
    courier_name: sanitizeString(data?.courier ?? order.courier_partner ?? 'Shipmozo', 'Shipmozo'),
    shipment_info: sanitizeString(data?.reference_id ?? '', '') || undefined,
  }
}

const mapShiprocketTracking = (raw: any, order: OrderSummary): ProviderNormalizedTracking => {
  const history: TrackingHistoryItem[] = []
  const data = raw?.tracking_data?.shipment_track?.[0] ?? raw?.tracking_data ?? raw?.data ?? raw ?? {}
  const activities = Array.isArray(data?.shipment_track_activities)
    ? data.shipment_track_activities
    : Array.isArray(data?.tracking_activities)
      ? data.tracking_activities
      : []

  activities.forEach((activity: any) => {
    pushHistoryEvent(history, {
      statusCode: activity?.sr_status ?? activity?.status_code ?? activity?.status,
      message: activity?.activity ?? activity?.status ?? activity?.current_status,
      location: activity?.location ?? activity?.city ?? '',
      time: activity?.date ?? activity?.activity_date ?? activity?.event_time,
    })
  })

  if (!history.length) {
    pushHistoryEvent(history, {
      statusCode: data?.shipment_status ?? order.order_status ?? 'Status Update',
      message: data?.current_status ?? data?.shipment_status ?? order.order_status ?? 'Status Update',
      location: '',
      time: data?.etd ?? order.updated_at ?? order.created_at ?? new Date(),
    })
  }

  return {
    history,
    status: sanitizeString(
      data?.tracking_data?.shipment_track?.[0]?.current_status ??
        data?.current_status ??
        data?.shipment_status ??
        order.order_status,
      'In Transit',
    ),
    edd: sanitizeString(data?.etd ?? data?.estimated_delivery_date ?? '', '') || undefined,
    courier_name: sanitizeString(
      data?.courier_name ?? order.courier_partner ?? 'Shiprocket',
      'Shiprocket',
    ),
    shipment_info: sanitizeString(data?.awb_code ?? order.awb_number ?? '', '') || undefined,
  }
}

const mapQuickpostTracking = (raw: any, order: OrderSummary): ProviderNormalizedTracking => {
  const data = raw?.data || {}
  const history: TrackingHistoryItem[] = []
  for (const event of Array.isArray(data.tracking) ? data.tracking : []) {
    pushHistoryEvent(history, {
      statusCode: event?.status,
      message: event?.instructions || event?.status,
      location: event?.location || '', time: event?.dateTime,
    })
  }
  return {
    history,
    status: sanitizeString(data.status || order.order_status, 'In Transit'),
    courier_name: sanitizeString(order.courier_partner || data.courierServiceName || 'Courier'),
    shipment_info: sanitizeString(data.awb_number || order.awb_number || ''),
  }
}

const mapTruxcargoTracking = (raw: any, order: OrderSummary): ProviderNormalizedTracking => {
  const history: TrackingHistoryItem[] = []
  const flattened = flattenTruxcargoObjects(raw)
  const shipment =
    raw?.data?.ShipmentData?.[0]?.Shipment ||
    raw?.data?.shipment ||
    raw?.data?.info?.[0] ||
    raw?.info?.[0] ||
    raw?.data?.records?.[0] ||
    raw?.records?.[0] ||
    flattened.find((row) =>
      getFirstTruxcargoValue(row, [
        'current_status',
        'shipment_status',
        'status',
        'Status',
        'tracking_status',
      ]),
    ) ||
    raw?.data ||
    {}
  const statusObj = shipment?.Status || {}
  const statusText = sanitizeString(
    statusObj?.Status ||
      getFirstTruxcargoValue(shipment, [
        'current_status',
        'shipment_status',
        'status',
        'Status',
        'tracking_status',
        'remark',
      ]) ||
      order.order_status,
  )
  const location = sanitizeString(
    statusObj?.StatusLocation ||
      getFirstTruxcargoValue(shipment, [
        'current_location',
        'location',
        'city',
        'StatusLocation',
        'scanned_location',
      ]),
  )
  const eventAt =
    statusObj?.StatusDateTime ||
    getFirstTruxcargoValue(shipment, [
      'last_update',
      'updated_at',
      'event_time',
      'date',
      'datetime',
      'StatusDateTime',
    ]) ||
    null
  const scans = Array.isArray(shipment?.Scans)
    ? shipment.Scans
    : Array.isArray(shipment?.scaninfo)
      ? shipment.scaninfo
      : Array.isArray(shipment?.tracking)
        ? shipment.tracking
        : Array.isArray(raw?.data?.tracking)
          ? raw.data.tracking
          : []
  if (Array.isArray(scans) && scans.length) {
    scans.forEach((scan: any) => {
      const detail = scan?.ScanDetail || scan || {}
      pushHistoryEvent(history, {
        statusCode:
          detail?.StatusCode ||
          detail?.ScanType ||
          detail?.Scan ||
          detail?.status_code ||
          detail?.status,
        message:
          detail?.Instructions ||
          detail?.Status ||
          detail?.Scan ||
          detail?.remark ||
          detail?.status_text ||
          detail?.status,
        location: detail?.ScannedLocation || detail?.location || detail?.city || location,
        time:
          detail?.StatusDateTime ||
          detail?.ScanDateTime ||
          detail?.event_time ||
          detail?.updated_at ||
          detail?.date ||
          eventAt,
      })
    })
  } else {
    const eventRows = flattened
      .map((row) => ({
        status:
          getFirstTruxcargoValue(row, [
            'current_status',
            'shipment_status',
            'status',
            'Status',
            'tracking_status',
            'remark',
          ]) || statusText,
        location:
          getFirstTruxcargoValue(row, [
            'current_location',
            'location',
            'city',
            'StatusLocation',
            'scanned_location',
          ]) || location,
        time:
          getFirstTruxcargoValue(row, [
            'last_update',
            'updated_at',
            'event_time',
            'date',
            'datetime',
            'StatusDateTime',
          ]) || eventAt,
      }))
      .filter((row) => String(row.status || '').trim() || String(row.time || '').trim())

    if (eventRows.length) {
      eventRows.slice(0, 25).forEach((event) => {
        pushHistoryEvent(history, {
          statusCode: event.status,
          message: event.status,
          location: event.location,
          time: event.time,
        })
      })
    } else {
      pushHistoryEvent(history, {
        statusCode: statusText || shipment?.status,
        message: statusText || shipment?.status,
        location,
        time: eventAt,
      })
    }
  }
  sortHistoryDescending(history)
  return {
    history,
    status: statusText || sanitizeString(order.order_status),
    courier_name: sanitizeString(order.courier_partner || 'Truxcargo'),
    edd: sanitizeString(
      getFirstTruxcargoValue(shipment, [
        'ExpectedDeliveryDate',
        'expected_delivery_date',
        'edd',
        'estimated_delivery_date',
      ]) ||
        order.edd ||
        '',
    ),
    shipment_info: sanitizeString(
      getFirstTruxcargoValue(shipment, ['Instructions', 'remark', 'remarks', 'message']) || '',
    ),
  }
}

const mapEkartTracking = (raw: any, order: OrderSummary): ProviderNormalizedTracking => {
  const history: TrackingHistoryItem[] = []
  const track = raw?.track || raw?.data || raw || {}
  pushHistoryEvent(history, {
    statusCode: track?.status || order.order_status || 'Status Update',
    message: track?.status || track?.message || order.order_status || 'Status Update',
    location: track?.location || '',
    time: track?.updated_at || track?.timestamp || order.updated_at || order.created_at,
  })

  return {
    history,
    status: sanitizeString(track?.status || order.order_status, 'In Transit'),
    courier_name: sanitizeString(order.courier_partner || 'Ekart'),
    edd: sanitizeString(track?.estimated_delivery_date || order.edd || ''),
    shipment_info: sanitizeString(track?.remarks || ''),
  }
}

const mapXpressbeesTracking = (raw: any, order: OrderSummary): ProviderNormalizedTracking => {
  const history: TrackingHistoryItem[] = []
  const event =
    raw?.data?.tracking_data?.[0] ||
    raw?.data?.shipment_track?.[0] ||
    raw?.data?.[0] ||
    raw?.data ||
    raw ||
    {}

  pushHistoryEvent(history, {
    statusCode: event?.status || event?.current_status || order.order_status || 'Status Update',
    message: event?.activity || event?.status || event?.current_status || order.order_status || 'Status Update',
    location: event?.location || event?.city || '',
    time: event?.date || event?.event_time || event?.updated_at || order.updated_at || order.created_at,
  })

  return {
    history,
    status: sanitizeString(event?.status || event?.current_status || order.order_status, 'In Transit'),
    courier_name: sanitizeString(order.courier_partner || 'Xpressbees'),
    edd: sanitizeString(event?.edd || order.edd || ''),
    shipment_info: sanitizeString(event?.remarks || ''),
  }
}

const mapIcarryTracking = (raw: any, order: OrderSummary): ProviderNormalizedTracking => {
  const history: TrackingHistoryItem[] = []
  const event = raw?.data || raw?.tracking || raw || {}
  pushHistoryEvent(history, {
    statusCode: event?.status || event?.current_status || order.order_status || 'Status Update',
    message: event?.message || event?.status || event?.current_status || order.order_status || 'Status Update',
    location: event?.location || event?.city || '',
    time: event?.updated_at || event?.event_time || order.updated_at || order.created_at,
  })
  return {
    history,
    status: sanitizeString(event?.status || event?.current_status || order.order_status, 'In Transit'),
    courier_name: sanitizeString(order.courier_partner || 'iCarry'),
    edd: sanitizeString(event?.expected_delivery_date || order.edd || ''),
    shipment_info: sanitizeString(event?.remarks || ''),
  }
}

const buildTrackingResponse = (
  order: OrderSummary,
  providerData: ProviderNormalizedTracking,
  options: {
    provider: string
    source?: 'courier_api' | 'local_cache'
    stale?: boolean
    warning?: string
  },
): TrackingServiceResponse => {
  const history = [...(providerData.history || [])]
  const fallbackTime = toIsoString(order.updated_at ?? order.created_at ?? new Date())

  if (!history.length) {
    pushHistoryEvent(
      history,
      {
        statusCode: order.order_status ?? 'Status Update',
        message: order.order_status ?? 'Status Update',
        location: '',
        time: fallbackTime,
      },
      fallbackTime,
    )
  }

  sortHistoryDescending(history)

  const status = sanitizeString(
    providerData.status ?? history[0]?.message ?? order.order_status,
    'In Transit',
  )
  const statusCode = normalizeTrackingStatusCode(providerData.status_code ?? history[0]?.status_code ?? status)

  const courierName = sanitizeString(
    providerData.courier_name ?? order.courier_partner ?? order.integration_type ?? 'Courier',
  )

  const eddValue = providerData.edd ?? (order.edd ? sanitizeString(order.edd) : null)

  const shipmentInfoValue =
    providerData.shipment_info || sanitizeString(order.delivery_message ?? '', '') || null

  return {
    id: order.id,
    order_id: order.order_id ?? order.id,
    order_number: order.order_number,
    awb_number: order.awb_number,
    courier_name: courierName,
    provider: options.provider === 'quickpost' ? courierName : options.provider,
    status,
    status_code: statusCode,
    edd: eddValue || null,
    history,
    payment_type: sanitizeString(order.order_type ?? 'prepaid', 'prepaid').toUpperCase(),
    shipment_info: shipmentInfoValue,
    source: options.source ?? 'courier_api',
    stale: options.stale ?? false,
    warning: options.warning,
    last_updated_at: history[0]?.event_time ?? (order.updated_at ? toIsoString(order.updated_at) : null),
  }
}

const awbMatches = (column: any, awb: string) =>
  or(
    eq(column, awb),
    sql`upper(regexp_replace(coalesce(${column}, ''), '[[:space:]]+', '', 'g')) = ${awb}`,
  )

const findOrderByAwb = async (awb: string): Promise<OrderSummary | null> => {
  const normalizedAwb = normalizeAwb(awb)

  const [b2c] = await db
    .select({
      id: b2c_orders.id,
      order_id: b2c_orders.order_id,
      order_number: b2c_orders.order_number,
      integration_type: b2c_orders.integration_type,
      courier_partner: b2c_orders.courier_partner,
      courier_id: b2c_orders.courier_id,
      awb_number: b2c_orders.awb_number,
      order_status: b2c_orders.order_status,
      edd: b2c_orders.edd,
      order_type: b2c_orders.order_type,
      shipment_id: b2c_orders.shipment_id,
      delivery_message: b2c_orders.delivery_message,
      created_at: b2c_orders.created_at,
      updated_at: b2c_orders.updated_at,
    })
    .from(b2c_orders)
    .where(or(awbMatches(b2c_orders.awb_number, normalizedAwb), awbMatches(b2c_orders.shipment_id, normalizedAwb)))
    .limit(1)

  if (b2c) {
    return {
      id: b2c.id,
      order_id: b2c.order_id,
      order_number: b2c.order_number,
      integration_type: b2c.integration_type ?? null,
      courier_partner: b2c.courier_partner,
      courier_id: b2c.courier_id ? Number(b2c.courier_id) : null,
      awb_number: b2c.awb_number ?? b2c.shipment_id ?? normalizedAwb,
      order_status: b2c.order_status,
      edd: b2c.edd,
      order_type: b2c.order_type,
      shipment_id: b2c.shipment_id,
      delivery_message: b2c.delivery_message,
      created_at: b2c.created_at,
      updated_at: b2c.updated_at,
    }
  }

  const [b2b] = await db
    .select({
      id: b2b_orders.id,
      order_id: b2b_orders.order_id,
      order_number: b2b_orders.order_number,
      courier_partner: b2b_orders.courier_partner,
      courier_id: b2b_orders.courier_id,
      awb_number: b2b_orders.awb_number,
      order_status: b2b_orders.order_status,
      order_type: b2b_orders.order_type,
      shipment_id: b2b_orders.shipment_id,
      delivery_message: b2b_orders.delivery_message,
      created_at: b2b_orders.created_at,
      updated_at: b2b_orders.updated_at,
    })
    .from(b2b_orders)
    .where(awbMatches(b2b_orders.awb_number, normalizedAwb))
    .limit(1)

  if (b2b) {
    return {
      id: b2b.id,
      order_id: b2b.order_id,
      order_number: b2b.order_number,
      integration_type: resolveTrackingProviderKey(null, b2b.courier_partner),
      courier_partner: b2b.courier_partner,
      courier_id: b2b.courier_id ? Number(b2b.courier_id) : null,
      awb_number: b2b.awb_number ?? normalizedAwb,
      order_status: b2b.order_status,
      edd: null,
      order_type: b2b.order_type,
      shipment_id: b2b.shipment_id,
      delivery_message: b2b.delivery_message,
      created_at: b2b.created_at,
      updated_at: b2b.updated_at,
    }
  }

  return null
}

const getLocalTrackingEvents = async (order: OrderSummary): Promise<TrackingHistoryItem[]> => {
  const normalizedAwb = normalizeAwb(order.awb_number)
  if (!normalizedAwb) return []

  const events = await db
    .select({
      status_code: tracking_events.status_code,
      status_text: tracking_events.status_text,
      location: tracking_events.location,
      created_at: tracking_events.created_at,
    })
    .from(tracking_events)
    .where(awbMatches(tracking_events.awb_number, normalizedAwb))
    .orderBy(desc(tracking_events.created_at))
    .limit(50)

  return events.map((event) => ({
    status_code: normalizeTrackingStatusCode(event.status_code ?? event.status_text),
    location: sanitizeString(event.location),
    event_time: toIsoString(event.created_at, toIsoString(order.updated_at ?? order.created_at ?? new Date())),
    message: sanitizeString(event.status_text ?? event.status_code, 'Status Update'),
  }))
}

const buildLocalTrackingResponse = async (
  order: OrderSummary,
  providerKey: string,
  warning?: string,
): Promise<TrackingServiceResponse> => {
  const localHistory = await getLocalTrackingEvents(order)

  return buildTrackingResponse(
    order,
    {
      history: localHistory,
      status: localHistory[0]?.message ?? order.order_status ?? 'Status Update',
      status_code: localHistory[0]?.status_code ?? order.order_status ?? 'PP',
      courier_name: order.courier_partner ?? order.integration_type ?? 'Courier',
      edd: order.edd,
      shipment_info: order.delivery_message,
    },
    {
      provider: providerKey,
      source: 'local_cache',
      stale: true,
      warning:
        warning ||
        'Live courier tracking is temporarily unavailable. Showing the latest saved order status.',
    },
  )
}

export const trackByAwbService = async (awb: string): Promise<TrackingServiceResponse> => {
  const normalizedAwb = normalizeAwb(awb)
  if (!normalizedAwb) throw new HttpError(400, 'AWB number is required')

  const order = await findOrderByAwb(normalizedAwb)
  if (!order) {
    throw new HttpError(404, `No order found for AWB: ${normalizedAwb}`)
  }

  const providerKey = resolveTrackingProviderKey(order.integration_type, order.courier_partner)

  let providerData: ProviderNormalizedTracking

  try {
    if (providerKey === 'delhivery') {
      const delhiveryService = new DelhiveryService()
      const raw = await delhiveryService.trackShipment(normalizedAwb)
      providerData = mapDelhiveryTracking(raw, order)
    } else if (providerKey === 'shipmozo') {
      const shipmozoService = new ShipmozoService()
      const raw = await shipmozoService.trackOrder(normalizedAwb)
      providerData = mapShipmozoTracking(raw, order)
    } else if (providerKey === 'shiprocket') {
      const shiprocketService = new ShiprocketCourierService()
      const raw = await shiprocketService.trackByAwb(normalizedAwb)
      providerData = mapShiprocketTracking(raw, order)
    } else if (providerKey === 'quickpost') {
      const raw = await new QuickpostService().track(normalizedAwb)
      providerData = mapQuickpostTracking(raw, order)
    } else if (providerKey === 'truxcargo') {
      const truxcargoService = new TruxcargoService()
      const raw = await truxcargoService.trackShipment({ waybill: normalizedAwb })
      providerData = mapTruxcargoTracking(raw, order)
    } else if (providerKey === 'ekart') {
      const ekartService = new EkartService()
      const raw = await ekartService.trackWbn(normalizedAwb)
      providerData = mapEkartTracking(raw, order)
    } else if (providerKey === 'xpressbees') {
      const xpressbeesService = new XpressbeesService()
      const raw = await xpressbeesService.trackShipment(normalizedAwb)
      providerData = mapXpressbeesTracking(raw, order)
    } else if (providerKey === 'icarry') {
      const shipmentId = Number(order.shipment_id || normalizedAwb || 0)
      if (!Number.isFinite(shipmentId) || shipmentId <= 0) {
        throw new HttpError(
          400,
          'iCarry tracking requires shipment_id on order. Rebook or sync shipment mapping first.',
        )
      }
      const icarryService = new IcarryService()
      const raw = await icarryService.trackShipment({ shipment_id: shipmentId })
      providerData = mapIcarryTracking(raw, order)
    } else {
      throw new HttpError(400, 'Unsupported integration_type for tracking')
    }
  } catch (err: any) {
    const status = err?.status ?? err?.response?.status ?? 500
    const message =
      err?.response?.data?.message ?? err?.message ?? 'Failed to fetch tracking information'
    if (status >= 500 || err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT') {
      return buildLocalTrackingResponse(order, providerKey)
    }

    return buildLocalTrackingResponse(order, providerKey, message)
  }

  return buildTrackingResponse(order, providerData, { provider: providerKey })
}


export const trackByOrderService = async ({
  orderNumber,
  email,
  phone,
}: {
  orderNumber?: string
  email?: string
  phone?: string
}) => {
  const normalizedOrderNumber = normalizeOrderNumber(orderNumber)
  const normalizedEmail = email ? email.trim().toLowerCase() : undefined
  const normalizedPhone = phone ? normalizePhoneDigits(phone) : undefined

  if (!normalizedOrderNumber || (!normalizedEmail && !normalizedPhone)) {
    throw new HttpError(400, 'Order number and either email or phone are required')
  }

  const emailMatches = (column: any, value: string) =>
    sql`lower(coalesce(${column}, '')) = ${value}`

  const phoneMatches = (column: any, value: string) => {
    const tail = value.length > 10 ? value.slice(-10) : value
    return sql`right(regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g'), ${tail.length}) = ${tail}`
  }

  const orderMatches = (orderColumn: any, idColumn: any) => {
    const value = normalizedOrderNumber.toLowerCase()
    return or(
      sql`lower(trim(coalesce(${orderColumn}, ''))) = ${value}`,
      sql`lower(trim(coalesce(${idColumn}, ''))) = ${value}`,
    )
  }

  const userConditions: SQL[] = []
  if (normalizedEmail) userConditions.push(emailMatches(users.email, normalizedEmail))
  if (normalizedPhone) userConditions.push(phoneMatches(users.phone, normalizedPhone))

  const matchedUsers = userConditions.length
    ? await db
        .select({ id: users.id })
        .from(users)
        .where(or(...userConditions))
        .limit(10)
    : []
  const userIds = matchedUsers.map((user) => user.id)

  const b2cContactConditions: SQL[] = []
  if (normalizedEmail) b2cContactConditions.push(emailMatches(b2c_orders.buyer_email, normalizedEmail))
  if (normalizedPhone) b2cContactConditions.push(phoneMatches(b2c_orders.buyer_phone, normalizedPhone))
  if (userIds.length) b2cContactConditions.push(inArray(b2c_orders.user_id, userIds))

  const [b2c] = await db
    .select({
      id: b2c_orders.id,
      order_id: b2c_orders.order_id,
      order_number: b2c_orders.order_number,
      integration_type: b2c_orders.integration_type,
      courier_partner: b2c_orders.courier_partner,
      courier_id: b2c_orders.courier_id,
      awb_number: b2c_orders.awb_number,
      order_status: b2c_orders.order_status,
      edd: b2c_orders.edd,
      order_type: b2c_orders.order_type,
      shipment_id: b2c_orders.shipment_id,
      delivery_message: b2c_orders.delivery_message,
      created_at: b2c_orders.created_at,
      updated_at: b2c_orders.updated_at,
    })
    .from(b2c_orders)
    .where(and(orderMatches(b2c_orders.order_number, b2c_orders.order_id), or(...b2cContactConditions)))
    .limit(1)

  if (b2c) {
    return {
      id: b2c.id,
      order_id: b2c.order_id,
      order_number: b2c.order_number,
      integration_type: b2c.integration_type ?? null,
      courier_partner: b2c.courier_partner,
      courier_id: b2c.courier_id ? Number(b2c.courier_id) : null,
      awb_number: b2c.awb_number ?? '',
      order_status: b2c.order_status,
      edd: b2c.edd,
      order_type: b2c.order_type,
      shipment_id: b2c.shipment_id,
      delivery_message: b2c.delivery_message,
      created_at: b2c.created_at,
      updated_at: b2c.updated_at,
    }
  }

  const b2bContactConditions: SQL[] = []
  if (normalizedEmail) b2bContactConditions.push(emailMatches(b2b_orders.buyer_email, normalizedEmail))
  if (normalizedPhone) b2bContactConditions.push(phoneMatches(b2b_orders.buyer_phone, normalizedPhone))
  if (userIds.length) b2bContactConditions.push(inArray(b2b_orders.user_id, userIds))

  const [b2b] = await db
    .select({
      id: b2b_orders.id,
      order_id: b2b_orders.order_id,
      order_number: b2b_orders.order_number,
      courier_partner: b2b_orders.courier_partner,
      courier_id: b2b_orders.courier_id,
      awb_number: b2b_orders.awb_number,
      order_status: b2b_orders.order_status,
      order_type: b2b_orders.order_type,
      shipment_id: b2b_orders.shipment_id,
      delivery_message: b2b_orders.delivery_message,
      created_at: b2b_orders.created_at,
      updated_at: b2b_orders.updated_at,
    })
    .from(b2b_orders)
    .where(and(orderMatches(b2b_orders.order_number, b2b_orders.order_id), or(...b2bContactConditions)))
    .limit(1)

  if (b2b) {
    return {
      id: b2b.id,
      order_id: b2b.order_id,
      order_number: b2b.order_number,
      integration_type: resolveTrackingProviderKey(null, b2b.courier_partner),
      courier_partner: b2b.courier_partner,
      courier_id: b2b.courier_id ? Number(b2b.courier_id) : null,
      awb_number: b2b.awb_number ?? '',
      order_status: b2b.order_status,
      edd: null,
      order_type: b2b.order_type,
      shipment_id: b2b.shipment_id,
      delivery_message: b2b.delivery_message,
      created_at: b2b.created_at,
      updated_at: b2b.updated_at,
    }
  }

  throw new HttpError(404, `No order found with order number: ${normalizedOrderNumber}`)
}

