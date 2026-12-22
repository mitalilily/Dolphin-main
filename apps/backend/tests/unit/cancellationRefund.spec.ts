jest.mock('../../src/models/client', () => ({ db: {} }))
jest.mock('../../src/models/services/wallet.service', () => ({
  createWalletTransaction: jest.fn().mockResolvedValue([]),
}))

import { applyCancellationRefundOnce } from '../../src/models/services/webhookProcessor'
import { createWalletTransaction } from '../../src/models/services/wallet.service'

const makeTransaction = (debits: Array<{ amount: number | string; reason: string }> = []) => {
  const walletQuery = {
    from: () => ({ where: async () => [{ id: 'wallet-1', currency: 'INR' }] }),
  }
  const existingRefundQuery = {
    from: () => ({ where: () => ({ limit: async () => [] }) }),
  }
  const debitQuery = {
    from: () => ({ where: async () => debits }),
  }

  return {
    select: jest
      .fn()
      .mockReturnValueOnce(walletQuery)
      .mockReturnValueOnce(existingRefundQuery)
      .mockReturnValueOnce(debitQuery),
  }
}

const cancelledOrder = {
  id: 'order-1',
  user_id: 'seller-1',
  order_number: 'ORD-123',
  order_type: 'prepaid',
  order_amount: 4050,
  freight_charges: 174,
  other_charges: 0,
  cod_charges: 0,
}

describe('cancellation wallet refunds', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('does not credit a prepaid order value or freight when no wallet debit exists', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(
      applyCancellationRefundOnce(makeTransaction(), cancelledOrder, 'pre_manifest_cancel'),
    ).resolves.toBe(0)

    expect(createWalletTransaction).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('refunds only recorded matching debits, never the stored order value', async () => {
    const tx = makeTransaction([{ amount: '62.00', reason: 'B2C Prepaid Order Payment' }])

    await expect(applyCancellationRefundOnce(tx, cancelledOrder, 'pickup_cancel_api')).resolves.toBe(62)

    expect(createWalletTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ walletId: 'wallet-1', amount: 62, type: 'credit' }),
    )
  })
})
