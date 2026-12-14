/// <reference path="../../worker-configuration.d.ts" />

/**
 * Telegram-backed object storage, replacing R2 for this deployment.
 *
 * Objects are stored as documents in a private Telegram channel via a bot.
 * KV holds the manifest mapping each object key to its Telegram file ids:
 * `tgobj:<key>` -> JSON manifest. No D1 schema change is needed.
 *
 * Bot API limits that shape this implementation:
 * - sendDocument uploads up to 50 MB, but getFile downloads are capped at
 *   20 MB, so objects are chunked into parts of at most 19 MiB.
 * - deleteMessage only works while the bot can delete its own messages in
 *   the channel (bot must be an admin there). Deletion is best-effort: the
 *   KV manifest is always removed, so a failed Telegram delete only leaves
 *   an unreachable orphan document in the private channel.
 */

export interface TelegramStorageEnv {
  KV?: KVNamespace
  TG_BOT_TOKEN?: string
  TG_CHAT_ID?: string
}

export interface StoredObjectPart {
  fileId: string
  messageId: number
  size: number
}

export interface StoredObjectManifest {
  v: 1
  contentType: string
  size: number
  parts: StoredObjectPart[]
  customMetadata?: Record<string, string>
  createdAt: string
}

export interface StoredObject {
  body: Uint8Array
  contentType: string
  size: number
  customMetadata?: Record<string, string>
}

export class StorageNotConfiguredError extends Error {
  readonly statusCode = 503

  constructor() {
    super('Telegram storage not configured')
    this.name = 'StorageNotConfiguredError'
  }
}

const PART_SIZE = 19 * 1024 * 1024
const KV_PREFIX = 'tgobj:'

export function isStorageConfigured(env: TelegramStorageEnv | undefined): boolean {
  return Boolean(env?.KV && env.TG_BOT_TOKEN && env.TG_CHAT_ID)
}

function requireStorageEnv(env: TelegramStorageEnv): Required<TelegramStorageEnv> {
  if (!isStorageConfigured(env))
    throw new StorageNotConfiguredError()
  return env as Required<TelegramStorageEnv>
}

function kvKey(key: string): string {
  return `${KV_PREFIX}${key}`
}

interface TelegramApiResponse<T> {
  ok: boolean
  result?: T
  description?: string
}

async function telegramApi<T>(env: Required<TelegramStorageEnv>, method: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, init)
  const payload = await response.json() as TelegramApiResponse<T>
  if (!payload.ok || payload.result === undefined)
    throw new Error(`Telegram ${method} failed: ${payload.description ?? response.status}`)
  return payload.result
}

interface SentDocument {
  message_id: number
  document?: { file_id: string, file_size?: number }
}

async function sendPart(env: Required<TelegramStorageEnv>, key: string, index: number, part: Uint8Array): Promise<StoredObjectPart> {
  const form = new FormData()
  form.append('chat_id', env.TG_CHAT_ID)
  form.append('caption', `sink:${key}#${index}`)
  form.append('document', new Blob([part as BlobPart], { type: 'application/octet-stream' }), `${key.split('/').pop() ?? 'object'}.part${index}`)

  const sent = await telegramApi<SentDocument>(env, 'sendDocument', { method: 'POST', body: form })
  if (!sent.document?.file_id)
    throw new Error('Telegram sendDocument returned no file_id')

  return { fileId: sent.document.file_id, messageId: sent.message_id, size: part.byteLength }
}

async function deleteMessage(env: Required<TelegramStorageEnv>, messageId: number): Promise<void> {
  await telegramApi(env, 'deleteMessage', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TG_CHAT_ID, message_id: messageId }),
  })
}

async function deleteParts(env: Required<TelegramStorageEnv>, parts: StoredObjectPart[]): Promise<void> {
  for (const part of parts) {
    try {
      await deleteMessage(env, part.messageId)
    }
    catch (error) {
      console.warn(`[telegram-storage] Failed to delete message ${part.messageId}`, error)
    }
  }
}

async function readManifest(env: Required<TelegramStorageEnv>, key: string): Promise<StoredObjectManifest | null> {
  const raw = await env.KV.get(kvKey(key))
  if (!raw)
    return null
  try {
    return JSON.parse(raw) as StoredObjectManifest
  }
  catch {
    return null
  }
}

/**
 * Stores an object. The KV manifest is written only after every part has
 * been uploaded, so readers never observe a partially written object.
 * Overwriting an existing key deletes the previous parts afterwards.
 */
export async function putObject(
  env: TelegramStorageEnv,
  key: string,
  data: Uint8Array,
  contentType: string,
  customMetadata?: Record<string, string>,
): Promise<void> {
  const storage = requireStorageEnv(env)
  const previous = await readManifest(storage, key)

  const parts: StoredObjectPart[] = []
  try {
    if (data.byteLength === 0) {
      parts.push(await sendPart(storage, key, 0, data))
    }
    else {
      for (let offset = 0, index = 0; offset < data.byteLength; offset += PART_SIZE, index++)
        parts.push(await sendPart(storage, key, index, data.subarray(offset, offset + PART_SIZE)))
    }
  }
  catch (error) {
    await deleteParts(storage, parts)
    throw error
  }

  const manifest: StoredObjectManifest = {
    v: 1,
    contentType,
    size: data.byteLength,
    parts,
    customMetadata,
    createdAt: new Date().toISOString(),
  }
  await storage.KV.put(kvKey(key), JSON.stringify(manifest))

  if (previous)
    await deleteParts(storage, previous.parts)
}

async function downloadPart(env: Required<TelegramStorageEnv>, part: StoredObjectPart): Promise<Uint8Array> {
  const file = await telegramApi<{ file_path?: string }>(env, `getFile?file_id=${encodeURIComponent(part.fileId)}`)
  if (!file.file_path)
    throw new Error('Telegram getFile returned no file_path')

  const response = await fetch(`https://api.telegram.org/file/bot${env.TG_BOT_TOKEN}/${file.file_path}`)
  if (!response.ok)
    throw new Error(`Telegram file download failed: ${response.status}`)

  return new Uint8Array(await response.arrayBuffer())
}

export async function getObject(env: TelegramStorageEnv, key: string): Promise<StoredObject | null> {
  const storage = requireStorageEnv(env)
  const manifest = await readManifest(storage, key)
  if (!manifest)
    return null

  const body = new Uint8Array(manifest.size)
  let offset = 0
  for (const part of manifest.parts) {
    const bytes = await downloadPart(storage, part)
    body.set(bytes.subarray(0, part.size), offset)
    offset += part.size
  }

  return { body, contentType: manifest.contentType, size: manifest.size, customMetadata: manifest.customMetadata }
}

export async function deleteObject(env: TelegramStorageEnv, key: string): Promise<void> {
  const storage = requireStorageEnv(env)
  const manifest = await readManifest(storage, key)
  await storage.KV.delete(kvKey(key))
  if (manifest)
    await deleteParts(storage, manifest.parts)
}

export async function listKeys(env: TelegramStorageEnv, prefix: string): Promise<string[]> {
  const storage = requireStorageEnv(env)
  const keys: string[] = []
  let cursor: string | undefined

  do {
    const listed = await storage.KV.list({ prefix: kvKey(prefix), cursor })
    for (const entry of listed.keys)
      keys.push(entry.name.slice(KV_PREFIX.length))
    cursor = listed.list_complete ? undefined : listed.cursor
  } while (cursor)

  return keys
}
