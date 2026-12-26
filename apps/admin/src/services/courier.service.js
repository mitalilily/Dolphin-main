import api from './axios' // your pre-configured axios instance

export const fetchShippingRates = async (filters = {}) => {
  const params = {}
  if (filters.courier_name) params.courier_name = filters.courier_name
  if (filters.mode) params.mode = filters.mode
  if (filters.min_weight !== undefined && filters.businessType?.toLowerCase() !== 'b2c') {
    params.min_weight = filters.min_weight
  }
  if (filters.businessType) params.businessType = filters.businessType
  if (filters.planId) params.planId = filters.planId
  const response = await api.get('/admin/couriers/shipping-rates', { params })
  return response.data.data
}

export const fetchAvailableCouriers = async (params) => {
  try {
    const res = await api.post('/admin/couriers/available', {
      ...params,
      shipment_type: params.shipment_type ?? 'b2c',
    })

    if (!res.data.success) {
      throw new Error(res.data.error || 'Failed to fetch couriers')
    }

    return res.data.data
  } catch (error) {
    console.error('fetchAvailableCouriers error:', error.response?.data || error.message)
    throw new Error(error.response?.data?.error || error.message || 'Failed to fetch couriers')
  }
}

export const fetchAllCouriers = async () => {
  const res = await api.get(`/admin/couriers/list`)
  if (!res.data?.success) throw new Error('Failed to fetch couriers')
  return res.data.data // returns an array of courier names
}

export const fetchAllCouriersList = async (filters = {}) => {
  const params = {}
  params.syncIcarry = true
  if (filters.search) params.search = filters.search
  if (filters.serviceProvider) params.serviceProvider = filters.serviceProvider
  if (filters.businessType) params.businessType = filters.businessType

  const res = await api.get(`/couriers/full-list`, { params })
  if (!res.data?.success) throw new Error('Failed to fetch couriers')
  const rows = Array.isArray(res.data.data) ? res.data.data : []
  rows._syncDiagnostics = res.data.syncDiagnostics || null
  return rows // returns an array of courier objects + _syncDiagnostics metadata
}

export const createCourier = async (payload) => {
  const { data } = await api.post(`/couriers/create`, payload)
  return data
}
export const deleteCourier = async ({ id, serviceProvider }) => {
  const { data } = await api.delete(`/couriers/delete/${id}`, {
    data: { serviceProvider },
  })
  return data
}

export const updateCourierStatus = async ({ id, serviceProvider, isEnabled, businessType }) => {
  const { data } = await api.patch(`/couriers/status/${id}`, {
    serviceProvider,
    isEnabled,
    businessType, // Optional: array of ['b2c'], ['b2b'], or ['b2c', 'b2b']
  })
  return data
}

export const fetchServiceProviders = async () => {
  const { data } = await api.get(`/couriers/providers`)
  if (!data?.success) throw new Error('Failed to fetch service providers')
  return data.data
}

export const updateServiceProviderStatus = async ({ serviceProvider, isEnabled }) => {
  const { data } = await api.patch(`/couriers/providers/${serviceProvider}`, {
    isEnabled,
  })
  return data
}

export const syncServiceProviderCouriers = async (payload = {}) => {
  const { data } = await api.post('/couriers/providers/sync', payload)
  if (!data?.success) throw new Error(data?.message || 'Failed to sync provider couriers')
  return data.data
}

export const updateShippingRate = async (id, updates, planId) => {
  const { data } = await api.put(`/admin/couriers/shipping-rate/${id}/${planId}`, updates)
  return data
}

export const uploadShippingRates = async ({ file, planId, businessType }) => {
  if (!file) throw new Error('No file provided for import')

  const formData = new FormData()
  formData.append('file', file?.file) // must be File or Blob

  const { data } = await api.post(
    `/admin/couriers/shipping-rates/import?planId=${planId}&businessType=${businessType.toLowerCase()}`,
    formData,
    {
      headers: { 'Content-Type': 'multipart/form-data' },
    },
  )

  return data
}
// Unified delete function: B2C zone, B2B zone, B2B courier
export const deleteShippingRateAPI = async ({
  courierId,
  planId,
  businessType,
  zoneId,
  serviceProvider,
  mode,
}) => {
  if (!courierId || !planId || !businessType) {
    throw new Error('courierId, planId and businessType are required')
  }

  const { data } = await api.delete(`/admin/couriers/shipping-rates/${planId}/${courierId}`, {
    params: {
      businessType,
      zoneId,
      serviceProvider,
      mode,
    },
  })

  return data
}

export const fetchCourierCredentials = async () => {
  const { data } = await api.get('/admin/couriers/credentials')
  if (!data?.success) throw new Error('Failed to fetch courier credentials')
  return data.data
}

export const updateDelhiveryCredentials = async (payload) => {
  const { data } = await api.put('/admin/couriers/credentials/delhivery', payload)
  if (!data?.success) throw new Error('Failed to update Delhivery credentials')
  return data.data
}

export const updateEkartCredentials = async (payload) => {
  const { data } = await api.put('/admin/couriers/credentials/ekart', payload)
  if (!data?.success) throw new Error('Failed to update Ekart credentials')
  return data.data
}

export const updateXpressbeesCredentials = async (payload) => {
  const { data } = await api.put('/admin/couriers/credentials/xpressbees', payload)
  if (!data?.success) throw new Error('Failed to update Xpressbees credentials')
  return data.data
}

export const updateShipmozoCredentials = async (payload) => {
  const { data } = await api.put('/admin/couriers/credentials/shipmozo', payload)
  if (!data?.success) throw new Error('Failed to update Shipmozo credentials')
  return data.data
}

export const updateShiprocketCredentials = async (payload) => {
  const { data } = await api.put('/admin/couriers/credentials/shiprocket', payload)
  if (!data?.success) throw new Error('Failed to update Shiprocket credentials')
  return data.data
}

export const updateIcarryCredentials = async (payload) => {
  const { data } = await api.put('/admin/couriers/credentials/icarry', payload)
  if (!data?.success) throw new Error('Failed to update iCarry credentials')
  return data.data
}

export const updateTruxcargoCredentials = async (payload) => {
  const { data } = await api.put('/admin/couriers/credentials/truxcargo', payload)
  if (!data?.success) throw new Error('Failed to update Truxcargo credentials')
  return data.data
}

export const updateQuickpostCredentials = async (payload) => {
  const { data } = await api.put('/admin/couriers/credentials/quickpost', payload)
  if (!data?.success) throw new Error(data?.message || 'Could not save credentials')
  return data.data
}

export const verifyQuickpostCredentials = async () => {
  const { data } = await api.post('/admin/couriers/quickpost/verify')
  if (!data?.success) throw new Error(data?.message || 'Connection failed')
  return data
}

export const syncQuickpostCatalog = async () => {
  const { data } = await api.post('/admin/couriers/quickpost/sync')
  if (!data?.success) throw new Error(data?.message || 'Courier sync failed')
  return data.data
}
