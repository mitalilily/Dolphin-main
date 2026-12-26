import { and, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm'
import { Request, Response } from 'express'
import Papa from 'papaparse'
import { ADMIN_SUPPORTED_COURIER_PROVIDERS } from '../../constants/courierProviders'
import { SHIPROCKET_COURIER_SEEDS } from '../../constants/shiprocketCouriers'
import { SHIPMOZO_COURIER_SEEDS } from '../../constants/shipmozoCouriers'
import { TRUXCARGO_COURIER_SEEDS } from '../../constants/truxcargoCouriers'
import { ICARRY_COURIER_SEEDS } from '../../constants/icarryCouriers'
import { db } from '../../models/client'
import {
  deleteCourierService,
  deleteShippingRate,
  getShippingRates,
  ShippingRateUpdatePayload,
  updateShippingRate,
  upsertShippingRate,
} from '../../models/services/courierIntegration.service'
import {
  DEFAULT_EKART_BASE_URL,
  normalizeEkartBaseUrl,
} from '../../models/services/courierCredentials.service'
import { EkartService } from '../../models/services/couriers/ekart.service'
import { IcarryService } from '../../models/services/couriers/icarry.service'
import { ShiprocketCourierService } from '../../models/services/couriers/shiprocket.service'
import { ShipmozoService } from '../../models/services/couriers/shipmozo.service'
import { TruxcargoService } from '../../models/services/couriers/truxcargo.service'
import { XpressbeesService } from '../../models/services/couriers/xpressbees.service'
import { QUICKPOST_API_BASE, QuickpostService } from '../../models/services/couriers/quickpost.service'
import { syncQuickpostCouriers } from '../../models/services/couriers/quickpostCatalog.service'
import { pollTruxcargoTracking } from '../../crons/truxcargoTracking'
import { fetchAvailableCouriersWithRatesAdmin } from '../../models/services/shiprocket.service'
import { courier_credentials } from '../../models/schema/courierCredentials'
import { couriers } from '../../models/schema/couriers'
import { getAllZones } from '../../models/services/zone.service'

export interface ShippingRateFilters {
  courier_name?: string[]
  mode?: string
  min_weight?: number
  plan_id?: string
  business_type?: 'b2b' | 'b2c'
}

const extractIcarryEstimateRows = (icarryResp: any) => {
  return Array.isArray(icarryResp?.estimate)
    ? icarryResp.estimate
    : Array.isArray(icarryResp?.data?.estimate)
      ? icarryResp.data.estimate
      : Array.isArray(icarryResp?.data)
        ? icarryResp.data
        : []
}

const normalizeIcarryCourierRows = (estimateRows: any[]) =>
  estimateRows
    .map((record: any) => {
      const courierId = Number(
        record?.courier_id ??
          record?.courierId ??
          record?.id ??
          record?.service_id ??
          record?.provider_id ??
          NaN,
      )
      const courierName = String(
        record?.courier_name ?? record?.courier ?? record?.provider_name ?? record?.name ?? '',
      ).trim()

      if (!Number.isFinite(courierId) || !courierName) return null

      return {
        id: courierId,
        name: courierName,
        serviceProvider: 'icarry',
        isEnabled: true,
        businessType: ['b2c'],
        updatedAt: new Date(),
      }
    })
    .filter((row: any) => Boolean(row))

const upsertIcarryCouriers = async (normalizedIcarryRows: any[]) => {
  if (!normalizedIcarryRows.length) return 0
  await db
    .insert(couriers)
    .values(normalizedIcarryRows as any)
    .onConflictDoUpdate({
      target: [couriers.id, couriers.serviceProvider],
      set: {
        name: sql`excluded.name`,
        // Preserve manually disabled status instead of forcing re-enable on sync.
        isEnabled: sql`${couriers.isEnabled}`,
        businessType: sql`excluded.business_type`,
        updatedAt: new Date(),
      },
    })
  return normalizedIcarryRows.length
}

const upsertStaticProviderCouriers = async (
  provider: string,
  rows: Array<{ id: number; name: string; businessType: readonly ('b2c' | 'b2b')[] }>,
) => {
  if (!rows.length) return 0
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
        isEnabled: sql`${couriers.isEnabled}`,
        businessType: sql`excluded.business_type`,
        updatedAt: new Date(),
      },
    })
  return rows.length
}

const ensureProviderSeedRows = async (provider: string) => {
  const normalized = String(provider || '').trim().toLowerCase()
  if (!normalized) return 0

  if (normalized === 'shiprocket') {
    return upsertStaticProviderCouriers('shiprocket', SHIPROCKET_COURIER_SEEDS)
  }
  if (normalized === 'shipmozo') {
    return upsertStaticProviderCouriers('shipmozo', SHIPMOZO_COURIER_SEEDS)
  }
  if (normalized === 'truxcargo') {
    return upsertStaticProviderCouriers('truxcargo', TRUXCARGO_COURIER_SEEDS)
  }
  if (normalized === 'icarry') {
    return upsertStaticProviderCouriers('icarry', ICARRY_COURIER_SEEDS)
  }

  return 0
}

export const fetchAvailableCouriersForAdmin = async (req: Request, res: Response) => {
  try {
    const {
      origin,
      destination,
      payment_type,
      order_amount,
      weight,
      length,
      breadth,
      height,
      shipment_type,
      plan_id,
      isCalculator,
      context,
    } = req.body
    if (!origin || !destination) {
      return res.status(400).json({
        success: false,
        error: 'pickupPincode and deliveryPincode are required',
      })
    }

    const couriers = await fetchAvailableCouriersWithRatesAdmin(
      {
        origin: Number(origin),
        destination: Number(destination),
        payment_type: payment_type,
        order_amount: order_amount,
        shipment_type: shipment_type,
        weight: Number(weight),
        length: Number(length),
        breadth: Number(breadth),
        height: Number(height),
        isCalculator: isCalculator === true || context === 'rate_calculator',
      },
      plan_id,
    )

    return res.json({ success: true, data: couriers ?? [] })
  } catch (err: any) {
    console.error('Error fetching couriers:', err.message)
    return res.status(500).json({ success: false, error: err.message })
  }
}

export const getShippingRatesController = async (req: Request, res: Response) => {
  try {
    let courierNames: string[] = []

    const rawCourierNames = req.query['courier_name[]'] ?? req.query.courier_name

    if (Array.isArray(rawCourierNames)) {
      courierNames = rawCourierNames.flat().filter(Boolean).map(String)
    } else if (typeof rawCourierNames === 'string') {
      courierNames = [rawCourierNames]
    }

    const filters: ShippingRateFilters = {
      courier_name: courierNames.length ? courierNames : undefined,
      mode: req.query.mode as string | undefined,
      min_weight:
        (req.query.businessType as string | undefined)?.toLowerCase() === 'b2c'
          ? undefined
          : req.query.min_weight
            ? Number(req.query.min_weight)
            : undefined,
      plan_id: req.query.planId as string | undefined,
      business_type: (req.query.businessType as 'b2b' | 'b2c') || undefined,
    }

    const rates = await getShippingRates(filters)
    res.json({ success: true, data: rates })
  } catch (err) {
    console.error('Error fetching shipping rates:', err)
    res.status(500).json({ success: false, message: 'Internal Server Error' })
  }
}

export const getAllCouriersController = async (req: Request, res: Response) => {
  try {
    const courierList = await db
      .select({
        id: couriers.id,
        name: couriers.name,
        serviceProvider: couriers.serviceProvider,
        isEnabled: couriers.isEnabled,
        createdAt: couriers.createdAt,
      })
      .from(couriers)
      .where(
        inArray(sql`lower(${couriers.serviceProvider})`, [...ADMIN_SUPPORTED_COURIER_PROVIDERS]),
      )
      .orderBy(desc(couriers.createdAt))

    res.json({ success: true, data: courierList })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false })
  }
}

export const getAllCouriersListController = async (req: Request, res: Response) => {
  try {
    let icarrySyncError: string | null = null

    await db
      .insert(couriers)
      .values(
        SHIPROCKET_COURIER_SEEDS.map((row) => ({
          id: row.id,
          name: row.name,
          serviceProvider: 'shiprocket',
          isEnabled: true,
          businessType: row.businessType,
          updatedAt: new Date(),
        })) as any,
      )
      .onConflictDoUpdate({
        target: [couriers.id, couriers.serviceProvider],
        set: {
          name: sql`excluded.name`,
          isEnabled: sql`${couriers.isEnabled}`,
          businessType: sql`excluded.business_type`,
          updatedAt: new Date(),
        },
      })

    await db
      .insert(couriers)
      .values(
        TRUXCARGO_COURIER_SEEDS.map((row) => ({
          id: row.id,
          name: row.name,
          serviceProvider: 'truxcargo',
          isEnabled: true,
          businessType: row.businessType,
          updatedAt: new Date(),
        })) as any,
      )
      .onConflictDoUpdate({
        target: [couriers.id, couriers.serviceProvider],
        set: {
          name: sql`excluded.name`,
          isEnabled: sql`${couriers.isEnabled}`,
          businessType: sql`excluded.business_type`,
          updatedAt: new Date(),
        },
      })

    await db
      .insert(couriers)
      .values(
        SHIPMOZO_COURIER_SEEDS.map((row) => ({
          id: row.id,
          name: row.name,
          serviceProvider: 'shipmozo',
          isEnabled: true,
          businessType: row.businessType,
          updatedAt: new Date(),
        })) as any,
      )
      .onConflictDoUpdate({
        target: [couriers.id, couriers.serviceProvider],
        set: {
          name: sql`excluded.name`,
          isEnabled: sql`${couriers.isEnabled}`,
          businessType: sql`excluded.business_type`,
          updatedAt: new Date(),
        },
      })

    await upsertStaticProviderCouriers('icarry', ICARRY_COURIER_SEEDS)

    const shouldSyncIcarry =
      String(req.query.syncIcarry ?? 'true')
        .trim()
        .toLowerCase() !== 'false'

    if (shouldSyncIcarry) {
      try {
        const icarry = new IcarryService()
        const icarryResp = await icarry.getEstimateSingleShipment({
          origin_pincode: 110001,
          destination_pincode: 400001,
          origin_country_code: 'IN',
          destination_country_code: 'IN',
          shipment_mode: 'S',
          shipment_type: 'P',
          shipment_value: 1000,
          weight: 0.5,
          length: 10,
          breadth: 10,
          height: 10,
        })
        const normalizedIcarryRows = normalizeIcarryCourierRows(extractIcarryEstimateRows(icarryResp))
        await upsertIcarryCouriers(normalizedIcarryRows)
      } catch (icarrySyncErr: any) {
        icarrySyncError = String(icarrySyncErr?.message || icarrySyncErr || 'iCarry sync failed')
        console.warn(
          '[Courier List] iCarry sync skipped due to API error:',
          String(icarrySyncErr?.message || icarrySyncErr),
        )
      }
    }

    const { search, serviceProvider, businessType } = req.query

    const whereClauses = [
      inArray(sql`lower(${couriers.serviceProvider})`, [...ADMIN_SUPPORTED_COURIER_PROVIDERS]),
    ]

    // Filter by search (name or id)
    if (search && typeof search === 'string' && search.trim()) {
      const searchTerm = `%${search.trim()}%`
      whereClauses.push(
        or(
          ilike(couriers.name, searchTerm),
          sql`CAST(${couriers.id} AS TEXT) ILIKE ${searchTerm}`,
        )!,
      )
    }

    // Filter by service provider
    if (serviceProvider && typeof serviceProvider === 'string' && serviceProvider.trim()) {
      whereClauses.push(eq(couriers.serviceProvider, serviceProvider.trim()))
    }

    // Filter by business type (b2c or b2b)
    if (businessType && typeof businessType === 'string') {
      const normalizedBusinessType = businessType.trim().toLowerCase()
      if (normalizedBusinessType === 'b2c' || normalizedBusinessType === 'b2b') {
        // Construct JSONB array string - value is validated above (only 'b2c' or 'b2b')
        const jsonbArrayStr = JSON.stringify([normalizedBusinessType])
        // Match the pattern from shiprocket.service.ts - construct the full JSONB literal
        whereClauses.push(
          sql`${couriers.businessType} @> ${sql.raw(
            `'${jsonbArrayStr.replace(/'/g, "''")}'::jsonb`,
          )}`,
        )
      }
    }

    const whereCondition = whereClauses.length > 0 ? and(...whereClauses) : undefined

    const courierList = await db
      .select()
      .from(couriers)
      .where(whereCondition)
      .orderBy(desc(couriers.createdAt))

    res.json({
      success: true,
      data: courierList,
      syncDiagnostics: {
        icarry: {
          attempted: shouldSyncIcarry,
          success: shouldSyncIcarry ? !icarrySyncError : null,
          message: icarrySyncError,
        },
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to fetch couriers' })
  }
}

export const updateCourierStatusController = async (req: Request, res: Response) => {
  const { id } = req.params
  const { serviceProvider, isEnabled, businessType } = req.body

  try {
    if (!serviceProvider) {
      return res.status(400).json({
        success: false,
        message: 'serviceProvider is required',
      })
    }

    // Build update object
    const updateData: any = {
      updatedAt: new Date(),
    }

    // Update isEnabled if provided
    if (typeof isEnabled === 'boolean') {
      updateData.isEnabled = isEnabled
    }

    // Update businessType if provided
    if (businessType && Array.isArray(businessType) && businessType.length > 0) {
      // Validate businessType values
      const validTypes = businessType.filter((type) => type === 'b2c' || type === 'b2b')
      if (validTypes.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'businessType must contain at least one valid value: "b2c" or "b2b"',
        })
      }
      updateData.businessType = validTypes
    }

    // Check if there's anything to update
    if (Object.keys(updateData).length === 1) {
      // Only updatedAt was added, nothing to update
      return res.status(400).json({
        success: false,
        message: 'No valid fields to update. Provide isEnabled and/or businessType',
      })
    }

    const updated = await db
      .update(couriers)
      .set(updateData)
      .where(and(eq(couriers.id, Number(id)), eq(couriers.serviceProvider, serviceProvider)))
      .returning()

    if (!updated.length) {
      return res.status(404).json({ success: false, message: 'Courier not found' })
    }

    res.json({ success: true, data: updated[0] })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to update courier' })
  }
}

export const getServiceProvidersController = async (req: Request, res: Response) => {
  try {
    // Only expose the main integrated service providers in the enable/disable UI
    const allowedProviders: string[] = [...ADMIN_SUPPORTED_COURIER_PROVIDERS]

    const rows = await db
      .select({
        serviceProvider: couriers.serviceProvider,
        totalCouriers: sql<number>`count(*)`,
        enabledCouriers: sql<number>`sum(case when ${couriers.isEnabled} then 1 else 0 end)`,
      })
      .from(couriers)
      .where(inArray(couriers.serviceProvider, allowedProviders))
      .groupBy(couriers.serviceProvider)
      .orderBy(couriers.serviceProvider)

    const byProvider = new Map(
      rows.map((row) => [
        row.serviceProvider,
        {
          serviceProvider: row.serviceProvider,
          totalCouriers: Number(row.totalCouriers || 0),
          enabledCouriers: Number(row.enabledCouriers || 0),
          isEnabled: Number(row.enabledCouriers || 0) > 0,
        },
      ]),
    )

    // Ensure allowed providers are always visible in admin UI,
    // even when no rows exist in couriers table yet.
    const providers = allowedProviders.map((provider) => ({
      serviceProvider: provider,
      totalCouriers: byProvider.get(provider)?.totalCouriers ?? 0,
      enabledCouriers: byProvider.get(provider)?.enabledCouriers ?? 0,
      isEnabled: byProvider.get(provider)?.isEnabled ?? false,
    }))

    res.json({ success: true, data: providers })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to fetch service providers' })
  }
}

export const updateServiceProviderStatusController = async (req: Request, res: Response) => {
  const { serviceProvider } = req.params
  const { isEnabled } = req.body

  try {
    const allowedProviders: string[] = [...ADMIN_SUPPORTED_COURIER_PROVIDERS]
    const normalizedProvider = String(serviceProvider || '').trim().toLowerCase()

    if (!normalizedProvider || typeof isEnabled !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'serviceProvider (param) and boolean isEnabled (body) are required',
      })
    }
    if (!allowedProviders.includes(normalizedProvider)) {
      return res.status(400).json({
        success: false,
        message: `Only these providers are supported: ${allowedProviders.join(', ')}`,
      })
    }

    if (isEnabled) {
      await ensureProviderSeedRows(normalizedProvider)
    }

    const updated = await db
      .update(couriers)
      .set({
        isEnabled,
        updatedAt: new Date(),
      })
      .where(eq(couriers.serviceProvider, normalizedProvider))
      .returning()

    if (!updated.length) {
      return res.status(404).json({
        success: false,
        message: `No couriers found for provider ${normalizedProvider}. Sync/add couriers first.`,
      })
    }

    res.json({
      success: true,
      data: {
        serviceProvider: normalizedProvider,
        isEnabled,
        affectedCouriers: updated.length,
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to update service provider status' })
  }
}

export const getCourierCredentialsController = async (req: Request, res: Response) => {
  try {
    const rows = await db
      .select({
        provider: courier_credentials.provider,
        apiBase: courier_credentials.apiBase,
        clientName: courier_credentials.clientName,
        apiKey: courier_credentials.apiKey,
        clientId: courier_credentials.clientId,
        username: courier_credentials.username,
        password: courier_credentials.password,
        webhookSecret: courier_credentials.webhookSecret,
      })
      .from(courier_credentials)
      .where(inArray(courier_credentials.provider, [...ADMIN_SUPPORTED_COURIER_PROVIDERS]))

    const defaults = {
      delhivery: {
        provider: 'delhivery',
        apiBase: 'https://track.delhivery.com',
        clientName: '',
        hasApiKey: false,
        apiKeyMasked: '',
      },
      ekart: {
        provider: 'ekart',
        apiBase: DEFAULT_EKART_BASE_URL,
        clientId: '',
        username: '',
        hasPassword: false,
        hasWebhookSecret: false,
      },
      xpressbees: {
        provider: 'xpressbees',
        apiBase: 'https://shipment.xpressbees.com',
        username: '',
        hasApiKey: false,
        apiKeyMasked: '',
        hasPassword: false,
        hasWebhookSecret: false,
      },
      shipmozo: {
        provider: 'shipmozo',
        apiBase: 'https://shipping-api.com/app/api/v1',
        publicKey: '',
        hasPrivateKey: false,
        privateKeyMasked: '',
        username: '',
        hasPassword: false,
        defaultWarehouseId: '',
      },
      shiprocket: {
        provider: 'shiprocket',
        apiBase: 'https://apiv2.shiprocket.in/v1/external',
        username: '',
        hasAuthToken: false,
        authTokenMasked: '',
        hasPassword: false,
        defaultPickupLocation: '',
        defaultChannelId: '',
      },
      truxcargo: {
        provider: 'truxcargo',
        apiBase: 'https://b2b.truxcargo.com',
        userId: '',
        hasApiKey: false,
        apiKeyMasked: '',
      },
      icarry: {
        provider: 'icarry',
        apiBase: '',
        username: '',
        hasPassword: false,
        hasApiKey: false,
        apiKeyMasked: '',
        clientId: '',
      },
      quickpost: {
        provider: 'quickpost', apiBase: QUICKPOST_API_BASE,
        email: '', userId: '', hasPassword: false,
      },
    }

    const data = rows.reduce<Record<string, any>>((acc, row) => {
      const provider = (row.provider || '').toLowerCase()
      if (!provider) return acc
      if (provider === 'delhivery') {
        const apiKey = row.apiKey || ''
        acc.delhivery = {
          provider: 'delhivery',
          apiBase: row.apiBase || 'https://track.delhivery.com',
          clientName: row.clientName || '',
          hasApiKey: Boolean(apiKey.trim()),
          apiKeyMasked: apiKey
            ? `${apiKey.slice(0, 4)}${'*'.repeat(Math.max(apiKey.length - 8, 0))}${apiKey.slice(-4)}`
            : '',
        }
      } else if (provider === 'ekart') {
        const hasPassword = Boolean((row.password || '').trim())
        const hasWebhookSecret = Boolean((row.webhookSecret || '').trim())
        acc.ekart = {
          provider: 'ekart',
          apiBase: normalizeEkartBaseUrl(row.apiBase) || DEFAULT_EKART_BASE_URL,
          clientId: row.clientId || '',
          username: row.username || '',
          hasPassword,
          hasWebhookSecret,
        }
      } else if (provider === 'xpressbees') {
        const apiKey = row.apiKey || ''
        const hasPassword = Boolean((row.password || '').trim())
        const hasWebhookSecret = Boolean((row.webhookSecret || '').trim())
        acc.xpressbees = {
          provider: 'xpressbees',
          apiBase: row.apiBase || 'https://shipment.xpressbees.com',
          username: row.username || '',
          hasApiKey: Boolean(apiKey.trim()),
          apiKeyMasked: apiKey
            ? `${apiKey.slice(0, 4)}${'*'.repeat(Math.max(apiKey.length - 8, 0))}${apiKey.slice(-4)}`
            : '',
          hasPassword,
          hasWebhookSecret,
        }
      } else if (provider === 'shipmozo') {
        const privateKey = row.apiKey || ''
        const hasPassword = Boolean((row.password || '').trim())
        acc.shipmozo = {
          provider: 'shipmozo',
          apiBase: row.apiBase || 'https://shipping-api.com/app/api/v1',
          publicKey: row.clientId || '',
          hasPrivateKey: Boolean(privateKey.trim()),
          privateKeyMasked: privateKey
            ? `${privateKey.slice(0, 4)}${'*'.repeat(Math.max(privateKey.length - 8, 0))}${privateKey.slice(-4)}`
            : '',
          username: row.username || '',
          hasPassword,
          defaultWarehouseId: row.clientName || '',
        }
      } else if (provider === 'shiprocket') {
        const authToken = row.apiKey || ''
        const hasPassword = Boolean((row.password || '').trim())
        acc.shiprocket = {
          provider: 'shiprocket',
          apiBase: row.apiBase || 'https://apiv2.shiprocket.in/v1/external',
          username: row.username || '',
          hasAuthToken: Boolean(authToken.trim()),
          authTokenMasked: authToken
            ? `${authToken.slice(0, 4)}${'*'.repeat(Math.max(authToken.length - 8, 0))}${authToken.slice(-4)}`
            : '',
          hasPassword,
          defaultPickupLocation: row.clientName || '',
          defaultChannelId: row.clientId || '',
        }
      } else if (provider === 'truxcargo') {
        const apiKey = row.apiKey || ''
        acc.truxcargo = {
          provider: 'truxcargo',
          apiBase: row.apiBase || 'https://b2b.truxcargo.com',
          userId: row.clientId || '',
          hasApiKey: Boolean(apiKey.trim()),
          apiKeyMasked: apiKey
            ? `${apiKey.slice(0, 4)}${'*'.repeat(Math.max(apiKey.length - 8, 0))}${apiKey.slice(-4)}`
            : '',
        }
      } else if (provider === 'icarry') {
        const apiKey = row.apiKey || ''
        const hasPassword = Boolean((row.password || '').trim())
        acc.icarry = {
          provider: 'icarry',
          apiBase: row.apiBase || '',
          username: row.username || '',
          hasPassword,
          hasApiKey: Boolean(apiKey.trim()),
          apiKeyMasked: apiKey
            ? `${apiKey.slice(0, 4)}${'*'.repeat(Math.max(apiKey.length - 8, 0))}${apiKey.slice(-4)}`
            : '',
          clientId: row.clientId || '',
        }
      } else if (provider === 'quickpost') {
        acc.quickpost = {
          provider: 'quickpost', apiBase: row.apiBase || QUICKPOST_API_BASE,
          email: row.username || '', userId: row.clientId || '',
          hasPassword: Boolean((row.password || '').trim()),
        }
      }
      return acc
    }, { ...defaults })

    res.json({
      success: true,
      data,
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to fetch courier credentials' })
  }
}

export const updateDelhiveryCredentialsController = async (req: Request, res: Response) => {
  const { apiBase, clientName, apiKey } = req.body || {}

  try {
    const nextApiBase = typeof apiBase === 'string' ? apiBase.trim() : undefined
    const nextClientName = typeof clientName === 'string' ? clientName.trim() : undefined
    const nextApiKey = typeof apiKey === 'string' ? apiKey.trim() : undefined
    const hasNewApiKey = typeof nextApiKey === 'string' && nextApiKey.length > 0

    const [existing] = await db
      .select({ id: courier_credentials.id })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'delhivery'))
      .limit(1)

    if (existing) {
      const updatePayload: Record<string, any> = {
        updatedAt: new Date(),
      }
      if (nextApiBase !== undefined) {
        updatePayload.apiBase = nextApiBase || 'https://track.delhivery.com'
      }
      if (nextClientName !== undefined) {
        updatePayload.clientName = nextClientName
      }
      if (hasNewApiKey) {
        updatePayload.apiKey = nextApiKey
      }

      await db
        .update(courier_credentials)
        .set(updatePayload)
        .where(eq(courier_credentials.provider, 'delhivery'))
    } else {
      await db.insert(courier_credentials).values({
        provider: 'delhivery',
        apiBase: nextApiBase || 'https://track.delhivery.com',
        clientName: nextClientName || '',
        apiKey: hasNewApiKey ? nextApiKey : '',
      })
    }

    const [saved] = await db
      .select({
        apiBase: courier_credentials.apiBase,
        clientName: courier_credentials.clientName,
        apiKey: courier_credentials.apiKey,
      })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'delhivery'))
      .limit(1)

    res.json({
      success: true,
      message: 'Delhivery credentials updated successfully',
      data: {
        provider: 'delhivery',
        apiBase: saved?.apiBase || 'https://track.delhivery.com',
        clientName: saved?.clientName || '',
        hasApiKey: Boolean((saved?.apiKey || '').trim()),
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to update Delhivery credentials' })
  }
}

export const updateEkartCredentialsController = async (req: Request, res: Response) => {
  const { apiBase, clientId, username, password, webhookSecret } = req.body || {}

  try {
    const nextApiBase = typeof apiBase === 'string' ? normalizeEkartBaseUrl(apiBase) : undefined
    const nextClientId = typeof clientId === 'string' ? clientId.trim() : undefined
    const nextUsername = typeof username === 'string' ? username.trim() : undefined
    const nextPassword = typeof password === 'string' ? password.trim() : undefined
    const nextWebhookSecret =
      typeof webhookSecret === 'string' ? webhookSecret.trim() : undefined
    const hasPassword = typeof nextPassword === 'string' && nextPassword.length > 0
    const hasWebhookSecret =
      typeof nextWebhookSecret === 'string' && nextWebhookSecret.length > 0

    const [existing] = await db
      .select({ id: courier_credentials.id })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'ekart'))
      .limit(1)

    if (existing) {
      const updatePayload: Record<string, any> = {
        updatedAt: new Date(),
      }
      if (nextApiBase !== undefined) {
        updatePayload.apiBase = nextApiBase || DEFAULT_EKART_BASE_URL
      }
      if (nextClientId !== undefined) {
        updatePayload.clientId = nextClientId
      }
      if (nextUsername !== undefined) {
        updatePayload.username = nextUsername
      }
      if (hasPassword) {
        updatePayload.password = nextPassword
      }
      if (hasWebhookSecret) {
        updatePayload.webhookSecret = nextWebhookSecret
      }

      await db
        .update(courier_credentials)
        .set(updatePayload)
        .where(eq(courier_credentials.provider, 'ekart'))
    } else {
      await db.insert(courier_credentials).values({
        provider: 'ekart',
        apiBase: nextApiBase || DEFAULT_EKART_BASE_URL,
        clientName: '',
        apiKey: '',
        clientId: nextClientId || '',
        username: nextUsername || '',
        password: hasPassword ? nextPassword : '',
        webhookSecret: hasWebhookSecret ? nextWebhookSecret : '',
      })
    }

    EkartService.clearCachedConfig()

    const [saved] = await db
      .select({
        apiBase: courier_credentials.apiBase,
        clientId: courier_credentials.clientId,
        username: courier_credentials.username,
        password: courier_credentials.password,
        webhookSecret: courier_credentials.webhookSecret,
      })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'ekart'))
      .limit(1)

    res.json({
      success: true,
      message: 'Ekart credentials updated successfully',
      data: {
        provider: 'ekart',
        apiBase: normalizeEkartBaseUrl(saved?.apiBase) || DEFAULT_EKART_BASE_URL,
        clientId: saved?.clientId || '',
        username: saved?.username || '',
        hasPassword: Boolean((saved?.password || '').trim()),
        hasWebhookSecret: Boolean((saved?.webhookSecret || '').trim()),
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to update Ekart credentials' })
  }
}

export const updateXpressbeesCredentialsController = async (req: Request, res: Response) => {
  const { apiBase, username, password, apiKey, webhookSecret } = req.body || {}

  try {
    const nextApiBase = typeof apiBase === 'string' ? apiBase.trim() : undefined
    const nextUsername = typeof username === 'string' ? username.trim() : undefined
    const nextPassword = typeof password === 'string' ? password.trim() : undefined
    const nextApiKey = typeof apiKey === 'string' ? apiKey.trim() : undefined
    const nextWebhookSecret =
      typeof webhookSecret === 'string' ? webhookSecret.trim() : undefined
    const hasPassword = typeof nextPassword === 'string' && nextPassword.length > 0
    const hasApiKey = typeof nextApiKey === 'string' && nextApiKey.length > 0
    const hasWebhookSecret =
      typeof nextWebhookSecret === 'string' && nextWebhookSecret.length > 0

    const [existing] = await db
      .select({ id: courier_credentials.id })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'xpressbees'))
      .limit(1)

    if (existing) {
      const updatePayload: Record<string, any> = {
        updatedAt: new Date(),
      }
      if (nextApiBase !== undefined) {
        updatePayload.apiBase = nextApiBase || 'https://shipment.xpressbees.com'
      }
      if (nextUsername !== undefined) {
        updatePayload.username = nextUsername
      }
      if (hasPassword) {
        updatePayload.password = nextPassword
      }
      if (hasApiKey) {
        updatePayload.apiKey = nextApiKey
      }
      if (hasWebhookSecret) {
        updatePayload.webhookSecret = nextWebhookSecret
      }

      await db
        .update(courier_credentials)
        .set(updatePayload)
        .where(eq(courier_credentials.provider, 'xpressbees'))
    } else {
      await db.insert(courier_credentials).values({
        provider: 'xpressbees',
        apiBase: nextApiBase || 'https://shipment.xpressbees.com',
        clientName: '',
        apiKey: hasApiKey ? nextApiKey : '',
        clientId: '',
        username: nextUsername || '',
        password: hasPassword ? nextPassword : '',
        webhookSecret: hasWebhookSecret ? nextWebhookSecret : '',
      })
    }

    XpressbeesService.clearCachedConfig()

    const [saved] = await db
      .select({
        apiBase: courier_credentials.apiBase,
        username: courier_credentials.username,
        password: courier_credentials.password,
        apiKey: courier_credentials.apiKey,
        webhookSecret: courier_credentials.webhookSecret,
      })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'xpressbees'))
      .limit(1)

    res.json({
      success: true,
      message: 'Xpressbees credentials updated successfully',
      data: {
        provider: 'xpressbees',
        apiBase: saved?.apiBase || 'https://shipment.xpressbees.com',
        username: saved?.username || '',
        hasPassword: Boolean((saved?.password || '').trim()),
        hasApiKey: Boolean((saved?.apiKey || '').trim()),
        hasWebhookSecret: Boolean((saved?.webhookSecret || '').trim()),
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to update Xpressbees credentials' })
  }
}

export const syncServiceProviderCouriersController = async (req: Request, res: Response) => {
  try {
    const origin = Number(req.body?.origin ?? 110001)
    const destination = Number(req.body?.destination ?? 400001)
    const orderAmount = Number(req.body?.order_amount ?? 1000)
    const weight = Number(req.body?.weight ?? 0.5)
    const length = Number(req.body?.length ?? 10)
    const breadth = Number(req.body?.breadth ?? 10)
    const height = Number(req.body?.height ?? 10)

    let syncedShiprocketCouriers = 0
    let syncedShipmozoCouriers = 0
    let syncedIcarryCouriers = 0
    let syncedTruxcargoCouriers = 0

    const providerErrors: Array<{ provider: string; message: string }> = []

    try {
      const syncCandidates = await fetchAvailableCouriersWithRatesAdmin({
        origin,
        destination,
        payment_type: 'prepaid',
        order_amount: orderAmount,
        shipment_type: 'b2c',
        weight,
        length,
        breadth,
        height,
        isCalculator: true,
      })

      syncedShiprocketCouriers = (syncCandidates || []).filter(
        (row: any) =>
          String(row?.serviceProvider || row?.service_provider || '').toLowerCase() === 'shiprocket',
      ).length
      syncedShipmozoCouriers = (syncCandidates || []).filter(
        (row: any) =>
          String(row?.serviceProvider || row?.service_provider || '').toLowerCase() === 'shipmozo',
      ).length
    } catch (error: any) {
      providerErrors.push({
        provider: 'shiprocket+shipmozo',
        message: String(error?.message || 'Sync failed'),
      })
    }

    try {
      const truxRows = TRUXCARGO_COURIER_SEEDS.map((row) => ({
        id: row.id,
        name: row.name,
        serviceProvider: 'truxcargo',
        isEnabled: true,
        businessType: row.businessType,
        updatedAt: new Date(),
      }))
      await db
        .insert(couriers)
        .values(truxRows as any)
        .onConflictDoUpdate({
          target: [couriers.id, couriers.serviceProvider],
          set: {
            name: sql`excluded.name`,
            isEnabled: sql`${couriers.isEnabled}`,
            businessType: sql`excluded.business_type`,
            updatedAt: new Date(),
          },
        })
      syncedTruxcargoCouriers = truxRows.length
    } catch (error: any) {
      providerErrors.push({
        provider: 'truxcargo',
        message: String(error?.message || 'Sync failed'),
      })
    }

    try {
      const icarry = new IcarryService()
      const icarryResp = await icarry.getEstimateSingleShipment({
        origin_pincode: origin,
        destination_pincode: destination,
        origin_country_code: 'IN',
        destination_country_code: 'IN',
        shipment_mode: 'S',
        shipment_type: 'P',
        shipment_value: Math.max(orderAmount, 1),
        weight: Math.max(weight, 0.1),
        length: Math.max(length, 1),
        breadth: Math.max(breadth, 1),
        height: Math.max(height, 1),
      })

      const normalizedIcarryRows = normalizeIcarryCourierRows(
        extractIcarryEstimateRows(icarryResp as any),
      )
      syncedIcarryCouriers = await upsertIcarryCouriers(normalizedIcarryRows)
    } catch (error: any) {
      syncedIcarryCouriers = await upsertStaticProviderCouriers('icarry', ICARRY_COURIER_SEEDS)
      providerErrors.push({
        provider: 'icarry',
        message: `${String(error?.message || 'Sync failed')}. Fallback seed applied.`,
      })
    }

    const hasAtLeastOneSuccess =
      syncedShiprocketCouriers > 0 ||
      syncedShipmozoCouriers > 0 ||
      syncedIcarryCouriers > 0 ||
      syncedTruxcargoCouriers > 0

    if (!hasAtLeastOneSuccess && providerErrors.length > 0) {
      return res.status(502).json({
        success: false,
        message: 'Courier sync failed for all providers',
        data: {
          syncedShiprocketCouriers,
          syncedShipmozoCouriers,
          syncedIcarryCouriers,
          syncedTruxcargoCouriers,
          providerErrors,
        },
      })
    }

    return res.json({
      success: true,
      message:
        providerErrors.length > 0
          ? 'Courier sync partially completed. Some providers failed.'
          : 'Courier sync completed',
      data: {
        syncedShiprocketCouriers,
        syncedShipmozoCouriers,
        syncedIcarryCouriers,
        syncedTruxcargoCouriers,
        providerErrors,
      },
    })
  } catch (err: any) {
    console.error('syncServiceProviderCouriersController error:', err?.message || err)
    return res.status(500).json({
      success: false,
      message: err?.message || 'Failed to sync couriers',
    })
  }
}

export const updateShipmozoCredentialsController = async (req: Request, res: Response) => {
  const { apiBase, publicKey, privateKey, username, password, defaultWarehouseId } = req.body || {}

  try {
    const nextApiBase = typeof apiBase === 'string' ? apiBase.trim() : undefined
    const nextPublicKey = typeof publicKey === 'string' ? publicKey.trim() : undefined
    const nextPrivateKey = typeof privateKey === 'string' ? privateKey.trim() : undefined
    const nextUsername = typeof username === 'string' ? username.trim() : undefined
    const nextPassword = typeof password === 'string' ? password.trim() : undefined
    const nextDefaultWarehouseId =
      typeof defaultWarehouseId === 'string' ? defaultWarehouseId.trim() : undefined
    const hasPrivateKey = typeof nextPrivateKey === 'string' && nextPrivateKey.length > 0
    const hasPassword = typeof nextPassword === 'string' && nextPassword.length > 0

    const [existing] = await db
      .select({ id: courier_credentials.id })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'shipmozo'))
      .limit(1)

    if (existing) {
      const updatePayload: Record<string, any> = {
        updatedAt: new Date(),
      }
      if (nextApiBase !== undefined) {
        updatePayload.apiBase = nextApiBase || 'https://shipping-api.com/app/api/v1'
      }
      if (nextPublicKey !== undefined) {
        updatePayload.clientId = nextPublicKey
      }
      if (hasPrivateKey) {
        updatePayload.apiKey = nextPrivateKey
      }
      if (nextUsername !== undefined) {
        updatePayload.username = nextUsername
      }
      if (hasPassword) {
        updatePayload.password = nextPassword
      }
      if (nextDefaultWarehouseId !== undefined) {
        updatePayload.clientName = nextDefaultWarehouseId
      }

      await db
        .update(courier_credentials)
        .set(updatePayload)
        .where(eq(courier_credentials.provider, 'shipmozo'))
    } else {
      await db.insert(courier_credentials).values({
        provider: 'shipmozo',
        apiBase: nextApiBase || 'https://shipping-api.com/app/api/v1',
        clientName: nextDefaultWarehouseId || '',
        apiKey: hasPrivateKey ? nextPrivateKey : '',
        clientId: nextPublicKey || '',
        username: nextUsername || '',
        password: hasPassword ? nextPassword : '',
        webhookSecret: '',
      })
    }

    ShipmozoService.clearCachedConfig()

    const [saved] = await db
      .select({
        apiBase: courier_credentials.apiBase,
        publicKey: courier_credentials.clientId,
        privateKey: courier_credentials.apiKey,
        username: courier_credentials.username,
        password: courier_credentials.password,
        defaultWarehouseId: courier_credentials.clientName,
      })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'shipmozo'))
      .limit(1)

    res.json({
      success: true,
      message: 'Shipmozo credentials updated successfully',
      data: {
        provider: 'shipmozo',
        apiBase: saved?.apiBase || 'https://shipping-api.com/app/api/v1',
        publicKey: saved?.publicKey || '',
        hasPrivateKey: Boolean((saved?.privateKey || '').trim()),
        username: saved?.username || '',
        hasPassword: Boolean((saved?.password || '').trim()),
        defaultWarehouseId: saved?.defaultWarehouseId || '',
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to update Shipmozo credentials' })
  }
}

export const updateShiprocketCredentialsController = async (req: Request, res: Response) => {
  const { apiBase, username, password, authToken, apiKey, defaultPickupLocation, defaultChannelId } =
    req.body || {}

  try {
    const nextApiBase = typeof apiBase === 'string' ? apiBase.trim() : undefined
    const nextUsername = typeof username === 'string' ? username.trim() : undefined
    const nextPassword = typeof password === 'string' ? password.trim() : undefined
    const nextAuthToken =
      typeof authToken === 'string'
        ? authToken.trim()
        : typeof apiKey === 'string'
          ? apiKey.trim()
          : undefined
    const nextDefaultPickupLocation =
      typeof defaultPickupLocation === 'string' ? defaultPickupLocation.trim() : undefined
    const nextDefaultChannelId =
      typeof defaultChannelId === 'string' ? defaultChannelId.trim() : undefined
    const hasPassword = typeof nextPassword === 'string' && nextPassword.length > 0

    const [existing] = await db
      .select({ id: courier_credentials.id })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'shiprocket'))
      .limit(1)

    if (existing) {
      const updatePayload: Record<string, any> = {
        updatedAt: new Date(),
      }
      if (nextApiBase !== undefined) {
        updatePayload.apiBase = nextApiBase || 'https://apiv2.shiprocket.in/v1/external'
      }
      if (nextUsername !== undefined) {
        updatePayload.username = nextUsername
      }
      if (hasPassword) {
        updatePayload.password = nextPassword
      }
      if (nextAuthToken !== undefined) {
        updatePayload.apiKey = nextAuthToken
      }
      if (nextDefaultPickupLocation !== undefined) {
        updatePayload.clientName = nextDefaultPickupLocation
      }
      if (nextDefaultChannelId !== undefined) {
        updatePayload.clientId = nextDefaultChannelId
      }

      await db
        .update(courier_credentials)
        .set(updatePayload)
        .where(eq(courier_credentials.provider, 'shiprocket'))
    } else {
      await db.insert(courier_credentials).values({
        provider: 'shiprocket',
        apiBase: nextApiBase || 'https://apiv2.shiprocket.in/v1/external',
        clientName: nextDefaultPickupLocation || '',
        clientId: nextDefaultChannelId || '',
        apiKey: nextAuthToken || '',
        username: nextUsername || '',
        password: hasPassword ? nextPassword : '',
        webhookSecret: '',
      })
    }

    ShiprocketCourierService.clearCachedConfig()

    const [saved] = await db
      .select({
        apiBase: courier_credentials.apiBase,
        authToken: courier_credentials.apiKey,
        username: courier_credentials.username,
        password: courier_credentials.password,
        defaultPickupLocation: courier_credentials.clientName,
        defaultChannelId: courier_credentials.clientId,
      })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'shiprocket'))
      .limit(1)

    res.json({
      success: true,
      message: 'Shiprocket credentials updated successfully',
      data: {
        provider: 'shiprocket',
        apiBase: saved?.apiBase || 'https://apiv2.shiprocket.in/v1/external',
        hasAuthToken: Boolean((saved?.authToken || '').trim()),
        username: saved?.username || '',
        hasPassword: Boolean((saved?.password || '').trim()),
        defaultPickupLocation: saved?.defaultPickupLocation || '',
        defaultChannelId: saved?.defaultChannelId || '',
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to update Shiprocket credentials' })
  }
}

export const updateIcarryCredentialsController = async (req: Request, res: Response) => {
  const { apiBase, username, apiKey, password, clientId } = req.body || {}

  try {
    const nextApiBase = typeof apiBase === 'string' ? apiBase.trim() : undefined
    const nextUsername = typeof username === 'string' ? username.trim() : undefined
    const nextApiKey = typeof apiKey === 'string' ? apiKey.trim() : undefined
    const nextPassword = typeof password === 'string' ? password.trim() : undefined
    const nextClientId = typeof clientId === 'string' ? clientId.trim() : undefined
    const hasApiKey = typeof nextApiKey === 'string' && nextApiKey.length > 0
    const hasPassword = typeof nextPassword === 'string' && nextPassword.length > 0

    const [existing] = await db
      .select({ id: courier_credentials.id })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'icarry'))
      .limit(1)

    if (existing) {
      const updatePayload: Record<string, any> = {
        updatedAt: new Date(),
      }
      if (nextApiBase !== undefined) {
        updatePayload.apiBase = nextApiBase || 'https://www.icarry.in'
      }
      if (nextUsername !== undefined) {
        updatePayload.username = nextUsername
      }
      if (hasApiKey) {
        updatePayload.apiKey = nextApiKey
      }
      if (hasPassword) {
        updatePayload.password = nextPassword
      }
      if (nextClientId !== undefined) {
        updatePayload.clientId = nextClientId
      }

      await db
        .update(courier_credentials)
        .set(updatePayload)
        .where(eq(courier_credentials.provider, 'icarry'))
    } else {
      await db.insert(courier_credentials).values({
        provider: 'icarry',
        apiBase: nextApiBase || 'https://www.icarry.in',
        clientName: '',
        clientId: nextClientId || '',
        apiKey: hasApiKey ? nextApiKey : '',
        username: nextUsername || '',
        password: hasPassword ? nextPassword : '',
        webhookSecret: '',
      })
    }

    IcarryService.clearCachedConfig()

    const [saved] = await db
      .select({
        apiBase: courier_credentials.apiBase,
        username: courier_credentials.username,
        apiKey: courier_credentials.apiKey,
        password: courier_credentials.password,
        clientId: courier_credentials.clientId,
      })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'icarry'))
      .limit(1)

    res.json({
      success: true,
      message: 'iCarry credentials updated successfully',
      data: {
        provider: 'icarry',
        apiBase: saved?.apiBase || 'https://www.icarry.in',
        username: saved?.username || '',
        hasApiKey: Boolean((saved?.apiKey || '').trim()),
        hasPassword: Boolean((saved?.password || '').trim()),
        clientId: saved?.clientId || '',
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to update iCarry credentials' })
  }
}

export const updateQuickpostCredentialsController = async (req: Request, res: Response) => {
  const email = String(req.body?.email || '').trim()
  const password = typeof req.body?.password === 'string' ? req.body.password.trim() : ''
  const userId = String(req.body?.userId || '').trim()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{5,6}$/.test(userId)) {
    return res.status(400).json({ success: false, message: 'Account email and five- or six-digit user ID are required' })
  }
  try {
    const [existing] = await db.select({ password: courier_credentials.password })
      .from(courier_credentials).where(eq(courier_credentials.provider, 'quickpost')).limit(1)
    if (!password && !existing?.password) {
      return res.status(400).json({ success: false, message: 'Account password is required' })
    }
    await db.insert(courier_credentials).values({
      provider: 'quickpost', apiBase: QUICKPOST_API_BASE,
      username: email, password: password || existing?.password || '', clientId: userId,
    }).onConflictDoUpdate({ target: courier_credentials.provider, set: {
      apiBase: QUICKPOST_API_BASE, username: email,
      password: password || existing?.password || '', clientId: userId, updatedAt: new Date(),
    } })
    QuickpostService.clearToken()
    return res.json({ success: true, data: { email, userId, hasPassword: true } })
  } catch (error: any) {
    console.error('[Courier credentials] save failed', error)
    return res.status(500).json({ success: false, message: 'Could not save courier credentials' })
  }
}

export const verifyQuickpostController = async (_req: Request, res: Response) => {
  try {
    const service = new QuickpostService()
    await service.testAuthentication()
    return res.json({ success: true, message: 'Courier account connected' })
  } catch (error: any) {
    return res.status(error?.statusCode || 502).json({ success: false, message: error?.message || 'Connection failed' })
  }
}

export const syncQuickpostCouriersController = async (_req: Request, res: Response) => {
  try {
    const service = new QuickpostService()
    // The provider has no all-couriers endpoint; collect services from representative routes.
    const routes = [
      ['110001', '400001'], ['400001', '560001'], ['560001', '700001'],
      ['700001', '110001'], ['751001', '600001'],
    ]
    const quotes = await Promise.allSettled(routes.flatMap(([pickUpPincode, deliveryPincode]) =>
      ['COD', 'Prepaid'].map((paymentType) => service.quote({ pickUpPincode, deliveryPincode,
        applicableWeight: 0.5, length: 10, width: 10, height: 10,
        paymentType, declaredValue: 1000 }))))
    const found = quotes.flatMap((result) => result.status === 'fulfilled' ? result.value : [])
    if (!found.length) throw new Error('No courier services returned. Check API access and account KYC.')
    const count = await syncQuickpostCouriers(found)
    return res.json({ success: true, data: { count } })
  } catch (error: any) {
    return res.status(error?.statusCode || 502).json({ success: false, message: error?.message || 'Courier sync failed' })
  }
}

export const updateTruxcargoCredentialsController = async (req: Request, res: Response) => {
  const { apiBase, userId, apiKey } = req.body || {}

  try {
    const nextApiBase = typeof apiBase === 'string' ? apiBase.trim() : undefined
    const nextUserId = typeof userId === 'string' ? userId.trim() : undefined
    const nextApiKey = typeof apiKey === 'string' ? apiKey.trim() : undefined
    const hasApiKey = typeof nextApiKey === 'string' && nextApiKey.length > 0

    const [existing] = await db
      .select({ id: courier_credentials.id })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'truxcargo'))
      .limit(1)

    if (existing) {
      const updatePayload: Record<string, any> = {
        updatedAt: new Date(),
      }
      if (nextApiBase !== undefined) {
        updatePayload.apiBase = nextApiBase || 'https://b2b.truxcargo.com'
      }
      if (nextUserId !== undefined) {
        updatePayload.clientId = nextUserId
      }
      if (hasApiKey) {
        updatePayload.apiKey = nextApiKey
      }

      await db
        .update(courier_credentials)
        .set(updatePayload)
        .where(eq(courier_credentials.provider, 'truxcargo'))
    } else {
      await db.insert(courier_credentials).values({
        provider: 'truxcargo',
        apiBase: nextApiBase || 'https://b2b.truxcargo.com',
        clientName: '',
        clientId: nextUserId || '',
        apiKey: hasApiKey ? nextApiKey : '',
        username: '',
        password: '',
        webhookSecret: '',
      })
    }

    TruxcargoService.clearCachedConfig()

    const [saved] = await db
      .select({
        apiBase: courier_credentials.apiBase,
        userId: courier_credentials.clientId,
        apiKey: courier_credentials.apiKey,
      })
      .from(courier_credentials)
      .where(eq(courier_credentials.provider, 'truxcargo'))
      .limit(1)

    res.json({
      success: true,
      message: 'Truxcargo credentials updated successfully',
      data: {
        provider: 'truxcargo',
        apiBase: saved?.apiBase || 'https://b2b.truxcargo.com',
        userId: saved?.userId || '',
        hasApiKey: Boolean((saved?.apiKey || '').trim()),
      },
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to update Truxcargo credentials' })
  }
}

const handleShipmozoAdminAction = async (
  res: Response,
  action: () => Promise<any>,
  errorMessage: string,
) => {
  try {
    const data = await action()
    return res.json({ success: true, data })
  } catch (err: any) {
    console.error(errorMessage, err)
    return res.status(typeof err?.statusCode === 'number' ? err.statusCode : 500).json({
      success: false,
      message: err?.message || errorMessage,
    })
  }
}

const handleIcarryAdminAction = async (
  res: Response,
  action: () => Promise<any>,
  errorMessage: string,
) => {
  try {
    const data = await action()
    return res.json({ success: true, data })
  } catch (err: any) {
    console.error(errorMessage, err)
    return res.status(typeof err?.statusCode === 'number' ? err.statusCode : 500).json({
      success: false,
      message: err?.message || errorMessage,
    })
  }
}

export const icarryLoginController = async (_req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().login(true),
    'Failed to login to iCarry',
  )

export const icarryEstimateSingleController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().getEstimateSingleShipment(req.body || {}),
    'Failed to fetch iCarry single shipment estimate',
  )

export const icarryEstimateMultiBoxController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().getEstimateMultiBoxShipment(req.body || {}),
    'Failed to fetch iCarry multi-box shipment estimate',
  )

export const icarryEstimateInternationalController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().getEstimateInternationalShipment(req.body || {}),
    'Failed to fetch iCarry international shipment estimate',
  )

export const icarryBookInternationalShipmentController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().bookInternationalShipment(req.body || {}),
    'Failed to book iCarry international shipment',
  )

export const icarryCancelShipmentController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().cancelShipment(req.body || {}),
    'Failed to cancel iCarry shipment',
  )

export const icarryCreateReverseShipmentController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().createReverseShipment(req.body || {}),
    'Failed to create iCarry reverse shipment',
  )

export const icarryTrackShipmentController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().trackShipment(req.body || {}),
    'Failed to track iCarry shipment',
  )

export const icarryPrintShipmentLabelController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().printShipmentLabel(req.body || {}),
    'Failed to print iCarry shipment label',
  )

export const icarrySyncShipmentChargesController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().syncShipmentCharges(req.body || {}),
    'Failed to sync iCarry shipment charges',
  )

export const icarrySyncShipmentStatusController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().syncShipmentStatus(req.body || {}),
    'Failed to sync iCarry shipment status',
  )

export const icarryCheckPincodeServiceabilityController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().checkPincodeServiceability(req.body || {}),
    'Failed to check iCarry pincode serviceability',
  )

export const icarryAddPickupAddressController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().addPickupAddress(req.body || {}),
    'Failed to add iCarry pickup address',
  )

export const icarryEditPickupAddressController = async (req: Request, res: Response) =>
  handleIcarryAdminAction(
    res,
    async () => new IcarryService().editPickupAddress(req.body || {}),
    'Failed to edit iCarry pickup address',
  )

export const getShipmozoInfoController = async (_req: Request, res: Response) =>
  handleShipmozoAdminAction(res, async () => new ShipmozoService().info(), 'Failed to fetch Shipmozo info')

export const shipmozoLoginController = async (_req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().login(),
    'Failed to login to Shipmozo',
  )

export const getShipmozoWarehousesController = async (_req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().getWarehouses(),
    'Failed to fetch Shipmozo warehouses',
  )

export const createShipmozoWarehouseController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().createWarehouse(req.body || {}),
    'Failed to create Shipmozo warehouse',
  )

export const updateShipmozoWarehouseForOrderController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().updateWarehouseForOrder(req.body || {}),
    'Failed to update Shipmozo warehouse for order',
  )

export const getShipmozoReturnReasonsController = async (_req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().getReturnReasons(),
    'Failed to fetch Shipmozo return reasons',
  )

export const checkShipmozoPincodeServiceabilityController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().checkPincodeServiceability(req.body || {}),
    'Failed to check Shipmozo pincode serviceability',
  )

export const getShipmozoRateCalculatorController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().rateCalculator(req.body || {}),
    'Failed to fetch Shipmozo rate calculation',
  )

export const pushShipmozoOrderController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().pushOrder(req.body || {}),
    'Failed to push Shipmozo order',
  )

export const pushShipmozoReturnOrderController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().pushReturnOrder(req.body || {}),
    'Failed to push Shipmozo return order',
  )

export const assignShipmozoCourierController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().assignCourier(req.body || {}),
    'Failed to assign Shipmozo courier',
  )

export const autoAssignShipmozoOrderController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().autoAssignOrder(req.body || {}),
    'Failed to auto-assign Shipmozo order',
  )

export const scheduleShipmozoPickupController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().schedulePickup(req.body || {}),
    'Failed to schedule Shipmozo pickup',
  )

export const cancelShipmozoOrderController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().cancelOrder(req.body || {}),
    'Failed to cancel Shipmozo order',
  )

export const getShipmozoOrderDetailController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().getOrderDetail(String(req.params.orderId || '')),
    'Failed to fetch Shipmozo order detail',
  )

export const getShipmozoOrderLabelController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().getOrderLabel(String(req.params.awbNumber || '')),
    'Failed to fetch Shipmozo order label',
  )

export const trackShipmozoOrderController = async (req: Request, res: Response) =>
  handleShipmozoAdminAction(
    res,
    async () => new ShipmozoService().trackOrder(String(req.query.awb_number || req.query.awb || '')),
    'Failed to track Shipmozo order',
  )

export const syncTruxcargoTrackingController = async (req: Request, res: Response) => {
  try {
    const awb = String(req.body?.awb || req.body?.waybill || req.query?.awb || '').trim()
    const bucketRaw = String(req.body?.bucket || req.query?.bucket || 'all').trim().toLowerCase()
    const batchSizeRaw = Number(req.body?.batchSize || req.query?.batchSize || 100)
    const bucket = bucketRaw === 'fast' || bucketRaw === 'normal' ? bucketRaw : 'all'
    const batchSize = Number.isFinite(batchSizeRaw) && batchSizeRaw > 0 ? batchSizeRaw : 100

    const stats = await pollTruxcargoTracking({
      bucket,
      batchSize,
      awb: awb || undefined,
    })

    return res.json({
      success: true,
      message: 'Truxcargo tracking sync completed',
      data: {
        mode: awb ? 'single_awb' : 'batch',
        awb: awb || null,
        bucket,
        batchSize,
        stats,
      },
    })
  } catch (err: any) {
    console.error('Failed to sync Truxcargo tracking:', err)
    return res.status(typeof err?.statusCode === 'number' ? err.statusCode : 500).json({
      success: false,
      message: err?.message || 'Failed to sync Truxcargo tracking',
    })
  }
}

export interface RateType {
  forward?: string | number
  rto?: string | number
}

// Utility: convert numbers to string for decimal fields
export const numericToString = (val: string | number | null | undefined): string | null => {
  if (val === null || val === undefined || val === '') return null
  return String(val)
}

// ---------------- Controller ----------------
export const updateShippingRateController = async (req: Request, res: Response) => {
  try {
    const courierId = Number(req.params.id) // courier_id from params
    let planId: string | undefined = req.params.planId // plan_id from params

    // Fallback: try to get planId from query or body if not in params
    if (!planId || planId === 'undefined') {
      planId = (req.query.planId as string) || (req.body.planId as string) || undefined
    }

    if (!courierId || isNaN(courierId)) {
      return res.status(400).json({ success: false, message: 'Invalid courier ID' })
    }

    if (!planId || planId === 'undefined') {
      return res.status(400).json({
        success: false,
        message: 'Invalid or missing plan ID. Please ensure a plan is selected.',
      })
    }

    const updates: ShippingRateUpdatePayload = req.body
    const normalizedCourierName = String(updates?.courier_name || '').trim()
    if (!normalizedCourierName) {
      return res.status(400).json({
        success: false,
        message: 'courier_name is required in request body',
      })
    }
    updates.courier_name = normalizedCourierName

    console.log(`[updateShippingRateController] courierId: ${courierId}, planId: ${planId}`)

    const updated = await updateShippingRate(courierId, updates, planId)
    if (!updated) return res.status(404).json({ success: false, message: 'Rate card not found' })

    res.json({ success: true, data: updated })
  } catch (err) {
    console.log('Error updating shipping rate:', err)
    const statusCode = isSlabValidationError(err) ? 400 : 500
    res.status(statusCode).json({
      success: false,
      message: isSlabValidationError(err)
        ? String((err as any)?.message || 'Invalid slab configuration')
        : 'Internal Server Error',
    })
  }
}

type CSVRow = Record<string, string | undefined>

type RateItem = { zone_id: string; type: 'forward' | 'rto'; rate: number }
type ParsedSlabsByZone = Record<string, { forward?: any[]; rto?: any[] }>

const MAX_B2C_TEMPLATE_SLABS = 4

const getCell = (row: CSVRow, key: string) => row[key]?.trim()

const toOptionalNumber = (value?: string | number | null) => {
  if (value === undefined || value === null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const parseSlabJsonCell = (value?: string) => {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

const isSlabValidationError = (err: unknown) =>
  /slab|overlap|extra_rate|extra_weight_unit/i.test(String((err as any)?.message || err || ''))

const parseTemplateSlabs = (row: CSVRow, prefix: 'Forward' | 'RTO') => {
  const slabs: any[] = []

  for (let index = 1; index <= MAX_B2C_TEMPLATE_SLABS; index += 1) {
    const weightFrom = toOptionalNumber(getCell(row, `${prefix} Slab ${index} From Kg`))
    const weightTo = toOptionalNumber(getCell(row, `${prefix} Slab ${index} To Kg`))
    const rate = toOptionalNumber(getCell(row, `${prefix} Slab ${index} Rate`))
    const extraRate = toOptionalNumber(getCell(row, `${prefix} Slab ${index} Extra Rate`))
    const extraWeightUnit = toOptionalNumber(
      getCell(row, `${prefix} Slab ${index} Extra Weight Unit Kg`),
    )

    const hasAnyValue =
      weightFrom !== null ||
      weightTo !== null ||
      rate !== null ||
      extraRate !== null ||
      extraWeightUnit !== null

    if (!hasAnyValue || rate === null) continue

    slabs.push({
      weight_from: weightFrom ?? 0,
      weight_to: weightTo,
      rate,
      extra_rate: extraRate,
      extra_weight_unit: extraWeightUnit,
    })
  }

  return slabs
}

const getZoneFromTemplateRow = (row: CSVRow, zonesList: Awaited<ReturnType<typeof getAllZones>>) => {
  const zoneValue = getCell(row, 'Zone')
  const zoneCode = getCell(row, 'Zone Code')

  if (zoneValue) {
    const normalizedZone = zoneValue.toLowerCase()
    const byName = zonesList.find((zone) => zone.name.toLowerCase() === normalizedZone)
    if (byName) return byName
  }

  if (zoneCode) {
    const normalizedCode = zoneCode.toLowerCase()
    const byCode = zonesList.find((zone) => zone.code.toLowerCase() === normalizedCode)
    if (byCode) return byCode
  }

  if (zoneValue) {
    const normalizedZone = zoneValue.toLowerCase()
    return zonesList.find(
      (zone) =>
        zone.name.toLowerCase().includes(normalizedZone) ||
        zone.code.toLowerCase() === normalizedZone,
    )
  }

  return undefined
}

const addRateIfPresent = (
  rates: RateItem[],
  zoneId: string,
  type: 'forward' | 'rto',
  rateValue: number | null,
  slabs: any[],
) => {
  if (rates.some((rate) => rate.zone_id === zoneId && rate.type === type)) return
  const fallbackSlabRate = toOptionalNumber(slabs[0]?.rate)
  const rate = rateValue ?? fallbackSlabRate
  if (rate === null) return
  rates.push({ zone_id: zoneId, type, rate })
}

const parseSimpleB2CRateRows = (
  rows: CSVRow[],
  zonesList: Awaited<ReturnType<typeof getAllZones>>,
) => {
  const groupedRows = new Map<
    string,
    {
      courierId: string
      courierName: string
      serviceProvider?: string
      mode: string
      codCharges: number | null
      codPercent: number | null
      otherCharges: number | null
      rates: RateItem[]
      zoneSlabs: ParsedSlabsByZone
    }
  >()

  for (const row of rows) {
    const courierId = getCell(row, 'Courier ID')
    const courierName = getCell(row, 'Courier Name')
    const mode = getCell(row, 'Mode') || ''
    const serviceProvider = getCell(row, 'Service Provider')
    const zone = getZoneFromTemplateRow(row, zonesList)

    if (!courierId || !courierName || !zone) continue

    const forwardSlabs = parseTemplateSlabs(row, 'Forward')
    const rtoSlabs = parseTemplateSlabs(row, 'RTO')
    const forwardRate = toOptionalNumber(getCell(row, 'Forward Rate'))
    const rtoRate = toOptionalNumber(getCell(row, 'RTO Rate'))
    const rates: RateItem[] = []

    addRateIfPresent(rates, zone.id, 'forward', forwardRate, forwardSlabs)
    addRateIfPresent(rates, zone.id, 'rto', rtoRate, rtoSlabs)

    if (!rates.length && !forwardSlabs.length && !rtoSlabs.length) continue

    const key = [courierId, serviceProvider || '', mode].join('|').toLowerCase()
    if (!groupedRows.has(key)) {
      groupedRows.set(key, {
        courierId,
        courierName,
        serviceProvider,
        mode,
        codCharges: toOptionalNumber(getCell(row, 'COD Charges')),
        codPercent: toOptionalNumber(getCell(row, 'COD Percent')),
        otherCharges: toOptionalNumber(getCell(row, 'Other Charges')),
        rates: [],
        zoneSlabs: {},
      })
    }

    const grouped = groupedRows.get(key)!
    grouped.codCharges = grouped.codCharges ?? toOptionalNumber(getCell(row, 'COD Charges'))
    grouped.codPercent = grouped.codPercent ?? toOptionalNumber(getCell(row, 'COD Percent'))
    grouped.otherCharges = grouped.otherCharges ?? toOptionalNumber(getCell(row, 'Other Charges'))
    grouped.rates.push(...rates)

    if (forwardSlabs.length || rtoSlabs.length) {
      grouped.zoneSlabs[zone.id] = grouped.zoneSlabs[zone.id] || {}
      if (forwardSlabs.length) grouped.zoneSlabs[zone.id].forward = forwardSlabs
      if (rtoSlabs.length) grouped.zoneSlabs[zone.id].rto = rtoSlabs
    }
  }

  return Array.from(groupedRows.values())
}

export const importShippingRatesController = async (req: any, res: Response) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' })
    }

    const { planId: plan_id, businessType: business_type } = req.query
    if (!plan_id || !business_type) {
      return res.status(400).json({ success: false, message: 'Missing plan_id or business_type' })
    }

    const csvContent = req.file.buffer.toString('utf8')

    const { data, errors } = Papa.parse<CSVRow>(csvContent, {
      header: true,
      skipEmptyLines: true,
    })

    if (errors.length) {
      console.error('CSV parse errors:', errors)
      return res.status(400).json({ success: false, message: 'Invalid CSV format', errors: errors })
    }

    const normalizedBusinessType = String(business_type || '').trim().toLowerCase()
    if (normalizedBusinessType !== 'b2b' && normalizedBusinessType !== 'b2c') {
      return res.status(400).json({ success: false, message: 'Invalid business_type' })
    }

    const zonesList = await getAllZones(normalizedBusinessType)
    const isSimpleB2CTemplate =
      normalizedBusinessType === 'b2c' &&
      data.some((row) => Object.prototype.hasOwnProperty.call(row, 'Zone'))

    if (isSimpleB2CTemplate) {
      const imports = parseSimpleB2CRateRows(data as CSVRow[], zonesList)

      if (!imports.length) {
        return res.status(400).json({
          success: false,
          message:
            'No valid B2C rates found. Fill Courier ID, Courier Name, Mode, Zone, and at least one Forward or RTO rate/slab.',
        })
      }

      for (const item of imports) {
        await upsertShippingRate({
          courier_id: item.courierId,
          courier_name: item.courierName,
          service_provider: item.serviceProvider,
          plan_id: plan_id as string,
          min_weight: undefined,
          business_type: 'b2c',
          mode: item.mode,
          cod_charges: item.codCharges,
          cod_percent: item.codPercent,
          other_charges: item.otherCharges,
          rates: item.rates,
          zone_slabs: item.zoneSlabs,
        })
      }

      return res.json({
        success: true,
        message: `Shipping rates imported successfully (${imports.length} courier rate card${imports.length === 1 ? '' : 's'})`,
      })
    }

    for (const row of data as CSVRow[]) {
      const courierId = getCell(row, 'Courier ID')
      const courierName = getCell(row, 'Courier Name')
      const serviceProvider = getCell(row, 'Service Provider')
      const minWeight = getCell(row, 'Min Weight')
      const mode = getCell(row, 'Mode') || ''

      if (!courierId || !courierName) continue

      // Parse rates for each zone
      const rates: RateItem[] = Object.entries(row)
        .filter(([key]) =>
          normalizedBusinessType === 'b2b'
            ? key.toLowerCase().includes('forward') || key.toLowerCase().includes('rto')
            : key.includes('(Forward)') || key.includes('(RTO)'),
        )
        .flatMap(([zoneKey, value]): RateItem[] => {
          const rate = toOptionalNumber(value)
          if (rate === null) return []

          const zone = zonesList.find((z) => zoneKey.includes(z.name))
          if (!zone) return []

          if (zoneKey.toLowerCase().includes('forward')) {
            return [{ zone_id: zone.id, type: 'forward', rate }]
          }

          if (zoneKey.toLowerCase().includes('rto')) {
            return [{ zone_id: zone.id, type: 'rto', rate }]
          }

          return []
        })

      const zoneSlabs: Record<string, { forward?: any[]; rto?: any[] }> = {}
      if (normalizedBusinessType === 'b2c') {
        for (const zone of zonesList) {
          const forwardSlabs = parseSlabJsonCell(row[`${zone.name} (Forward Slabs)`])
          const rtoSlabs = parseSlabJsonCell(row[`${zone.name} (RTO Slabs)`])
          if (forwardSlabs.length || rtoSlabs.length) {
            zoneSlabs[zone.id] = {}
            if (forwardSlabs.length) zoneSlabs[zone.id].forward = forwardSlabs
            if (rtoSlabs.length) zoneSlabs[zone.id].rto = rtoSlabs
            addRateIfPresent(rates, zone.id, 'forward', null, forwardSlabs)
            addRateIfPresent(rates, zone.id, 'rto', null, rtoSlabs)
          }
        }
      }

      const codCharges = toOptionalNumber(getCell(row, 'COD Charges'))
      const codPercent = toOptionalNumber(getCell(row, 'COD Percent'))
      const otherCharges = toOptionalNumber(getCell(row, 'Other Charges'))

      // ✅ skip rows without mode, courier info, or any charges/rates
      const hasData =
        mode ||
        codCharges !== null ||
        codPercent !== null ||
        otherCharges !== null ||
        rates.length > 0 ||
        Object.keys(zoneSlabs).length > 0

      if (!hasData) continue

      await upsertShippingRate({
        courier_id: courierId,
        courier_name: courierName,
        service_provider: serviceProvider,
        plan_id: plan_id as string,
        min_weight: minWeight,
        business_type: normalizedBusinessType as 'b2b' | 'b2c',
        mode,
        cod_charges: codCharges,
        cod_percent: codPercent,
        other_charges: otherCharges,
        rates,
        zone_slabs: normalizedBusinessType === 'b2c' ? zoneSlabs : undefined,
      })
    }

    res.json({ success: true, message: 'Shipping rates imported successfully' })
  } catch (err) {
    console.error('Error importing shipping rates:', err)
    const statusCode = isSlabValidationError(err) ? 400 : 500
    res.status(statusCode).json({
      success: false,
      message: isSlabValidationError(err)
        ? String((err as any)?.message || 'Invalid slab configuration')
        : 'Internal Server Error',
    })
  }
}

export const deleteShippingRateController = async (req: Request, res: Response) => {
  try {
    const courierId = Number(req.params.id)
    const planId = req.params.planId
    const businessType = req.query.businessType as 'b2b' | 'b2c'
    const zoneId = req.query.zoneId as string | undefined
    const serviceProvider = req.query.serviceProvider as string | undefined
    const mode = req.query.mode as string | undefined

    if (!courierId || !planId || !businessType) {
      return res
        .status(400)
        .json({ success: false, message: 'courierId, planId and businessType are required' })
    }

    const deleted = await deleteShippingRate(
      courierId,
      planId,
      businessType,
      zoneId,
      serviceProvider,
      mode,
    )

    if (!deleted) {
      return res.status(404).json({ success: false, message: 'No matching rate found' })
    }

    res.json({ success: true, message: 'Rate(s) deleted successfully', data: deleted })
  } catch (err) {
    console.error('Error deleting shipping rate:', err)
    res.status(500).json({ success: false, message: 'Internal Server Error' })
  }
}

export const deleteCourierController = async (req: Request, res: Response) => {
  const { id } = req.params
  const { serviceProvider } = req.body

  try {
    if (!serviceProvider) {
      return res.status(400).json({ success: false, message: 'Service provider is required' })
    }
    await deleteCourierService(id, serviceProvider)
    res.json({ success: true, message: 'Courier deleted successfully' })
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Failed to delete courier' })
  }
}
