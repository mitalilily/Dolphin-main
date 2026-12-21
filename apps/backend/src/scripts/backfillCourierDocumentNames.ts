import { and, isNotNull } from 'drizzle-orm'
import { pool, db } from '../models/client'
import { b2b_orders } from '../models/schema/b2bOrders'
import { b2c_orders } from '../models/schema/b2cOrders'
import { regenerateOrderDocumentsServiceAdmin } from '../models/services/adminOrders.service'

async function main() {
  const [b2cRows, b2bRows] = await Promise.all([
    db
      .select({ id: b2c_orders.id })
      .from(b2c_orders)
      .where(and(isNotNull(b2c_orders.label), isNotNull(b2c_orders.invoice_link), isNotNull(b2c_orders.courier_id))),
    db
      .select({ id: b2b_orders.id })
      .from(b2b_orders)
      .where(and(isNotNull(b2b_orders.label), isNotNull(b2b_orders.invoice_link), isNotNull(b2b_orders.courier_id))),
  ])

  const orderIds = [...b2cRows, ...b2bRows].map(({ id }) => id)
  console.log(`Backfilling courier names in ${orderIds.length} existing label/invoice pairs`)
  let completed = 0
  let failed = 0

  for (const orderId of orderIds) {
    try {
      await regenerateOrderDocumentsServiceAdmin({ orderId, allowUnmanifestedDocuments: true })
      completed += 1
    } catch (error) {
      failed += 1
      console.error(`Could not backfill order ${orderId}:`, error instanceof Error ? error.message : error)
    }
  }

  console.log(`Courier document backfill finished: ${completed} updated, ${failed} failed`)
  await pool.end()
  if (failed > 0) process.exitCode = 1
}

main().catch(async (error) => {
  console.error('Courier document backfill failed:', error)
  await pool.end()
  process.exitCode = 1
})
