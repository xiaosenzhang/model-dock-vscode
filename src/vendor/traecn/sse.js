/**
 * Minimal SSE frame decoder for the vendored Trae SOLO stream transform.
 *
 * transformSoloStream() consumes {data, event} frames produced by a decoder;
 * this module provides the same shape the OFM host's decodeSse() yields,
 * with no host dependencies.
 *
 * @module dsh-model-dock/traecn-direct/sse
 */

/**
 * Decode a byte stream into SSE frames.
 *
 * @param {AsyncIterable<Uint8Array>|Iterable<Uint8Array>} chunks
 * @param {{ signal?: AbortSignal, maxBufferBytes?: number }} [options]
 */
export async function* decodeAnthropic(chunks, options = {}) {
  const signal = options.signal
  const maxBufferBytes = Number.isFinite(options.maxBufferBytes) ? options.maxBufferBytes : 4 * 1024 * 1024
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let line = ''
  let lineBytes = 0
  let dataLines = []
  let dataBytes = 0
  let eventName = ''
  let pendingCr = false

  const checkLimit = () => {
    if (lineBytes + dataBytes > maxBufferBytes) {
      throw Object.assign(new Error('SSE_BUFFER_LIMIT'), { code: 'SSE_BUFFER_LIMIT' })
    }
  }
  const processLine = value => {
    if (value === '') {
      if (dataLines.length === 0) { eventName = ''; return null }
      const data = dataLines.join('\n')
      const frame = eventName ? { data, event: eventName } : { data }
      dataLines = []
      dataBytes = 0
      eventName = ''
      return frame
    }
    if (value.startsWith(':')) return null
    const colon = value.indexOf(':')
    const field = colon < 0 ? value : value.slice(0, colon)
    let fieldValue = colon < 0 ? '' : value.slice(colon + 1)
    if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1)
    if (field === 'data') {
      dataBytes += Buffer.byteLength(fieldValue) + (dataLines.length ? 1 : 0)
      checkLimit()
      dataLines.push(fieldValue)
    } else if (field === 'event') {
      eventName = fieldValue
      checkLimit()
    }
    return null
  }
  const flushLine = () => {
    const value = line
    line = ''
    lineBytes = 0
    return processLine(value)
  }
  const feed = function* (text) {
    for (const character of text) {
      if (pendingCr) {
        pendingCr = false
        if (character === '\n') continue
      }
      if (character === '\r' || character === '\n') {
        const frame = flushLine()
        if (frame) yield frame
        if (character === '\r') pendingCr = true
        continue
      }
      line += character
      lineBytes += Buffer.byteLength(character)
      checkLimit()
    }
  }
  for await (const chunk of chunks) {
    if (signal?.aborted) throw Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' })
    const bytes = chunk instanceof Uint8Array ? chunk : chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : null
    if (bytes === null) continue
    yield* feed(decoder.decode(bytes, { stream: true }))
  }
  yield* feed(decoder.decode())
  const last = flushLine()
  if (last) yield last
}
