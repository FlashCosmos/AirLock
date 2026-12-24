// Airlock
// Polls ~/.claude/airlock/requests/*.json and performs one of these actions:
//   { "action": "open",  "cwd": "<folder>", "session": "<id>"?, "prompt": "<text>"?, "send": true?, "effort": "<level>"?, "pin": true? }
//       with "send": true and a prompt, the companion "Airlock Send" presses Send in the new tab.
//       "effort" (low|medium|high|xhigh|max) starts the new tab at that effort level: Airlock adds
//       CLAUDE_CODE_EFFORT_LEVEL to claudeCode.environmentVariables until the tab's session has
//       started, then puts the setting back exactly as it was (removed again if it wasn't set).
//       A new tab's response includes its `session` id and `name` (as ListAgents shows it).
//       "pin": true pins the tab once it is open.
//   { "action": "pin",   "cwd": "<folder>", "session": "<id>" }   (and "unpin")
//       pins that session's tab, then goes back to the tab you were on.
//   { "action": "close", "cwd": "<folder>", "session": "<id>" }
//   { "action": "list",  "cwd": "<folder>" }
//   { "action": "title", "cwd": "<folder>", "session": "<id>", "name": "<title>" }
//       names the session in Claude's session history; Airlock keeps the title line near the end
//       of the transcript so the history keeps finding it.
//   { "action": "start", "cwd": "<folder>", "prompt": "<task>", "open": true? }
//       one-shot headless run with the Claude CLI bundled in the Claude Code extension.
//       Not for handoffs: open a blank tab and brief it with SendMessage instead (see README).
// Only the VS Code window whose workspace contains `cwd` claims a request.
// "close" only ever closes a Claude Code conversation tab (webview claudeVSCodePanel), and only the
// one the Claude extension brings forward for that session; it never picks a tab by its label.
// The result is written to ~/.claude/airlock/responses/<same name>.json.

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(os.homedir(), '.claude', 'airlock');
const REQ = path.join(ROOT, 'requests');
const RES = path.join(ROOT, 'responses');
const RUNS = path.join(ROOT, 'runs');
const POLL_MS = 750;
const MAX_AGE_MS = 60_000; // ignore stale requests
const CLAUDE_VIEW = 'claudeVSCodePanel';

let log;
let busy = false;

function norm(p) {
  let r = path.resolve(p);
  try { r = fs.realpathSync.native(r); } catch {} // e.g. macOS /tmp -> /private/tmp
  r = r.replace(/[\\/]+$/, '');
  // Windows and default macOS volumes are case-insensitive.
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
}

function ownsCwd(cwd) {
  if (!cwd) return false;
  const c = norm(cwd);
  return (vscode.workspace.workspaceFolders || []).some((f) => {
    if (f.uri.scheme !== 'file' && f.uri.scheme !== 'vscode-remote') return false;
    const w = norm(f.uri.fsPath);
    return c === w || c.startsWith(w + path.sep);
  });
}

function isClaudeTab(tab) {
  const input = tab && tab.input;
  return !!input && input instanceof vscode.TabInputWebview && String(input.viewType).endsWith(CLAUDE_VIEW);
}

function activeClaudeTab() {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  return isClaudeTab(tab) ? tab : undefined;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Claude's config folders. Sessions get CLAUDE_CONFIG_DIR from the Claude extension's
// environmentVariables setting or from VS Code's own environment (e.g. an account rotator);
// without either it is ~/.claude. Returns the existing `sub` folders of all of them, deduplicated
// (a rotator may link its folders back to ~/.claude).
function expandHome(p) { return p.replace(/^~(?=$|[\\/])/, os.homedir()); }

function claudeSubdirs(sub) {
  const fromSetting = envEntries(vscode.workspace.getConfiguration('claudeCode').get('environmentVariables'))
    .find((e) => e.name === 'CLAUDE_CONFIG_DIR');
  const roots = [fromSetting && fromSetting.value && expandHome(fromSetting.value), process.env.CLAUDE_CONFIG_DIR, path.join(os.homedir(), '.claude')];
  const out = []; const seen = new Set();
  for (const r of roots) {
    if (!r) continue;
    const d = path.join(r, sub);
    if (!fs.existsSync(d)) continue;
    const k = norm(d);
    if (!seen.has(k)) { seen.add(k); out.push(d); }
  }
  return out;
}

// Running Claude sessions register in <config>/sessions/<pid>.json (sessionId, cwd, startedAt, name).
function readRegistry() {
  const out = [];
  for (const dir of claudeSubdirs('sessions')) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { continue; }
    for (const f of files) {
      try { const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (s && s.sessionId) out.push(s); } catch {}
    }
  }
  return out;
}

function registryIds() { return new Set(readRegistry().map((s) => s.sessionId)); }

// Sessions this window's Claude extension started since `since` that weren't registered before.
function newTabSessions(since, before) {
  return readRegistry().filter((s) => !before.has(s.sessionId) && (s.startedAt || 0) >= since - 2000
    && String(s.entrypoint || '').includes('vscode') && s.cwd && ownsCwd(s.cwd));
}

async function waitNewTabSession(since, before, ms, stop) {
  for (let t = Date.now(); Date.now() - t < ms; ) {
    const found = newTabSessions(since, before);
    if (found.length === 1) return found[0];
    if (found.length > 1 || (stop && stop())) return undefined; // never guess between two new tabs
    await sleep(300);
  }
  return undefined;
}

async function doOpen(req) {
  const effort = req.effort === undefined || req.effort === null || req.effort === '' ? undefined : String(req.effort).toLowerCase();
  if (effort === undefined) return openTab(req);
  if (!EFFORTS.includes(effort)) return { ok: false, error: 'effort must be one of: ' + EFFORTS.join(', '), tabs: listTabs() };
  if (req.session) return { ok: false, error: 'effort only applies to a new tab; leave out session', tabs: listTabs() };
  if (req.send && req.prompt && !(await autoSendAvailable())) return openTab(req); // reports the error, opens nothing
  return withEffort(effort, req);
}

// ---- pinning ----
// VS Code has no API to pin a given tab: its pin commands act on the active tab.
async function setPinned(tab, pinned) {
  if (tab.isPinned === pinned) return true;
  if (activeClaudeTab() !== tab) return false; // never pin whatever the user switched to
  await vscode.commands.executeCommand(pinned ? 'workbench.action.pinEditor' : 'workbench.action.unpinEditor');
  for (let i = 0; i < 20 && tab.isPinned !== pinned; i++) await sleep(50);
  return tab.isPinned === pinned;
}

// For "open" with "pin": adds the outcome to the response.
async function pinResult(req, tab) {
  if (!req.pin) return {};
  const pinned = !!tab && await setPinned(tab, true);
  return pinned ? { pinned } : { pinned, pinWarning: 'the tab is open but was not pinned (it was no longer the active tab); send a "pin" request with its session id' };
}

// Focus the session's tab and return it. The Claude extension may still be bringing it forward when
// its command returns, so if the active tab hasn't changed, give it a moment before trusting it.
async function revealSession(session) {
  const was = activeClaudeTab();
  await vscode.commands.executeCommand('claude-vscode.primaryEditor.open', session, undefined);
  for (let i = 0; i < 10; i++) { await sleep(150); const t = activeClaudeTab(); if (t && t !== was) return t; }
  return activeClaudeTab();
}

const GROUP_ORDINALS = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'];

async function activateTab(tab) {
  const group = vscode.window.tabGroups.all.find((g) => g.tabs.includes(tab));
  const ordinal = group && GROUP_ORDINALS[group.viewColumn - 1];
  if (!ordinal) return;
  if (!group.isActive) await vscode.commands.executeCommand(`workbench.action.focus${ordinal}EditorGroup`);
  if (!tab.isActive) await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', group.tabs.indexOf(tab));
}

async function doPin(req, pinned) {
  if (!req.session) return { ok: false, error: req.action + ' needs a session id', tabs: listTabs() };
  const previous = vscode.window.tabGroups.activeTabGroup.activeTab;
  const before = new Set(claudeTabs());
  const tab = await revealSession(req.session);
  if (!tab) return { ok: false, error: 'active tab after reveal is not a Claude tab; nothing changed', tabs: listTabs() };
  const done = await setPinned(tab, pinned);
  if (previous && previous !== tab) await activateTab(previous);
  const result = { ok: done, pinned: tab.isPinned, label: tab.label, openedTab: !before.has(tab), tabs: listTabs() };
  if (!done) result.error = 'the tab did not stay active long enough to ' + req.action + ' it; try again';
  return result;
}

async function openTab(req) {
  if (req.send && req.prompt && !req.session) return doOpenAndSend(req);
  if (req.session && req.pin) {
    const tab = await revealSession(req.session);
    return { ok: true, ...(await pinResult(req, tab)), tabs: listTabs() };
  }
  const since = Date.now();
  const beforeTabs = new Set(claudeTabs());
  const before = registryIds();
  await vscode.commands.executeCommand('claude-vscode.primaryEditor.open', req.session || undefined, req.prompt || undefined);
  await sleep(1000);
  if (req.session) return { ok: true, tabs: listTabs() };
  const added = claudeTabs().filter((t) => !beforeTabs.has(t));
  const pin = await pinResult(req, added.length === 1 ? added[0] : undefined);
  const s = await waitNewTabSession(since, before, 8000);
  return { ok: true, ...pin, session: s && s.sessionId, name: s && s.name, tabs: listTabs() };
}

// ---- effort for a new tab ----
// The Claude extension reads claudeCode.environmentVariables (scope: machine, so the user-level value)
// each time it starts a session. Airlock adds CLAUDE_CODE_EFFORT_LEVEL there, opens the tab, waits until
// the tab's session is registered, and restores the setting. A lock file serializes this across VS Code
// windows and lets a later window restore the setting if this one died midway.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_VAR = 'CLAUDE_CODE_EFFORT_LEVEL';
const EFFORT_LOCK = path.join(ROOT, 'effort-pending.json');
const EFFORT_WAIT_MS = 30_000;
const EFFORT_STALE_MS = 120_000;

function envEntries(v) {
  if (Array.isArray(v)) return v.filter((e) => e && typeof e === 'object' && typeof e.name === 'string');
  if (v && typeof v === 'object') return Object.entries(v).map(([name, value]) => ({ name, value }));
  return [];
}

function withEffortVar(original, level) {
  if (original && typeof original === 'object' && !Array.isArray(original)) return { ...original, [EFFORT_VAR]: level };
  return [...envEntries(original).filter((e) => e.name !== EFFORT_VAR), { name: EFFORT_VAR, value: level }];
}

const envConfig = () => vscode.workspace.getConfiguration('claudeCode');
const userEnvValue = () => (envConfig().inspect('environmentVariables') || {}).globalValue;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Put the setting back. If someone changed it meanwhile, only take Airlock's entry out of their value.
async function restoreEffortEnv(rec) {
  const current = userEnvValue();
  const hadSame = envEntries(rec.original).some((e) => e.name === EFFORT_VAR && String(e.value) === rec.level);
  let value;
  if (same(current, rec.applied)) value = rec.hadValue ? rec.original : undefined;
  else if (hadSame) value = current; // the user's own entry: nothing of Airlock's to take out
  else if (Array.isArray(current)) value = current.filter((e) => !(e && e.name === EFFORT_VAR && e.value === rec.level));
  else if (current && typeof current === 'object') { value = { ...current }; if (value[EFFORT_VAR] === rec.level) delete value[EFFORT_VAR]; }
  else value = current;
  if (!rec.hadValue && value !== undefined && envEntries(value).length === 0) value = undefined;
  if (!same(value, current)) await envConfig().update('environmentVariables', value, vscode.ConfigurationTarget.Global);
}

function readLock() { try { return JSON.parse(fs.readFileSync(EFFORT_LOCK, 'utf8')); } catch { return undefined; } }

// A lock left by a window that died midway: restore its setting and remove it.
async function recoverStaleEffort() {
  let st;
  try { st = fs.statSync(EFFORT_LOCK); } catch { return; }
  if (Date.now() - st.mtimeMs < EFFORT_STALE_MS) return;
  const rec = readLock();
  try { if (rec && rec.applied !== undefined) await restoreEffortEnv(rec); } catch (e) { log.appendLine('could not restore effort setting: ' + e); return; }
  try { fs.unlinkSync(EFFORT_LOCK); } catch {}
  log.appendLine(`${new Date().toISOString()} restored claudeCode.environmentVariables left by window ${rec && rec.pid}`);
}

async function takeEffortLock() {
  for (let t = Date.now(); Date.now() - t < 45_000; ) {
    await recoverStaleEffort();
    try { fs.writeFileSync(EFFORT_LOCK, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' }); return true; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    await sleep(500);
  }
  return false;
}

async function withEffort(level, req) {
  if (!(await takeEffortLock())) return { ok: false, error: 'another VS Code window is opening a tab with an effort level; try again', tabs: listTabs() };
  let rec;
  let opening;
  let started;
  try {
    const original = userEnvValue();
    rec = { pid: process.pid, at: Date.now(), level, hadValue: original !== undefined, original, applied: withEffortVar(original, level) };
    fs.writeFileSync(EFFORT_LOCK, JSON.stringify(rec)); // written before the change, so a crash can be undone
    try { await envConfig().update('environmentVariables', rec.applied, vscode.ConfigurationTarget.Global); }
    catch (e) { rec = undefined; return { ok: false, error: 'could not set claudeCode.environmentVariables: ' + String(e && e.message || e), tabs: listTabs() }; }
    const since = Date.now();
    const before = registryIds();
    let done = false;
    opening = openTab(req).finally(() => { done = true; });
    opening.catch(() => {});
    started = await waitNewTabSession(since, before, EFFORT_WAIT_MS, () => done && !newTabSessions(since, before).length);
  } finally {
    try { if (rec) await restoreEffortEnv(rec); } catch (e) { log.appendLine('could not restore effort setting: ' + e); }
    try { fs.unlinkSync(EFFORT_LOCK); } catch {}
  }
  const result = await opening;
  result.effort = level;
  result.effortApplied = !!started;
  if (started) { result.session = result.session || started.sessionId; result.name = result.name || started.name; }
  else result.effortWarning = 'could not tell which session the new tab started, so the effort level may not have applied';
  return result;
}

// Open a new Claude tab with `prompt` pre-filled, then have the "Airlock Send" companion press its
// Send button. The companion runs on the machine where the VS Code window is (also in Remote-SSH
// and tunnel windows); the Claude extension itself has no auto-send, and keypresses don't reach it.
async function pressSend(tabLabel) {
  try {
    const r = await vscode.commands.executeCommand('airlockSend.press', { tabLabel, workspaceName: vscode.workspace.name || '', sendLabel: 'Send message' });
    return r || { sent: false, error: 'Airlock Send returned nothing' };
  } catch (e) {
    return { sent: false, error: 'Airlock Send companion not installed on this computer (' + String(e && e.message || e).slice(0, 120) + ')' };
  }
}

function findNewSession(prompt, since) {
  const snippet = JSON.stringify(prompt.slice(0, 60)).slice(1, -1);
  for (const projects of claudeSubdirs('projects')) {
    let dirs = [];
    try { dirs = fs.readdirSync(projects); } catch { continue; }
    for (const d of dirs) {
      let files = [];
      try { files = fs.readdirSync(path.join(projects, d)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
      for (const f of files) {
        const full = path.join(projects, d, f);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < since) continue;
          const fd = fs.openSync(full, 'r'); const buf = Buffer.alloc(Math.min(st.size, 262144));
          try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
          if (buf.toString('utf8').includes(snippet)) return f.slice(0, -6);
        } catch {}
      }
    }
  }
  return undefined;
}

// Airlock Send registers its command only where it can press buttons (Windows), so this tells
// Claude up front whether open+send will work in this window.
async function autoSendAvailable() {
  try { return (await vscode.commands.getCommands(true)).includes('airlockSend.press'); } catch { return false; }
}

async function doOpenAndSend(req) {
  if (!(await autoSendAvailable())) {
    return { ok: false, sent: false, autoSend: false, error: 'Airlock Send is not installed on this computer (or not supported on this OS); no tab was opened. Open a blank tab and brief it with SendMessage instead.', tabs: listTabs() };
  }
  const since = Date.now();
  const before = new Set(claudeTabs());
  const beforeIds = registryIds();
  await vscode.commands.executeCommand('claude-vscode.primaryEditor.open', undefined, req.prompt);
  let tab;
  for (let i = 0; i < 20 && !tab; i++) { await sleep(150); const t = activeClaudeTab(); if (t && !before.has(t)) tab = t; }
  if (!tab) return { ok: false, sent: false, error: 'new tab did not become active; prompt left unsent', tabs: listTabs() };
  const r = await pressSend(tab.label);
  const pin = await pinResult(req, tab); // after the press, which looks at the active tab
  if (!r.sent) return { ok: true, sent: false, ...pin, error: (r.error || 'not sent') + '; the prompt is typed in the new tab', tabs: listTabs() };
  let session;
  for (let i = 0; i < 30 && !session; i++) { await sleep(500); session = findNewSession(req.prompt, since); }
  const found = newTabSessions(since, beforeIds);
  const reg = found.find((s) => s.sessionId === session) || (!session && found.length === 1 ? found[0] : undefined);
  return { ok: true, sent: true, ...pin, session: session || (reg && reg.sessionId), name: reg && reg.name, tabs: listTabs() };
}

// The Claude Code extension ships its own CLI binary; prefer it so users need no separate install.
function claudeBinary() {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const ext = vscode.extensions.getExtension('anthropic.claude-code');
  if (ext) {
    const p = path.join(ext.extensionPath, 'resources', 'native-binary', exe);
    if (fs.existsSync(p)) return p;
  }
  return exe; // fall back to a `claude` on PATH
}

async function doStart(req) {
  if (!req.prompt) return { ok: false, error: 'start needs a prompt' };
  const bin = claudeBinary();
  fs.mkdirSync(RUNS, { recursive: true });
  const runLog = path.join(RUNS, `${Date.now()}-${process.pid}.jsonl`);
  const fd = fs.openSync(runLog, 'w');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k === 'ELECTRON_RUN_AS_NODE' || k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE') delete env[k];
  let child;
  try {
    child = cp.spawn(bin, ['-p', req.prompt, '--output-format', 'stream-json', '--verbose'], {
      cwd: req.cwd, env, detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
    });
  } finally { fs.closeSync(fd); }
  let spawnError;
  child.on('error', (e) => { spawnError = e; });
  child.unref();

  // The first stream-json line ({"type":"system","subtype":"init",...}) carries the session id.
  let session;
  for (let i = 0; i < 120 && !session && !spawnError; i++) {
    await sleep(250);
    try {
      for (const line of fs.readFileSync(runLog, 'utf8').split('\n')) {
        try { const m = JSON.parse(line); if (m.session_id) { session = m.session_id; break; } } catch {}
      }
    } catch {}
  }
  if (!session) {
    let tail = '';
    try { tail = fs.readFileSync(runLog, 'utf8').slice(-500); } catch {}
    return { ok: false, error: spawnError ? String(spawnError.message) : 'no session id within 30 s', binary: bin, output: tail };
  }
  const result = { ok: true, session, binary: bin, log: runLog };
  if (req.open) Object.assign(result, await doOpen({ session }), { ok: true });
  return result;
}

function claudeTabs() {
  const out = [];
  for (const g of vscode.window.tabGroups.all) for (const t of g.tabs) if (isClaudeTab(t)) out.push(t);
  return out;
}

function listTabs() {
  return vscode.window.tabGroups.all.flatMap((g) =>
    g.tabs.map((t) => ({ group: g.viewColumn, label: t.label, claude: isClaudeTab(t), active: t.isActive && g.isActive, pinned: t.isPinned })));
}

// VS Code doesn't say which session a tab shows, so the only safe target is the tab the Claude
// extension brings forward for the session. Reveal until two in a row land on the same tab: a slow
// reveal, or the user switching tabs meanwhile, could otherwise leave another session's tab active.
async function revealSessionSurely(session) {
  let tab = await revealSession(session);
  for (let i = 0; i < 3; i++) {
    const again = await revealSession(session);
    if (again && again === tab) return tab;
    tab = again;
  }
  return undefined;
}

async function doClose(req) {
  if (!req.session) return { ok: false, error: 'close needs a session id' };
  const before = new Set(claudeTabs());
  const tab = await revealSessionSurely(req.session);
  if (!tab || activeClaudeTab() !== tab) return { ok: false, error: 'could not tell for sure which tab shows that session; nothing closed', tabs: listTabs() };
  const revealMadeNewTab = !before.has(tab);
  const label = tab.label;
  // A fresh tab may mean the session also has an older tab the Claude extension lost track of. Labels
  // are cut to about 24 characters, so even a single match can be another session: report, never close.
  const sameLabel = revealMadeNewTab
    ? claudeTabs().filter((t) => t !== tab && t.label.trimEnd() === label.trimEnd()).map((t) => t.label) : [];
  if (!(await vscode.window.tabGroups.close(tab, true))) return { ok: false, error: 'VS Code did not close the tab', revealMadeNewTab, tabs: listTabs() };
  const result = { ok: true, closed: [label], revealMadeNewTab, tabs: listTabs() };
  if (sameLabel.length) Object.assign(result, {
    ambiguous: true, sameLabel,
    note: 'closed only the copy that was just opened for this session; the older tabs in sameLabel have the same label but may be other sessions, so they were left open',
  });
  return result;
}

async function handle(file) {
  const full = path.join(REQ, file);
  let req;
  try { req = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) {
    // Maybe still being written: retry for a few seconds, then report it instead of retrying forever.
    let age = 0;
    try { age = Date.now() - fs.statSync(full).mtimeMs; } catch { return; }
    if (age < 3000) return;
    try { fs.unlinkSync(full); } catch { return; }
    const error = 'invalid JSON (' + String(e && e.message || e).slice(0, 120) + '); on Windows, escape backslashes in cwd or use forward slashes';
    try { fs.writeFileSync(path.join(RES, file), JSON.stringify({ ok: false, error, at: new Date().toISOString() })); } catch {}
    log.appendLine(`${new Date().toISOString()} ${file} -> ${error}`);
    return;
  }
  if (!ownsCwd(req.cwd)) return; // another window's job

  // Claim atomically so two windows on the same folder can't both act.
  const claimed = full + '.' + process.pid + '.claimed';
  try { fs.renameSync(full, claimed); } catch { return; }

  let result;
  try {
    const age = Date.now() - fs.statSync(claimed).mtimeMs;
    if (age > MAX_AGE_MS) result = { ok: false, error: 'stale request ignored' };
    else if (req.action === 'open') result = await doOpen(req);
    else if (req.action === 'close') result = await doClose(req);
    else if (req.action === 'pin' || req.action === 'unpin') result = await doPin(req, req.action === 'pin');
    else if (req.action === 'start') result = await doStart(req);
    else if (req.action === 'title') result = await doTitle(req);
    else if (req.action === 'list') result = { ok: true, autoSend: await autoSendAvailable(), tabs: listTabs() };
    else result = { ok: false, error: 'unknown action: ' + req.action };
  } catch (e) {
    result = { ok: false, error: String(e && e.message || e) };
  }
  try { fs.unlinkSync(claimed); } catch {}
  try { fs.writeFileSync(path.join(RES, file), JSON.stringify({ ...result, action: req.action, at: new Date().toISOString() })); } catch {}
  log.appendLine(`${new Date().toISOString()} ${file} ${req.action} -> ${JSON.stringify(result)}`);
}

// Give a session a title in Claude's session history (and the iPhone/web app list).
// The history only reads the start and end of each transcript, so the title line must stay near
// the end of the file: Airlock re-appends it whenever the session has written past it.
const TITLES = path.join(ROOT, 'titles.json');
const TAIL_BYTES = 16 * 1024;
const TITLE_TTL_MS = 7 * 24 * 3600 * 1000;

function loadTitles() { try { return JSON.parse(fs.readFileSync(TITLES, 'utf8')); } catch { return {}; } }
function saveTitles(t) { try { fs.writeFileSync(TITLES, JSON.stringify(t, null, 1)); } catch {} }

function findTranscript(session) {
  for (const projects of claudeSubdirs('projects')) {
    let dirs = [];
    try { dirs = fs.readdirSync(projects); } catch { continue; }
    for (const d of dirs) {
      const f = path.join(projects, d, session + '.jsonl');
      if (fs.existsSync(f)) return f;
    }
  }
  return undefined;
}

function titleLine(session, name) {
  return JSON.stringify({ type: 'custom-title', sessionId: session, customTitle: name }) + '\n';
}

function tailHasTitle(file, session, name) {
  const st = fs.statSync(file);
  const len = Math.min(st.size, TAIL_BYTES);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, len, st.size - len); } finally { fs.closeSync(fd); }
  return buf.toString('utf8').includes(titleLine(session, name).trim());
}

function ensureTitle(file, session, name) {
  if (tailHasTitle(file, session, name)) return false;
  fs.appendFileSync(file, titleLine(session, name));
  return true;
}

async function doTitle(req) {
  const name = String(req.name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  if (!/^[0-9a-f-]{36}$/i.test(String(req.session || '')) || !name) return { ok: false, error: 'title needs a session id and a name' };
  const file = findTranscript(req.session);
  if (!file) return { ok: false, error: 'no transcript found for that session yet' };
  ensureTitle(file, req.session, name);
  const titles = loadTitles();
  titles[req.session] = { name, file, at: Date.now() };
  saveTitles(titles);
  return { ok: true, name, note: 'shows in the Session Manager after the next window reload; the open tab label does not change' };
}

function keepTitles() {
  const titles = loadTitles();
  let changed = false;
  for (const [session, t] of Object.entries(titles)) {
    try {
      const st = fs.statSync(t.file);
      if (Date.now() - st.mtimeMs > TITLE_TTL_MS) { delete titles[session]; changed = true; continue; }
      if (t.mtime === st.mtimeMs) continue;
      if (ensureTitle(t.file, session, t.name)) log.appendLine(`re-appended title "${t.name}" for ${session}`);
      t.mtime = fs.statSync(t.file).mtimeMs; changed = true;
    } catch { delete titles[session]; changed = true; }
  }
  if (changed) saveTitles(titles);
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const files = fs.readdirSync(REQ).filter((f) => f.endsWith('.json')).sort();
    for (const f of files) await handle(f);
  } catch {} finally { busy = false; }
}

function activate(context) {
  log = vscode.window.createOutputChannel('Airlock');
  fs.mkdirSync(REQ, { recursive: true });
  fs.mkdirSync(RES, { recursive: true });
  const timer = setInterval(tick, POLL_MS);
  const titleTimer = setInterval(() => { try { keepTitles(); } catch {} }, 15_000);
  context.subscriptions.push(
    log,
    { dispose: () => { clearInterval(timer); clearInterval(titleTimer); } },
    vscode.commands.registerCommand('airlock.showLog', () => log.show())
  );
  log.appendLine(`active; watching ${REQ}`);
  recoverStaleEffort().catch(() => {});
}

function deactivate() {}

module.exports = { activate, deactivate };
