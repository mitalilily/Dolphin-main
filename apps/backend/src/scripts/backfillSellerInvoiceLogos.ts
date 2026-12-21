import { isNotNull } from 'drizzle-orm'
import { pool, db } from '../models/client'
import { b2b_orders } from '../models/schema/b2bOrders'
import { b2c_orders } from '../models/schema/b2cOrders'
import { regenerateOrderDocumentsServiceAdmin } from '../models/services/adminOrders.service'

async function main() {
  const [b2cRows, b2bRows] = await Promise.all([
    db.select({ id: b2c_orders.id }).from(b2c_orders).where(isNotNull(b2c_orders.invoice_link)),
    db.select({ id: b2b_orders.id }).from(b2b_orders).where(isNotNull(b2b_orders.invoice_link)),
  ])

  const orderIds = [...b2cRows, ...b2bRows].map(({ id }) => id)
  console.log(`Backfilling seller logos in ${orderIds.length} existing invoices`)
  let completed = 0
  let failed = 0

  for (const orderId of orderIds) {
    try {
      await regenerateOrderDocumentsServiceAdmin({
        orderId,
        regenerateLabel: false,
        regenerateInvoice: true,
        allowUnmanifestedDocuments: true,
        preserveInvoiceMetadata: true,
      })
      completed += 1
    } catch (error) {
      failed += 1
      console.error(`Could not backfill invoice ${orderId}:`, error instanceof Error ? error.message : error)
    }
  }

  console.log(`Seller invoice logo backfill finished: ${completed} updated, ${failed} failed`)
  await pool.end()
  if (failed > 0) process.exitCode = 1
}

main().catch(async (error) => {
  console.error('Seller invoice logo backfill failed:', error)
  await pool.end()
  process.exitCode = 1
})
