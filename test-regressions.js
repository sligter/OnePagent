const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, 'onepagent.html'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
const slice = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));

async function testModelFetch() {
  let request;
  const context = {
    fetchWithRetry: async (url, options, retry) => {
      request = { url, options, retry };
      return { ok: true, json: async () => ({ data: [{ id: 'other' }, { id: 'gpt-new' }, { id: 'gpt-new' }] }) };
    },
    buildProviderApiUrl: (path, provider) => provider.endpoint + path,
    getProviderAuthHeaders: () => ({ Authorization: 'Bearer secret' }),
    Set,
  };
  vm.createContext(context);
  vm.runInContext(slice('async function requestProviderModelList', 'async function fetchModelList'), context);
  const models = await context.requestProviderModelList(
    { type: 'openai_compat', endpoint: 'https://models.test' },
    { retries: 2, filterOpenAiChat: true },
  );
  assert.deepEqual(Array.from(models), ['gpt-new']);
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.retry.retries, 2);

  const elements = {
    setStatus: { textContent: '' },
    setProvider: { value: 'openai_compat' },
    setEndpoint: { value: 'https://models.test' },
    setApiKey: { value: 'secret' },
    setAvailableModels: { innerHTML: '' },
  };
  const pending = [];
  const raceContext = {
    document: { getElementById: id => elements[id] },
    requestProviderModelList: () => new Promise(resolve => pending.push(resolve)),
    getCurrentSelectedModels: () => [],
    isAbortError: error => error?.name === 'AbortError',
    esc: value => value,
    AbortController, Set,
  };
  vm.createContext(raceContext);
  vm.runInContext('let _settingsModelFetchSeq = 0; let _settingsModelFetchController = null;\n'
    + slice('async function fetchModelsIntoSettings', 'function getCurrentSelectedModels'), raceContext);
  const stale = raceContext.fetchModelsIntoSettings();
  const fresh = raceContext.fetchModelsIntoSettings();
  pending[1](['fresh-model']);
  await fresh;
  pending[0](['stale-model']);
  await stale;
  assert.match(elements.setAvailableModels.innerHTML, /fresh-model/);
  assert.doesNotMatch(elements.setAvailableModels.innerHTML, /stale-model/);
}

async function testServiceWorkerBoundary() {
  const listeners = {};
  const context = {
    self: {
      location: new URL('https://app.test/sw.js'),
      registration: { navigationPreload: null },
      clients: { claim: async () => {} },
      skipWaiting() {},
      addEventListener(name, handler) { listeners[name] = handler; },
    },
    caches: { open: async () => ({ match: async () => new Response('cached'), put: async () => {} }), keys: async () => [] },
    fetch: async () => new Response('network'),
    URL, Set, Response,
  };
  vm.runInNewContext(sw, context);
  const dispatch = (request) => {
    let response;
    listeners.fetch({ request, respondWith(value) { response = value; } });
    return response;
  };
  assert.equal(dispatch(new Request('https://api.test/v1/models')), undefined);
  assert.equal(dispatch(new Request('https://app.test/logo.svg', { headers: { Authorization: 'Bearer x' } })), undefined);
  assert.ok(dispatch(new Request('https://app.test/logo.svg')));
  assert.ok(dispatch(new Request('https://cdn.bootcdn.net/ajax/libs/marked/11.1.1/marked.min.js')));
}

function testReasoningToolHistoryWithoutReasoningContent() {
  const context = {
    PROVIDER: 'openai_compat',
    API_MODEL: 'deepseek-reasoner',
    shouldKeepReasoningForModel: () => true,
    buildOpenAIUserContent: () => '',
    applyThinkingToRequestBody: body => body,
  };
  vm.createContext(context);
  vm.runInContext(slice('function assembleRequestBodyFromParts', 'function estimateContextPartTokens'), context);
  const body = context.assembleRequestBodyFromParts({
    systemPrompt: '',
    openaiTools: [],
    projectedMessages: [
      { role: 'user', content: 'build it' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'python3 build.py' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'WROTE output.html' }] },
    ],
  });
  assert.equal(body.messages[2].role, 'assistant');
  assert.equal(body.messages[2].tool_calls[0].id, 'call_1');
  assert.equal(body.messages[3].role, 'tool');
  assert.equal(body.messages[3].content, 'WROTE output.html');
}

async function testConcurrentToolUi() {
  const classes = new Set();
  const card = {
    dataset: { tool: 'Odd"] tool' },
    classList: {
      add: value => classes.add(value),
      remove: value => classes.delete(value),
      contains: value => classes.has(value),
    },
    _flashTimer: null,
  };
  let nextTimer = 0;
  const timers = new Map();
  const context = {
    currentRunContext: { convId: 'background' },
    visibleConvId: 'visible',
    isRunVisible: run => run?.convId === context.visibleConvId,
    document: { querySelectorAll: () => [card] },
    setTimeout: fn => { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id),
  };
  vm.createContext(context);
  vm.runInContext(slice('function flashTool', '// MESSAGE CONSTRUCTION'), context);

  context.flashTool(card.dataset.tool, context.currentRunContext);
  assert.equal(card.classList.contains('active'), false);
  assert.equal(timers.size, 0);

  const visibleRun = { convId: 'visible' };
  context.flashTool(card.dataset.tool, visibleRun);
  const firstTimer = card._flashTimer;
  context.flashTool(card.dataset.tool, visibleRun);
  assert.equal(card.classList.contains('active'), true);
  assert.equal(timers.has(firstTimer), false);
  timers.get(card._flashTimer)();
  assert.equal(card.classList.contains('active'), false);

  const toolUi = slice('function renderToolsGrid()', '// TOOL IMPLEMENTATIONS');
  const grid = { _html: '', writes: 0, set innerHTML(value) { this._html = value; this.writes++; }, get innerHTML() { return this._html; } };
  Object.assign(context, {
    allToolsAnthropic: [{ name: 'Read', description: 'read' }],
    disabledTools: new Set(),
    isToolVisibleInUi: () => true,
    document: { getElementById: () => grid },
    esc: value => value,
    iconHtml: value => value,
  });
  vm.runInContext(toolUi, context);
  context.currentRunContext = { convId: 'background' };
  context.renderToolsGrid();
  assert.equal(grid.writes, 0);
  context.currentRunContext = visibleRun;
  context.renderToolsGrid();
  assert.equal(grid.writes, 1);
  assert.match(grid.innerHTML, /toggleToolEnabled\(this\.dataset\.tool\)/);

  const switchBody = slice('async function switchConversation', 'async function deleteConversation');
  assert.match(switchBody, /renderPlanButton\(\);\s*renderRalphButton\(\);\s*rebuildToolDefs\(\);/);
  const executeBody = slice('async function executeTool', 'async function toolSkillManager');
  assert.ok(executeBody.indexOf('rebuildToolDefs(activeEntryId, { skipRender: true })') < executeBody.indexOf('flashTool(name, run)'));
  const planBody = slice('async function toolExitPlanMode', 'async function wsTestSearch');
  assert.ok(planBody.indexOf('const run = currentRunContext') < planBody.indexOf('await showPlanApprovalModal'));
  assert.ok(planBody.indexOf('activateConversationRun(run)') > planBody.indexOf('await showPlanApprovalModal'));
  assert.match(slice('function showHitlModal', 'function _closeHitlModal'), /if \(_hitlModalResolver\) return Promise\.resolve/);
}

async function testDaytonaReconcile() {
  const remoteWrap = slice('async function _remoteWrap', 'function _parseBoxLine');
  assert.ok(remoteWrap.indexOf('if (before.incomplete)') < remoteWrap.indexOf('syncVfsToRemote'));
  const listFiles = slice('async listFiles(', 'function _normalizeExecResult');
  assert.match(listFiles, /VFS_LIST_COMPLETE/);
  assert.doesNotMatch(listFiles, /\}\s*\|\s*head/);
  for (const [start, end] of [['async function toolReadRemote', 'async function toolWriteRemote'], ['async function toolEditRemote', 'async function toolRead(input)']]) {
    const body = slice(start, end);
    assert.ok(body.indexOf('_reconcileBeforeRemoteFileTool') < body.indexOf('_pushVfsToSandboxIfDirty'));
  }
  let tick = 10;
  const file = (content, modified = ++tick) => ({ type: 'file', content, modified });
  const rootWith = (path, content, modified) => {
    const root = { type: 'dir', children: {} };
    write(path, content, true, root, modified);
    return root;
  };
  const resolve = (path, root = context.vfs) => {
    if (path === '/') return root;
    let node = root;
    for (const part of path.slice(1).split('/')) node = node?.children?.[part];
    return node || null;
  };
  const write = (path, content, _skip, root = context.vfs, modified = ++tick) => {
    const parts = path.slice(1).split('/');
    const name = parts.pop();
    let node = root;
    for (const part of parts) node = node.children[part] ||= { type: 'dir', children: {} };
    node.children[name] = file(content, modified);
    return { ok: true };
  };
  const remove = (path, _skip, root = context.vfs) => {
    const parts = path.slice(1).split('/');
    const name = parts.pop();
    let node = root;
    for (const part of parts) node = node?.children?.[part];
    if (!node?.children?.[name]) return { error: 'not found' };
    delete node.children[name];
    return { ok: true };
  };
  const walk = (_base, callback, root = context.vfs) => {
    const visit = (node, path) => node.type === 'file'
      ? callback(path, node)
      : Object.entries(node.children || {}).forEach(([name, child]) => visit(child, path + '/' + name));
    visit(root, '');
  };
  let listed = [], remoteText = '', listingIncomplete = false, remoteReads = 0, remoteMutations = 0;
  const context = {
    window: { _daytonaSessions: {} },
    visibleConvId: 'other',
    document: { getElementById: () => null },
    vfs: rootWith('/other.txt', 'untouched', 1),
    vfsResolve: resolve,
    vfsWrite: write,
    vfsDelete: remove,
    vfsWalk: walk,
    vfsGetBinary: async () => null,
    vfsWriteBinary: async () => { throw new Error('unexpected binary'); },
    normPath: path => path,
    _unrefVfsSubtree() {},
    _looksLikeText: () => true,
    _shouldSkipSyncPath: () => false,
    _isDaytonaOutputsPath: path => path === '/outputs' || path.startsWith('/outputs/'),
    sandboxClient: {
      listFiles: async () => ({ files: listed, incomplete: listingIncomplete, queryTruncated: false }),
      readFile: async () => { remoteReads++; return new TextEncoder().encode(remoteText); },
      execShell: async () => { remoteMutations++; return { exitCode: 0 }; },
    },
    sandboxWorkspace: () => '/home/daytona',
    DAYTONA_SYNC_MAX_FILES: 2000,
    DAYTONA_SYNC_MAX_BYTES: 100 * 1024 * 1024,
    TextEncoder, TextDecoder, Date, Map, Set,
  };
  vm.createContext(context);
  vm.runInContext(slice('function _daytonaAncestorPaths', 'function _daytonaHeaders'), context);
  vm.runInContext(slice('function _vfsFingerprint', 'function _looksLikeText'), context);

  const session = (localFp, remoteMtime) => ({
    syncedIn: new Map(localFp == null ? [] : [['/src/a.txt', localFp]]),
    syncedOut: new Map(remoteMtime == null ? [] : [['/home/daytona/src/a.txt', remoteMtime]]),
  });
  let owner = rootWith('/src/a.txt', 'old', 1);
  context.window._daytonaSessions.c = session('t:3:1', 1);
  listed = [{ path: '/home/daytona/src/a.txt', size: 6, mtime: 2 }];
  remoteText = 'remote';
  await context.syncVfsFromRemote('c', owner);
  assert.equal(resolve('/src/a.txt', owner).content, 'remote');
  assert.equal(resolve('/other.txt', context.vfs).content, 'untouched');

  owner = rootWith('/src/a.txt', 'local-edit', 3);
  context.window._daytonaSessions.c = session('t:3:1', 1);
  const conflict = await context.syncVfsFromRemote('c', owner);
  assert.equal(resolve('/src/a.txt', owner).content, 'remote');
  assert.equal(resolve(conflict.conflicts[0].localCopy, owner).content, 'local-edit');

  owner = rootWith('/src/a.txt', 'local-edit', 3);
  context.window._daytonaSessions.c = session('t:3:1', 1);
  listed = [];
  const deletion = await context.syncVfsFromRemote('c', owner);
  assert.equal(resolve('/src/a.txt', owner), null);
  assert.equal(resolve(deletion.conflicts[0].localCopy, owner).content, 'local-edit');

  owner = rootWith('/src/a.txt', 'must-survive', 1);
  const incompleteSession = context.window._daytonaSessions.c = session('t:12:1', 1);
  listingIncomplete = true;
  listed = [{ path: '/home/daytona/src/a.txt', size: 6, mtime: 2 }];
  const readsBeforeIncomplete = remoteReads;
  const mutationsBeforeIncomplete = remoteMutations;
  const incomplete = await context.syncVfsFromRemote('c', owner);
  assert.equal(incomplete.incomplete, true);
  assert.equal(resolve('/src/a.txt', owner).content, 'must-survive');
  assert.equal(incompleteSession.syncedIn.has('/src/a.txt'), true);
  assert.equal(remoteReads, readsBeforeIncomplete);
  assert.equal(remoteMutations, mutationsBeforeIncomplete);

  owner = rootWith('/outputs/collision/keep.txt', 'keep', 4);
  context.window._daytonaSessions.c = session(null, null);
  listed = [{ path: '/home/daytona/outputs/collision', size: 11, mtime: 2 }];
  const mutationsBeforeIncompleteConflict = remoteMutations;
  const incompleteConflict = await context.syncVfsFromRemote('c', owner);
  assert.equal(incompleteConflict.incomplete, true);
  assert.equal(resolve('/outputs/collision/keep.txt', owner).content, 'keep');
  assert.equal(remoteMutations, mutationsBeforeIncompleteConflict);
  listingIncomplete = false;

  owner = rootWith('/outputs/a', 'old', 1);
  context.window._daytonaSessions.c = {
    syncedIn: new Map([['/outputs/a', 't:3:1']]),
    syncedOut: new Map([['/home/daytona/outputs/a', 1]]),
  };
  listed = [{ path: '/home/daytona/outputs/a/b.txt', size: 5, mtime: 2 }];
  remoteText = 'child';
  const cleanTypeFlip = await context.syncVfsFromRemote('c', owner);
  assert.equal(resolve('/outputs/a', owner).type, 'dir');
  assert.equal(resolve('/outputs/a/b.txt', owner).content, 'child');
  assert.ok(cleanTypeFlip.deletedPaths.includes('/outputs/a'));
  assert.ok(cleanTypeFlip.changedPaths.includes('/outputs/a/b.txt'));

  owner = rootWith('/outputs/a', 'local-edit', 3);
  context.window._daytonaSessions.c = {
    syncedIn: new Map([['/outputs/a', 't:3:1']]),
    syncedOut: new Map([['/home/daytona/outputs/a', 1]]),
  };
  const dirtyTypeFlip = await context.syncVfsFromRemote('c', owner);
  const localCopy = dirtyTypeFlip.conflicts.find(item => item.path === '/outputs/a').localCopy;
  assert.equal(resolve('/outputs/a/b.txt', owner).content, 'child');
  assert.equal(resolve(localCopy, owner).content, 'local-edit');
  assert.ok(dirtyTypeFlip.deletedPaths.includes('/outputs/a'));
  assert.ok(dirtyTypeFlip.changedPaths.includes(localCopy));

  owner = rootWith('/outputs/collision/keep.txt', 'keep', 4);
  context.window._daytonaSessions.c = session(null, null);
  listed = [{ path: '/home/daytona/outputs/collision', size: 11, mtime: 2 }];
  remoteText = 'remote-file';
  const typeConflict = await context.syncVfsFromRemote('c', owner);
  assert.equal(resolve('/outputs/collision', owner).type, 'dir');
  assert.equal(resolve('/outputs/collision/keep.txt', owner).content, 'keep');
  assert.equal(resolve(typeConflict.conflicts[0].remoteCopy, owner).content, 'remote-file');

  owner = rootWith('/src/dir/keep.txt', 'keep', 4);
  const ancestorSession = context.window._daytonaSessions.c = {
    syncedIn: new Map([['/src/dir/keep.txt', 't:4:4']]),
    syncedOut: new Map([['/home/daytona/src/dir/keep.txt', 1]]),
  };
  listed = [{ path: '/home/daytona/src/dir', size: 11, mtime: 2 }];
  const ancestorConflict = await context.syncVfsFromRemote('c', owner);
  assert.equal(resolve('/src/dir/keep.txt', owner).content, 'keep');
  assert.equal(resolve(ancestorConflict.conflicts[0].remoteCopy, owner).content, 'remote-file');
  assert.equal(ancestorSession.syncedIn.has('/src/dir/keep.txt'), false);

  owner = rootWith('/src/a.txt/keep.txt', 'keep', 4);
  const directorySession = context.window._daytonaSessions.c = {
    syncedIn: new Map([['/src/a.txt', 't:3:1'], ['/src/a.txt/keep.txt', 't:4:4']]),
    syncedOut: new Map([['/home/daytona/src/a.txt', 1], ['/home/daytona/src/a.txt/keep.txt', 1]]),
  };
  listed = [];
  await context.syncVfsFromRemote('c', owner);
  assert.equal(resolve('/src/a.txt/keep.txt', owner).content, 'keep');
  assert.equal(directorySession.syncedIn.has('/src/a.txt/keep.txt'), false);

  owner = { type: 'dir', children: {} };
  context.window._daytonaSessions.c = session(null, null);
  listed = [
    { path: '/home/daytona/tmp/hidden.txt', size: 1, mtime: 1 },
    { path: '/home/daytona/outputs/new.txt', size: 1, mtime: 1 },
  ];
  remoteText = 'x';
  await context.syncVfsFromRemote('c', owner);
  assert.equal(resolve('/tmp/hidden.txt', owner), null);
  assert.equal(resolve('/outputs/new.txt', owner).content, 'x');
}

function testCompactionRegion() {
  const context = { estimateSessionEntryTokens: e => e.cost || 1 };
  vm.createContext(context);
  vm.runInContext(slice('function selectRecentEntriesByTokenBudget', 'async function compactMemory'), context);
  const m = (id, extra = {}) => ({ id, type: 'message', role: 'user', content: id, ...extra });
  const ids = list => Array.from(list, e => e.id);

  let r = context.selectCompactionRegion([m('a'), m('b')]);
  assert.equal(r.previousSummary, '');
  assert.deepEqual(ids(r.entries), ['a', 'b']);

  // Second compaction starts at the previous kept tail and carries the old summary.
  r = context.selectCompactionRegion([m('a'), m('b'), m('c'), { id: 'k', type: 'compaction', summary: 'S1', firstKeptEntryId: 'b' }, m('d')]);
  assert.equal(r.previousSummary, 'S1');
  assert.deepEqual(ids(r.entries), ['b', 'c', 'd']);

  // A manual reset must not let pre-reset history back in.
  r = context.selectCompactionRegion([m('a'), m('b'), { id: 'k', type: 'compaction', summary: 'reset', firstKeptEntryId: null, trigger: 'manual_reset' }, m('c')]);
  assert.equal(r.previousSummary, '');
  assert.deepEqual(ids(r.entries), ['c']);

  // A pulled-in tool pair keeps the tail contiguous (no entry both summarized and kept).
  const entries = [
    m('u0'),
    m('t', { role: 'assistant', content: [{ type: 'tool_use', id: 'x' }] }),
    m('big', { cost: 100 }),
    { id: 'res', type: 'tool_result', content: [{ type: 'tool_result', tool_use_id: 'x' }] },
    m('last'),
  ];
  assert.deepEqual(ids(context.selectRecentEntriesByTokenBudget(entries, 10).keptEntries), ['t', 'big', 'res', 'last']);
}

function testToolResultCap() {
  const context = { getEffectiveContextWindowTokens: () => 100000, TOOL_RESULT_MAX_TOKENS: 12000, TOOL_RESULT_MAX_WINDOW_RATIO: 0.15 };
  vm.createContext(context);
  vm.runInContext(slice('function formatTokenCount', 'function extractTokenDetailCount'), context);
  vm.runInContext(slice('function estimateTokenCountFromText', 'function estimateOpenAIRequestTokens'), context);
  vm.runInContext(slice('function truncateMiddleText', 'function compactLargeToolResultContent'), context);
  assert.equal(context.capToolResultForModel('small'), 'small');
  const big = 'HEAD' + 'x'.repeat(400000) + 'TAIL';
  const capped = context.capToolResultForModel(big);
  assert.ok(capped.startsWith('[Output truncated for context'));
  assert.ok(capped.includes('HEAD') && capped.endsWith('TAIL'));
  assert.ok(context.estimateTokenCountFromText(capped) <= 12000 + 200);
  const blocks = context.capToolResultForModel([{ type: 'text', text: big }, { type: 'image', source: { data: 'x'.repeat(400000) } }]);
  assert.ok(blocks[0].text.length < big.length);
  assert.equal(blocks[1].source.data.length, 400000);
  // Small context windows get a proportionally smaller cap.
  context.getEffectiveContextWindowTokens = () => 20000;
  assert.ok(context.estimateTokenCountFromText(context.capToolResultForModel(big)) <= 3000 + 200);
}

function testImageTokenEstimate() {
  const context = { atob, Uint8Array };
  vm.createContext(context);
  vm.runInContext(slice('function rememberBoundedMapValue', 'function genEntryId'), context);
  vm.runInContext(slice('const IMAGE_TOKENS_FALLBACK', 'function estimateOpenAIRequestTokens'), context);
  const b64 = bytes => Buffer.from(bytes).toString('base64');
  const png = (w, h) => { const b = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
  const est = data => context.estimateImageBlockTokens({ type: 'image', source: { data } });
  assert.equal(est(b64(png(800, 600))), 640);
  assert.equal(est(b64(png(4000, 4000))), 1600); // capped after fitting to 1568px
  assert.equal(context.estimateImageBlockTokens({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64(png(300, 200)) } }), 80);
  // JPEG whose SOF0 sits after a ~60KB APP1 (EXIF) segment.
  const app1 = Buffer.alloc(60000); app1.writeUInt16BE(60000, 0);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20]); // 800x600
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), app1, sof, Buffer.alloc(16)]);
  assert.equal(est(b64(jpeg)), 640);
  assert.equal(est(b64(Buffer.from('not an image'))), 1600);
  assert.equal(context.estimateImageBlockTokens({ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }), 1600);
}

function testAutoCompactCooldown() {
  const context = { CONTEXT_AUTO_COMPACT_MIN_GROWTH_RATIO: 0.10 };
  vm.createContext(context);
  vm.runInContext(slice('function getAutoCompactCooldown', 'async function checkAndCompact'), context);
  const snap = total => ({ totalEstimatedTokens: total, effectiveContextTokens: 100000 });
  const msg = { type: 'message' };
  // No prior compaction, or a reset/legacy compaction without tokensAfter: no cooldown.
  assert.equal(context.getAutoCompactCooldown([msg], snap(90000)), null);
  assert.equal(context.getAutoCompactCooldown([{ type: 'compaction', trigger: 'manual_reset' }, msg], snap(90000)), null);
  // Overhead-dominated: compaction left 80k, now 85k (< +10k) → skip.
  const cd = context.getAutoCompactCooldown([{ type: 'compaction', tokensAfter: 80000 }, msg], snap(85000));
  assert.equal(cd.growth, 5000);
  assert.equal(cd.minGrowth, 10000);
  // Enough growth since last compaction → allow.
  assert.equal(context.getAutoCompactCooldown([{ type: 'compaction', tokensAfter: 80000 }, msg], snap(91000)), null);
  // Only the latest compaction counts.
  assert.equal(context.getAutoCompactCooldown([{ type: 'compaction', tokensAfter: 10000 }, { type: 'compaction', tokensAfter: 84000 }], snap(90000)).growth, 6000);
}

async function testSandboxDispatcher() {
  const calls = [];
  const provider = name => ({
    async ensureSandbox(convId) { calls.push(name + ':ensure'); context.window._daytonaSessions[convId] ||= { platform: name === 'daytona' ? undefined : name, sandboxId: name + '-1' }; return name + '-1'; },
    async destroy(convId) { calls.push(name + ':destroy'); delete context.window._daytonaSessions[convId]; },
    async execShell(convId, cmd, opts) { calls.push(name + ':exec:' + cmd + ':' + (opts.cwd || '')); return { stdout: '', stderr: '', exitCode: 0 }; },
  });
  let platform = 'daytona';
  const context = {
    window: { _daytonaSessions: {} },
    getSandboxConfig: () => ({ platform }),
    DAYTONA_WORKSPACE: '/home/daytona', E2B_WORKSPACE: '/home/user', DAYTONA_OUTPUTS_VFS_PREFIX: '/outputs',
    DAYTONA_SYNC_MAX_FILES: 2000, _daytonaShellQuote: v => `'${v}'`, _daytonaAncestorPaths: () => new Set(),
    _isDaytonaOutputsPath: () => false, _shouldSkipSyncPath: () => false, Date, Math, Set, Promise,
  };
  vm.createContext(context);
  vm.runInContext(slice('// ── Sandbox dispatcher', 'function _normalizeExecResult') + '\nglobalThis.sandboxClient = sandboxClient; globalThis.sandboxWorkspace = sandboxWorkspace;', context);
  context.daytonaClient = provider('daytona');
  context.e2bClient = provider('e2b');
  vm.runInContext('daytonaClient = globalThis.daytonaClient; e2bClient = globalThis.e2bClient;', context);
  const sc = context.sandboxClient;
  await sc.execShell('c', 'ls');
  assert.deepEqual(calls.splice(0), ['daytona:ensure', 'daytona:exec:ls:']);
  assert.equal(context.sandboxWorkspace(), '/home/daytona');
  // Switching platform kills the Daytona sandbox before creating an E2B one.
  platform = 'e2b';
  assert.equal(context.sandboxWorkspace(), '/home/user');
  await sc.execShell('c', 'pwd');
  assert.deepEqual(calls.splice(0), ['daytona:destroy', 'e2b:ensure', 'e2b:exec:pwd:']);
  // The neutral file listing runs through the active provider in its workspace.
  await sc.listFiles('c', []);
  assert.equal(calls.filter(x => x.startsWith('e2b:exec:')).length, 1);
  assert.ok(calls.find(x => x.startsWith('e2b:exec:')).endsWith(':/home/user'));
  calls.length = 0;
  await sc.destroyAll();
  assert.deepEqual(calls, ['e2b:destroy']);
}

function testRemoteSandboxHidesRuntimeTools() {
  let remote = false;
  const names = ['Bash', 'Read', 'PythonExec', 'JSExec', 'NodeExec', 'VfsToPyodide', 'PyodideToVfs', 'Off'];
  const context = {
    isRemoteSandbox: () => remote,
    disabledTools: new Set(['Off']),
    allToolsAnthropic: names.map(name => ({ name })),
    allToolsOpenAI: names.map(name => ({ type: 'function', function: { name } })),
    memIsEnabled: () => true,
    SUB_AGENT_ALLOWED_TOOLS: ['Read'],
    Set,
  };
  vm.createContext(context);
  vm.runInContext(slice('const REMOTE_SANDBOX_HIDDEN_TOOLS', 'function rebuildToolDefs'), context);
  vm.runInContext(slice('function getSubAgentAllowedToolNames', 'function getSubAgentSystemPrompt'), context);
  const a = () => Array.from(context.getEnabledToolsAnthropic(), t => t.name);
  const o = () => Array.from(context.getEnabledToolsOpenAI(), t => t.function.name);
  assert.deepEqual(a(), ['Bash', 'Read', 'PythonExec', 'JSExec', 'NodeExec', 'VfsToPyodide', 'PyodideToVfs']);
  remote = true;
  assert.deepEqual(a(), ['Bash', 'Read']);
  assert.deepEqual(o(), ['Bash', 'Read']);
  const role = { allowedTools: ['Bash', 'PythonExec', 'NodeExec', 'Read'] };
  assert.deepEqual(Array.from(context.getSubAgentAllowedToolNames(role)), ['Bash', 'Read']);
  remote = false;
  assert.deepEqual(Array.from(context.getSubAgentAllowedToolNames(role)), ['Bash', 'PythonExec', 'NodeExec', 'Read']);
}

Promise.all([testRemoteSandboxHidesRuntimeTools(), testSandboxDispatcher(), testAutoCompactCooldown(), testImageTokenEstimate(), testToolResultCap(), testCompactionRegion(), testModelFetch(), testServiceWorkerBoundary(), testDaytonaReconcile(), testReasoningToolHistoryWithoutReasoningContent(), testConcurrentToolUi()])
  .then(() => console.log('regressions: ok'))
  .catch((error) => { console.error(error); process.exitCode = 1; });
