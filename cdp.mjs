#!/usr/bin/env node
// cdp.mjs: inspect a WKWebView page on an iPad or iPhone through the pymobiledevice3 CDP bridge
// (`pymobiledevice3 webinspector cdp`, http://127.0.0.1:9222). Node >= 22 (global WebSocket, fetch), no npm packages.
//
// Frames: WebKit has no Chrome-style isolated frame targets here (iPadOS 18, no site isolation): every frame of the page,
// cross-origin frames included, announces its main world with Runtime.executionContextCreated after Runtime.enable. The bridge
// translates that event to Chrome's shape (context.auxData.frameId). Frame URLs come from Page.getFrameTree. A frame with no
// announced context is listed with context=null (the bridge then cannot reach it).
//
// Secrets: every line this tool prints or writes passes redact(), which does nothing until --redact-file or --redact-param
// (or their environment variables) say what to hide. See lib.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { makeRedactor, listTargets as fetchTargets, pickTarget, describe } from './lib.mjs';

const USAGE = `usage: cdp.mjs <command> [options]

  targets                              the bridge's targets (app name, bundle, pid, type, title, url)
  frames                               frame tree of the page and the main-world execution context of each frame
  eval <expr> [--frame <url-substr>]   evaluate <expr> (awaitPromise, returnByValue). Without --frame: the top frame.
                                       With --frame: every frame whose URL contains the substring.
  eval --file <path> [--frame ...]     the same, with the expression read from a file (no shell quoting trouble)
  record <seconds> <outdir>            Runtime/Console/Log/Page/Network events to <outdir>/cdp-<stamp>.jsonl and a summary
                                       (console errors and warnings, exceptions, failed or >=400 requests) to
                                       <outdir>/cdp-<stamp>-summary.json. The console lists include history the page
                                       replays at enable time; to see only new events, read the .jsonl after the first second.
  dom <outdir>                         outerHTML of the top document and of every frame context, one file each
                                       (<outdir>/dom-<stamp>/NN-<host>-<path>.html) plus index.json

options:
  --page <substr|id>     choose the target by id, or by a substring of its title, URL or app name
  --app <substr>         choose among the targets of one app (name or bundle id, case-insensitive)
                         with neither: the first page the bridge lists
  --host <h>             bridge host (default 127.0.0.1)
  --port <n>             bridge port (default 9222)
  --timeout <s>          per-request timeout (default 20)
  --raw                  eval: print the full CDP result object instead of the value
  --redact-file <path>   replace this file's content (one secret) wherever it appears in output; repeatable
  --redact-param <name>  replace the value of this URL parameter (name=value) in output; repeatable
                         CDP_REDACT_FILES (separated like PATH) and CDP_REDACT_PARAMS (comma-separated) add to these
`;

const args = process.argv.slice(2);
const opt = { port: 9222, host: '127.0.0.1', timeout: 20, page: null, app: null, frame: null, file: null, raw: false,
  redactFiles: [], redactParams: [] };
const pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--port') opt.port = Number(args[++i]);
  else if (a === '--host') opt.host = args[++i];
  else if (a === '--timeout') opt.timeout = Number(args[++i]);
  else if (a === '--page') opt.page = args[++i];
  else if (a === '--app') opt.app = args[++i];
  else if (a === '--frame') opt.frame = args[++i];
  else if (a === '--file') opt.file = args[++i];
  else if (a === '--raw') opt.raw = true;
  else if (a === '--redact-file') opt.redactFiles.push(args[++i]);
  else if (a === '--redact-param') opt.redactParams.push(args[++i]);
  else if ((a === '--help' || a === '-h') && !pos.length) { process.stdout.write(USAGE); process.exit(0); }
  else pos.push(a);
}
const cmd = pos[0];

// ---------------------------------------------------------------- redaction
let redact;
try { redact = makeRedactor({ files: opt.redactFiles, params: opt.redactParams }); }
catch (e) { process.stderr.write(`cdp: ${e.message}\n`); process.exit(2); }
const out = (x) => process.stdout.write(redact(typeof x === 'string' ? x : JSON.stringify(x, null, 2)) + '\n');
const die = (msg, code = 1) => { process.stderr.write(redact(`cdp: ${msg}`) + '\n'); process.exit(code); };
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

// ---------------------------------------------------------------- targets
async function listTargets() {
  try { return await fetchTargets(opt.host, opt.port, opt.timeout); }
  catch (e) { die(e.message, e.exitCode || 1); }
}
function chooseTarget(targets) {
  let picked;
  try { picked = pickTarget(targets, { page: opt.page, app: opt.app }); }
  catch (e) { die(e.message, e.exitCode || 1); }
  if (picked.candidates.length > 1 && !opt.page) {
    process.stderr.write(redact(`cdp: ${picked.candidates.length} pages to choose from, using the first: ${JSON.stringify(describe(picked.target))}. --page or --app picks another.`) + '\n');
  }
  return picked.target;
}

// ---------------------------------------------------------------- CDP session
class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.listeners = []; }
  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const t = setTimeout(() => reject(new Error('websocket open timed out')), opt.timeout * 1000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
      ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error(`websocket error ${e.message || ''}`)); });
      ws.addEventListener('close', () => { for (const [, p] of this.pending) p.reject(new Error('websocket closed')); this.pending.clear(); });
      ws.addEventListener('message', (ev) => {
        let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
        if (m.id !== undefined && this.pending.has(m.id)) {
          const p = this.pending.get(m.id); this.pending.delete(m.id);
          if (m.error) p.reject(Object.assign(new Error(`${p.method}: ${m.error.message}`), { cdp: m.error })); else p.resolve(m.result);
        } else if (m.method) for (const l of this.listeners) l(m);
      });
    });
  }
  send(method, params = {}, timeoutS = opt.timeout) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method}: no reply in ${timeoutS}s`)); }, timeoutS * 1000);
      this.pending.set(id, { method, resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(fn) { this.listeners.push(fn); }
  close() { try { this.ws.close(); } catch { /* closed */ } }
}

async function connect() {
  const targets = await listTargets();
  if (!targets.length) die('the bridge lists no targets (is the app in the foreground and Web Inspector on?)', 4);
  const t = chooseTarget(targets);
  const ws = t.webSocketDebuggerUrl || `ws://${opt.host}:${opt.port}/devtools/page/${t.id}`;
  const cdp = new Cdp(ws);
  await cdp.open();
  return { cdp, target: t };
}

// Frames and their main-world contexts.
function flattenFrameTree(node, parentId = null, acc = []) {
  if (!node) return acc;
  const f = node.frame || {};
  acc.push({ frameId: f.id, parentId: f.parentId ?? parentId, url: f.url, name: f.name || '', securityOrigin: f.securityOrigin });
  for (const c of node.childFrames || []) flattenFrameTree(c, f.id, acc);
  return acc;
}
async function frameContexts(cdp) {
  const contexts = new Map(); // frameId -> context
  cdp.on((m) => {
    if (m.method === 'Runtime.executionContextCreated') {
      const c = m.params.context; const fid = c.auxData?.frameId ?? c.frameId;
      if (fid && (c.auxData?.isDefault !== false)) contexts.set(fid, c);
    } else if (m.method === 'Runtime.executionContextDestroyed') {
      for (const [k, c] of contexts) if (c.id === m.params.executionContextId) contexts.delete(k);
    }
  });
  // Through `pymobiledevice3 webinspector cdp` the contexts of frames that already exist are announced only when Page is
  // enabled before Runtime (Runtime alone: 0 contexts; Page then Runtime: one per frame).
  try { await cdp.send('Page.enable'); } catch { /* the contexts may still come */ }
  await cdp.send('Runtime.enable');
  await new Promise((r) => setTimeout(r, 1500)); // WebKit announces the existing contexts right after enable
  let tree;
  try { tree = (await cdp.send('Page.getFrameTree')).frameTree; }
  catch { tree = (await cdp.send('Page.getResourceTree')).frameTree; }
  const frames = flattenFrameTree(tree);
  for (const f of frames) f.context = contexts.get(f.frameId)?.id ?? null;
  // contexts whose frame is not in the tree (should not happen; listed so nothing is hidden)
  const known = new Set(frames.map((f) => f.frameId));
  for (const [fid, c] of contexts) if (!known.has(fid)) frames.push({ frameId: fid, parentId: null, url: '(not in frame tree)', context: c.id });
  return frames;
}

async function evaluate(cdp, expression, contextId) {
  const params = { expression, returnByValue: true, awaitPromise: true, generatePreview: false };
  if (contextId != null) params.contextId = contextId;
  const r = await cdp.send('Runtime.evaluate', params);
  if (opt.raw) return r;
  if (r.exceptionDetails) return { exception: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  return r.result?.value !== undefined ? r.result.value : (r.result?.description ?? r.result?.type);
}

// ---------------------------------------------------------------- commands
async function cmdTargets() {
  const targets = await listTargets();
  out(targets.map((t) => ({ id: t.id, type: t.type, title: t.title, url: t.url,
    app: t.application ? { name: t.application.name, bundle: t.application.bundle, pid: t.application.pid, host: t.application.host } : undefined,
    debugged_by: t.debugged_by || undefined })));
}

async function cmdFrames() {
  const { cdp, target } = await connect();
  const frames = await frameContexts(cdp);
  out({ target: { id: target.id, title: target.title, url: target.url }, frames });
  cdp.close();
}

async function cmdEval() {
  const expr = opt.file ? fs.readFileSync(opt.file, 'utf8') : pos.slice(1).join(' ');
  if (!expr) die('eval needs an expression or --file');
  const { cdp } = await connect();
  if (!opt.frame) {
    // The default context is the top frame's; the bridge maps a missing contextId to it.
    out(await evaluate(cdp, expr, null));
  } else {
    const frames = (await frameContexts(cdp)).filter((f) => (f.url || '').includes(opt.frame));
    if (!frames.length) die(`no frame URL contains ${opt.frame}`, 5);
    const res = [];
    for (const f of frames) {
      if (f.context == null) { res.push({ frameId: f.frameId, url: f.url, error: 'no execution context announced for this frame' }); continue; }
      try { res.push({ frameId: f.frameId, url: f.url, value: await evaluate(cdp, expr, f.context) }); }
      catch (e) { res.push({ frameId: f.frameId, url: f.url, error: e.message }); }
    }
    out(res);
  }
  cdp.close();
}

async function cmdRecord() {
  const secs = Number(pos[1]); const dir = pos[2];
  if (!(secs > 0) || !dir) die('usage: record <seconds> <outdir>');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, `cdp-${stamp()}`);
  const fd = fs.openSync(`${base}.jsonl`, 'w', 0o644);
  const { cdp, target } = await connect();
  const summary = { target: { id: target.id, title: target.title, url: target.url }, seconds: secs, events: 0,
    note: 'console/log lists include messages the page logged before the recording, replayed at Runtime/Console/Log.enable',
    consoleErrors: [], consoleWarnings: [], exceptions: [], failedRequests: [], httpErrors: [], logEntries: [] };
  const requests = new Map();
  cdp.on((m) => {
    summary.events++;
    fs.writeSync(fd, redact(JSON.stringify({ t: new Date().toISOString(), method: m.method, params: m.params })) + '\n');
    const p = m.params || {};
    switch (m.method) {
      case 'Runtime.consoleAPICalled': {
        const text = (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
        const top = p.stackTrace?.callFrames?.[0]; const where = top ? `${top.url}:${top.lineNumber}` : '';
        if (p.type === 'error' || p.type === 'assert') summary.consoleErrors.push({ text, where });
        else if (p.type === 'warning') summary.consoleWarnings.push({ text, where });
        break;
      }
      case 'Console.messageAdded': {
        // console.* calls also arrive as Runtime.consoleAPICalled: count only the other sources here (network, security,
        // javascript, rendering...), so one message is counted once.
        const msg = p.message || {};
        if (msg.source === 'console-api') break;
        if (msg.level === 'error') summary.consoleErrors.push({ text: msg.text, where: `${msg.url || ''}:${msg.line || ''}`, source: msg.source });
        else if (msg.level === 'warning') summary.consoleWarnings.push({ text: msg.text, where: `${msg.url || ''}:${msg.line || ''}`, source: msg.source });
        break;
      }
      case 'Runtime.exceptionThrown':
        summary.exceptions.push({ text: p.exceptionDetails?.exception?.description || p.exceptionDetails?.text, url: p.exceptionDetails?.url, line: p.exceptionDetails?.lineNumber });
        break;
      case 'Log.entryAdded':
        if (['error', 'warning'].includes(p.entry?.level)) summary.logEntries.push({ level: p.entry.level, source: p.entry.source, text: p.entry.text, url: p.entry.url });
        break;
      case 'Network.requestWillBeSent': requests.set(p.requestId, { url: p.request?.url, method: p.request?.method, frameId: p.frameId, type: p.type }); break;
      case 'Network.responseReceived': {
        const r = requests.get(p.requestId) || { url: p.response?.url }; r.status = p.response?.status; requests.set(p.requestId, r);
        if (p.response?.status >= 400) summary.httpErrors.push({ url: p.response.url, status: p.response.status, type: p.type });
        break;
      }
      case 'Network.loadingFailed': {
        const r = requests.get(p.requestId) || {};
        summary.failedRequests.push({ url: r.url, method: r.method, type: p.type || r.type, errorText: p.errorText, canceled: p.canceled, blockedReason: p.blockedReason });
        break;
      }
      default:
    }
  });
  const enabled = {};
  for (const d of ['Runtime', 'Log', 'Network', 'Page', 'Console']) {
    try { await cdp.send(`${d}.enable`); enabled[d] = true; } catch (e) { enabled[d] = e.message; }
  }
  summary.enabled = enabled;
  await new Promise((r) => setTimeout(r, secs * 1000));
  summary.requests = requests.size;
  fs.closeSync(fd);
  fs.writeFileSync(`${base}-summary.json`, redact(JSON.stringify(summary, null, 2)) + '\n');
  out({ jsonl: `${base}.jsonl`, summary: `${base}-summary.json`, events: summary.events, requests: requests.size,
    consoleErrors: summary.consoleErrors.length, exceptions: summary.exceptions.length, failedRequests: summary.failedRequests.length,
    httpErrors: summary.httpErrors.length, enabled });
  cdp.close();
}

async function cmdDom() {
  const dir = pos[1];
  if (!dir) die('usage: dom <outdir>');
  const d = path.join(dir, `dom-${stamp()}`);
  fs.mkdirSync(d, { recursive: true });
  const { cdp, target } = await connect();
  const frames = await frameContexts(cdp);
  const expr = '({ url: location.href, title: document.title, readyState: document.readyState, '
    + 'bodyText: (document.body && document.body.innerText || "").length, html: document.documentElement ? document.documentElement.outerHTML : "" })';
  const index = { target: { id: target.id, title: target.title, url: target.url }, frames: [] };
  let n = 0;
  for (const f of frames) {
    n++;
    let slug = 'frame';
    try { const u = new URL(f.url); slug = `${u.host}${u.pathname}`.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80); } catch { /* about:blank etc. */ }
    const file = path.join(d, `${String(n).padStart(2, '0')}-${slug}.html`);
    const entry = { n, frameId: f.frameId, parentId: f.parentId, url: f.url, context: f.context };
    if (f.context == null && n !== 1) { entry.error = 'no execution context announced'; index.frames.push(entry); continue; }
    try {
      const v = await evaluate(cdp, expr, n === 1 ? null : f.context);
      if (v && typeof v === 'object' && 'html' in v) {
        fs.writeFileSync(file, redact(v.html) + '\n');
        Object.assign(entry, { file: path.basename(file), title: v.title, readyState: v.readyState, bodyTextLength: v.bodyText, htmlLength: v.html.length });
      } else entry.error = JSON.stringify(v);
    } catch (e) { entry.error = e.message; }
    index.frames.push(entry);
  }
  fs.writeFileSync(path.join(d, 'index.json'), redact(JSON.stringify(index, null, 2)) + '\n');
  out({ dir: d, frames: index.frames.map((f) => ({ n: f.n, url: f.url, file: f.file, htmlLength: f.htmlLength, bodyTextLength: f.bodyTextLength, error: f.error })) });
  cdp.close();
}

const commands = { targets: cmdTargets, frames: cmdFrames, eval: cmdEval, record: cmdRecord, dom: cmdDom };
if (!commands[cmd]) {
  process.stderr.write(USAGE);
  process.exit(2);
}
const hardCap = setTimeout(() => die('hard cap reached', 6), ((cmd === 'record' ? Number(pos[1]) || 0 : 0) + opt.timeout * 6 + 30) * 1000);
hardCap.unref();
commands[cmd]().then(() => process.exit(0), (e) => die(e.stack || e.message));
