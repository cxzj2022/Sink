defineRouteMeta({
  openAPI: {
    description: 'Manually trigger a backup',
    security: [{ bearerAuth: [] }],
  },
})

export default eventHandler(async (event) => {
  if (!isAdmin(event))
    throw createError({ status: 403, statusText: 'Forbidden' })

  const env = requireCloudflareEnv(event)
  const result = await backupLinks(env, true)

  if (!result.completed && result.reason === 'migration-incomplete')
    throw createError({ status: 423, statusText: 'Link migration is required' })

  if (!result.completed)
    requireStorageConfigured(env)

  return {
    success: true,
    message: 'Backup completed successfully',
  }
})
