import { fail } from './protocol.js'
const encode = value => new TextEncoder().encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
const normalized = value => String(value).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase().replace(/^_|_$/g, '')
async function* frames(bytes, signal, adapters) {
  const decode = adapters?.sse?.decodeAnthropic
  if (typeof decode !== 'function') fail('TRAE_SSE_ADAPTER_REQUIRED')
  let lineLength = 0, linePrefix = '', hasData = false, previousCr = false, completeFrames = 0
  let checkingBom = true, bomBytes = []
  const endLine = () => {
    if (lineLength === 0) {
      if (hasData) completeFrames++
      hasData = false
    } else if ((lineLength === 4 && linePrefix === 'data') || linePrefix.startsWith('data:')) hasData = true
    lineLength = 0; linePrefix = ''
  }
  const scanByte = byte => {
    if (previousCr) {
      previousCr = false
      if (byte === 10) return
    }
    if (byte === 10 || byte === 13) {
      endLine()
      if (byte === 13) previousCr = true
    } else {
      if (linePrefix.length < 5) linePrefix += String.fromCharCode(byte)
      lineLength++
    }
  }
  const consumeByte = byte => {
    if (!checkingBom) { scanByte(byte); return }
    bomBytes.push(byte)
    if (bomBytes[0] !== 0xef || (bomBytes.length === 2 && bomBytes[1] !== 0xbb) || (bomBytes.length === 3 && bomBytes[2] !== 0xbf)) {
      checkingBom = false
      for (const pending of bomBytes) scanByte(pending)
      bomBytes = []
    } else if (bomBytes.length === 3) {
      checkingBom = false
      bomBytes = []
    }
  }
  const tracked = async function* () {
    for await (const chunk of bytes) {
      const value = chunk instanceof Uint8Array ? chunk : chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : null
      for (const byte of value ?? []) consumeByte(byte)
      yield chunk
    }
  }
  try {
    for await (const frame of decode(tracked(), { signal, maxBufferBytes: 4 * 1024 * 1024 })) {
      if (signal?.aborted) fail('TRAE_CANCELLED')
      if (!completeFrames) fail('TRAE_STREAM_TRUNCATED')
      completeFrames--
      yield frame
    }
  } catch (error) {
    if (signal?.aborted || error?.code === 'CANCELLED') fail('TRAE_CANCELLED')
    if (error?.code === 'SSE_BUFFER_LIMIT') fail('TRAE_FRAME_TOO_LARGE')
    if (error?.code === 'SSE_INVALID_UTF8') fail('TRAE_INVALID_FRAME')
    throw error
  }
}

/** The trusted host converts SOLO bytes before OFM's standard OpenAI decoder. */
export async function* transformSoloStream(bytes, { signal, requestId = 'trae', adapters } = {}) {
  let ended = false, reason = 'stop', textBuffer = '', callCount = 0
  const chunk = (delta, finish_reason = null) => ({ id: requestId, choices: [{ index: 0, delta, finish_reason }] })
  const calls = new Map()
  function* text(value, final = false) {
    textBuffer += value
    for (;;) {
      const start = textBuffer.indexOf('<tool_call>')
      if (start >= 0) {
        if (start) yield chunk({ content: textBuffer.slice(0, start) })
        textBuffer = textBuffer.slice(start)
        const end = textBuffer.indexOf('</tool_call>')
        if (end < 0) { if (final) fail('TRAE_TOOL_CALL_TRUNCATED'); return }
        let call; try { call = JSON.parse(textBuffer.slice(11, end)) } catch { fail('TRAE_INVALID_TOOL_CALL') }
        if (typeof call.name !== 'string' || !call.name) fail('TRAE_INVALID_TOOL_CALL')
        yield chunk({ tool_calls: [{ index: callCount, id: `call_${requestId}_${callCount++}`, type: 'function', function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) } }] })
        textBuffer = textBuffer.slice(end + 12); continue
      }
      let retained = 0
      if (!final) for (let size = 1; size < 11; size++) if (textBuffer.endsWith('<tool_call>'.slice(0, size))) retained = size
      if (textBuffer.length > retained) yield chunk({ content: textBuffer.slice(0, textBuffer.length - retained) })
      textBuffer = retained ? textBuffer.slice(-retained) : ''; return
    }
  }
  for await (const frame of frames(bytes, signal, adapters)) {
    if (typeof frame?.data !== 'string') fail('TRAE_INVALID_FRAME')
    const content = frame.data.trim()
    if (content === '[DONE]') { ended = true; break }
    if (!content) continue
    let data; try { data = JSON.parse(frame.data) } catch { fail('TRAE_INVALID_FRAME') }
    const event = normalized(frame.event || data.event || data.type || 'output')
    if (event === 'error' || data.error || data.code && data.message && !data.response && !data.content) fail([1005, 4008, 4011].includes(Number(data.code)) ? 'TRAE_QUOTA' : 'TRAE_UPSTREAM_STREAM_ERROR')
    const usage = data.usage ?? (event === 'token_usage' ? data : null)
    if (usage) {
      const first = (...v) => v.find(n => Number.isSafeInteger(n) && n >= 0)
      const input = first(usage.prompt_tokens, usage.input_tokens), output = first(usage.completion_tokens, usage.output_tokens)
      const cached = first(usage.cache_read_input_tokens, usage.prompt_tokens_details?.cached_tokens, usage.prompt_cache_hit_tokens)
      yield encode({ choices: [], usage: { ...(input === undefined ? {} : { prompt_tokens: input }), ...(output === undefined ? {} : { completion_tokens: output }), ...(input === undefined || output === undefined ? {} : { total_tokens: input + output }), ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}) } })
    }
    if (['done', 'response_done', 'stream_done'].includes(event)) { reason = data.finish_reason ?? data.stop_reason ?? reason; ended = true; break }
    if (event === 'token_usage') continue
    const delta = data.delta ?? {}, thought = [data.reasoning_content, data.reasoning, delta.reasoning_content, delta.reasoning].find(v => typeof v === 'string' && v)
    if (thought) yield encode(chunk({ reasoning_content: thought }))
    let piece = typeof data.response === 'string' ? data.response : typeof data.content === 'string' ? data.content : typeof delta.content === 'string' ? delta.content : typeof data.delta === 'string' ? data.delta : ''
    // Some Trae CN reasoning models emit a final metadata frame whose `content`
    // is a JSON string containing the reasoning already streamed separately
    // (e.g. {"reasoning_content":"..."}). Do not surface that duplicate as answer text.
    if (typeof data.content === 'string' && typeof data.response !== 'string') {
      const trimmed = data.content.trim()
      if (trimmed.startsWith('{')) {
        try {
          const meta = JSON.parse(trimmed)
          if (meta && typeof meta === 'object' && typeof meta.reasoning_content === 'string' && meta.content === undefined && meta.choices === undefined) piece = ''
        } catch { /* normal text content */ }
      }
    }
    if (piece && !/^(Building prompt:|Completed building prompt)/.test(piece)) for (const output of text(piece)) yield encode(output)
    for (const [position, call] of (data.tool_calls ?? delta.tool_calls ?? []).entries()) {
      const index = call.index ?? position, f = call.function_call ?? call.function ?? call
      const old = calls.get(index) ?? { index: callCount++, id: call.id ?? `call_${requestId}_${index}`, name: '', arguments: '' }
      if (typeof f.name === 'string') old.name += f.name === old.name ? '' : f.name
      if (typeof f.arguments === 'string') old.arguments += f.arguments
      else if (f.arguments && typeof f.arguments === 'object') old.arguments = JSON.stringify(f.arguments)
      calls.set(index, old)
    }
    reason = data.finish_reason ?? delta.finish_reason ?? reason
  }
  if (!ended) fail('TRAE_STREAM_TRUNCATED')
  for (const output of text('', true)) yield encode(output)
  for (const call of calls.values()) { if (!call.name) fail('TRAE_INVALID_TOOL_CALL'); yield encode(chunk({ tool_calls: [{ index: call.index, id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments || '{}' } }] })) }
  yield encode(chunk({}, callCount ? 'tool_calls' : reason)); yield encode('[DONE]')
}
