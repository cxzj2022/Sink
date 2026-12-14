import { SlugSchema } from '#shared/schemas/link'

const slugValidator = SlugSchema

export default eventHandler(async (event) => {
  const env = requireCloudflareEnv(event)
  requireStorageConfigured(env)

  const key = getRouterParam(event, 'key')
  if (!key) {
    throw createError({ status: 400, statusText: 'Key is required' })
  }

  // Only allow access to images/ path
  if (!key.startsWith('images/')) {
    throw createError({ status: 403, statusText: 'Access denied' })
  }

  // Validate slug in path: images/{slug}/{filename}
  const parts = key.split('/')
  if (parts.length < 3) {
    throw createError({ status: 400, statusText: 'Invalid path format' })
  }

  const slug = parts[1]
  const slugResult = slugValidator.safeParse(slug)
  if (!slugResult.success) {
    throw createError({ status: 400, statusText: 'Invalid slug format' })
  }

  const object = await getStoredObject(env, key)
  if (!object) {
    throw createError({ status: 404, statusText: 'Image not found' })
  }

  setHeader(event, 'content-type', object.contentType || 'application/octet-stream')
  return object.body
})
