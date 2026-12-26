jest.mock('../../src/models/client', () => ({ db: {} }))
jest.mock('../../src/models/services/courierCredentials.service', () => ({
  getEffectiveCourierConfig: jest.fn(),
}))
jest.mock('axios', () => ({
  __esModule: true,
  default: { post: jest.fn(), request: jest.fn() },
}))

import axios from 'axios'
import { getEffectiveCourierConfig } from '../../src/models/services/courierCredentials.service'
import { QuickpostService } from '../../src/models/services/couriers/quickpost.service'

const config = { email: 'test@example.com', password: 'secret', userId: '123456' }
const mockedConfig = getEffectiveCourierConfig as jest.Mock
const post = axios.post as jest.Mock
const request = axios.request as jest.Mock

describe('QuickPost API adapter', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    QuickpostService.clearToken()
    mockedConfig.mockResolvedValue(config)
    post.mockResolvedValue({ data: { data: { token: 'token-1' } } })
  })

  it('authenticates once, quotes and books the exact courier service', async () => {
    request.mockResolvedValueOnce({ data: { data: [{ courierId: '03', courierServiceName: 'Dtdc Air' }] } })
      .mockResolvedValueOnce({ data: { data: { awb_number: 'AWB-1' } } })
    const service = new QuickpostService()
    await expect(service.quote({ pickUpPincode: '110001' })).resolves.toHaveLength(1)
    await expect(service.book('100', '03', 'Dtdc Air')).resolves.toMatchObject({ data: { awb_number: 'AWB-1' } })
    expect(post).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
      url: 'https://api.shipexindia.com/v1/api/external/orderBooking',
      data: { orderId: '100', courierId: '03', courierServiceName: 'Dtdc Air' },
      headers: { Authorization: 'Bearer token-1' },
    }))
  })

  it('refreshes an expired token after a 401 and retries the request', async () => {
    post.mockResolvedValueOnce({ data: { data: { token: 'token-1' } } })
      .mockResolvedValueOnce({ data: { data: { token: 'token-2' } } })
    request.mockRejectedValueOnce({ response: { status: 401, data: { message: 'Expired token' } } })
      .mockResolvedValueOnce({ data: { success: true } })
    await expect(new QuickpostService().cancel('AWB-1')).resolves.toMatchObject({ success: true })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1][0].headers).toEqual({ Authorization: 'Bearer token-2' })
  })

  it('accepts a five-digit account ID for tracking', async () => {
    mockedConfig.mockResolvedValue({ ...config, userId: '11912' })
    request.mockResolvedValue({ data: { success: false } })
    await new QuickpostService().track('NONEXISTENT0000')
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://api.shipexindia.com/v1/api/external/trackOrder',
      data: { userId: 11912, awb: 'NONEXISTENT0000' },
    }))
  })
})
