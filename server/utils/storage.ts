/// <reference path="../../worker-configuration.d.ts" />

import type { StoredObject } from './telegram-storage'
import { createError } from 'h3'
import { deleteObject, getObject, isStorageConfigured, listKeys, putObject } from './telegram-storage'

export type { StoredObject }

export function requireStorageConfigured(env: Cloudflare.Env): void {
  if (!isStorageConfigured(env)) {
    throw createError({
      statusCode: 503,
      statusMessage: 'Storage not configured',
    })
  }
}

export async function putStoredObject(env: Cloudflare.Env, key: string, data: Uint8Array, contentType: string): Promise<void> {
  requireStorageConfigured(env)
  await putObject(env, key, data, contentType)
}

export async function getStoredObject(env: Cloudflare.Env, key: string): Promise<StoredObject | null> {
  requireStorageConfigured(env)
  return getObject(env, key)
}

/**
 * Deletes all uploaded assets stored under `images/<slug>/`.
 * Failures are logged rather than thrown so deleting the authoritative link record never rolls back.
 */
export async function deleteLinkAssets(env: Cloudflare.Env | undefined, slugs: Iterable<string>): Promise<void> {
  if (!env || !isStorageConfigured(env))
    return

  for (const slug of new Set(slugs)) {
    const prefix = `images/${slug}/`

    try {
      const keys = await listKeys(env, prefix)
      for (const key of keys)
        await deleteObject(env, key)
    }
    catch (error) {
      console.error({
        event: 'link_assets.delete.failed',
        prefix,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
