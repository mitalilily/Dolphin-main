import { eq } from 'drizzle-orm'
import { Response } from 'express'
import { db } from '../../models/client'
import { DelhiveryService } from '../../models/services/couriers/delhivery.service'
import { EkartService } from '../../models/services/couriers/ekart.service'
import { ShiprocketCourierService } from '../../models/services/couriers/shiprocket.service'
import { ShipmozoService } from '../../models/services/couriers/shipmozo.service'
import { TruxcargoService } from '../../models/services/couriers/truxcargo.service'
import { XpressbeesService } from '../../models/services/couriers/xpressbees.service'
import { IcarryService } from '../../models/services/couriers/icarry.service'
import { QuickpostService } from '../../models/services/couriers/quickpost.service'
import {
  createB2CShipmentService,
  getB2COrdersByUserService,
  retryFailedManifestService,
  ShipmentParams,
  trackByAwbService,
  trackByOrderService,
} from '../../models/services/shiprocket.service'
import { regenerateOrderDocumentsServiceAdmin } from '../../models/services/adminOrders.service'
import { presignDownload } from '../../models/services/upload.service'
import { applyCancellationRefundOnce } from '../../models/services/webhookProcessor'
import { b2c_orders } from '../../schema/schema'
import { sendWebhookEvent } from '../../services/webhookDelivery.service'
import { getOpaqueProviderCode } from '../../utils/externalApiHelpers'
import { getHttpStatusCode, normalizeAwb, parseTrackingQuery } from '../../utils/tracking'

const isAlreadyCancelledProviderMessage = (message: unknown) => {
  const normalized = String(message || '').toLowerCase()
  return (
    normalized.includes('already cancelled') ||
    normalized.includes('already canceled') ||
    normalized.includes('status is cancelled') ||
    normalized.includes('status is canceled') ||
    normalized.includes('order is cancelled') ||
    normalized.includes('order is canceled')
  )
}

const isProviderCancelSuccessText = (value: unknown) => {
  const normalized = String(value ?? '').trim().toLowerCase()
  return ['1', 'true', 'success', 'succeeded', 'cancelled', 'canceled'].includes(normalized)
}

/**
 * Create a B2C order via external API
 * POST /api/v1/orders
 */
export const createOrderController = async (req: any, res: Response) => {
  try {
    const userId = req.userId // From requireApiKey middleware
    const params: ShipmentParams = req.body

    // Validate required fields
    if (!params.order_number || !params.consignee || !params.order_items?.length) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields',
        message: 'order_number, consignee, and order_items are required',
      })
    }

    // Create the shipment (via external API, so is_external_api = true)
    const result = await createB2CShipmentService(params, userId, true)
    const { order: newOrder, shipment: shipmentData } = result

    // Fetch the full order data
    const [order] = await db
      .select()
      .from(b2c_orders)
      .where(eq(b2c_orders.id, newOrder.id))
      .limit(1)

    if (!order) {
      return res.status(500).json({
        success: false,
        error: 'Order creation failed',
        message: 'Order was created but could not be retrieved',
      })
    }

    // Send webhook event
    await sendWebhookEvent(userId, 'order.created', {
      order_id: order.id,
      order_number: order.order_number,
      awb_number: order.awb_number,
      status: order.order_status || 'booked',
      shipment_data: shipmentData,
    })

    // Manifest is a separate user-triggered step unless the courier explicitly returns it.
    const createManifest = false

    // Generate opaque provider code to hide actual integration_type from external API users
    const providerCode = getOpaqueProviderCode(order.integration_type)

    res.status(201).json({
      success: true,
      message: 'Order created successfully',
      data: {
        order_id: order.id,
        order_number: order.order_number,
        awb_number: order.awb_number,
        status: order.order_status || 'booked',
        label: order.label,
        courier_partner: order.courier_partner,
        createManifest: createManifest,
        provider_code: providerCode, // Opaque code - users cannot determine actual provider
      },
    })
  } catch (error: any) {
    const isShiprocketKycError =
      error?.code === 'SHIPROCKET_KYC_REQUIRED' ||
      String(error?.message || '')
        .toLowerCase()
        .includes('kyc verification is mandated')
    const isShiprocketCredentialError =
      error?.code === 'SHIPROCKET_INVALID_CREDENTIALS' ||
      String(error?.message || '')
        .toLowerCase()
        .includes('shiprocket credentials are invalid')
    const statusCode =
      typeof error?.statusCode === 'number'
        ? error.statusCode
        : typeof error?.status === 'number'
          ? error.status
          : 500
    const message = isShiprocketKycError
      ? 'Shipment cannot be created because Shiprocket account KYC is incomplete. Complete KYC in your Shiprocket panel and retry.'
      : isShiprocketCredentialError
        ? 'Shipment cannot be created because Shiprocket credentials are invalid. Update the Shiprocket API email/password or auth token in admin courier settings and retry.'
      : error.message || 'Internal server error'

    console.error('Error creating order via API:', error)
    res.status(statusCode).json({
      success: false,
      error: 'Failed to create order',
      message,
      ...(isShiprocketKycError ? { error_code: 'SHIPROCKET_KYC_REQUIRED' } : {}),
      ...(isShiprocketCredentialError ? { error_code: 'SHIPROCKET_INVALID_CREDENTIALS' } : {}),
    })
  }
}

/**
 * Get orders list
 * GET /api/v1/orders
 */
export const getOrdersController = async (req: any, res: Response) => {
  try {
    const userId = req.userId
    const page = Math.max(parseInt(req.query.page as string, 10) || 1, 1)
    const limit = Math.min(parseInt(req.query.limit as string, 10) || 10, 100)

    const filters = {
      status: req.query.status as string | undefined,
      type: req.query.type as string | undefined,
      courier: req.query.courier as string | undefined,
      fromDate: req.query.fromDate as string | undefined,
      toDate: req.query.toDate as string | undefined,
      search: req.query.search as string | undefined,
    }

    const { orders, totalCount, totalPages } = await getB2COrdersByUserService(
      userId,
      page,
      limit,
      filters,
    )

    res.status(200).json({
      success: true,
      data: orders,
      pagination: {
        page,
        limit,
        total: totalCount,
        totalPages,
      },
    })
  } catch (error: any) {
    console.error('Error fetching orders via API:', error)
    res.status(500).json({
      success: false,
      error: 'Failed to fetch orders',
      message: error.message || 'Internal server error',
    })
  }
}

/**
 * Get order by ID or order number
 * GET /api/v1/orders/:orderId
 */
export const getOrderController = async (req: any, res: Response) => {
  try {
    const userId = req.userId
    const { orderId } = req.params

    // Try to get order by order_number or order_id
    const { orders } = await getB2COrdersByUserService(userId, 1, 1, {
      search: orderId,
    })

    const order = orders.find(
      (o: any) => o.order_number === orderId || o.order_id === orderId || o.id === orderId,
    )

    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'Order not found',
        message: `Order with ID ${orderId} not found`,
      })
    }

    res.status(200).json({
      success: true,
      data: order,
    })
  } catch (error: any) {
    console.error('Error fetching order via API:', error)
    res.status(500).json({
      success: false,
      error: 'Failed to fetch order',
      message: error.message || 'Internal server error',
    })
  }
}

export const retryFailedManifestController = async (req: any, res: Response) => {
  try {
    const userId = req.userId
    const { orderId } = req.params

    const result = await retryFailedManifestService(String(orderId), userId)

    res.status(200).json({
      success: true,
      message: 'Manifest retry completed successfully',
      data: result,
    })
  } catch (error: any) {
    console.error('Error retrying failed manifest via API:', error)
    res.status(typeof error?.statusCode === 'number' ? error.statusCode : 500).json({
      success: false,
      error: 'Failed to retry manifest',
      message: error?.message || 'Internal server error',
    })
  }
}

/**
 * Track order by AWB or order number
 * GET /api/v1/orders/track
 */
export const trackOrderController = async (req: any, res: Response) => {
  try {
    const trackingQuery = parseTrackingQuery(req.query as Record<string, unknown>)

    if (trackingQuery.mode === 'order') {
      const orderData = await trackByOrderService({
        orderNumber: trackingQuery.orderNumber,
        email: trackingQuery.email,
        phone: trackingQuery.phone,
      })

      const awbNumber = normalizeAwb(orderData?.awb_number)
      if (!awbNumber) {
        return res.status(404).json({
          success: false,
          error: 'AWB not found',
          message: 'AWB number not found for this order',
        })
      }

      const trackingData = await trackByAwbService(awbNumber)
      return res.json({
        success: true,
        data: trackingData,
      })
    }

    const trackingData = await trackByAwbService(trackingQuery.awb)
    return res.json({
      success: true,
      data: trackingData,
    })
  } catch (err: any) {
    const statusCode = getHttpStatusCode(err, 500)
    if (statusCode >= 500) {
      console.error('Error tracking order via API:', err)
    }
    return res.status(statusCode).json({
      success: false,
      error: statusCode === 400 ? 'Invalid tracking request' : 'Failed to track order',
      message: err.message || 'Internal server error',
    })
  }
}

/**
 * Cancel an order
 * POST /api/v1/orders/:orderId/cancel
 */
export const cancelOrderController = async (req: any, res: Response) => {
  try {
    const userId = req.userId
    const { orderId } = req.params
    const { reason } = req.body

    // Find the order
    const { orders } = await getB2COrdersByUserService(userId, 1, 1, {
      search: orderId,
    })

    const order = orders.find(
      (o: any) => o.order_number === orderId || o.order_id === orderId || o.id === orderId,
    )

    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'Order not found',
        message: `Order with ID ${orderId} not found`,
      })
    }

    // Check if order can be cancelled
    const normalizedStatus = String(order.order_status || '').trim().toLowerCase()
    const cancellableStatuses = [
      'pending',
      'booked',
      'confirmed',
      'shipment_created',
      'pickup_initiated',
      'manifest_failed',
    ]
    if (!cancellableStatuses.includes(normalizedStatus)) {
      return res.status(400).json({
        success: false,
        error: 'Order cannot be cancelled',
        message: `Order with status "${order.order_status}" cannot be cancelled`,
      })
    }

    let cancellationResult: any = null
    const provider = String(order.integration_type || '').toLowerCase()
    if (!['delhivery', 'ekart', 'xpressbees', 'shipmozo', 'shiprocket', 'truxcargo', 'icarry', 'quickpost'].includes(provider)) {
      return res.status(400).json({
        success: false,
        error: 'Unsupported provider',
        message: 'Cancellation is unavailable for this courier.',
      })
    }

    if (!order.awb_number) {
      const localOnlyCancelableStatuses = ['pending', 'booked', 'manifest_failed']
      if (localOnlyCancelableStatuses.includes(normalizedStatus)) {
        await db.transaction(async (tx) => {
          await tx
            .update(b2c_orders)
            .set({
              order_status: 'cancelled',
              updated_at: new Date(),
            })
            .where(eq(b2c_orders.id, order.id))

          await applyCancellationRefundOnce(tx, order, 'pre_manifest_cancel_api')
        })

        await sendWebhookEvent(userId, 'order.cancelled', {
          order_id: order.id,
          order_number: order.order_number,
          awb_number: order.awb_number,
          status: 'cancelled',
          cancellation_reason: reason || 'Cancelled via API before manifest',
          cancelled_at: new Date().toISOString(),
        })

        return res.status(200).json({
          success: true,
          message: 'Order cancelled successfully',
          data: {
            order_id: order.id,
            order_number: order.order_number,
            awb_number: order.awb_number,
            status: 'cancelled',
            cancellation_reason: reason || 'Cancelled via API before manifest',
          },
        })
      }

      return res.status(400).json({
        success: false,
        error: 'Missing AWB',
        message: 'Cancellation requires an AWB number',
      })
    }

    try {
      if (provider === 'delhivery') {
        const delhivery = new DelhiveryService()
        cancellationResult = await delhivery.cancelShipment(order.awb_number)
      } else if (provider === 'ekart') {
        const ekart = new EkartService()
        cancellationResult = await ekart.cancelShipment(order.awb_number)
      } else if (provider === 'shipmozo') {
        const shipmozo = new ShipmozoService()
        cancellationResult = await shipmozo.cancelOrder({
          order_id: order.shipment_id || order.order_number || order.id,
          awb_number: order.awb_number,
        })
      } else if (provider === 'shiprocket') {
        const shiprocket = new ShiprocketCourierService()
        cancellationResult = await shiprocket.cancelShipmentByAwbs({ awbs: [order.awb_number] })
      } else if (provider === 'quickpost') {
        cancellationResult = await new QuickpostService().cancel(order.awb_number)
      } else if (provider === 'truxcargo') {
        const truxcargo = new TruxcargoService()
        cancellationResult = await truxcargo.cancelOrder({ waybill: order.awb_number })
      } else if (provider === 'icarry') {
        const shipmentId = Number(order.shipment_id || order.awb_number || 0)
        if (!Number.isFinite(shipmentId) || shipmentId <= 0) {
          return res.status(400).json({
            success: false,
            error: 'Missing shipment id',
            message: 'iCarry cancellation requires a numeric shipment_id',
          })
        }
        const icarry = new IcarryService()
        try {
          cancellationResult = await icarry.cancelShipment({ shipment_id: shipmentId })
        } catch (err: any) {
          if (!isAlreadyCancelledProviderMessage(err?.message)) {
            throw err
          }
          cancellationResult = {
            success: true,
            status: 'cancelled',
            alreadyCancelled: true,
            message: err.message,
          }
        }
      } else {
        const xpressbees = new XpressbeesService()
        cancellationResult = await xpressbees.cancelShipment(order.awb_number)
      }
    } catch (err: any) {
      console.error('Courier cancellation error:', err)
      return res.status(502).json({
        success: false,
        error: 'Courier cancellation failed',
        message: err?.message || 'Courier cancellation failed',
      })
    }

    const providerCancelAccepted =
      cancellationResult?.success === true ||
      cancellationResult?.success === 1 ||
      isProviderCancelSuccessText(cancellationResult?.success) ||
      cancellationResult?.Success === 1 ||
      cancellationResult?.Success === true ||
      isProviderCancelSuccessText(cancellationResult?.Success) ||
      cancellationResult?.result === true ||
      cancellationResult?.result === 1 ||
      cancellationResult?.result === '1' ||
      isProviderCancelSuccessText(cancellationResult?.result) ||
      cancellationResult?.response?.result === true ||
      cancellationResult?.response?.result === 1 ||
      cancellationResult?.response?.result === '1' ||
      isProviderCancelSuccessText(cancellationResult?.response?.result) ||
      isProviderCancelSuccessText(cancellationResult?.response?.success) ||
      cancellationResult?.status === true ||
      cancellationResult?.status === 1 ||
      cancellationResult?.status === 'Success' ||
      cancellationResult?.status === 'success' ||
      isProviderCancelSuccessText(cancellationResult?.status) ||
      cancellationResult?.response?.status === true ||
      isProviderCancelSuccessText(cancellationResult?.response?.status) ||
      (typeof cancellationResult?.remark === 'string' &&
        cancellationResult.remark.toLowerCase().includes('cancelled')) ||
      (typeof cancellationResult?.message === 'string' &&
        cancellationResult.message.toLowerCase().includes('cancelled') &&
        !cancellationResult?.error)

    if (!providerCancelAccepted) {
      return res.status(502).json({
        success: false,
        error: 'Courier cancellation rejected',
        message:
          cancellationResult?.error ||
          cancellationResult?.message ||
          'Courier did not confirm cancellation',
        data: {
          provider: provider === 'quickpost' ? order.courier_partner : provider,
          awb_number: order.awb_number,
          provider_response: cancellationResult,
        },
      })
    }

    await db.transaction(async (tx) => {
      await tx
        .update(b2c_orders)
        .set({
          order_status: 'cancelled',
          updated_at: new Date(),
        })
        .where(eq(b2c_orders.id, order.id))

      await applyCancellationRefundOnce(tx, order, 'cancel_api')
    })

    // Send webhook event
    await sendWebhookEvent(userId, 'order.cancelled', {
      order_id: order.id,
      order_number: order.order_number,
      awb_number: order.awb_number,
      status: 'cancelled',
      cancellation_reason: reason || 'Cancelled via API',
      cancelled_at: new Date().toISOString(),
    })

    res.status(200).json({
      success: true,
      message: 'Order cancelled successfully',
      data: {
        order_id: order.id,
        order_number: order.order_number,
        awb_number: order.awb_number,
        status: 'cancelled',
        cancellation_reason: reason || 'Cancelled via API',
      },
    })
  } catch (error: any) {
    console.error('Error cancelling order via API:', error)
    res.status(500).json({
      success: false,
      error: 'Failed to cancel order',
      message: error.message || 'Internal server error',
    })
  }
}

/**
 * Get shipping label for an order
 * GET /api/v1/orders/:orderId/label
 */
export const getOrderLabelController = async (req: any, res: Response) => {
  try {
    const userId = req.userId
    const { orderId } = req.params

    // Find the order
    const { orders } = await getB2COrdersByUserService(userId, 1, 1, {
      search: orderId,
    })

    const order = orders.find(
      (o: any) => o.order_number === orderId || o.order_id === orderId || o.id === orderId,
    )

    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'Order not found',
        message: `Order with ID ${orderId} not found`,
      })
    }

    let labelValue =
      (typeof order.label_key === 'string' && order.label_key.trim() ? order.label_key.trim() : null) ||
      (typeof order.label === 'string' && order.label.trim() ? order.label.trim() : null)

    if (!labelValue) {
      const regenerated = await regenerateOrderDocumentsServiceAdmin({
        orderId: order.id,
        regenerateLabel: true,
        regenerateInvoice: false,
        expectedUserId: userId,
      })
      labelValue =
        (typeof regenerated?.label === 'string' && regenerated.label.trim()
          ? regenerated.label.trim()
          : null)
    }

    if (!labelValue) {
      return res.status(404).json({
        success: false,
        error: 'Label not found',
        message: 'Shipping label has not been generated for this order',
      })
    }

    // Generate presigned URL for label
    let labelUrl: string
    try {
      const signed = await presignDownload(labelValue, {
        disposition: 'inline',
        downloadName: `label-${order.order_number || order.id}.pdf`,
        contentType: 'application/pdf',
      })
      labelUrl = Array.isArray(signed) ? signed[0] || labelValue : signed
    } catch (err) {
      // Fallback to stored URL if presigning fails
      labelUrl = labelValue
    }

    res.status(200).json({
      success: true,
      data: {
        order_id: order.id,
        order_number: order.order_number,
        awb_number: order.awb_number,
        label_url: labelUrl,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), // 24 hours
      },
    })
  } catch (error: any) {
    console.error('Error fetching label via API:', error)
    res.status(500).json({
      success: false,
      error: 'Failed to fetch label',
      message: error.message || 'Internal server error',
    })
  }
}

/**
 * Get invoice PDF for an order
 * GET /api/v1/orders/:orderId/invoice
 */
export const getOrderInvoiceController = async (req: any, res: Response) => {
  try {
    const userId = req.userId
    const { orderId } = req.params

    const { orders } = await getB2COrdersByUserService(userId, 1, 1, {
      search: orderId,
    })

    const order = orders.find(
      (o: any) => o.order_number === orderId || o.order_id === orderId || o.id === orderId,
    )

    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'Order not found',
        message: `Order with ID ${orderId} not found`,
      })
    }

    let invoiceValue =
      (typeof order.invoice_key === 'string' && order.invoice_key.trim()
        ? order.invoice_key.trim()
        : null) ||
      (typeof order.invoice_link === 'string' && order.invoice_link.trim()
        ? order.invoice_link.trim()
        : null)

    if (!invoiceValue) {
      const regenerated = await regenerateOrderDocumentsServiceAdmin({
        orderId: order.id,
        regenerateLabel: false,
        regenerateInvoice: true,
        expectedUserId: userId,
      })
      invoiceValue =
        (typeof regenerated?.invoice_link === 'string' && regenerated.invoice_link.trim()
          ? regenerated.invoice_link.trim()
          : null)
    }

    if (!invoiceValue) {
      return res.status(404).json({
        success: false,
        error: 'Invoice not found',
        message: 'Invoice has not been generated for this order',
      })
    }

    let invoiceUrl: string
    try {
      const signed = await presignDownload(invoiceValue, {
        disposition: 'inline',
        downloadName: `invoice-${order.order_number || order.id}.pdf`,
        contentType: 'application/pdf',
      })
      invoiceUrl = Array.isArray(signed) ? signed[0] || invoiceValue : signed
    } catch {
      invoiceUrl = invoiceValue
    }

    return res.status(200).json({
      success: true,
      data: {
        order_id: order.id,
        order_number: order.order_number,
        awb_number: order.awb_number,
        invoice_url: invoiceUrl,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      },
    })
  } catch (error: any) {
    console.error('Error fetching invoice via API:', error)
    return res.status(500).json({
      success: false,
      error: 'Failed to fetch invoice',
      message: error.message || 'Internal server error',
    })
  }
}
