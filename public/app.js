const AGENTS_META = {
  agy: { id: 'agy', name: 'Antigravity', role: '主控统筹、方案拆解与验收' },
  codex: { id: 'codex', name: 'Codex', role: '主力编码、重构与测试' },
  dsh: { id: 'dsh', name: 'DeepSeek Harness', role: '深度推理顾问与审查' },
};

const state = {
  rooms: [],
  currentRoomId: null,
  room: null,
  messages: [],
  jobs: [],
  events: [],
  sessions: [],
  agentConfigs: [],
  draftConfigs: loadDraftConfigs(),
  rolePresets: [],
  modelSuggestions: { agy: [], codex: [], dsh: [] },
  modelCatalog: {
    agy: { defaultLabel: 'CLI 默认', options: [] },
    codex: { defaultLabel: 'CLI 默认', options: [] },
    dsh: { defaultLabel: 'CLI 默认', options: [] },
  },
  editingAgentId: null,
  streams: new Map(), // jobId -> { agent, text, tools: [] }
  eventSource: null,
  dialogMode: 'create', // 'create' | 'changeDir'
  browseCurrent: '',
  browseParent: null,
  defaultBrowseRoot: '',
};

const el = {
  roomList: document.getElementById('roomList'),
  agentCards: document.getElementById('agentCards'),
  currentRoomName: document.getElementById('currentRoomName'),
  currentWorkspace: document.getElementById('currentWorkspace'),
  hopBadge: document.getElementById('hopBadge'),
  pauseBadge: document.getElementById('pauseBadge'),
  changeDirBtn: document.getElementById('changeDirBtn'),
  permissionSelect: document.getElementById('permissionSelect'),
  hopLimitSelect: document.getElementById('hopLimitSelect'),
  pauseBtn: document.getElementById('pauseBtn'),
  resumeBtn: document.getElementById('resumeBtn'),
  searchInput: document.getElementById('searchInput'),
  searchBtn: document.getElementById('searchBtn'),
  clearSearchBtn: document.getElementById('clearSearchBtn'),
  searchResults: document.getElementById('searchResults'),
  timeline: document.getElementById('timeline'),
  messageForm: document.getElementById('messageForm'),
  messageInput: document.getElementById('messageInput'),
  sendBtn: document.getElementById('sendBtn'),
  newRoomBtn: document.getElementById('newRoomBtn'),
  roomDialog: document.getElementById('roomDialog'),
  roomDialogTitle: document.getElementById('roomDialogTitle'),
  roomDialogForm: document.getElementById('roomDialogForm'),
  roomNameGroup: document.getElementById('roomNameGroup'),
  roomNameInput: document.getElementById('roomNameInput'),
  workspaceInput: document.getElementById('workspaceInput'),
  modeGroup: document.getElementById('modeGroup'),
  dialogPermissionSelect: document.getElementById('dialogPermissionSelect'),
  dialogHopSelect: document.getElementById('dialogHopSelect'),
  browseUpBtn: document.getElementById('browseUpBtn'),
  browseCurrentPath: document.getElementById('browseCurrentPath'),
  dirList: document.getElementById('dirList'),
  newFolderInput: document.getElementById('newFolderInput'),
  mkdirBtn: document.getElementById('mkdirBtn'),
  dialogError: document.getElementById('dialogError'),
  closeDialogBtn: document.getElementById('closeDialogBtn'),
  cancelDialogBtn: document.getElementById('cancelDialogBtn'),
  serverStatusText: document.getElementById('serverStatusText'),
  shutdownBtn: document.getElementById('shutdownBtn'),
  refreshModelsBtn: document.getElementById('refreshModelsBtn'),
  rotateRolesBtn: document.getElementById('rotateRolesBtn'),
  agentDialog: document.getElementById('agentDialog'),
  agentDialogTitle: document.getElementById('agentDialogTitle'),
  agentDialogForm: document.getElementById('agentDialogForm'),
  closeAgentDialogBtn: document.getElementById('closeAgentDialogBtn'),
  cancelAgentDialogBtn: document.getElementById('cancelAgentDialogBtn'),
  agentPresetSelect: document.getElementById('agentPresetSelect'),
  agentRoleTitleInput: document.getElementById('agentRoleTitleInput'),
  agentRolePromptInput: document.getElementById('agentRolePromptInput'),
  agentModelInput: document.getElementById('agentModelInput'),
  agentModelDatalist: document.getElementById('agentModelDatalist'),
  agentDefaultCheckbox: document.getElementById('agentDefaultCheckbox'),
  agentDialogError: document.getElementById('agentDialogError'),
  openModelsModalBtn: document.getElementById('openModelsModalBtn'),
  modelsOverviewDialog: document.getElementById('modelsOverviewDialog'),
  closeModelsOverviewBtn: document.getElementById('closeModelsOverviewBtn'),
  doneModelsOverviewBtn: document.getElementById('doneModelsOverviewBtn'),
  refreshModelsInModalBtn: document.getElementById('refreshModelsInModalBtn'),
  modelsOverviewGrid: document.getElementById('modelsOverviewGrid'),
};

function defaultRoleConfig(agentId) {
  const fallbackPreset = agentId === 'agy' ? 'coordinator' : agentId === 'codex' ? 'coder' : 'reviewer';
  const preset = state?.rolePresets?.find((p) => p.id === fallbackPreset);
  return {
    agent: agentId,
    rolePreset: fallbackPreset,
    roleTitle: preset?.label ?? AGENTS_META[agentId].role,
    rolePrompt: preset?.prompt ?? '',
    model: null,
    isDefault: agentId === 'agy',
  };
}

function loadDraftConfigs() {
  try {
    const raw = localStorage.getItem('multi_agent_draft_configs');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length === 3) {
        return parsed;
      }
    }
  } catch {
    // Ignore invalid localStorage state.
  }
  return ['agy', 'codex', 'dsh'].map((id) => ({
    agent: id,
    rolePreset: id === 'agy' ? 'coordinator' : id === 'codex' ? 'coder' : 'reviewer',
    roleTitle: id === 'agy' ? '主控统筹' : id === 'codex' ? '主力编码' : '深度审查',
    rolePrompt: '',
    model: null,
    isDefault: id === 'agy',
  }));
}

function saveDraftConfigs() {
  try {
    localStorage.setItem('multi_agent_draft_configs', JSON.stringify(state.draftConfigs));
  } catch {
    // Ignore storage quota issues.
  }
}

async function api(url, options) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function formatTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
}

function renderRooms() {
  el.roomList.replaceChildren();
  if (state.rooms.length === 0) {
    const li = document.createElement('li');
    li.className = 'brand-sub';
    li.textContent = '暂无房间，点击上方“+ 新建房间”开始。';
    el.roomList.appendChild(li);
    return;
  }
  for (const room of state.rooms) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `room-item${room.id === state.currentRoomId ? ' active' : ''}`;
    btn.addEventListener('click', () => selectRoom(room.id));

    const titleRow = document.createElement('div');
    titleRow.className = 'room-item-title';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = room.name;
    titleRow.appendChild(nameSpan);

    if (room.paused) {
      const badge = document.createElement('span');
      badge.className = 'badge badge-warn';
      badge.textContent = '暂停';
      titleRow.appendChild(badge);
    }

    const pathDiv = document.createElement('div');
    pathDiv.className = 'room-item-path';
    pathDiv.textContent = room.workspacePath;

    btn.append(titleRow, pathDiv);
    li.appendChild(btn);
    el.roomList.appendChild(li);
  }
}

function getAgentConfig(id) {
  const source = state.currentRoomId ? state.agentConfigs : state.draftConfigs;
  const found = source.find((c) => c.agent === id);
  if (found) return found;
  return defaultRoleConfig(id);
}

function renderMentionChips() {
  for (const id of ['agy', 'codex', 'dsh']) {
    const chip = document.querySelector(`.chip[data-mention="@${id}"]`);
    if (!chip) continue;
    const cfg = getAgentConfig(id);
    chip.textContent = `@${id} ${cfg.roleTitle}`;
  }
}

async function patchAgentConfig(agentId, patch) {
  if (!state.currentRoomId) {
    state.draftConfigs = state.draftConfigs.map((cfg) => {
      if (cfg.agent !== agentId) {
        return patch.isDefault === true ? { ...cfg, isDefault: false } : cfg;
      }
      let nextPreset = patch.rolePreset ?? cfg.rolePreset;
      let nextTitle = cfg.roleTitle;
      let nextPrompt = cfg.rolePrompt;
      if (patch.rolePreset !== undefined && patch.rolePreset !== 'custom') {
        const preset = state.rolePresets.find((p) => p.id === patch.rolePreset);
        if (preset) {
          nextTitle = preset.label;
          nextPrompt = preset.prompt;
        }
      }
      if (patch.roleTitle !== undefined) nextTitle = patch.roleTitle.trim() || nextTitle;
      if (patch.rolePrompt !== undefined) nextPrompt = patch.rolePrompt.trim();
      const nextModel = patch.model !== undefined ? (patch.model || null) : cfg.model;
      const nextDefault = patch.isDefault === true ? true : cfg.isDefault;
      return {
        ...cfg,
        rolePreset: nextPreset,
        roleTitle: nextTitle,
        rolePrompt: nextPrompt,
        model: nextModel,
        isDefault: nextDefault,
      };
    });
    saveDraftConfigs();
    renderAgents();
    renderMentionChips();
    if (el.modelsOverviewDialog.open) renderModelsOverview();
    return;
  }
  const data = await api(
    `/api/rooms/${encodeURIComponent(state.currentRoomId)}/agents/${encodeURIComponent(agentId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  );
  state.agentConfigs = data.agentConfigs;
  renderAgents();
  renderMentionChips();
  if (el.modelsOverviewDialog.open) renderModelsOverview();
}

function populateRoleSelect(selectEl, cfg, agentId) {
  selectEl.replaceChildren();
  const presets = state.rolePresets.length
    ? state.rolePresets
    : [{ id: cfg.rolePreset, label: cfg.roleTitle }];
  for (const p of presets) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.id === 'custom' && cfg.rolePreset === 'custom' ? `自定义：${cfg.roleTitle}` : p.label;
    selectEl.appendChild(opt);
  }
  selectEl.value = cfg.rolePreset;
  selectEl.addEventListener('change', () => {
    const nextPreset = selectEl.value;
    if (nextPreset === 'custom') {
      selectEl.value = cfg.rolePreset;
      openAgentDialog(agentId, 'custom');
      return;
    }
    void patchAgentConfig(agentId, { rolePreset: nextPreset });
  });
}

function populateModelSelect(selectEl, cfg, agentId) {
  selectEl.replaceChildren();
  const catalog = state.modelCatalog[agentId] || { defaultLabel: 'CLI 默认', options: [] };
  const defaultOpt = document.createElement('option');
  defaultOpt.value = '';
  defaultOpt.textContent = `默认 · ${catalog.defaultLabel || 'CLI 默认'}`;
  selectEl.appendChild(defaultOpt);

  const knownValues = new Set(['']);
  const groups = new Map();
  for (const item of catalog.options || []) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.label;
    if (item.group) {
      let groupEl = groups.get(item.group);
      if (!groupEl) {
        groupEl = document.createElement('optgroup');
        groupEl.label = item.group;
        groups.set(item.group, groupEl);
        selectEl.appendChild(groupEl);
      }
      groupEl.appendChild(opt);
    } else {
      selectEl.appendChild(opt);
    }
    knownValues.add(item.value);
  }
  if (cfg.model && !knownValues.has(cfg.model)) {
    const customCurOpt = document.createElement('option');
    customCurOpt.value = cfg.model;
    customCurOpt.textContent = `自定义 · ${cfg.model}`;
    selectEl.appendChild(customCurOpt);
  }
  const customEntryOpt = document.createElement('option');
  customEntryOpt.value = '__custom__';
  customEntryOpt.textContent = '自定义输入模型...';
  selectEl.appendChild(customEntryOpt);

  selectEl.value = cfg.model || '';
  selectEl.addEventListener('change', () => {
    if (selectEl.value === '__custom__') {
      selectEl.value = cfg.model || '';
      openAgentDialog(agentId);
      el.agentModelInput.focus();
      return;
    }
    void patchAgentConfig(agentId, { model: selectEl.value || null });
  });
}

function renderAgents() {
  el.agentCards.replaceChildren();
  const runningJob = state.jobs.find((j) => j.status === 'running');
  const queuedSet = new Set(state.jobs.filter((j) => j.status === 'queued').map((j) => j.targetAgent));
  const sessionMap = new Map(state.sessions.map((s) => [s.agent, s.sessionId]));

  for (const id of ['agy', 'codex', 'dsh']) {
    const meta = AGENTS_META[id];
    const cfg = getAgentConfig(id);
    const card = document.createElement('div');
    card.className = 'agent-card';

    const top = document.createElement('div');
    top.className = 'agent-card-top';
    const name = document.createElement('span');
    name.className = `agent-name sender-${id}`;
    name.textContent = `${meta.name} (@${id})`;

    const badges = document.createElement('div');
    badges.className = 'agent-card-badges';
    if (cfg.isDefault) {
      const defBadge = document.createElement('span');
      defBadge.className = 'badge badge-run';
      defBadge.textContent = '默认';
      badges.appendChild(defBadge);
    }

    const statusBadge = document.createElement('span');
    if (runningJob && runningJob.targetAgent === id) {
      statusBadge.className = 'badge badge-run';
      statusBadge.textContent = '运行中';
    } else if (queuedSet.has(id)) {
      statusBadge.className = 'badge';
      statusBadge.textContent = '排队中';
    } else {
      statusBadge.className = 'badge';
      statusBadge.textContent = '空闲';
    }
    badges.appendChild(statusBadge);
    top.append(name, badges);

    const roleRow = document.createElement('div');
    roleRow.className = 'agent-role-row';
    const roleTag = document.createElement('span');
    roleTag.className = 'agent-field-tag';
    roleTag.textContent = '职责';
    const roleSelect = document.createElement('select');
    roleSelect.className = 'agent-role-select';
    roleSelect.setAttribute('aria-label', `${meta.name} 分工预设`);
    populateRoleSelect(roleSelect, cfg, id);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-ghost btn-sm';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => openAgentDialog(id));
    roleRow.append(roleTag, roleSelect, editBtn);

    const modelRow = document.createElement('div');
    modelRow.className = 'agent-model-row';
    const modelTag = document.createElement('span');
    modelTag.className = 'agent-field-tag';
    modelTag.textContent = '模型';
    const modelSelect = document.createElement('select');
    modelSelect.className = 'agent-model-select';
    modelSelect.setAttribute('aria-label', `${meta.name} 模型切换`);
    populateModelSelect(modelSelect, cfg, id);
    modelRow.append(modelTag, modelSelect);

    const metaLine = document.createElement('div');
    metaLine.className = 'agent-meta-line';
    const summaryText = cfg.rolePrompt || cfg.roleTitle;
    metaLine.textContent = summaryText;
    metaLine.title = summaryText;

    const sessionRow = document.createElement('div');
    sessionRow.className = 'agent-session-row';
    const sid = sessionMap.get(id);
    const sidSpan = document.createElement('span');
    sidSpan.textContent = sid ? `会话: ${sid.slice(0, 10)}...` : '新会话';

    const actions = document.createElement('div');
    actions.className = 'agent-actions';
    if (!cfg.isDefault) {
      const defaultBtn = document.createElement('button');
      defaultBtn.type = 'button';
      defaultBtn.className = 'btn btn-ghost btn-sm';
      defaultBtn.textContent = '设默认';
      defaultBtn.addEventListener('click', () => void patchAgentConfig(id, { isDefault: true }));
      actions.appendChild(defaultBtn);
    }

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn btn-ghost btn-sm';
    resetBtn.textContent = '重置';
    resetBtn.disabled = !state.room || !sid;
    resetBtn.addEventListener('click', () => resetAgentSession(id));
    actions.appendChild(resetBtn);

    sessionRow.append(sidSpan, actions);
    card.append(top, roleRow, modelRow, metaLine, sessionRow);
    el.agentCards.appendChild(card);
  }
}

function renderTopbar() {
  const r = state.room;
  if (!r) {
    el.currentRoomName.textContent = '未选择房间';
    el.currentWorkspace.textContent = '请先在左侧新建房间并选择目标工作目录';
    el.changeDirBtn.hidden = true;
    el.permissionSelect.disabled = true;
    el.hopLimitSelect.disabled = true;
    el.pauseBtn.disabled = true;
    el.resumeBtn.hidden = true;
    el.pauseBadge.hidden = true;
    el.messageInput.disabled = true;
    el.sendBtn.disabled = true;
    el.rotateRolesBtn.disabled = true;
    return;
  }

  el.currentRoomName.textContent = r.name;
  el.currentWorkspace.textContent = r.workspacePath;
  el.currentWorkspace.title = r.workspacePath;
  el.changeDirBtn.hidden = false;
  el.hopBadge.textContent = `接力 ${r.autoHopCount}/${r.maxAutoHops}`;
  el.pauseBadge.hidden = !r.paused;
  el.permissionSelect.disabled = false;
  el.permissionSelect.value = r.permissionMode;
  el.hopLimitSelect.disabled = false;
  el.hopLimitSelect.value = String(r.maxAutoHops);
  el.pauseBtn.disabled = false;
  el.pauseBtn.hidden = r.paused;
  el.resumeBtn.hidden = !r.paused;
  el.messageInput.disabled = false;
  el.sendBtn.disabled = false;
  el.rotateRolesBtn.disabled = false;
}

function buildTraceElement(jobId) {
  const jobEvents = state.events.filter((e) => e.jobId === jobId);
  const stream = state.streams.get(jobId);
  const items = [...jobEvents];
  if (items.length === 0 && (!stream || stream.tools.length === 0)) return null;

  const details = document.createElement('details');
  details.className = 'trace-details';
  const summary = document.createElement('summary');
  summary.textContent = `执行过程与工具日志 (${items.length} 条)`;
  const list = document.createElement('ul');
  list.className = 'trace-list';

  for (const ev of items.slice(-40)) {
    const li = document.createElement('li');
    if (ev.eventType === 'tool') {
      li.textContent = `[tool] ${ev.payload.toolName ?? 'tool'} ${ev.payload.state ?? ev.payload.phase ?? ''}`;
    } else if (ev.eventType === 'usage') {
      li.textContent = `[usage] ${JSON.stringify(ev.payload)}`;
    } else if (ev.eventType === 'error') {
      li.textContent = `[error] ${ev.payload.message ?? ''}`;
    } else {
      li.textContent = `[${ev.eventType}] ${ev.payload.message ?? JSON.stringify(ev.payload)}`;
    }
    list.appendChild(li);
  }
  details.append(summary, list);
  return details;
}

function renderTimeline() {
  const wasNearBottom =
    el.timeline.scrollHeight - el.timeline.scrollTop - el.timeline.clientHeight < 90;

  el.timeline.replaceChildren();
  if (!state.room) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '点击左侧「+ 新建房间」，挑选或新建一个文件夹作为协作目录，即可让 Antigravity、Codex 和 DeepSeek Harness 在同一个群里接力对话。';
    el.timeline.appendChild(empty);
    return;
  }

  for (const msg of state.messages) {
    const card = document.createElement('article');
    card.className = `msg-card msg-${msg.sender}`;

    if (msg.sender === 'system') {
      card.textContent = `${msg.content} · ${formatTime(msg.createdAt)}`;
      el.timeline.appendChild(card);
      continue;
    }

    const header = document.createElement('div');
    header.className = 'msg-header';
    const senderSpan = document.createElement('span');
    senderSpan.className = `msg-sender sender-${msg.sender}`;
    senderSpan.textContent =
      msg.sender === 'human' ? '你' : `${AGENTS_META[msg.sender]?.name ?? msg.sender} (@${msg.sender})`;

    const timeSpan = document.createElement('span');
    timeSpan.className = 'msg-time';
    timeSpan.textContent = formatTime(msg.createdAt);
    header.append(senderSpan, timeSpan);

    const contentDiv = document.createElement('div');
    contentDiv.className = 'msg-content';
    contentDiv.textContent = msg.content;
    card.append(header, contentDiv);

    if (msg.mentions?.length || msg.usage) {
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      const mentionText = msg.mentions?.length
        ? `点名: ${msg.mentions.map((a) => `@${a}`).join(' ')}`
        : '';
      const usageText = msg.usage
        ? `用量: ${msg.usage.total_tokens ?? msg.usage.totalTokens ?? msg.usage.output_tokens ?? ''}`
        : '';
      meta.textContent = [mentionText, usageText].filter(Boolean).join(' · ');
      card.appendChild(meta);
    }

    if (msg.jobId) {
      const trace = buildTraceElement(msg.jobId);
      if (trace) card.appendChild(trace);
    }

    el.timeline.appendChild(card);
  }

  for (const [jobId, stream] of state.streams.entries()) {
    const card = document.createElement('article');
    card.className = `msg-card msg-${stream.agent}`;

    const header = document.createElement('div');
    header.className = 'msg-header';
    const senderSpan = document.createElement('span');
    senderSpan.className = `msg-sender sender-${stream.agent}`;
    senderSpan.textContent = `${AGENTS_META[stream.agent]?.name ?? stream.agent} 正在回复...`;
    header.appendChild(senderSpan);

    const contentDiv = document.createElement('div');
    contentDiv.className = 'msg-content';
    contentDiv.textContent = stream.text || '正在思考或调用工具...';
    card.append(header, contentDiv);

    const trace = buildTraceElement(jobId);
    if (trace) {
      trace.open = true;
      card.appendChild(trace);
    }

    el.timeline.appendChild(card);
  }

  if (wasNearBottom) {
    el.timeline.scrollTop = el.timeline.scrollHeight;
  }
}

async function refreshRooms() {
  const data = await api('/api/rooms');
  state.rooms = data.rooms;
  renderRooms();
}

async function selectRoom(roomId) {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  state.currentRoomId = roomId;
  state.streams.clear();
  el.searchResults.hidden = true;
  el.clearSearchBtn.hidden = true;

  const data = await api(`/api/rooms/${encodeURIComponent(roomId)}/state`);
  state.room = data.room;
  state.messages = data.messages;
  state.jobs = data.jobs;
  state.events = data.events;
  state.sessions = data.sessions;
  state.agentConfigs = data.agentConfigs || [];

  renderRooms();
  renderTopbar();
  renderAgents();
  renderMentionChips();
  renderTimeline();

  const es = new EventSource(`/api/rooms/${encodeURIComponent(roomId)}/events`);
  es.addEventListener('room_updated', (e) => {
    state.room = JSON.parse(e.data);
    const idx = state.rooms.findIndex((r) => r.id === state.room.id);
    if (idx !== -1) state.rooms[idx] = state.room;
    renderRooms();
    renderTopbar();
  });
  es.addEventListener('message_created', (e) => {
    const msg = JSON.parse(e.data);
    if (!state.messages.some((m) => m.id === msg.id)) {
      state.messages.push(msg);
    }
    if (msg.jobId) state.streams.delete(msg.jobId);
    renderTimeline();
  });
  es.addEventListener('jobs_updated', (e) => {
    state.jobs = JSON.parse(e.data);
    renderAgents();
  });
  es.addEventListener('sessions_updated', (e) => {
    state.sessions = JSON.parse(e.data);
    renderAgents();
  });
  es.addEventListener('agent_configs_updated', (e) => {
    state.agentConfigs = JSON.parse(e.data);
    renderAgents();
    renderMentionChips();
  });
  es.addEventListener('job_event', (e) => {
    const ev = JSON.parse(e.data);
    state.events.push(ev);
    renderTimeline();
  });
  es.addEventListener('stream_start', (e) => {
    const { jobId, agent } = JSON.parse(e.data);
    state.streams.set(jobId, { agent, text: '', tools: [] });
    renderTimeline();
  });
  es.addEventListener('stream_delta', (e) => {
    const { jobId, agent, fullText } = JSON.parse(e.data);
    const cur = state.streams.get(jobId) ?? { agent, text: '', tools: [] };
    cur.text = fullText;
    state.streams.set(jobId, cur);
    renderTimeline();
  });
  es.addEventListener('stream_end', (e) => {
    const { jobId } = JSON.parse(e.data);
    state.streams.delete(jobId);
    renderTimeline();
  });

  state.eventSource = es;
}

async function resetAgentSession(agent) {
  if (!state.currentRoomId) return;
  const data = await api(
    `/api/rooms/${encodeURIComponent(state.currentRoomId)}/sessions/${agent}/reset`,
    { method: 'POST', body: '{}' },
  );
  state.sessions = data.sessions;
  if (data.message) state.messages.push(data.message);
  renderAgents();
  renderTimeline();
}

async function loadDirectory(path) {
  const qs = path ? `?path=${encodeURIComponent(path)}` : '';
  const data = await api(`/api/fs/list${qs}`);
  state.browseCurrent = data.current;
  state.browseParent = data.parent;
  el.browseCurrentPath.textContent = data.current;
  el.browseUpBtn.disabled = !data.parent;
  el.dirList.replaceChildren();

  for (const dir of data.dirs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dir-btn';
    btn.textContent = `📁 ${dir.name}`;
    btn.title = dir.path;
    btn.addEventListener('click', () => {
      el.workspaceInput.value = dir.path;
      void loadDirectory(dir.path);
    });
    el.dirList.appendChild(btn);
  }
}

async function openRoomDialog(mode) {
  state.dialogMode = mode;
  el.dialogError.hidden = true;
  el.newFolderInput.value = '';
  if (mode === 'create') {
    el.roomDialogTitle.textContent = '新建协作房间';
    el.roomNameGroup.hidden = false;
    el.modeGroup.hidden = false;
    el.roomNameInput.value = '';
    el.workspaceInput.value = state.defaultBrowseRoot || '';
  } else {
    el.roomDialogTitle.textContent = '切换工作目录';
    el.roomNameGroup.hidden = true;
    el.modeGroup.hidden = true;
    el.workspaceInput.value = state.room?.workspacePath ?? '';
  }
  el.roomDialog.showModal();
  await loadDirectory(el.workspaceInput.value || state.defaultBrowseRoot);
}

// Light-dismiss fallback for browsers lacking native dialog[closedby="any"].
function attachLightDismiss(dialog) {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const isOutside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutside(e);
  });
  dialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e)) dialog.close();
  });
}

attachLightDismiss(el.roomDialog);
attachLightDismiss(el.agentDialog);
attachLightDismiss(el.modelsOverviewDialog);

function renderModelsOverview() {
  el.modelsOverviewGrid.replaceChildren();
  for (const id of ['agy', 'codex', 'dsh']) {
    const meta = AGENTS_META[id];
    const cfg = getAgentConfig(id);
    const row = document.createElement('div');
    row.className = 'overview-agent-row';

    const info = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.className = `agent-name sender-${id}`;
    nameEl.textContent = `${meta.name} (@${id})`;
    const subEl = document.createElement('div');
    subEl.className = 'agent-role';
    subEl.textContent = cfg.isDefault ? '当前为默认回复成员' : '按 @ 点名唤醒';
    info.append(nameEl, subEl);

    const roleSelect = document.createElement('select');
    roleSelect.className = 'agent-role-select';
    roleSelect.setAttribute('aria-label', `${meta.name} 概览岗位`);
    populateRoleSelect(roleSelect, cfg, id);

    const modelSelect = document.createElement('select');
    modelSelect.className = 'agent-model-select';
    modelSelect.setAttribute('aria-label', `${meta.name} 概览模型`);
    populateModelSelect(modelSelect, cfg, id);

    row.append(info, roleSelect, modelSelect);
    el.modelsOverviewGrid.appendChild(row);
  }
}

el.openModelsModalBtn.addEventListener('click', () => {
  renderModelsOverview();
  el.modelsOverviewDialog.showModal();
});
el.closeModelsOverviewBtn.addEventListener('click', () => el.modelsOverviewDialog.close());
el.doneModelsOverviewBtn.addEventListener('click', () => el.modelsOverviewDialog.close());
el.refreshModelsInModalBtn.addEventListener('click', async () => {
  el.refreshModelsInModalBtn.disabled = true;
  el.refreshModelsInModalBtn.textContent = '刷新中...';
  try {
    const data = await api('/api/models?refresh=1');
    if (data.modelCatalog) {
      state.modelCatalog = data.modelCatalog;
      renderAgents();
      renderModelsOverview();
    }
  } finally {
    el.refreshModelsInModalBtn.disabled = false;
    el.refreshModelsInModalBtn.textContent = '刷新本机模型列表';
  }
});

function openAgentDialog(agentId, forcedPreset) {
  const cfg = getAgentConfig(agentId);
  state.editingAgentId = agentId;
  el.agentDialogError.hidden = true;
  el.agentDialogTitle.textContent = `配置 ${AGENTS_META[agentId].name} (@${agentId})`;
  el.agentPresetSelect.value = forcedPreset || cfg.rolePreset;
  el.agentRoleTitleInput.value = cfg.roleTitle;
  el.agentRolePromptInput.value = cfg.rolePrompt;
  el.agentModelInput.value = cfg.model || '';
  el.agentDefaultCheckbox.checked = Boolean(cfg.isDefault);

  el.agentModelDatalist.replaceChildren();
  const modelValues = (state.modelCatalog[agentId]?.options || []).map((o) => o.value);
  for (const modelName of modelValues.length ? modelValues : (state.modelSuggestions[agentId] || [])) {
    const opt = document.createElement('option');
    opt.value = modelName;
    el.agentModelDatalist.appendChild(opt);
  }
  el.agentDialog.showModal();
}

el.closeAgentDialogBtn.addEventListener('click', () => el.agentDialog.close());
el.cancelAgentDialogBtn.addEventListener('click', () => el.agentDialog.close());

el.agentPresetSelect.addEventListener('change', () => {
  const preset = state.rolePresets.find((p) => p.id === el.agentPresetSelect.value);
  if (preset && preset.id !== 'custom') {
    el.agentRoleTitleInput.value = preset.label;
    el.agentRolePromptInput.value = preset.prompt;
  }
});

el.agentDialogForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.editingAgentId) return;
  el.agentDialogError.hidden = true;
  try {
    const selectedId = el.agentPresetSelect.value;
    const preset = state.rolePresets.find((p) => p.id === selectedId);
    const titleVal = el.agentRoleTitleInput.value.trim();
    const promptVal = el.agentRolePromptInput.value.trim();
    const isModifiedFromPreset =
      !preset ||
      preset.id === 'custom' ||
      titleVal !== preset.label ||
      promptVal !== preset.prompt;
    const rolePreset = isModifiedFromPreset ? 'custom' : selectedId;
    await patchAgentConfig(state.editingAgentId, {
      rolePreset,
      roleTitle: titleVal || preset?.label || '自定义分工',
      rolePrompt: promptVal,
      model: el.agentModelInput.value.trim() || null,
      isDefault: el.agentDefaultCheckbox.checked,
    });
    el.agentDialog.close();
  } catch (err) {
    el.agentDialogError.textContent = err.message;
    el.agentDialogError.hidden = false;
  }
});

el.rotateRolesBtn.addEventListener('click', async () => {
  if (!state.currentRoomId) return;
  const data = await api(
    `/api/rooms/${encodeURIComponent(state.currentRoomId)}/agents/rotate`,
    { method: 'POST', body: '{}' },
  );
  state.agentConfigs = data.agentConfigs;
  renderAgents();
  renderMentionChips();
});

el.refreshModelsBtn.addEventListener('click', async () => {
  el.refreshModelsBtn.disabled = true;
  el.refreshModelsBtn.textContent = '刷新中...';
  try {
    const data = await api('/api/models?refresh=1');
    if (data.modelCatalog) {
      state.modelCatalog = data.modelCatalog;
      renderAgents();
    }
  } finally {
    el.refreshModelsBtn.disabled = false;
    el.refreshModelsBtn.textContent = '刷新模型';
  }
});

el.newRoomBtn.addEventListener('click', () => void openRoomDialog('create'));
el.changeDirBtn.addEventListener('click', () => void openRoomDialog('changeDir'));
el.closeDialogBtn.addEventListener('click', () => el.roomDialog.close());
el.cancelDialogBtn.addEventListener('click', () => el.roomDialog.close());
el.browseUpBtn.addEventListener('click', () => {
  if (state.browseParent) {
    el.workspaceInput.value = state.browseParent;
    void loadDirectory(state.browseParent);
  }
});

el.mkdirBtn.addEventListener('click', async () => {
  el.dialogError.hidden = true;
  try {
    const folderName = el.newFolderInput.value.trim();
    if (!folderName) throw new Error('请输入新文件夹名称');
    const data = await api('/api/fs/mkdir', {
      method: 'POST',
      body: JSON.stringify({ parentPath: state.browseCurrent, folderName }),
    });
    el.workspaceInput.value = data.path;
    el.newFolderInput.value = '';
    await loadDirectory(data.path);
  } catch (err) {
    el.dialogError.textContent = err.message;
    el.dialogError.hidden = false;
  }
});

el.roomDialogForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  el.dialogError.hidden = true;
  try {
    const workspacePath = el.workspaceInput.value.trim();
    if (state.dialogMode === 'create') {
      const name = el.roomNameInput.value.trim() || '新建协作群';
      const data = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({
          name,
          workspacePath,
          createIfMissing: true,
          permissionMode: el.dialogPermissionSelect.value,
          maxAutoHops: Number(el.dialogHopSelect.value),
        }),
      });
      el.roomDialog.close();
      for (const cfg of state.draftConfigs) {
        const def = defaultRoleConfig(cfg.agent);
        const changed =
          cfg.rolePreset !== def.rolePreset ||
          cfg.roleTitle !== def.roleTitle ||
          (cfg.rolePrompt && cfg.rolePrompt !== def.rolePrompt) ||
          cfg.model !== null ||
          cfg.isDefault !== def.isDefault;
        if (changed) {
          await api(
            `/api/rooms/${encodeURIComponent(data.room.id)}/agents/${encodeURIComponent(cfg.agent)}`,
            {
              method: 'PATCH',
              body: JSON.stringify({
                rolePreset: cfg.rolePreset,
                roleTitle: cfg.roleTitle,
                rolePrompt: cfg.rolePrompt,
                model: cfg.model || null,
                isDefault: cfg.isDefault,
              }),
            },
          );
        }
      }
      await refreshRooms();
      await selectRoom(data.room.id);
    } else if (state.currentRoomId) {
      const data = await api(`/api/rooms/${encodeURIComponent(state.currentRoomId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ workspacePath, createIfMissing: true }),
      });
      el.roomDialog.close();
      state.room = data.room;
      await selectRoom(state.currentRoomId);
    }
  } catch (err) {
    el.dialogError.textContent = err.message;
    el.dialogError.hidden = false;
  }
});

el.permissionSelect.addEventListener('change', async () => {
  if (!state.currentRoomId) return;
  const data = await api(`/api/rooms/${encodeURIComponent(state.currentRoomId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ permissionMode: el.permissionSelect.value }),
  });
  state.room = data.room;
  renderTopbar();
});

el.hopLimitSelect.addEventListener('change', async () => {
  if (!state.currentRoomId) return;
  const data = await api(`/api/rooms/${encodeURIComponent(state.currentRoomId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ maxAutoHops: Number(el.hopLimitSelect.value) }),
  });
  state.room = data.room;
  renderTopbar();
});

el.pauseBtn.addEventListener('click', async () => {
  if (!state.currentRoomId) return;
  await api(`/api/rooms/${encodeURIComponent(state.currentRoomId)}/pause`, {
    method: 'POST',
    body: '{}',
  });
});

el.resumeBtn.addEventListener('click', async () => {
  if (!state.currentRoomId) return;
  await api(`/api/rooms/${encodeURIComponent(state.currentRoomId)}/resume`, {
    method: 'POST',
    body: '{}',
  });
});

document.querySelectorAll('.chip[data-mention]').forEach((chip) => {
  chip.addEventListener('click', () => {
    if (el.messageInput.disabled) return;
    const mention = chip.getAttribute('data-mention');
    const cur = el.messageInput.value;
    const prefix = cur && !cur.endsWith(' ') && !cur.endsWith('\n') ? ' ' : '';
    el.messageInput.value = `${cur}${prefix}${mention} `;
    el.messageInput.focus();
  });
});

el.messageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    el.messageForm.requestSubmit();
  }
});

el.messageForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.currentRoomId) return;
  const content = el.messageInput.value.trim();
  if (!content) return;
  el.messageInput.value = '';
  await api(`/api/rooms/${encodeURIComponent(state.currentRoomId)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content }),
  });
});

async function runSearch() {
  if (!state.currentRoomId) return;
  const q = el.searchInput.value.trim();
  if (!q) return;
  const data = await api(`/api/rooms/${encodeURIComponent(state.currentRoomId)}/search?q=${encodeURIComponent(q)}`);
  el.searchResults.replaceChildren();
  el.searchResults.hidden = false;
  el.clearSearchBtn.hidden = false;

  if (data.messages.length === 0 && data.events.length === 0) {
    el.searchResults.textContent = '未找到匹配的聊天记录或执行日志。';
    return;
  }
  for (const m of data.messages) {
    const div = document.createElement('div');
    div.className = 'search-hit';
    div.textContent = `[消息 ${formatTime(m.createdAt)}] ${m.sender}: ${m.content.slice(0, 180)}`;
    el.searchResults.appendChild(div);
  }
  for (const ev of data.events) {
    const div = document.createElement('div');
    div.className = 'search-hit';
    div.textContent = `[日志 ${formatTime(ev.createdAt)}] ${ev.agent} (${ev.eventType}): ${JSON.stringify(ev.payload).slice(0, 180)}`;
    el.searchResults.appendChild(div);
  }
}

el.searchBtn.addEventListener('click', () => void runSearch());
el.searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') void runSearch();
});
el.clearSearchBtn.addEventListener('click', () => {
  el.searchInput.value = '';
  el.searchResults.hidden = true;
  el.clearSearchBtn.hidden = true;
});

el.shutdownBtn.addEventListener('click', async () => {
  el.shutdownBtn.disabled = true;
  el.serverStatusText.textContent = '正在停止服务...';
  try {
    await api('/api/shutdown', { method: 'POST', body: '{}' });
    el.serverStatusText.textContent = '后台服务已关闭';
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
  } catch (err) {
    el.serverStatusText.textContent = err.message;
    el.shutdownBtn.disabled = false;
  }
});

async function bootstrap() {
  const health = await api('/api/health');
  state.defaultBrowseRoot = health.defaultBrowseRoot;
  state.rolePresets = health.rolePresets || [];
  state.modelSuggestions = health.modelSuggestions || { agy: [], codex: [], dsh: [] };
  if (health.modelCatalog) {
    state.modelCatalog = health.modelCatalog;
  }
  el.agentPresetSelect.replaceChildren();
  for (const preset of state.rolePresets) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = preset.label;
    el.agentPresetSelect.appendChild(opt);
  }
  await refreshRooms();
  renderTopbar();
  renderAgents();
  renderMentionChips();
  renderTimeline();
  if (state.rooms.length > 0) {
    await selectRoom(state.rooms[0].id);
  }
}

void bootstrap();
