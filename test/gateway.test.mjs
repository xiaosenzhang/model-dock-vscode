import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadableStream } from 'node:stream/web';
import { consumeSse, consumeJson, convertMessages, imageDataUrl, toOpenAiRequest, toRegisteredModel, registeredDockModel, validateGatewayUrl, stringifyToolResult, DockError, GatewayClient, MAX_BODY_BYTES } from '../out/gateway.js';

function stream(chunks, fail) {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(typeof chunks[i] === 'string' ? enc.encode(chunks[i++]) : chunks[i++]);
      else if (fail) controller.error(fail);
      else controller.close();
    },
  });
}
const events = async body => {
  const out = { text: [], calls: [], finish: null };
  await consumeSse(body, {
    text: s => out.text.push(s),
    tool: c => out.calls.push(c),
    finish: r => { out.finish = r; },
  });
  return out;
};
const sse = rows => rows.map(x => `data: ${typeof x === 'string' ? x : JSON.stringify(x)}\n\n`).join('');
const chunk = delta => ({ choices: [{ delta, finish_reason: null }] });
const provider = 'safe_workbuddy-global';
const row = (over = {}) => ({ id: `${provider}/hy4`, name: 'Hy4', free: true, rate: 'x0.00', context_window: 960000, ...over });
const model = toRegisteredModel(row()).dock;

test('enabled provider filter, metadata and dedup of bad model rows', () => {
  assert.equal(toRegisteredModel(row(), new Set(['safe_workbuddy'])), null);
  assert.equal(toRegisteredModel(row(), new Set([provider])).info.capabilities.imageInput, true);
  assert.equal(toRegisteredModel({ id: 'safe_qwenwork/deepseek-flash', name: 'QwenWork' }).info.capabilities.imageInput, true);
  assert.equal(toRegisteredModel({ id: 'safe_qoder/qfmodel', name: 'Q' }).info.capabilities.imageInput, false);
  assert.equal(toRegisteredModel({ id: 'other/x' }).info.capabilities.toolCalling, false);
  assert.equal(toRegisteredModel({ id: 'a/b', context_window: 1 }).info.maxInputTokens > 0, true);
  assert.equal(toRegisteredModel({ id: 'no-slash' }), null);
  assert.equal(toRegisteredModel(null), null);
});

test('normalised dock models keep their full context window and provider filter', () => {
  const dock = toRegisteredModel(row({ context_window: 1048576 })).dock;
  const again = registeredDockModel(dock, new Set([provider]));
  assert.equal(again.info.maxInputTokens, dock.maxInputTokens);
  assert.equal(again.info.maxInputTokens + again.info.maxOutputTokens, 1048576);
  assert.equal(again.dock.contextWindow, 1048576);
  assert.equal(registeredDockModel(dock, new Set(['safe_workbuddy'])), null);
});

test('only loopback http and /v1 URLs, no credentials or query or redirect risk', () => {
  assert.equal(validateGatewayUrl('http://127.0.0.1:18666/v1'), 'http://127.0.0.1:18666/v1');
  assert.equal(validateGatewayUrl('http://127.0.0.1:18666/'), 'http://127.0.0.1:18666/v1');
  assert.equal(validateGatewayUrl('http://localhost:18666/v1/'), 'http://127.0.0.1:18666/v1');
  assert.equal(validateGatewayUrl('http://[::1]:18666/v1'), 'http://[::1]:18666/v1');
  for (const u of ['https://127.0.0.1:18666/v1', 'http://192.168.1.2:18666/v1', 'http://127.0.0.1:18666/health', 'http://u:p@127.0.0.1:18666/v1', 'http://127.0.0.1:18666/v1?x=1', 'http://127.0.0.1:18666/v1#x', 'not a url', 'http://127.0.0.1.evil.example/v1']) {
    assert.throws(() => validateGatewayUrl(u), DockError);
  }
});

test('text, multiline message content and pure reasoning split', async () => {
  const out = await events(stream([
    `: ignore\n\ndata: ${JSON.stringify(chunk({ content: 'OK', reasoning_content: 'hidden thought' }))}\n\ndata: ${JSON.stringify({ choices: [{ delta: { content: '!' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
  ]));
  assert.deepEqual(out, { text: ['OK', '!'], calls: [], finish: 'stop' });
});

test('streaming tool call fragments stay ordered and keep JSON objects', async () => {
  const out = await events(stream([
    sse([
      chunk({ content: '读文件' }),
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c0', function: { name: 'read_file', arguments: '{"pa' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }, { index: 1, id: 'c1', function: { name: 'list', arguments: '{"x":1}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]), 'data: [DONE]\n\n',
  ]));
  assert.deepEqual(out.text, ['读文件']);
  assert.equal(out.finish, 'tool_calls');
  assert.deepEqual(out.calls.map(c => [c.id, c.name, c.arguments]), [['c0', 'read_file', { path: 'a.ts' }], ['c1', 'list', { x: 1 }]]);
});

test('interrupted and failed SSE responses propagate errors, not a success finish', async () => {
  await assert.rejects(events(stream([sse([chunk({ content: 'partial' })])])), /完成信号前中断/);
  await assert.rejects(events(stream([sse([chunk({ content: 'partial' }), { error: { message: 'quota exhausted' } }]), 'data: [DONE]\n\n'])), /quota exhausted/);
  await assert.rejects(events(stream([sse([chunk({ content: 'x' })])], new Error('socket glitch'))), /socket glitch/);
  await assert.rejects(events(stream(['data: [DONE]\n\n'])), /没有返回聊天内容/);
  await assert.rejects(events(stream([sse([chunk({ reasoning_content: 'only thoughts' }), { choices: [{ delta: {}, finish_reason: 'stop' }] }]), 'data: [DONE]\n\n'])), /只返回了思考内容/);
  await assert.rejects(events(stream(['data: not-json\n\n'])), /无法解析/);
});

test('malformed and partial tool arguments are errors', async () => {
  const args = '{"p":1';
  const call = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'f', arguments: args } }] }, finish_reason: 'tool_calls' }] })}\n\n`;
  await assert.rejects(events(stream([call, 'data: [DONE]\n\n'])), /工具参数不是有效 JSON/);
  const bad = sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'f', arguments: '[]' } }] }, finish_reason: 'tool_calls' }] }]) + 'data: [DONE]\n\n';
  await assert.rejects(events(stream([bad])), /工具参数必须是 JSON 对象/);
});

test('conversion preserves assistant calls, different tool results and full content', () => {
  const converted = convertMessages([
    { role: 2, content: [{ value: '前文', callId: undefined }, { value: '看下', callId: undefined }] },
    { role: 2, content: [{ callId: 'one', name: 'read', input: { file: 'a' } }, { callId: 'two', name: 'read', input: { file: 'b' } }] },
    { role: 1, content: [{ callId: 'one', content: [{ value: 'const a = 1\n'.repeat(50) }, { value: 'part2' }] }, { callId: 'two', content: [{ value: 'B' }] }] },
    { role: 1, content: [{ value: '继续' }] },
  ]);
  assert.equal(converted.messages[1].tool_calls.length, 2);
  assert.deepEqual(converted.messages[1].tool_calls[0], { id: 'one', type: 'function', function: { name: 'read', arguments: '{"file":"a"}' } });
  assert.equal(converted.messages[2].role, 'tool');
  assert.equal(converted.messages[2].tool_call_id, 'one');
  assert.equal(converted.messages[2].content, 'const a = 1\n'.repeat(50) + '\npart2');
  assert.equal(converted.messages[3].role, 'tool');
  assert.equal(converted.messages[3].tool_call_id, 'two');
  assert.equal(converted.messages[4].content, '继续');
  assert.equal(converted.images, false);
});

test('requests retain tool schemas, required mode and model id', () => {
  const options = { tools: [{ name: 'read', description: 'read', inputSchema: { type: 'object', properties: { f: { type: 'string' } } } }], toolMode: 2, modelOptions: { max_tokens: 16000 } };
  const req = toOpenAiRequest(model, [{ role: 1, content: 'hello' }], options, options.toolMode);
  assert.equal(req.model, 'safe_workbuddy-global/hy4');
  assert.deepEqual(req.messages, [{ role: 'user', content: 'hello' }]);
  assert.deepEqual(req.tools[0].function.name, 'read');
  assert.equal(req.tool_choice, 'required');
  assert.equal(req.max_tokens, 16000);
  assert.equal('tool_choice' in toOpenAiRequest(model, [], { tools: options.tools }, 1), false);
  assert.equal(toOpenAiRequest(model, [], {}).stream_options.include_usage, true);
});

test('modelConfiguration.reasoningEffort becomes reasoning_effort on the wire', () => {
  const req = toOpenAiRequest(model, [{ role: 1, content: 'hello' }], { modelConfiguration: { reasoningEffort: 'high' } }, 1);
  assert.equal(req.reasoning_effort, 'high');
  assert.equal('reasoning_effort' in toOpenAiRequest(model, [], {}, 1), false);
});

test('image data URLs round-trip, reject non-image/empty, and unsupported models refuse image input', () => {
  assert.equal(imageDataUrl(new Uint8Array([1, 2, 3]), 'image/png'), 'data:image/png;base64,AQID');
  assert.equal(imageDataUrl(new Uint8Array([1]), 'text/html'), null);
  assert.equal(imageDataUrl(new Uint8Array(), 'image/png'), null);
  const imageMsg = [{ role: 1, content: [{ value: '看' }, { mimeType: 'image/png', data: new Uint8Array([1, 2]) }] }];
  assert.equal(convertMessages(imageMsg).messages[0].content[0].text, '看');
  assert.equal(convertMessages(imageMsg).messages[0].content[1].image_url.url, 'data:image/png;base64,AQI=');
  const noVision = toRegisteredModel({ id: 'safe_qoder/qfmodel', name: 'Qoder' });
  assert.throws(() => toOpenAiRequest(noVision.dock, imageMsg, {}, 1), /不接受图片/);
  assert.throws(() => toOpenAiRequest(toRegisteredModel({ id: 'other/no-tools', name: 'X' }).dock, [], { tools: options() }, 1), /不声明工具调用/);
  function options() { return [{ name: 'f' }]; }
});

test('JSON fallback keeps tools and text and refused thinking-only', async () => {
  const out = { text: [], calls: [], finish: null };
  await consumeJson({ choices: [{ message: { content: '好的', tool_calls: [{ id: 'x', function: { name: 'f', arguments: '{"a":1}' } }] }, finish_reason: 'tool_calls' }] }, { text: s => out.text.push(s), tool: c => out.calls.push(c), finish: s => { out.finish = s; } });
  assert.deepEqual(out.calls[0].arguments, { a: 1 });
  assert.equal(out.finish, 'tool_calls');
  await assert.rejects(consumeJson({ choices: [{ message: { content: '' } }] }, { text() {}, tool() {}, finish() {} }), /只返回了思考内容/);
});

test("large tool results are not silently truncated", () => {
  const value = 'x'.repeat(150000);
  assert.equal(convertMessages([{ role: 1, content: [{ callId: 't', content: [{ value }] }] }]).messages[0].content.length, 150000);
  assert.equal(stringifyToolResult({ value: 'native text' }), 'native text');
  assert.match(stringifyToolResult([{ value: 'x' }, { mimeType: 'image/png', data: new Uint8Array([2]) }]), /一张图片/);
});

test('a request over the local 32 MiB body cap is refused before any network call', async () => {
  let called = 0;
  const client = new GatewayClient(async () => { called++; return new Response(''); });
  const cfg = { url: 'http://127.0.0.1:18666/v1', key: 'test-key-not-a-real-key', profile: null, source: 'manual' };
  const oversized = { model: 'safe_qwenwork/deepseek-flash', messages: [], pad: 'x'.repeat(MAX_BODY_BYTES) };
  await assert.rejects(
    client.chat(cfg, oversized, new AbortController().signal),
    (error) => error instanceof DockError && error.code === 'protocol' && /32 MiB 请求体上限/.test(error.message),
  );
  assert.equal(called, 0);
});
