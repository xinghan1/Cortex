// Exercise the keyboard and the real renderer/IPC boundary against a loopback model.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');

module.exports = async function smokeWorkspaceActions({ win, output, dataDir }) {
  const page = win.webContents;
  assert.ok(page.isOffscreen());
  const js = code => page.executeJavaScript(code);
  const call = (name, arg) => js('window.forge.' + name + '(' + (arg === undefined ? '' : JSON.stringify(arg)) + ')');
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (label, probe) => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) { if (await probe()) return; await wait(30); }
    throw new Error('Workspace smoke timed out waiting for ' + label);
  };
  const key = async (keyCode, modifiers = []) => {
    page.focus();
    page.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    page.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await wait(65);
  };
  const click = async id => {
    const point = await js(`(() => {
      const node = $(${JSON.stringify(id)}), rect = node.getBoundingClientRect();
      const p = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      if (!rect.width || !node.contains(document.elementFromPoint(p.x, p.y))) throw new Error('Obscured control ' + node.id);
      return p;
    })()`);
    page.focus();
    page.sendInputEvent({ type: 'mouseMove', ...point });
    page.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
    page.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
    await wait(80);
  };
  const fill = async (value, id = 'task-input') => {
    await js(`(() => {
      const input = $(${JSON.stringify(id)});
      input.focus(); input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  };
  const capture = async name => {
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        page.invalidate();
        await wait(220 * attempt);
        const image = await page.capturePage();
        assert.ok(!image.isEmpty());
        await fs.writeFile(path.join(output, name + '.png'), image.toPNG());
        return;
      } catch (error) { if (attempt === 4) throw error; }
    }
  };
  const apiKey = 'loopback-workspace-key', model = 'workspace-test', project = path.join(dataDir, 'cortex-demo');
  const calls = [], problems = [];
  let rejected = false;
  const server = http.createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, 'Bearer ' + apiKey);
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ data: [{ id: model, context_window: 128000 }] }));
        return;
      }
      assert.equal(request.url, '/v1/responses');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(body.model, model);
      const kind = body.tools?.length ? 'task' : raw.includes('CONTEXT_COMPACTION') ? 'summary' : 'completion';
      if (kind !== 'completion') calls.push(kind);
      if (kind === 'task' && raw.includes('模拟服务端超限') && !rejected) {
        rejected = true;
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'context_length_exceeded' } }));
        return;
      }
      let text;
      if (kind === 'completion') text = JSON.stringify({ continuation: '请继续检查边界条件。' });
      else if (kind === 'summary') {
        assert.ok(raw.includes('当前模块'));
        text = '任务目标是了解目录结构。已检查当前模块的划分，下一步补充边界条件测试。WORKSPACE_SUMMARY';
      } else if (calls.length === 1) {
        text = '## 项目结构\n\n' + Array.from({ length: 80 }, (_, i) =>
          (i + 1) + '. 当前模块负责解析文件并校验输入，出错时保留原文并返回错误位置。').join('\n');
      } else {
        assert.ok(raw.includes('WORKSPACE_SUMMARY'));
        assert.ok(raw.includes('给出测试建议'));
        text = '建议先覆盖空输入、重复文件名和取消操作，再验证失败时能否恢复原始文件。';
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end('data: ' + JSON.stringify({ type: 'response.completed', response: {
        status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 12000, output_tokens: text.length }
      } }) + '\n\ndata: [DONE]\n\n');
    } catch (error) { problems.push(error.message); response.writeHead(500); response.end('{}'); }
  });
  const original = await call('getState'), appearance = await call('getAppearance');
  assert.equal(original.settings.providers.relay.hasKey, false, 'Use an isolated test directory without a relay key');
  let baseUrl, configured = false;
  try {
    win.setContentSize(1260, 820); win.setOpacity(0); win.showInactive(); page.focus();
    await until('renderer', () => js('Boolean(appState && window.ForgeWorkspaceActions)'));
    assert.equal(await js('document.documentElement.dataset.uiStyle'), 'codex');
    assert.ok(await js("$('usage-stats-button').checkVisibility() && !$('usage-day-row').checkVisibility()"));
    await capture('workspace-welcome');
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(path.join(project, 'src'), { recursive: true });
    await fs.writeFile(path.join(project, 'README.md'), '# Cortex Demo\n');
    await fs.writeFile(path.join(project, 'src', 'index.js'), 'export const ready = true;\n');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
    await fill('打开项目前已输入的草稿');
    await js('openRecentProject({path:' + JSON.stringify(project) + '})');
    await until('project open', () => js("!projectSwitching && !$('welcome-project').hidden"));
    assert.equal(await js("$('task-input').value"), '打开项目前已输入的草稿');
    await fill('');
    await call('saveSettings', { provider: 'relay', authMode: 'apiKey', apiProtocol: 'responses', baseUrl, apiKey, model, reasoningEffort: 'default' });
    configured = true;
    await call('listModels', { force: true });
    // Same-connection changes use the per-project, in-memory settings validator.
    const local = await call('saveSettings', { provider: 'relay', model, reasoningEffort: 'default' });
    assert.equal(local.settings.model, model);
    await until('model', () => js("appState.modelCapacity?.capacityTokens === 128000 && !contextBusy()"));
    assert.ok(await js("$('files-panel').scrollHeight <= $('files-panel').clientHeight + 1"), 'A short file tree must fit without scrolling');
    assert.equal(await js("$('session-rounds').checkVisibility()"), false, 'Empty chat statistics stay out of the start screen');
    await capture('workspace-project');
    await js("document.querySelector('[data-prompt=overview]').click()");
    assert.match(await js("$('task-input').value"), /模块/);
    assert.deepEqual(calls, []);
    const originalDraft = await js("$('task-input').value");
    await key('K', ['control']);
    await until('command palette', () => js("$('workspace-palette').open"));
    await fill('上下文', 'workspace-query');
    await capture('workspace-search');
    assert.ok(await js("$('workspace-palette').offsetHeight < innerHeight / 2"));
    await key('Escape');
    assert.equal(await js("$('task-input').value"), originalDraft);
    await fill('/src/file.js');
    assert.equal(await js("$('composer-commands').hidden && !window.ForgeWorkspaceActions.submitCommand()"), true);
    await fill('/compact');
    await key('Enter');
    assert.equal(await js("$('task-input').value"), '/compact', 'disabled command must stay editable');
    await fill('请说明当前项目结构');
    await js("$('task-input').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',ctrlKey:true,isComposing:true,bubbles:true}))");
    assert.deepEqual(calls, []);
    await key('Enter', ['control']);
    await until('first response', () => js("!contextBusy() && $('messages').textContent.includes('当前模块') && !$('workspace-recents').hidden"));
    assert.deepEqual(calls, ['task']);
    await until('active usage stats', () => js("$('usage-day-row').checkVisibility() && $('usage-day').textContent !== '0'"));
    assert.ok(await js("$('session-rounds').checkVisibility()"));
    const first = (await call('getState')).sessionId;
    await js("$('message-scroll').scrollTop=0");
    await until('jump to latest', () => js("!$('jump-latest').hidden"));
    await click('jump-latest');
    await until('bottom', () => js("$('jump-latest').hidden"));
    await key('Up');
    assert.equal(await js("$('task-input').value"), '请说明当前项目结构');
    await fill('/');
    await capture('workspace-commands');
    await fill('/compact');
    await key('Enter');
    assert.ok(await js("!$('compact-next-badge').hidden && !$('task-input').value"));
    await click('compact-next-badge');
    assert.ok(await js("$('compact-next-badge').hidden"));
    await fill('/status');
    await key('Enter');
    await until('status', () => js("!$('context-settings-popup').hidden"));
    assert.match(await js("$('context-policy-label').textContent"), /102,400/);
    await wait(220);
    await click('compact-next');
    await fill('给出测试建议');
    await capture('workspace-compact-pending');
    assert.deepEqual(calls, ['task'], 'arming manual compression should not send a request');
    await click('workspace-new-chat');
    await until('new chat', () => js("!$('welcome').hidden && !$('task-input').value && $('compact-next-badge').hidden"));
    const second = (await call('getState')).sessionId;
    assert.notEqual(second, first);
    await fill('尚未发送的新草稿');
    await key('P', ['control', 'shift']);
    await until('history', () => js("$('workspace-palette').open"));
    await fill('项目结构', 'workspace-query');
    await key('Enter');
    await until('restored draft', () => js("$('task-input').value==='给出测试建议' && !$('compact-next-badge').hidden"));
    assert.equal((await call('getState')).sessionId, first);
    await key('Enter', ['control']);
    await until('manual summary', () => js("!contextBusy() && $('messages').textContent.includes('建议先覆盖')"));
    assert.deepEqual(calls, ['task', 'summary', 'task']);
    assert.ok(await js("$('compact-next-badge').hidden && $('messages').textContent.includes('上下文已压缩')"));
    // Continuing a loaded historical snapshot creates an independent branch.
    const branch = (await call('getState')).sessionId;
    assert.notEqual(branch, first);
    const savedFile = path.join(dataDir, 'sessions', branch + '.json');
    await until('durable compaction event', async () => {
      const saved = JSON.parse(await fs.readFile(savedFile, 'utf8'));
      return saved.events.some(event => event.type === 'context-compacted' && event.compactionReason === 'manual');
    });
    const saved = JSON.parse(await fs.readFile(savedFile, 'utf8'));
    assert.ok(saved.messages.some(message => message.content.includes('当前模块')));
    await key('K', ['control']);
    await fill('草稿', 'workspace-query');
    await key('Enter');
    await until('blank draft', () => js("$('task-input').value==='尚未发送的新草稿'"));
    assert.equal((await call('getState')).sessionId, second);
    await key('N', ['control', 'shift']);
    await until('temporary', () => js("appState.temporary && !$('task-input').value"));
    const temporary = (await call('getState')).sessionId;
    await fill('不应留存的内容');
    await js('window.aiCodeCommands.openSession(' + JSON.stringify(branch) + ')');
    assert.equal(await js('window.aiCodeCommands.draftSessions().includes(' + JSON.stringify(temporary) + ')'), false);
    win.setContentSize(980, 700);
    await wait(300);
    await fill('/status');
    await key('Enter');
    await wait(260);
    assert.ok(await js(`(() => {
      const rect = $('context-settings-popup').getBoundingClientRect();
      return rect.top > 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth
        && $('context-policy-detail').textContent.includes('已压缩 1 次');
    })()`));
    await capture('workspace-compact-status');
    await key('Escape');
    await js('window.aiCodeCommands.openSession(' + JSON.stringify(first) + ')');
    await fill('模拟服务端超限，给出测试建议');
    await key('Enter', ['control']);
    await until('provider limit recovery', () => js("!contextBusy() && $('messages').textContent.includes('建议先覆盖')"));
    assert.equal(rejected, true);
    assert.deepEqual(calls, ['task', 'summary', 'task', 'task', 'summary', 'task']);
    assert.ok(await js("$('messages').textContent.includes('容量不足')"));
    await call('setAppearance', { uiStyle: 'white' });
    await until('light theme', () => js("document.documentElement.dataset.uiStyle==='white'"));
    await click('workspace-new-chat');
    await until('new chat in light mode', () => js("!$('welcome').hidden"));
    await capture('workspace-white');
    await fill('/');
    await wait(120);
    assert.ok(await js("$('composer-commands').getBoundingClientRect().top > 0 && document.documentElement.scrollWidth <= innerWidth"));
    await capture('workspace-white-commands');
    await key('Escape');
    await fill('一行');
    const initialHeight = await js("$('task-input').clientHeight");
    await fill('多行草稿\n'.repeat(32));
    assert.ok(await js(`(() => {
      const input = $('task-input'), form = $('task-form').getBoundingClientRect();
      return input.clientHeight > ${initialHeight} && input.clientHeight < input.scrollHeight
        && form.top >= 0 && form.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
    })()`), 'Long prompts should expand the editor and scroll inside the viewport');
    await fill('');
    assert.deepEqual(problems, []);
    return { status: 'completed', calls, realApi: false, localModelSelection: true, manualSummary: true, providerLimitRecovery: true, drafts: true, temporary: true,
      palette: true, slashCommands: true, viewport: true, keyboard: true, composing: true, autoGrow: true, originalPreserved: true };
  } catch (error) {
    await capture('workspace-failure').catch(() => {});
    await fs.writeFile(path.join(output, 'workspace-failure.json'), JSON.stringify({ error: error.stack, calls, problems,
      state: await js(`({busy:contextBusy(), welcome:!$('welcome').hidden, active:document.activeElement.id, modal:document.querySelector('dialog[open]')?.id,
        notice:$('notice').textContent, status:$('run-status').textContent, recent:$('workspace-recent-list').children.length,
        draft:$('task-input').value, armed:!$('compact-next-badge').hidden})`).catch(() => null) }, null, 2));
    throw error;
  } finally {
    await call('stopTask').catch(() => {});
    server.closeAllConnections();
    server.close();
    if (configured) {
      const relay = original.settings.providers.relay;
      await call('saveSettings', { provider: 'relay', model: relay.model, baseUrl: relay.baseUrl || baseUrl, clearKey: true }).catch(() => {});
      const old = original.settings.providers[original.settings.provider];
      await call('saveSettings', { provider: original.settings.provider, authMode: old.authMode, model: original.settings.model,
        reasoningEffort: original.settings.reasoningEffort, baseUrl: old.baseUrl, apiProtocol: old.apiProtocol }).catch(() => {});
    }
    await call('setAppearance', { uiStyle: appearance.uiStyle }).catch(() => {});
  }
};
