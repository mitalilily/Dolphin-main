import { and, eq, sql } from 'drizzle-orm'
import { db } from '../client'
import { couriers } from '../schema/couriers'

/** Resolve the selected carrier ID to its customer-facing courier name. */
export async function resolveCourierDisplayName(
  courierId: unknown,
  provider: unknown,
  fallback?: unknown,
): Promise<string> {
  const id = Number(courierId)
  const providerName = typeof provider === 'string' ? provider.trim() : ''

  if (Number.isInteger(id) && id > 0) {
    if (providerName) {
      const [matchedCourier] = await db
        .select({ name: couriers.name })
        .from(couriers)
        .where(
          and(
            eq(couriers.id, id),
            sql`lower(trim(${couriers.serviceProvider})) = lower(trim(${providerName}))`,
          ),
        )
        .limit(1)
      if (matchedCourier?.name?.trim()) return matchedCourier.name.trim()
    }

    // Courier IDs can repeat between providers. Only use this fallback when
    // the ID maps to one unambiguous courier across the catalog.
    const matches = await db
      .select({ name: couriers.name })
      .from(couriers)
      .where(eq(couriers.id, id))
      .limit(2)
    if (matches.length === 1 && matches[0].name.trim()) return matches[0].name.trim()
  }

  return typeof fallback === 'string' ? fallback.trim() : ''
}
