import { ExternalLinkIcon } from '@chakra-ui/icons'
import { Link, Text } from '@chakra-ui/react'
import { useEffect, useState } from 'react'

// Blob links let browsers open legacy inline documents without navigating to a
// blocked data: URL. Only inert document types may inherit this app's origin.
export function createInlineDocumentUrl(reference) {
  const match = /^data:(image\/(?:png|jpe?g|webp|gif|bmp)|application\/pdf);base64,([a-z0-9+/=\r\n]+)$/i.exec(reference)
  if (!match) throw new Error('This document format cannot be previewed safely.')
  const bytes = Uint8Array.from(atob(match[2]), (char) => char.charCodeAt(0))
  return URL.createObjectURL(new Blob([bytes], { type: match[1].toLowerCase() }))
}

export default function KycDocumentLink({ url, label, loading, failed }) {
  const [preview, setPreview] = useState({ source: null, url: null, error: null })
  useEffect(() => {
    let objectUrl
    try {
      const resolved = url?.startsWith('data:') ? (objectUrl = createInlineDocumentUrl(url)) : url
      setPreview({ source: url, url: resolved, error: null })
    } catch (error) {
      setPreview({ source: url, url: null, error: error.message })
    }
    return () => { if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [url])

  if (failed) return <Text role="alert" color="red.600">Document could not be loaded. Refresh and try again.</Text>
  if (loading || (url && preview.source !== url)) return <Text role="status">Preparing document…</Text>
  if (preview.error) return <Text role="alert" color="red.600">{preview.error}</Text>
  if (!preview.url) return <Text color="orange.700">File missing from storage. Ask the client to upload it again.</Text>
  return (
    <Link href={preview.url} isExternal color="blue.500" fontWeight="bold" aria-label={`View Document: ${label}`}>
      View Document <ExternalLinkIcon mx="2px" aria-hidden="true" />
    </Link>
  )
}
