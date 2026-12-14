import type { Link } from '#shared/schemas/link'

interface BackupJsonStreamOptions {
  version: string
  exportedAt: string
}

export interface BackupJsonStream {
  stream: ReadableStream<Uint8Array>
  count: Promise<number>
}

const encoder = new TextEncoder()

export function createBackupJsonStream(links: AsyncIterable<Link>, options: BackupJsonStreamOptions): BackupJsonStream {
  const iterator = links[Symbol.asyncIterator]()
  let emitted = 0
  let prefixed = false
  let settled = false

  const { promise: count, resolve: resolveCount, reject: rejectCount } = Promise.withResolvers<number>()
  void count.catch(() => {})

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!prefixed) {
          controller.enqueue(encoder.encode(`{"version":${JSON.stringify(options.version)},"exportedAt":${JSON.stringify(options.exportedAt)},"links":[`))
          prefixed = true
          return
        }

        const next = await iterator.next()
        if (!next.done) {
          const serialized = JSON.stringify(next.value)
          if (serialized === undefined)
            throw new TypeError('Failed to serialize backup link')

          controller.enqueue(encoder.encode(`${emitted ? ',' : ''}${serialized}`))
          emitted++
          return
        }

        controller.enqueue(encoder.encode(`],"count":${emitted}}`))
        settled = true
        resolveCount(emitted)
        controller.close()
      }
      catch (error) {
        if (!settled) {
          settled = true
          rejectCount(error)
        }
        if (iterator.return) {
          try {
            await iterator.return()
          }
          catch {
            // Preserve the serialization error.
          }
        }
        controller.error(error)
      }
    },
    async cancel(reason) {
      if (!settled) {
        settled = true
        rejectCount(reason)
      }
      await iterator.return?.()
    },
  }, { highWaterMark: 0 })

  return { stream, count }
}
