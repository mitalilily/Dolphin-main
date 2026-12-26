import { and, desc, eq, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm'
import { db } from '../models/client'
import { b2c_orders } from '../models/schema/b2cOrders'
import { ndr_events } from '../models/schema/ndr'
import { QuickpostService } from '../models/services/couriers/quickpost.service'
import { recordNdrEvent } from '../models/services/ndr.service'
import { logTrackingEvent } from '../models/services/trackingEvents.service'
import { sendWebhookEvent } from '../services/webhookDelivery.service'

const terminalStatuses = ['delivered', 'cancelled', 'rto_delivered']
let nextPollOffset = 0

export const mapQuickpostOrderStatus = (value: unknown): string | null => {
  const status = String(value || '').trim().toLowerCase().replace(/[-_]+/g, ' ')
  if (!status) return null
  if (status.includes('cancel')) return 'cancelled'
  if (status.includes('rto') || status.includes('return to origin')) {
    if (status.includes('deliver')) return 'rto_delivered'
    if (status.includes('transit')) return 'rto_in_transit'
    return 'rto_initiated'
  }
  if (status.includes('delivered')) return 'delivered'
  if (status.includes('out for delivery')) return 'out_for_delivery'
  if (status.includes('failed') || status.includes('ndr') || status.includes('undelivered')) return 'ndr'
  if (status.includes('transit')) return 'in_transit'
  if (status.includes('picked up') || status.includes('pickup')) return 'pickup_initiated'
  if (status.includes('ready') || status.includes('booked') || status.includes('new')) return 'booked'
  return null
}

export const pollQuickpostTracking = async (batchSize = 50) => {
  const activeOrders = and(
    eq(b2c_orders.integration_type, 'quickpost'), isNotNull(b2c_orders.awb_number),
    or(notInArray(b2c_orders.order_status, terminalStatuses), isNull(b2c_orders.order_status)),
  )
  const [{ total }] = await db.select({ total: sql<number>`count(*)` })
    .from(b2c_orders).where(activeOrders)
  const count = Number(total) || 0
  if (!count) { nextPollOffset = 0; return }
  if (nextPollOffset >= count) nextPollOffset = 0
  const pending = await db.select({
    id: b2c_orders.id, userId: b2c_orders.user_id,
    awb: b2c_orders.awb_number, status: b2c_orders.order_status,
    courier: b2c_orders.courier_partner,
  }).from(b2c_orders).where(activeOrders).orderBy(b2c_orders.created_at)
    .limit(batchSize).offset(nextPollOffset)
  nextPollOffset = (nextPollOffset + pending.length) % count

  const service = new QuickpostService()
  let exceptions = new Map<string, any>()
  try {
    const records = await service.exceptions()
    exceptions = new Map(records.map((record: any) => [String(record.awb_number || '').trim(), record]))
  } catch (error: any) {
    console.warn('[Courier tracking] delivery exception list failed:', error?.message)
  }
  for (const order of pending) {
    const awb = String(order.awb || '').trim()
    if (!awb) continue
    try {
      const response = await service.track(awb)
      const data = response?.data || {}
      const events = Array.isArray(data.tracking) ? data.tracking : []
      const latest = events.at(-1) || {}
      const rawStatus = String(data.status || latest.status || '').trim()
      const exception = exceptions.get(awb)
      const status = exception ? 'ndr' : mapQuickpostOrderStatus(rawStatus)
      if (exception) {
        const attemptNo = String(exception.attemptCount || '').trim()
        const [lastNdr] = await db.select({ attemptNo: ndr_events.attempt_no })
          .from(ndr_events).where(and(eq(ndr_events.order_id, order.id), eq(ndr_events.status, 'ndr')))
          .orderBy(desc(ndr_events.created_at)).limit(1)
        if (!lastNdr || (attemptNo && lastNdr.attemptNo !== attemptNo)) {
          await recordNdrEvent({ orderId: order.id, userId: order.userId, awbNumber: awb,
            status: 'ndr', reason: String(exception.remark || 'Delivery attempt failed'),
            attemptNo: attemptNo || null, payload: { courier: order.courier || 'Courier', exception },
          })
        }
      } else if (status === 'ndr' && order.status !== 'ndr') {
        await recordNdrEvent({ orderId: order.id, userId: order.userId, awbNumber: awb,
          status: 'ndr', reason: String(latest.instructions || rawStatus),
          payload: { courier: order.courier || 'Courier', tracking: latest },
        })
      }
      if (!status || status === order.status) continue

      await db.update(b2c_orders).set({ order_status: status,
        delivery_location: String(latest.location || '').slice(0, 100) || null,
        delivery_message: String(latest.instructions || rawStatus).slice(0, 100),
        updated_at: new Date(),
      }).where(eq(b2c_orders.id, order.id))
      await logTrackingEvent({ orderId: order.id, userId: order.userId, awbNumber: awb,
        courier: order.courier || 'Courier', statusCode: status,
        statusText: rawStatus, location: latest.location || '', raw: response,
        createdAt: latest.dateTime || null })
      await sendWebhookEvent(order.userId, 'tracking.updated', {
        order_id: order.id, awb_number: awb, status, raw_status: rawStatus,
        courier_partner: order.courier || 'Courier',
      })
    } catch (error: any) {
      console.warn('[Courier tracking] poll failed', { awb, message: error?.message })
    }
  }
}
