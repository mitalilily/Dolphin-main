export interface RecordedWalletDebit {
  amount?: number | string | null
}

/** Refund only wallet funds present in the ledger as an order debit. */
export function sumRecordedWalletDebits(debits: readonly RecordedWalletDebit[]): number {
  return debits.reduce((total, debit) => {
    const amount = Number(debit.amount ?? 0)
    return Number.isFinite(amount) && amount > 0 ? total + amount : total
  }, 0)
}
