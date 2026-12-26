import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareContext } from '../src/core/context-compaction.mjs';
import { captureContextMeasurement, estimateRequestTokens } from '../src/core/context-usage.mjs';
import { runAgent } from '../src/core/agent.mjs';
import { requestModel } from '../src/core/providers.mjs';

const config = { provider: 'openai', model: 'local-fixture', apiKey: 'fixture-key',
  baseUrl: 'https://example.invalid/v1', modelCapabilities: { contextWindow: 128000 } };
const user = content => ({ role: 'user', content });
const assistant = (content, toolCalls = []) => ({ role: 'assistant', content, toolCalls });
const answer = (...args) => ({ message: assistant(...args), usage: { inputTokens: 90, outputTokens: 20 } });
const archive = () => [user('Only update src/header.js.'), assistant('completed work '.repeat(1600)),
  user('Do not change the public API.'), assistant('Tests passed.'), { ...user('Continue'), source: 'steering' }];
const isSummary = request => request.messages[0].content.startsWith('[CONTEXT_COMPACTION]');
const overflow = () => Object.assign(new Error('window'), { code: 'PROVIDER_CONTEXT_OVERFLOW' });
const opts = overrides => ({ config, messages: archive(), workspace: { root: 'fixture' },
  signal: new AbortController().signal, toolDefinitions: [], emit() {}, ...overrides });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const stream = event => new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });

test('HTTP, JSON and streamed input-window rejections are distinct from output, authentication and quota failures', async () => {
  for (const [response, code] of [
    [json({ error: { code: 'context_length_exceeded', message: 'fixture-key' } }, 400)],
    [json({ error: { type: 'invalid_request_error', message: 'prompt is too long: 25000 tokens > 20000' } }, 400)],
    [json({ error: { message: "This model's maximum context length is 32,768 tokens." } }, 422)],
    [json({ error: { code: 'input_too_long' } })],
    [stream({ type: 'response.failed', response: { error: { code: 'context_length_exceeded' } } })],
    [stream({ type: 'response.incomplete', response: { incomplete_details: { reason: 'model_context_window_exceeded' } } })],
    [stream({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }), 'PROVIDER_TRUNCATED'],
    [json({ error: { code: 'invalid_api_key', message: 'prompt is too long' } }, 400), 'PROVIDER_HTTP_400'],
    [json({ error: { code: 'context_length_exceeded' } }, 401), 'PROVIDER_HTTP_401'],
    [json({ error: { code: 'insufficient_quota', message: 'input too long' } }, 429), 'PROVIDER_HTTP_429'],
    [json({ error: { message: 'Content Too Large' } }, 413), 'PROVIDER_HTTP_413'],
    [json({ error: { message: 'max_output_tokens must be at most 4096' } }, 400), 'PROVIDER_HTTP_400'],
    [json({ error: { param: 'max_output_tokens', code: 'context_length_exceeded' } }, 400), 'PROVIDER_HTTP_400'],
  ]) {
    await assert.rejects(requestModel({ ...config, messages: [user('Hello')], tools: [], fetchImpl: async () => response }), error => {
      assert.equal(error.code, code || 'PROVIDER_CONTEXT_OVERFLOW');
      assert.doesNotMatch(error.message, /fixture-key/);
      return true;
    });
  }
});

test('a measured trigger removes old work even when the local estimator already fits the normal target', async () => {
  const old = [user('Fix the editor.'), assistant('Previous work. '.repeat(800))];
  const contextMeasurement = captureContextMeasurement({ config, messages: old, inputTokens: 100000, outputTokens: 5000 });
  const messages = [...old, user('Now test it.')];
  const result = await prepareContext({ messages, contextMeasurement, modelCapabilities: config.modelCapabilities,
    summarize({ source }) {
      assert.match(source, /Previous work/);
      return 'Editor fix in place, tests pending.';
    } });
  assert.equal(result.compacted, true);
  assert.ok(result.metadata.estimatedBeforeTokens >= 105000);
  assert.equal(result.metadata.localBeforeTokens, estimateRequestTokens(messages));
  assert.ok(result.metadata.estimatedAfterTokens < result.metadata.localBeforeTokens);
  assert.ok(!result.messages.some(message => message.content.includes('Previous work.')));
  assert.deepEqual(result.messages.slice(-2), [messages[0], messages.at(-1)]);
});

test('a real provider rejection triggers one shorter projection before resuming, with independent request accounting', async () => {
  const messages = archive(), original = structuredClone(messages), checkpoint = {}, calls = [], events = [], ledger = [];
  const success = text => json({ status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
  ], usage: { input_tokens: 55, output_tokens: 5 } });
  await runAgent(opts({ messages, contextCheckpoint: checkpoint, emit: event => events.push(event), onUsage: r => ledger.push(r),
    requestModel: options => requestModel({ ...options, stream: false, fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body); calls.push(body);
      if (calls.length === 1) return json({ error: { code: 'context_length_exceeded', message: 'too long' } }, 400);
      if (calls.length === 2) {
        assert.match(JSON.stringify(body), /CONTEXT_COMPACTION/);
        assert.ok(!body.tools?.length);
        return success('Updated src/header.js and tested.');
      }
      assert.match(JSON.stringify(body), /Updated src\/header.js/);
      assert.ok(init.body.length < JSON.stringify(calls[0]).length / 2);
      return success('Continued.');
    } }),
  }));
  assert.equal(calls.length, 3);
  assert.deepEqual(ledger.map(r => [r.status, r.purpose]), [['failed', undefined], ['completed', 'context-compaction'], ['completed', undefined]]);
  assert.equal(new Set(ledger.map(r => r.id)).size, 3);
  assert.equal(checkpoint.count, 1);
  assert.deepEqual(messages.slice(0, -1), original);
  assert.equal(messages.at(-1).content, 'Continued.');
  const notices = events.filter(event => event.type === 'context-compacted');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].compactionReason, 'provider-limit');
  assert.ok(notices[0].estimatedAfterTokens < notices[0].localBeforeTokens);
  assert.doesNotMatch(JSON.stringify(events), /Updated src\/header.js/);
});

test('completed tools are never repeated, even if the upstream window still rejects the compacted request', async () => {
  const messages = [user('Edit once.')], checkpoint = {};
  let writes = 0, attempts = 0, summaries = 0;
  await assert.rejects(runAgent(opts({ messages, contextCheckpoint: checkpoint,
    workspace: { root: 'fixture', execute() { writes++; return 'done '.repeat(3000); } },
    requestModel: async request => {
      if (isSummary(request)) { summaries++; return answer('Edit succeeded.'); }
      if (!attempts++) return answer('', [{ id: 'a', name: 'write_file', arguments: { path: 'x' } }]);
      throw overflow();
    },
  })), { code: 'PROVIDER_CONTEXT_OVERFLOW' });
  assert.equal(writes, 1);
  assert.equal(summaries, 1);
  assert.equal(attempts, 3);
  assert.equal(checkpoint.count, 1);
  assert.equal(messages.filter(m => m.role === 'tool').length, 1);
});

test('no useful cut, partial output, summary failure, or cancellation does not trigger a replay', async () => {
  for (const scenario of ['short', 'partial', 'summary', 'cancel']) {
    const messages = scenario === 'short' ? [user('Single request')] : archive();
    const checkpoint = {}, controller = new AbortController();
    let attempts = 0, summaries = 0;
    await assert.rejects(runAgent(opts({ messages, signal: controller.signal, contextCheckpoint: checkpoint,
      requestModel: async request => {
        if (isSummary(request)) {
          summaries++;
          if (scenario === 'cancel') controller.abort();
          throw overflow();
        }
        attempts++;
        if (scenario === 'partial') request.onTextDelta('Partial answer');
        throw overflow();
      },
    })));
    assert.equal(attempts, 1, scenario);
    assert.equal(summaries, ['cancel', 'summary'].includes(scenario) ? 1 : 0, scenario);
    assert.deepEqual(checkpoint, {});
    if (scenario === 'partial') assert.equal(messages.at(-1).localOnly, true);
  }
});

test('manual compaction is one-shot, skips tiny histories, and retains original, latest and steering requests exactly', async () => {
  const messages = archive(), checkpoint = {}, originals = structuredClone(messages);
  const requests = [], events = [];
  await runAgent(opts({ messages, contextCheckpoint: checkpoint, compactBeforeSend: true, emit: e => events.push(e),
    requestModel: async request => { requests.push(request); return isSummary(request) ? answer('Only header changed.') : answer('Done'); },
  }));
  assert.equal(requests.length, 2);
  assert.equal(events.find(e => e.type === 'context-compacted').compactionReason, 'manual');
  for (const entry of originals.filter(m => m.role === 'user')) assert.ok(requests[1].messages.some(m => m.content === entry.content));
  assert.ok(estimateRequestTokens(requests[1].messages) < estimateRequestTokens(originals));
  assert.deepEqual(messages.slice(0, -1), originals);
  const skipped = await prepareContext({ messages, checkpoint, compactionReason: 'manual',
    summarize: () => assert.fail('No meaningful new history to compact') });
  assert.equal(skipped.compacted, false);
  assert.equal(checkpoint.count, 1);
});

test('planning a large text-only chat does not rescan the projection once for each user turn', async () => {
  let reads = 0;
  const messages = Array.from({ length: 400 }, (_, i) => [{ role: 'user', get content() { reads++; return 'step ' + i; } },
    assistant('work '.repeat(100))]).flat();
  const prepared = await prepareContext({ messages, modelCapabilities: { contextWindow: 20000 }, summarize: () => 'Progress' });
  assert.equal(prepared.compacted, true);
  assert.ok(reads < 400 * 32, 'unexpected full-chat rescans: ' + reads);
});

test('a large saved summary alone cannot trigger another paid manual compaction', async () => {
  const checkpoint = {}, messages = archive(), modelCapabilities = { contextWindow: 128000 };
  const initial = await prepareContext({ messages, checkpoint, modelCapabilities, compactionReason: 'manual',
    summarize: () => '已核对模块的约束与回归测试。'.repeat(100) });
  assert.ok(initial.compacted);
  messages.push(assistant('OK'), user('Continue.'));
  const followup = await prepareContext({ messages, checkpoint, modelCapabilities, compactionReason: 'manual',
    summarize: () => assert.fail('The only large item was the previous summary') });
  assert.equal(followup.compacted, false);
  assert.equal(checkpoint.count, 1);
  assert.equal(followup.messages.at(-1).content, 'Continue.');
});

test('a skipped manual request reports its outcome without a summary call', async () => {
  const events = [];
  let requests = 0;
  await runAgent(opts({ messages: [user('Small task')], compactBeforeSend: true, emit: event => events.push(event),
    requestModel: async request => { requests++; assert.equal(isSummary(request), false); return answer('OK'); },
  }));
  assert.equal(requests, 1);
  assert.equal(events.filter(event => event.type === 'context-compaction-end' && event.status === 'skipped').length, 1);
  assert.ok(!events.some(event => event.type === 'context-compacted'));
});

test('large mandatory prompts can exceed the normal 60% goal without exceeding the 80% guard', async () => {
  const modelCapabilities = { contextWindow: 10000 };
  const systemMessages = [{ role: 'system', content: 'S'.repeat(26000) }];
  const messages = [user('Keep my instructions.'), assistant('completed '.repeat(1600)), user('What remains?')];
  const checkpoint = {};
  const prepared = await prepareContext({ messages, checkpoint, systemMessages, modelCapabilities, summarize: () => 'Done.' });
  assert.equal(prepared.compacted, true);
  assert.equal(prepared.metadata.triggerTokens, 8000);
  assert.ok(prepared.metadata.targetTokens > 6000 && prepared.metadata.targetTokens < 8000);
  assert.ok(estimateRequestTokens([...systemMessages, ...prepared.messages]) <= prepared.metadata.targetTokens);
  assert.equal(prepared.messages.at(-1).content, 'What remains?');
  assert.equal((await prepareContext({ messages, checkpoint, systemMessages, modelCapabilities,
    summarize: () => assert.fail('Must leave room before the next summary') })).compacted, false);
});

test('the bounded source preserves middle edits, denied actions and test results among long logs', async () => {
  const messages = [user('Fix the editor')];
  const batch = (name, args, output) => {
    const id = 'call-' + messages.length;
    messages.push(assistant('', [{ id, name, arguments: args }]), { role: 'tool', toolCallId: id, content: JSON.stringify(output) });
  };
  batch('read_file', { path: 'first.js' }, { content: 'a'.repeat(18000) });
  batch('write_file', { path: 'src/marker.ts', content: 'changed' }, { path: 'src/marker.ts', bytes: 7 });
  batch('run_command', { command: 'npm test -- path' }, { exitCode: 1 });
  batch('replace_in_file', { path: 'secret/file' }, { denied: true });
  for (let i = 0; i < 20; i++) batch('read_file', { path: 'history-' + i }, { content: 'log'.repeat(4000) });
  messages.push(user('Keep going'));
  const result = await prepareContext({ messages, modelCapabilities: { contextWindow: 16000 },
    redact: value => String(value).replaceAll('secret', '[redacted]'),
    summarize: ({ source }) => {
      assert.ok(source.length <= 12800);
      assert.match(source, /src\/marker.ts.+写入 7 字节/);
      assert.match(source, /npm test -- path.+退出码 1/);
      assert.match(source, /\[redacted\]\/file.+已拒绝/);
      assert.doesNotMatch(source, /secret/);
      return 'One file changed, tests failed, one rejected edit.';
    } });
  assert.equal(result.compacted, true);
});
