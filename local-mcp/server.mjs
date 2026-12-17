#!/usr/bin/env node
// OnePagent local MCP server: lets the browser agent work on a local project
// folder without a sandbox. Zero dependencies (Node >= 18).
//
//   node local-mcp/server.mjs --root D:/code/my-project [--allow-shell [--shell bash|cmd|powershell]] [--read-only]
//
// Then in OnePagent → MCP → add server: type streamable_http,
// url http://127.0.0.1:8765/mcp, token = the one printed at startup.
//
// Security: binds 127.0.0.1 only; Bearer token required; Origin and Host are
// checked (blocks other websites and DNS rebinding); every path must resolve
// inside --root (symlinks included); shell is off unless --allow-shell, and then
// each command needs y/N confirmation in this terminal unless --no-confirm.

import http from 'node:http';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, execFile } from 'node:child_process';

// ── Config ──────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { origins: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v == null) die(`Missing value for ${a}`); return v; };
    if (a === '--root') out.root = next();
    else if (a === '--port') out.port = Number(next());
    else if (a === '--token') out.token = next();
    else if (a === '--origin') out.origins.push(next());
    else if (a === '--allow-shell') out.allowShell = true;
    else if (a === '--shell') out.shell = next();
    else if (a === '--no-confirm') out.noConfirm = true;
    else if (a === '--read-only') out.readOnly = true;
    else if (a === '-h' || a === '--help') { console.log(HELP); process.exit(0); }
    else die(`Unknown option: ${a}\n\n${HELP}`);
  }
  return out;
}
const HELP = `Usage: node local-mcp/server.mjs --root <dir> [options]
  --root <dir>      Project folder the agent may access (required)
  --port <n>        Port on 127.0.0.1 (default 8765)
  --token <t>       Bearer token (default: env ONEPAGENT_MCP_TOKEN or random)
  --origin <url>    Extra allowed browser origin (repeatable; "null" for file://)
  --allow-shell     Enable local_run_command
  --shell <s>       auto (default: Git Bash on Windows, bash elsewhere) | bash | cmd | powershell | <path>
  --no-confirm      Run shell commands without terminal confirmation (risky)
  --read-only       Disable write/edit tools`;
function die(msg) { console.error(msg); process.exit(1); }

const args = parseArgs(process.argv.slice(2));
if (!args.root) die(HELP);
const ROOT = fss.realpathSync(path.resolve(args.root));
if (!fss.statSync(ROOT).isDirectory()) die(`Not a directory: ${ROOT}`);
const PORT = Number.isInteger(args.port) && args.port > 0 ? args.port : 8765;
const TOKEN = args.token || process.env.ONEPAGENT_MCP_TOKEN || crypto.randomBytes(24).toString('hex');
const ALLOWED_ORIGINS = new Set(['https://onepagent.top', ...args.origins]);
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const IS_WIN = process.platform === 'win32';
const SHELL = resolveShell(args.shell || 'auto');
const MAX_BODY = 20 * 1024 * 1024;
const MAX_READ_CHARS = 200_000;
const MAX_CMD_OUTPUT = 200_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next']);
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// ── Path safety ─────────────────────────────────────────────────────
const norm = p => (IS_WIN ? p.toLowerCase() : p);
function isInsideRoot(p) {
  const rel = path.relative(norm(ROOT), norm(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
// Resolve a user path (relative to ROOT, or absolute inside ROOT). For paths
// that don't exist yet, the nearest existing ancestor is realpath'd so a
// symlinked parent can't escape ROOT.
async function resolveSafe(p, { mustExist = true } = {}) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('path is required');
  const raw = p.trim();
  let abs = path.resolve(ROOT, raw);
  // VFS-style "/src/a.js" (as OnePagent uses) means root-relative unless it is
  // already an absolute path inside ROOT.
  if (!isInsideRoot(abs) && /^[/\\]/.test(raw)) abs = path.resolve(ROOT, raw.replace(/^[/\\]+/, ''));
  let real;
  try { real = await fs.realpath(abs); }
  catch (e) {
    if (mustExist || e.code !== 'ENOENT') throw new Error(`Not found: ${p}`);
    let dir = path.dirname(abs);
    const tail = [path.basename(abs)];
    while (true) {
      try { real = path.join(await fs.realpath(dir), ...tail); break; }
      catch { if (path.dirname(dir) === dir) throw new Error(`Invalid path: ${p}`); tail.unshift(path.basename(dir)); dir = path.dirname(dir); }
    }
  }
  if (!isInsideRoot(real)) throw new Error(`Path is outside the project root: ${p}`);
  return real;
}
const relOut = abs => path.relative(ROOT, abs).split(path.sep).join('/') || '.';

// ── Helpers ─────────────────────────────────────────────────────────
function decodeOutput(buf) {
  const utf8 = buf.toString('utf8');
  if (IS_WIN && utf8.includes('\uFFFD')) { try { return new TextDecoder('gbk').decode(buf); } catch {} }
  return utf8;
}
function capText(text, max) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6), tail = max - head;
  return `${text.slice(0, head)}\n\n[... ${text.length - head - tail} chars omitted ...]\n\n${text.slice(-tail)}`;
}
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { const end = glob.indexOf('}', i); if (end < 0) { re += '\\{'; continue; } re += '(?:' + glob.slice(i + 1, end).split(',').map(s => s.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|') + ')'; i = end; }
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, IS_WIN ? 'i' : '');
}
async function* walk(dir) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) yield* walk(full); }
    else if (e.isFile()) yield full;
  }
}
async function looksBinary(file) {
  const fh = await fs.open(file, 'r');
  try { const { bytesRead, buffer } = await fh.read(Buffer.alloc(4096), 0, 4096, 0); return buffer.subarray(0, bytesRead).includes(0); }
  finally { await fh.close(); }
}

// Terminal confirmation, one prompt at a time.
let confirmChain = Promise.resolve();
function confirmInTerminal(question) {
  if (args.noConfirm) return Promise.resolve(true);
  if (!process.stdin.isTTY) return Promise.resolve(false);
  const p = confirmChain.then(() => new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`\n${question}\nAllow? [y/N] `, ans => { rl.close(); resolve(/^y(es)?$/i.test(ans.trim())); });
  }));
  confirmChain = p.catch(() => {});
  return p;
}
// Shell used by local_run_command. On Windows, System32/WindowsApps bash.exe are
// WSL launchers (a different filesystem), so Git Bash is located via git.exe.
function isFile(p) { try { return fss.statSync(p).isFile(); } catch { return false; } }
function findGitBash() {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .filter(d => !/\\windows\\system32|windowsapps/i.test(d));
  const cands = [];
  for (const d of dirs) if (isFile(path.join(d, 'git.exe'))) {
    const gitRoot = path.basename(path.dirname(d)).toLowerCase() === 'mingw64' ? path.resolve(d, '..', '..') : path.resolve(d, '..');
    cands.push(path.join(gitRoot, 'bin', 'bash.exe'), path.join(gitRoot, 'usr', 'bin', 'bash.exe'));
  }
  cands.push('C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe');
  if (process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'));
  for (const d of dirs) cands.push(path.join(d, 'bash.exe'));
  return cands.find(isFile) || null;
}
function resolveShell(choice) {
  const c = String(choice).toLowerCase();
  const bashLike = file => ({ label: `bash (${file})`, name: 'bash', file, args: cmd => ['-c', cmd] });
  if (c === 'cmd') return { label: 'cmd.exe', name: 'cmd.exe', file: null };
  if (c === 'powershell' || c === 'pwsh') return { label: c, name: 'PowerShell', file: c === 'pwsh' ? 'pwsh' : 'powershell.exe', args: cmd => ['-NoProfile', '-NonInteractive', '-Command', cmd] };
  if (c === 'auto' || c === 'bash' || c === 'sh') {
    if (IS_WIN) {
      const gitBash = findGitBash();
      if (gitBash) return bashLike(gitBash);
      if (c !== 'auto') die('Git Bash not found. Install Git for Windows or pass --shell <path-to-bash.exe>.');
      return { label: 'cmd.exe (Git Bash not found)', name: 'cmd.exe', file: null };
    }
    if (c === 'sh') return bashLike('/bin/sh');
    return bashLike(isFile('/bin/bash') ? '/bin/bash' : '/bin/sh');
  }
  if (!isFile(choice)) die(`Shell not found: ${choice}`);
  return bashLike(choice);
}
function killTree(child) {
  if (IS_WIN) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}

// ── Tools ───────────────────────────────────────────────────────────
const TOOLS = [
  {
    name: 'local_read_file',
    description: `Read a text file from the local project (root: ${ROOT}). Paths are relative to the root. Returns numbered lines; use offset/limit for large files.`,
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer', description: '1-based start line (default 1)' }, limit: { type: 'integer', description: 'Max lines (default 2000)' } }, required: ['path'] },
    async run({ path: p, offset = 1, limit = 2000 }) {
      const file = await resolveSafe(p);
      if ((await fs.stat(file)).isDirectory()) throw new Error(`${p} is a directory; use local_list_dir`);
      if (await looksBinary(file)) throw new Error(`${p} looks like a binary file`);
      const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/);
      const start = Math.max(1, offset | 0);
      const slice = lines.slice(start - 1, start - 1 + Math.max(1, limit | 0));
      const body = slice.map((l, i) => `${String(start + i).padStart(6)}\t${l}`).join('\n');
      const more = start - 1 + slice.length < lines.length ? `\n[${lines.length} lines total; continue with offset=${start + slice.length}]` : '';
      return capText(body, MAX_READ_CHARS) + more;
    },
  },
  {
    name: 'local_list_dir',
    description: 'List entries of a directory in the local project (default: root).',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Directory relative to root (default ".")' } } },
    async run({ path: p = '.' }) {
      const dir = await resolveSafe(p);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
      return entries.map(e => e.name + (e.isDirectory() ? '/' : '')).join('\n') || '(empty)';
    },
  },
  {
    name: 'local_glob',
    description: 'Find files by glob pattern (e.g. "src/**/*.ts", "**/*.{js,json}"). Skips .git, node_modules and build dirs.',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'Base directory (default root)' } }, required: ['pattern'] },
    async run({ pattern, path: p = '.' }) {
      const base = await resolveSafe(p);
      const re = globToRegExp(String(pattern).replace(/^\.\//, ''));
      const hits = [];
      for await (const f of walk(base)) {
        if (re.test(path.relative(base, f).split(path.sep).join('/'))) hits.push(relOut(f));
        if (hits.length >= 1000) { hits.push('[stopped at 1000 matches]'); break; }
      }
      return hits.join('\n') || 'No files matched.';
    },
  },
  {
    name: 'local_grep',
    description: 'Search file contents with a JavaScript regular expression. Returns path:line:text. Skips binary files, .git, node_modules and build dirs.',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'File or directory (default root)' }, glob: { type: 'string', description: 'Only files matching this glob, e.g. "**/*.py"' }, ignore_case: { type: 'boolean' }, max_results: { type: 'integer', description: 'Default 200' } }, required: ['pattern'] },
    async run({ pattern, path: p = '.', glob, ignore_case, max_results = 200 }) {
      const re = new RegExp(pattern, ignore_case ? 'i' : '');
      const base = await resolveSafe(p);
      const globRe = glob ? globToRegExp(glob) : null;
      const files = (await fs.stat(base)).isFile() ? [base] : walk(base);
      const out = [];
      const max = Math.max(1, Math.min(2000, max_results | 0));
      for await (const f of files) {
        if (globRe && !globRe.test(path.relative(base, f).split(path.sep).join('/'))) continue;
        try { if ((await fs.stat(f)).size > 5 * 1024 * 1024 || await looksBinary(f)) continue; } catch { continue; }
        const lines = (await fs.readFile(f, 'utf8')).split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) { out.push(`${relOut(f)}:${i + 1}:${lines[i].slice(0, 400)}`); if (out.length >= max) return out.join('\n') + `\n[stopped at ${max} matches]`; }
        }
      }
      return out.join('\n') || 'No matches.';
    },
  },
  {
    name: 'local_write_file',
    write: true,
    description: 'Create or overwrite a text file in the local project. Parent directories are created.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    async run({ path: p, content }) {
      if (typeof content !== 'string') throw new Error('content must be a string');
      const file = await resolveSafe(p, { mustExist: false });
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content, 'utf8');
      log(`write ${relOut(file)} (${Buffer.byteLength(content)} bytes)`);
      return `Wrote ${relOut(file)} (${Buffer.byteLength(content)} bytes)`;
    },
  },
  {
    name: 'local_edit_file',
    write: true,
    description: 'Replace an exact string in a local file. old_string must match exactly once unless replace_all is true.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['path', 'old_string', 'new_string'] },
    async run({ path: p, old_string, new_string, replace_all }) {
      if (!old_string) throw new Error('old_string must be non-empty');
      const file = await resolveSafe(p);
      const text = await fs.readFile(file, 'utf8');
      // Tolerate LF-vs-CRLF differences between the model's string and the file.
      const crlf = text.includes('\r\n');
      const fix = s => (crlf ? s.replace(/\r?\n/g, '\r\n') : s);
      const oldS = text.includes(old_string) ? old_string : fix(old_string);
      const count = text.split(oldS).length - 1;
      if (!count) throw new Error('old_string not found in file');
      if (count > 1 && !replace_all) throw new Error(`old_string matches ${count} times; add context or set replace_all`);
      const newS = oldS === old_string ? new_string : fix(new_string);
      await fs.writeFile(file, replace_all ? text.split(oldS).join(newS) : text.replace(oldS, () => newS), 'utf8');
      log(`edit ${relOut(file)} (${replace_all ? count : 1} replacement${count > 1 && replace_all ? 's' : ''})`);
      return `Edited ${relOut(file)} (${replace_all ? count : 1} replacement(s))`;
    },
  },
  {
    name: 'local_run_command',
    shell: true,
    write: true,
    description: `Run a ${SHELL.name} command in the local project${SHELL.name === 'bash' && IS_WIN ? ' (Git Bash on Windows: use POSIX syntax and /c/... or relative paths)' : ''}. The user may have to approve it in the server terminal. Returns exit code and combined output.`,
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string', description: 'Working directory relative to root (default root)' }, timeout_sec: { type: 'integer', description: 'Default 120, max 1800' } }, required: ['command'] },
    async run({ command, cwd = '.', timeout_sec = 120 }) {
      if (typeof command !== 'string' || !command.trim()) throw new Error('command is required');
      const dir = await resolveSafe(cwd);
      if (!(await confirmInTerminal(`[run] cwd=${relOut(dir)}\n  ${command}`))) {
        log(`denied: ${command}`);
        return 'Error: command was denied by the user (or no terminal is available for confirmation).';
      }
      log(`run: ${command}`);
      const timeoutMs = Math.max(1, Math.min(1800, timeout_sec | 0)) * 1000;
      return await new Promise(resolve => {
        const opts = { cwd: dir, windowsHide: true, detached: !IS_WIN, env: process.env };
        const child = SHELL.file ? spawn(SHELL.file, SHELL.args(command), opts) : spawn(command, { ...opts, shell: true });
        const chunks = [];
        let size = 0, timedOut = false;
        const onData = d => { if (size < MAX_CMD_OUTPUT * 4) { chunks.push(d); size += d.length; } };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
        child.on('error', e => { clearTimeout(timer); resolve(`Error: ${e.message}`); });
        child.on('close', code => {
          clearTimeout(timer);
          const text = capText(decodeOutput(Buffer.concat(chunks)), MAX_CMD_OUTPUT);
          resolve(`${timedOut ? `[timed out after ${timeoutMs / 1000}s]\n` : ''}[exit code ${code}]\n${text || '(no output)'}`);
        });
      });
    },
  },
].filter(t => (!t.shell || args.allowShell) && (!t.write || t.shell || !args.readOnly));

// ── MCP JSON-RPC ────────────────────────────────────────────────────
const sessions = new Set();
async function handleRpc(msg) {
  const { id, method, params = {} } = msg || {};
  const reply = result => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Invalid request');
  if (id === undefined) return null; // notification
  switch (method) {
    case 'initialize': {
      const v = PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0];
      return reply({ protocolVersion: v, capabilities: { tools: {} }, serverInfo: { name: 'onepagent-local', version: '1.0.0' }, instructions: `Local project root: ${ROOT}. All tool paths are relative to it.` });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS.find(t => t.name === params.name);
      if (!tool) return fail(-32602, `Unknown tool: ${params.name}`);
      try {
        const text = await tool.run(params.arguments || {});
        return reply({ content: [{ type: 'text', text: String(text) }] });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    default: return fail(-32601, `Method not found: ${method}`);
  }
}

// ── HTTP ────────────────────────────────────────────────────────────
function originAllowed(origin) { return !origin || ALLOWED_ORIGINS.has(origin) || LOCAL_ORIGIN_RE.test(origin); }
function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && originAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    res.setHeader('Access-Control-Max-Age', '600');
    // Chrome Private/Local Network Access preflight for https page → 127.0.0.1.
    if (req.headers['access-control-request-private-network']) res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
}
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(body == null ? '' : JSON.stringify(body));
}
function tokenOk(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return false;
  const a = Buffer.from(m[1].trim()), b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function log(text) { console.log(`[${new Date().toLocaleTimeString()}] ${text}`); }

const server = http.createServer(async (req, res) => {
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) return send(res, 403, { error: 'Host not allowed' });
  if (!originAllowed(req.headers.origin)) { log(`rejected origin ${req.headers.origin}`); return send(res, 403, { error: 'Origin not allowed' }); }
  setCors(req, res);
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (url.pathname !== '/mcp') return send(res, 404, { error: 'Not found; endpoint is /mcp' });
  if (!tokenOk(req)) return send(res, 401, { error: 'Missing or invalid Bearer token' });
  if (req.method === 'GET') return send(res, 405, { error: 'SSE stream not supported; use POST' }, { Allow: 'POST, DELETE' });
  if (req.method === 'DELETE') { sessions.delete(req.headers['mcp-session-id']); return send(res, 200, null); }
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });

  let size = 0;
  const chunks = [];
  try {
    for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(res, 413, { error: 'Body too large' }); chunks.push(c); }
  } catch { return; }
  let payload;
  try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }

  const batch = Array.isArray(payload) ? payload : [payload];
  const headers = {};
  if (batch.some(m => m?.method === 'initialize')) {
    const sid = crypto.randomUUID();
    sessions.add(sid);
    headers['Mcp-Session-Id'] = sid;
  }
  const results = (await Promise.all(batch.map(handleRpc))).filter(Boolean);
  if (!results.length) return send(res, 202, null, headers);
  send(res, 200, Array.isArray(payload) ? results : results[0], headers);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`OnePagent local MCP server
  URL:    http://127.0.0.1:${PORT}/mcp   (type: streamable_http)
  Token:  ${TOKEN}
  Root:   ${ROOT}
  Tools:  ${TOOLS.map(t => t.name).join(', ')}
  Shell:  ${args.allowShell ? `${SHELL.label}, ${args.noConfirm ? 'no confirmation' : 'confirm each command here'}` : 'off (--allow-shell to enable)'}
  Origins: ${[...ALLOWED_ORIGINS].join(', ')}, http://localhost:*, http://127.0.0.1:*`);
});
server.on('error', e => die(`Server error: ${e.message}`));
