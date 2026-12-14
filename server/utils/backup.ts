/// <reference path="../../worker-configuration.d.ts" />

import type { Link } from '#shared/schemas/link'
import { readCompletedLinkMigrationMarker } from '../services/link-store/migration'
import { createBackupJsonStream } from './backup-json-stream'
import { iterateAllAuthoritativeLinks } from './link-store'
import { isStorageConfigured, putObject } from './telegram-storage'

export interface BackupData {
  version: string
  exportedAt: string
  count: number
  links: Link[]
}

export type BackupResult
  = | { completed: true, filename: string, count: number }
    | { completed: false, reason: 'migration-incomplete' | 'storage-not-configured' }

export async function backupLinks(env: Cloudflare.Env, isManual: boolean = false): Promise<BackupResult> {
  if (!await readCompletedLinkMigrationMarker(env)) {
    console.info('[backup] Link migration is incomplete, skipping backup')
    return { completed: false, reason: 'migration-incomplete' }
  }

  if (!isStorageConfigured(env)) {
    console.info('[backup] Telegram storage not configured, skipping backup')
    return { completed: false, reason: 'storage-not-configured' }
  }

  const now = new Date()
  const backupMetadata = {
    version: '1.0',
    exportedAt: now.toISOString(),
  }

  const timestamp = now.toISOString().replace(/:/g, '-')
  const prefix = isManual ? 'manual-links-' : 'links-'
  const filename = `backups/${prefix}${timestamp}.json`

  const backup = createBackupJsonStream(iterateAllAuthoritativeLinks(env), backupMetadata)
  const bytes = new Uint8Array(await new Response(backup.stream).arrayBuffer())
  const count = await backup.count

  // putObject writes the KV manifest only after every Telegram part has
  // uploaded, which replaces the previous R2 staging-object dance: readers
  // either see the finished backup or nothing.
  await putObject(env, filename, bytes, 'application/json', {
    count: String(count),
    exportedAt: backupMetadata.exportedAt,
  })

  console.info(`[backup] Backup completed: ${filename}, ${count} links`)

  return { completed: true, filename, count }
}
