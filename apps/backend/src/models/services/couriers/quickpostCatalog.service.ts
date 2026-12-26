import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../client'
import { couriers } from '../../schema/couriers'
import { QuickpostRate, quickpostLocalCourierId } from './quickpost.service'

export const syncQuickpostCouriers = async (rates: QuickpostRate[]): Promise<number> => {
  const rows = rates
    .filter((rate) => rate?.serviceable !== false)
    .map((rate) => ({
      id: quickpostLocalCourierId(String(rate.courierId || ''), String(rate.courierServiceName || '')),
      name: String(rate.courierServiceName || '').trim(),
      remoteId: String(rate.courierId || '').trim(),
    }))
    .filter((row) => row.name && row.remoteId)
  if (!rows.length) return 0

  const byId = new Map<number, string>()
  for (const row of rows) {
    const previous = byId.get(row.id)
    if (previous && previous !== row.name) throw new Error('Courier ID collision during catalog sync')
    byId.set(row.id, row.name)
  }
  const existing = await db.select({ id: couriers.id, name: couriers.name })
    .from(couriers).where(and(eq(couriers.serviceProvider, 'quickpost'), inArray(couriers.id, [...byId.keys()])))
  for (const row of existing) {
    if (row.name !== byId.get(row.id)) throw new Error('Courier ID collision with existing catalog')
  }

  await db.insert(couriers).values([...byId].map(([id, name]) => ({
    id, name, serviceProvider: 'quickpost', isEnabled: true,
    businessType: ['b2c'] as ('b2c' | 'b2b')[], updatedAt: new Date(),
  }))).onConflictDoUpdate({
    target: [couriers.id, couriers.serviceProvider],
    set: { name: sql`excluded.name`, isEnabled: sql`${couriers.isEnabled}`, updatedAt: new Date() },
  })
  return byId.size
}
