jest.mock('../../src/config/r2Client', () => ({ r2: { send: jest.fn() } }))
jest.mock('../../src/utils/functions', () => ({ getBucketName: () => 'documents-test' }))
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }))

import { HeadObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { r2 } from '../../src/config/r2Client'
import { presignDownload } from '../../src/models/services/upload.service'

describe('document download resolution', () => {
  beforeEach(() => {
    process.env.R2_ENDPOINT = 'https://storage.example.test'
    process.env.R2_ACCESS_KEY_ID = 'unit-test'
    process.env.R2_SECRET_ACCESS_KEY = 'unit-test'
    ;(getSignedUrl as jest.Mock).mockImplementation(async (_client, command) => `https://signed.example.test/${command.input.Key}`)
    ;(r2.send as jest.Mock).mockResolvedValue({})
  })

  it('keeps missing document positions so KYC fields never shift', async () => {
    ;(r2.send as jest.Mock).mockImplementation(async (command) => {
      expect(command).toBeInstanceOf(HeadObjectCommand)
      if (command.input.Key === 'missing.pdf') throw { name: 'NotFound', $metadata: { httpStatusCode: 404 } }
      return {}
    })
    await expect(presignDownload(['first.pdf', 'missing.pdf', '', 'last.pdf'], { checkExists: true }))
      .resolves.toEqual(['https://signed.example.test/first.pdf', null, null, 'https://signed.example.test/last.pdf'])
  })

  it('retains legacy inline documents and external courier links', async () => {
    const refs = ['data:application/pdf;base64,JVBERg==', 'https://courier.example.test/label.pdf']
    await expect(presignDownload(refs, { checkExists: true })).resolves.toEqual(refs)
    expect(r2.send).not.toHaveBeenCalled()
  })

  it('returns null for a missing single document', async () => {
    ;(r2.send as jest.Mock).mockRejectedValue({ name: 'NoSuchKey' })
    await expect(presignDownload('missing-single.pdf', { checkExists: true })).resolves.toBeNull()
  })

  it('does not hide storage permission failures as missing documents', async () => {
    ;(r2.send as jest.Mock).mockRejectedValue(new Error('Access denied'))
    await expect(presignDownload('restricted.pdf', { checkExists: true })).rejects.toThrow('Access denied')
  })

  it('re-signs a stored storage URL using the object key', async () => {
    await expect(presignDownload('https://storage.example.test/documents-test/kyc/document.pdf?expired=yes', { checkExists: true }))
      .resolves.toBe('https://signed.example.test/kyc/document.pdf')
  })
})
