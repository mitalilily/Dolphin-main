import axios from 'axios'
import { HttpError } from '../../../utils/classes'
import { getEffectiveCourierConfig, QuickpostConfig } from '../courierCredentials.service'

export const QUICKPOST_API_BASE = 'https://api.shipexindia.com/v1/api/external'

// QuickPost reuses courierId for several services (for example, DTDC Surface and Air).
// The local courier key therefore includes both the remote ID and the exact service name.
export const quickpostLocalCourierId = (remoteId: string, serviceName: string): number => {
  const key = `${remoteId.trim()}|${serviceName.trim().toLowerCase()}`
  let hash = 2166136261
  for (const char of key) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
  return 800000000 + ((hash >>> 0) % 100000000)
}

export type QuickpostRate = {
  courierId: string
  courierServiceName: string
  codCharges?: number
  forward?: { charges?: number; gst?: number; finalCharges?: number }
  serviceable?: boolean
}

export class QuickpostService {
  private static token: string | null = null
  private static tokenUntil = 0
  private static loginPromise: Promise<string> | null = null

  static clearToken() {
    this.token = null
    this.tokenUntil = 0
    this.loginPromise = null
  }

  private async config(): Promise<Required<QuickpostConfig>> {
    const saved = await getEffectiveCourierConfig<QuickpostConfig>('quickpost', 'b2c')
    const apiBase = String(saved?.apiBase || process.env.QUICKPOST_API_BASE || QUICKPOST_API_BASE)
      .trim().replace(/\/+$/, '')
    const email = String(saved?.email || process.env.QUICKPOST_EMAIL || '').trim()
    const password = String(saved?.password || process.env.QUICKPOST_PASSWORD || '').trim()
    const userId = String(saved?.userId || process.env.QUICKPOST_USER_ID || '').trim()
    if (!email || !password) throw new HttpError(503, 'Courier account is not configured')
    if (!/^https:\/\//i.test(apiBase)) throw new HttpError(500, 'Courier API URL must use HTTPS')
    return { apiBase, email, password, userId }
  }

  private async token(config: Required<QuickpostConfig>, refresh = false): Promise<string> {
    if (!refresh && QuickpostService.token && Date.now() < QuickpostService.tokenUntil) {
      return QuickpostService.token
    }
    if (!QuickpostService.loginPromise) {
      QuickpostService.loginPromise = (async () => {
        const response = await axios.post(`${config.apiBase}/generateToken`, {
          email: config.email, password: config.password,
        }, { timeout: 15000 })
        const token = String(response.data?.data?.token || '').trim()
        if (!token) throw new HttpError(502, 'Courier authentication returned no token')
        QuickpostService.token = token
        // The provider specifies a one-day token. Refresh it early.
        QuickpostService.tokenUntil = Date.now() + 23 * 60 * 60 * 1000
        return token
      })().finally(() => { QuickpostService.loginPromise = null })
    }
    return QuickpostService.loginPromise
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, authenticated = true): Promise<T> {
    const config = await this.config()
    const send = async (refresh = false) => {
      const token = authenticated ? await this.token(config, refresh) : null
      const response = await axios.request<T>({
        method, url: `${config.apiBase}${path}`, data: body, timeout: 25000,
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      })
      return response.data
    }
    try { return await send() }
    catch (error: any) {
      if (authenticated && error?.response?.status === 401) {
        QuickpostService.clearToken()
        try { return await send(true) } catch (retryError: any) { error = retryError }
      }
      const status = Number(error?.response?.status) || 502
      const message = String(error?.response?.data?.message || error?.message || 'Courier request failed')
        .replace(/quick\s*post/gi, 'courier')
      throw new HttpError(status, message)
    }
  }

  async testAuthentication() {
    const config = await this.config()
    await this.token(config, true)
    return { ok: true }
  }

  async quote(input: Record<string, any>): Promise<QuickpostRate[]> {
    const response: any = await this.request('POST', '/pincodeServiceability', input)
    return Array.isArray(response?.data) ? response.data : []
  }

  async createOrder(input: Record<string, any>): Promise<any> {
    return this.request('POST', '/createOrder', input)
  }

  async orderRates(orderId: string | number): Promise<QuickpostRate[]> {
    const response: any = await this.request('POST', '/serviceableCourierServices/rate', { orderId: String(orderId) })
    return Array.isArray(response?.data) ? response.data : []
  }

  async book(orderId: string | number, courierId: string, courierServiceName: string): Promise<any> {
    return this.request('POST', '/orderBooking', { orderId: String(orderId), courierId, courierServiceName })
  }

  async track(awb: string): Promise<any> {
    const config = await this.config()
    if (!/^\d{5,6}$/.test(config.userId)) throw new HttpError(503, 'Courier tracking account ID is not configured')
    return this.request('POST', '/trackOrder', { userId: Number(config.userId), awb }, false)
  }

  async cancel(awb: string): Promise<any> {
    return this.request('POST', `/cancelledOrder/${encodeURIComponent(awb)}`)
  }

  async label(awb: string): Promise<any> {
    return this.request('GET', `/generateLabel/${encodeURIComponent(awb)}`)
  }

  async manifest(awbs: string[]): Promise<any> {
    return this.request('POST', '/generateManifest', { awbs })
  }

  async exceptions(): Promise<any[]> {
    try {
      const response: any = await this.request('GET', '/exceptionList')
      return Array.isArray(response?.data) ? response.data : []
    } catch (error: any) {
      // The API uses 404 for an empty NDR list.
      if (error?.statusCode === 404) return []
      throw error
    }
  }

  async createNdrAction(input: {
    awb_number: string
    action: 'RE-ATTEMPT' | 'RTO'
    comments?: string
    scheduled_delivery_date?: string
    phone?: string
  }): Promise<any> {
    return this.request('POST', '/ndr/create', input)
  }
}
