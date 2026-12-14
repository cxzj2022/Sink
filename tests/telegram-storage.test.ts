import { describe, expect, it, vi } from 'vitest'
import { deleteObject, getObject, isStorageConfigured, listKeys, putObject, StorageNotConfiguredError } from '../server/utils/telegram-storage'

class MemoryKV {
  store = new Map<string, string>()

  async get(key: string) {
    return this.store.get(key) ?? null
  }

  async put(key: string, value: string) {
    this.store.set(key, value)
  }

  async delete(key: string) {
    this.store.delete(key)
  }

  async list({ prefix, cursor }: { prefix: string, cursor?: string }) {
    const all = [...this.store.keys()].filter(k => k.startsWith(prefix)).sort()
    const start = cursor ? Number(cursor) : 0
    const page = all.slice(start, start + 2)
    const complete = start + 2 >= all.length
    return { keys: page.map(name => ({ name })), list_complete: complete, cursor: complete ? undefined : String(start + 2) }
  }
}

function makeEnv() {
  const files = new Map<string, Uint8Array>()
  const messages = new Map<number, string>()
  let nextId = 1

  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url)
    if (u.includes('/sendDocument')) {
      const form = init!.body as FormData
      const doc = form.get('document') as Blob
      const bytes = new Uint8Array(await doc.arrayBuffer())
      const fileId = `file-${nextId}`
      const messageId = nextId++
      files.set(fileId, bytes)
      messages.set(messageId, fileId)
      return Response.json({ ok: true, result: { message_id: messageId, document: { file_id: fileId, file_size: bytes.byteLength } } })
    }
    if (u.includes('/getFile')) {
      const fileId = new URL(u).searchParams.get('file_id')!
      return Response.json({ ok: true, result: { file_path: `docs/${fileId}` } })
    }
    if (u.includes('/file/bot')) {
      const fileId = u.split('/').pop()!
      return new Response(files.get(fileId) as BodyInit)
    }
    if (u.includes('/deleteMessage')) {
      const body = JSON.parse(String(init!.body))
      messages.delete(body.message_id)
      return Response.json({ ok: true, result: true })
    }
    throw new Error(`unexpected fetch ${u}`)
  })

  vi.stubGlobal('fetch', fetchMock)
  return { env: { KV: new MemoryKV() as unknown as KVNamespace, TG_BOT_TOKEN: 'test-token', TG_CHAT_ID: '-1001' }, files, messages }
}

describe('telegram-storage', () => {
  it('put/get roundtrip preserves bytes and content type', async () => {
    const { env } = makeEnv()
    const data = new TextEncoder().encode('hello sink')
    await putObject(env, 'images/test/abc.png', data, 'image/png')
    const got = await getObject(env, 'images/test/abc.png')
    expect(got?.body).toEqual(data)
    expect(got?.contentType).toBe('image/png')
    expect(got?.size).toBe(data.byteLength)
  })

  it('objects larger than one part are chunked and reassembled', async () => {
    const { env, files } = makeEnv()
    const size = 19 * 1024 * 1024 + 12345
    const data = new Uint8Array(size)
    for (let i = 0; i < size; i += 4096) data[i] = i % 251
    data[size - 1] = 99
    await putObject(env, 'backups/links-test.json', data, 'application/json', { count: '3' })
    expect(files.size).toBe(2)
    const got = await getObject(env, 'backups/links-test.json')
    expect(got?.size).toBe(size)
    expect(got?.body).toEqual(data)
    expect(got?.customMetadata?.count).toBe('3')
  })

  it('missing key returns null; delete removes manifest and messages', async () => {
    const { env, messages } = makeEnv()
    expect(await getObject(env, 'images/nope/x.png')).toBeNull()
    await putObject(env, 'images/a/1.png', new Uint8Array([1, 2, 3]), 'image/png')
    expect(messages.size).toBe(1)
    await deleteObject(env, 'images/a/1.png')
    expect(messages.size).toBe(0)
    expect(await getObject(env, 'images/a/1.png')).toBeNull()
  })

  it('overwrite deletes previous parts', async () => {
    const { env, messages } = makeEnv()
    await putObject(env, 'images/a/1.png', new Uint8Array([1]), 'image/png')
    await putObject(env, 'images/a/1.png', new Uint8Array([2, 3]), 'image/png')
    expect(messages.size).toBe(1)
    const got = await getObject(env, 'images/a/1.png')
    expect(got?.body).toEqual(new Uint8Array([2, 3]))
  })

  it('listKeys paginates by prefix', async () => {
    const { env } = makeEnv()
    for (const n of ['1', '2', '3'])
      await putObject(env, `images/slug/${n}.png`, new Uint8Array([1]), 'image/png')
    await putObject(env, 'images/other/9.png', new Uint8Array([1]), 'image/png')
    const keys = await listKeys(env, 'images/slug/')
    expect(keys.sort()).toEqual(['images/slug/1.png', 'images/slug/2.png', 'images/slug/3.png'])
  })

  it('unconfigured storage throws StorageNotConfiguredError', async () => {
    expect(isStorageConfigured({})).toBe(false)
    await expect(putObject({}, 'k', new Uint8Array([1]), 'text/plain')).rejects.toBeInstanceOf(StorageNotConfiguredError)
  })
})
