(() => {
  'use strict';
  const ui = window.aiCodeCommands, menu = window.ForgeMenuActions;
  const $ = id => document.getElementById(id);
  const palette = $('workspace-palette'), query = $('workspace-query'), results = $('workspace-results');
  const input = $('task-input'), slash = $('composer-commands'), scroll = $('message-scroll');
  if (!ui || !menu || !palette || !input) return;
  const templates = {
    overview: '请阅读这个项目，概括主要模块、入口和数据流，说明如何在本地运行和测试。先不要改文件。',
    review: '请检查当前未提交的改动，按严重程度列出可能的缺陷和回归风险，标明文件及行号。先不要改文件。',
    tests: '请检查当前改动，针对容易回归的行为和边界条件补充测试，运行相关测试并说明结果。'
  };
  const definitions = [
    ['new', 'new-chat', '新对话', '新建 聊天'],
    ['compact', 'toggle-compact', '下次发送前压缩上下文', '压缩 摘要'],
    ['status', 'context', '查看上下文用量与容量', '状态 token context'],
    ['model', 'model', '切换模型与推理强度', '模型 reasoning'],
    ['diff', 'changes', '查看文件改动', '变更 changes'],
    ['side', 'toggle-side-chat', '侧边对话', '侧聊'],
    ['terminal', 'toggle-terminal', '终端面板', '命令行 powershell'],
    ['project', 'open-project', '打开项目', '文件夹 folder open'],
    ['settings', 'settings', '模型设置', '服务商 config'],
    ['usage', 'usage', '用量统计', 'token'],
    ['', 'temporary-chat', '临时对话', 'private 临时聊天'],
    ['', 'create-project', '新建项目', '创建 project'],
    ['', 'open-file', '打开文件', 'file'],
    ['', 'appearance-settings', '外观设置', '主题 theme'],
    ['', 'toggle-sidebar', '显示或隐藏侧边栏', 'sidebar'],
    ['', 'open-browser', '打开内置浏览器', 'browser'],
    ['', 'role-settings', '模型分工', '角色 子代理']
  ];
  let rows = [], revision = '', historyRequest = 0, historyLoading = false, historyFailed = false;
  let workspaceId = '', sessionKey = '', sidebarKey = '', chatsOnly = false, composing = false;
  const node = (name, value) => { const el = document.createElement(name); if (value) el.textContent = value; return el; };
  const unavailable = state => state.busy || state.authBusy || state.projectBusy;
  function commands(state) {
    return definitions.map(([word, action, title, aliases]) => {
      const entry = menu.describe(action, state);
      let disabled = entry?.disabled || state.authBusy;
      if (action === 'toggle-compact') {
        disabled ||= !state.hasWorkspace || state.externalAgent || state.submitting || (!state.hasHistory && !state.compactBeforeSend);
        if (state.compactBeforeSend) title = '取消下次压缩';
        else if (state.externalAgent) title = '上下文由官方代理管理';
        else if (!state.hasHistory) title = '有对话记录后可压缩上下文';
      } else if (action === 'model') disabled ||= state.modelBusy;
      else if (action === 'changes') disabled ||= !state.hasWorkspace;
      else if (action === 'new-chat' || action === 'temporary-chat') disabled ||= state.projectBusy;
      const command = word && '/' + word;
      return { action, title, command, disabled, hint: entry?.shortcut || command, search: [title, command, aliases, entry?.title].join(' ').toLowerCase() };
    });
  }

  function historyRows() {
    const drafts = new Set(ui.draftSessions());
    const saved = rows.map(row => ({ ...row, draft: drafts.delete(row.id) }));
    // Empty chats are omitted from the on-disk history list. Keep their unsent
    // drafts reachable without sending or writing their contents to storage.
    return [...Array.from(drafts, (id, i) => ({
      id, title: '未发送的草稿' + (drafts.size > 1 ? ' ' + (i + 1) : ''), draft: true
    })).reverse(), ...saved];
  }
  const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' });
  function historyTime(updatedAt) {
    const date = new Date(updatedAt);
    if (!Number.isFinite(date.getTime())) return '';
    return (date.toDateString() === new Date().toDateString() ? timeFormat : dateFormat).format(date);
  }
  function renderRecent(state) {
    const visible = historyRows().slice(0, 4);
    const key = JSON.stringify([state.sessionId, unavailable(state), visible]);
    if (sidebarKey === key) return;
    sidebarKey = key;
    $('workspace-recents').hidden = !visible.length;
    const list = $('workspace-recent-list'), focused = document.activeElement?.dataset.recentId;
    list.replaceChildren(...visible.map(row => {
      const button = node('button');
      button.type = 'button';
      button.dataset.recentId = row.id;
      button.disabled = unavailable(state);
      button.title = row.title + (row.preview && row.preview !== row.title ? '\n' + row.preview : '');
      if (row.id === state.sessionId) button.setAttribute('aria-current', 'true');
      button.append(node('span', row.title));
      if (row.draft && row.updatedAt) button.append(node('small', '草稿'));
      else if (row.updatedAt && visible.some(other => other.id !== row.id && other.title === row.title)) {
        button.append(node('small', historyTime(row.updatedAt)));
        button.title += '\n' + new Date(row.updatedAt).toLocaleString('zh-CN');
      }
      button.addEventListener('click', () => void openChat(row.id));
      return button;
    }));
    if (focused) [...list.children].find(row => row.dataset.recentId === focused)?.focus({ preventScroll: true });
  }
  async function readHistory(state) {
    const token = ++historyRequest;
    historyFailed = false;
    historyLoading = state.hasWorkspace;
    if (!state.hasWorkspace) { rows = []; return; }
    try {
      const data = await window.forge.listProjectSessions();
      if (token !== historyRequest) return;
      rows = Array.isArray(data) ? data.filter(row => row?.id && row.title).slice(0, 100) : [];
    } catch {
      if (token === historyRequest) historyFailed = true;
    } finally {
      if (token === historyRequest) {
        historyLoading = false;
        renderRecent(ui.getState());
        if (palette.open) renderSearch(true);
      }
    }
  }
  async function openChat(id) {
    const state = ui.getState();
    if (unavailable(state)) return;
    if (state.sessionId !== id) await ui.openSession(id);
    if (!document.querySelector('dialog[open]')) input.focus({ preventScroll: true });
  }
  function removeHistory(id) {
    // A delete can affect an older row without changing the newest conversation.
    // Invalidate a pending list so it cannot resurrect the removed title.
    historyRequest++;
    historyLoading = false;
    rows = rows.filter(row => row.id !== id);
    revision = '';
  }

  function chooser(container, field) {
    let items = [], index = -1;
    const selected = () => items[index];
    function highlight(next, reveal = true) {
      const option = container.children[next];
      container.children[index]?.setAttribute('aria-selected', 'false');
      index = option ? next : -1;
      if (!option) { field.removeAttribute('aria-activedescendant'); return; }
      option.setAttribute('aria-selected', 'true');
      field.setAttribute('aria-activedescendant', option.id);
      if (reveal) option.scrollIntoView({ block: 'nearest' });
    }
    function fill(entries, preserve = false) {
      const key = item => item?.action || item?.id;
      const prior = preserve && key(selected());
      items = entries;
      container.replaceChildren(...items.map((item, i) => {
        const row = node('div');
        row.id = container.id + '-' + i;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        row.setAttribute('aria-disabled', String(Boolean(item.disabled)));
        if (container === slash) row.append(node('code', item.command));
        row.append(node('span', item.title));
        if (container !== slash && item.hint) row.append(node('small', item.hint));
        row.addEventListener('pointermove', () => { if (index !== i && !item.disabled) highlight(i, false); });
        row.addEventListener('mousedown', event => event.preventDefault());
        row.addEventListener('click', () => { if (!item.disabled) run(item, container === slash); });
        return row;
      }));
      const existing = prior ? items.findIndex(item => key(item) === prior && !item.disabled) : -1;
      if (existing === -1) container.scrollTop = 0;
      highlight(existing === -1 ? items.findIndex(item => !item.disabled) : existing, existing !== -1);
    }
    function move(delta) {
      for (let step = 1; step <= items.length; step++) {
        const next = (index + delta * step + items.length) % items.length;
        if (!items[next].disabled) { highlight(next); break; }
      }
    }
    return { fill, move, selected };
  }
  const searchList = chooser(results, query), slashList = chooser(slash, input);
  function renderSearch(preserve = false) {
    const state = ui.getState(), term = query.value.trim().toLowerCase();
    const matches = value => term.split(/\s+/u).every(part => value.includes(part));
    const actions = chatsOnly ? [] : commands(state).filter(item => matches(item.search));
    const chats = historyRows().filter(row => matches([row.title, row.preview].join(' ').toLowerCase())).map(row => ({
      id: row.id, title: row.title, hint: state.sessionId === row.id ? '当前对话' : row.draft ? '草稿' : historyTime(row.updatedAt),
      disabled: unavailable(state)
    }));
    const entries = term ? [...actions, ...chats] : [...chats.slice(0, 4), ...actions, ...chats.slice(4)];
    searchList.fill(entries, preserve);
    $('workspace-empty').hidden = entries.length > 0;
    $('workspace-empty').textContent = historyLoading ? '正在查找对话…' : historyFailed ? '暂时无法读取对话，请重新打开搜索。'
      : chatsOnly ? '未找到匹配的对话' : '未找到匹配的会话或命令';
  }
  function showSearch(onlyChats = false) {
    if (document.querySelector('dialog[open]')) return;
    hideSlash();
    menu.close();
    window.ForgeContextSettings?.close();
    chatsOnly = onlyChats;
    query.value = '';
    query.placeholder = chatsOnly ? '搜索当前项目的对话…' : '搜索会话和命令…';
    palette.showModal();
    query.focus();
    if (!historyLoading) void readHistory(ui.getState());
    renderSearch();
  }
  function writeDraft(text) {
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus({ preventScroll: true });
  }
  function hideSlash() {
    slash.hidden = true;
    input.removeAttribute('aria-activedescendant');
  }
  function renderSlash(preserve = false) {
    const state = ui.getState();
    if (composing || document.activeElement !== input || state.hasAttachments || !/^\/[a-z]*$/i.test(input.value)) return hideSlash();
    const prefix = input.value.toLowerCase();
    const entries = commands(state).filter(item => item.command && item.command.startsWith(prefix));
    if (!entries.length) return hideSlash();
    slash.hidden = false;
    fitCommands();
    slashList.fill(entries, preserve);
  }
  function run(item, fromInput = false) {
    if (!item || item.disabled) return;
    if (item.action && commands(ui.getState()).find(row => row.action === item.action)?.disabled) return;
    if (palette.open) palette.close();
    if (fromInput) { hideSlash(); writeDraft(''); }
    if (item.id) void openChat(item.id);
    else if (menu.describe(item.action)) void menu.invoke(item.action);
    else ui.execute(item.action).catch(ui.reportError);
  }
  function submitCommand() {
    const state = ui.getState();
    if (composing) return true;
    if (state.hasAttachments || !/^\/[a-z]+$/i.test(input.value)) return false;
    const item = commands(state).find(row => row.command === input.value.toLowerCase());
    if (!item) return false;
    if (item.disabled) { input.focus(); renderSlash(); }
    else run(item, true);
    return true;
  }
  function handleKey(event) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || composing) return;
    const key = event.key;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && ((!event.shiftKey && key.toLowerCase() === 'k') || (event.shiftKey && key.toLowerCase() === 'p'))) {
      if (event.target.closest?.('#terminal-panel, .file-code-editor, [contenteditable=true]') || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      showSearch();
      return;
    }
    if (event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
    const searching = palette.open && event.target === query, typing = event.target === input;
    if (!searching && !typing) return;
    if (typing && slash.hidden) {
      if (key === 'ArrowUp' && !input.value && !ui.getState().hasAttachments && ui.lastPrompt()) {
        event.preventDefault();
        writeDraft(ui.lastPrompt());
      }
      return;
    }
    const list = searching ? searchList : slashList;
    if (key === 'ArrowDown' || key === 'ArrowUp') list.move(key === 'ArrowDown' ? 1 : -1);
    else if (key === 'Escape') searching ? palette.close() : hideSlash();
    else if (key === 'Enter' || (typing && key === 'Tab')) {
      if (!event.repeat) run(list.selected(), typing);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function refreshJump() {
    $('jump-latest').hidden = !$('welcome').hidden || scroll.classList.contains('usage-view-open')
      || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 100;
  }
  function fitCommands() {
    if (slash.hidden) return;
    const available = $('task-form').getBoundingClientRect().top - 54;
    slash.style.setProperty('--command-space', Math.max(90, available) + 'px');
  }
  function refresh() {
    const state = ui.getState();
    if (state.workspaceId !== workspaceId) {
      workspaceId = state.workspaceId;
      // An outstanding query can finish while the next project is still busy.
      historyRequest++;
      historyLoading = false;
      historyFailed = false;
      rows = [];
      revision = '';
    }
    const nextKey = state.workspaceId + '/' + state.sessionId;
    if (nextKey !== sessionKey) {
      if (palette.open) palette.close();
      sessionKey = nextKey;
      hideSlash();
    }
    const title = state.hasWorkspace ? '想从哪里开始？' : '打开一个项目';
    if ($('welcome-title').textContent !== title) $('welcome-title').textContent = title;
    $('welcome-start').hidden = state.hasWorkspace;
    $('welcome-project').hidden = !state.hasWorkspace;
    $('workspace-new-chat').disabled = unavailable(state);
    for (const button of document.querySelectorAll('#welcome [data-workspace-action]')) {
      button.disabled = Boolean(menu.describe(button.dataset.workspaceAction, state)?.disabled);
    }
    const badge = $('compact-next-badge'), compact = $('compact-next');
    badge.hidden = !state.compactBeforeSend;
    badge.disabled = state.submitting;
    compact.hidden = state.externalAgent || !state.hasWorkspace || (!state.hasHistory && !state.compactBeforeSend);
    compact.disabled = state.submitting;
    compact.setAttribute('aria-pressed', String(state.compactBeforeSend));
    compact.textContent = state.compactBeforeSend ? '取消下次压缩' : '下次发送前压缩';
    const nextRevision = ui.historyRevision();
    if (revision !== nextRevision && !state.busy) {
      revision = nextRevision;
      void readHistory(state);
    }
    renderRecent(state);
    if (!slash.hidden) renderSlash(true);
    if (palette.open) renderSearch(true);
    refreshJump();
  }
  $('workspace-new-chat').addEventListener('click', () => menu.invoke('new-chat'));
  $('workspace-search').addEventListener('click', () => showSearch());
  $('workspace-all-chats').addEventListener('click', () => showSearch(true));
  $('palette-close').addEventListener('click', () => palette.close());
  palette.addEventListener('click', event => {
    if (event.target !== palette) return;
    const rect = palette.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) palette.close();
  });
  query.addEventListener('input', () => renderSearch());
  $('welcome').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    const template = templates[button.dataset.prompt];
    if (template) writeDraft(input.value + (input.value ? '\n' : '') + template);
    else if (button.dataset.workspaceAction) void menu.invoke(button.dataset.workspaceAction);
  });
  for (const id of ['compact-next', 'compact-next-badge']) $(id).addEventListener('click', () => ui.execute('toggle-compact'));
  $('jump-latest').addEventListener('click', () => ui.execute('latest'));
  input.addEventListener('input', () => renderSlash());
  input.addEventListener('blur', hideSlash);
  input.addEventListener('compositionstart', () => { composing = true; hideSlash(); });
  input.addEventListener('compositionend', () => { composing = false; renderSlash(); });
  document.addEventListener('keydown', handleKey, true);
  scroll.addEventListener('scroll', refreshJump, { passive: true });
  const resize = new ResizeObserver(() => { refreshJump(); fitCommands(); });
  resize.observe(scroll);
  resize.observe($('messages'));
  window.addEventListener('aicode-ui-change', refresh);
  window.ForgeWorkspaceActions = Object.freeze({ submitCommand, removeHistory });
  refresh();
})();
