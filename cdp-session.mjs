#!/usr/bin/env node
// cdp-session.mjs: ONE CDP session against a page, driven by a scenario file. The bridge (`pymobiledevice3 webinspector cdp`)
// gives a page to the newest websocket, so a recording and the actions it should see must share a session.
// Node >= 22, no npm packages.
//
// It connects, enables Page, Runtime, Console, Network, Log (Page first: the bridge announces existing frame contexts only then),
// writes every event (redacted) to <outdir>/cdp-<stamp>.jsonl, waits 2 s for the replayed history, then calls the scenario's
// `export default async function (h)`. Helpers in h:
//   h.evalTop(expr) / h.evalFrame(frameId, expr)   Runtime.evaluate (promises awaited, returned by value) -> value or {exception}
//   h.frames()                                     frame tree + context id per frame
//   h.sleep(ms), h.mark(label)                     a marker line in the jsonl and the summary
//   h.palette(label, {exact})                      for pages built on the VS Code workbench: run a command through its command
//                                                  palette (synthetic keys)
//   h.probeAll(name, expr)                         evaluate expr in every frame, write <outdir>/<name>.json
//   h.dom(name)                                    outerHTML of every frame into <outdir>/<name>/NN-*.html + index.json
//   h.save(name, value)                            write <outdir>/<name> (redacted; objects as JSON)
//   h.send(method, params)                         any other CDP command
// At the end it writes <outdir>/cdp-<stamp>-summary.json (console errors/warnings, exceptions, failed and >=400 requests, all
// requests after the first marker, the scenario's return value). Every byte written or printed passes redact() (see lib.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeRedactor, listTargets, pickTarget } from './lib.mjs';

const USAGE = `usage: cdp-session.mjs <scenario.mjs> <outdir> [options]

  --page <substr|id>     choose the target by id, or by a substring of its title, URL or app name
  --app <substr>         choose among the targets of one app (name or bundle id, case-insensitive)
                         with neither: the first page the bridge lists
  --host <h>             bridge host (default 127.0.0.1)
  --port <n>             bridge port (default 9222)
  --cap <s>              stop the whole run after this many seconds (default 105)
  --redact-file <path>   replace this file's content (one secret) wherever it appears in output; repeatable
  --redact-param <name>  replace the value of this URL parameter (name=value) in output; repeatable
                         CDP_REDACT_FILES (separated like PATH) and CDP_REDACT_PARAMS (comma-separated) add to these
`;

const argv = process.argv.slice(2);
const opt = { host: '127.0.0.1', port: 9222, cap: 105, page: null, app: null, redactFiles: [], redactParams: [] };
const pos = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--port') opt.port = Number(argv[++i]);
  else if (argv[i] === '--host') opt.host = argv[++i];
  else if (argv[i] === '--cap') opt.cap = Number(argv[++i]);
  else if (argv[i] === '--page') opt.page = argv[++i];
  else if (argv[i] === '--app') opt.app = argv[++i];
  else if (argv[i] === '--redact-file') opt.redactFiles.push(argv[++i]);
  else if (argv[i] === '--redact-param') opt.redactParams.push(argv[++i]);
  else if (argv[i] === '--help' || argv[i] === '-h') { process.stdout.write(USAGE); process.exit(0); }
  else pos.push(argv[i]);
}
const [scenarioPath, outdir] = pos;
if (!scenarioPath || !outdir) { process.stderr.write(USAGE); process.exit(2); }

let redact;
try { redact = makeRedactor({ files: opt.redactFiles, params: opt.redactParams }); }
catch (e) { process.stderr.write(`cdp-session: ${e.message}\n`); process.exit(2); }
const out = (x) => process.stdout.write(redact(typeof x === 'string' ? x : JSON.stringify(x, null, 2)) + '\n');
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(outdir, { recursive: true });
const base = path.join(outdir, `cdp-${stamp()}`);
const fd = fs.openSync(`${base}.jsonl`, 'w', 0o644);
const line = (o) => fs.writeSync(fd, redact(JSON.stringify({ t: new Date().toISOString(), ...o })) + '\n');

let target;
try { target = pickTarget(await listTargets(opt.host, opt.port, 20), { page: opt.page, app: opt.app }).target; }
catch (e) { out({ error: e.message }); process.exit(e.exitCode || 1); }

const ws = new WebSocket(target.webSocketDebuggerUrl || `ws://${opt.host}:${opt.port}/devtools/page/${target.id}`);
let nextId = 0; const pending = new Map();
const contexts = new Map(); // frameId -> context id
const summary = { target: { id: target.id, title: target.title, url: target.url }, started: new Date().toISOString(), events: 0, marks: [],
  consoleErrors: [], consoleWarnings: [], exceptions: [], failedRequests: [], httpErrors: [], logEntries: [], requests: [] };
const requests = new Map();
let closed = false;
ws.addEventListener('close', () => { closed = true; for (const [, p] of pending) p.reject(new Error('websocket closed (page taken over or bridge gone)')); pending.clear(); });
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
  if (m.id !== undefined && pending.has(m.id)) {
    const p = pending.get(m.id); pending.delete(m.id);
    if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`)); else p.resolve(m.result);
    return;
  }
  if (!m.method) return;
  summary.events++;
  line({ method: m.method, params: m.params });
  const p = m.params || {}; const at = new Date().toISOString();
  switch (m.method) {
    case 'Runtime.executionContextCreated': {
      const c = p.context; const fid = c.auxData?.frameId ?? c.frameId;
      if (fid && c.auxData?.isDefault !== false) contexts.set(fid, c.id);
      break;
    }
    case 'Runtime.executionContextDestroyed':
      for (const [k, id] of contexts) if (id === p.executionContextId) contexts.delete(k);
      break;
    case 'Runtime.consoleAPICalled': {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      const top = p.stackTrace?.callFrames?.[0]; const where = top ? `${top.url}:${top.lineNumber}` : '';
      if (p.type === 'error' || p.type === 'assert') summary.consoleErrors.push({ at, text, where, ctx: p.executionContextId });
      else if (p.type === 'warning') summary.consoleWarnings.push({ at, text, where, ctx: p.executionContextId });
      break;
    }
    case 'Console.messageAdded': {
      const msg = p.message || {};
      if (msg.source === 'console-api') break;
      const e = { at, text: msg.text, where: `${msg.url || ''}:${msg.line || ''}`, source: msg.source };
      if (msg.level === 'error') summary.consoleErrors.push(e); else if (msg.level === 'warning') summary.consoleWarnings.push(e);
      break;
    }
    case 'Runtime.exceptionThrown':
      summary.exceptions.push({ at, text: p.exceptionDetails?.exception?.description || p.exceptionDetails?.text, url: p.exceptionDetails?.url, line: p.exceptionDetails?.lineNumber });
      break;
    case 'Log.entryAdded':
      if (['error', 'warning'].includes(p.entry?.level)) summary.logEntries.push({ at, level: p.entry.level, source: p.entry.source, text: p.entry.text, url: p.entry.url });
      break;
    case 'Network.requestWillBeSent': requests.set(p.requestId, { at, url: p.request?.url, method: p.request?.method, frameId: p.frameId, type: p.type }); break;
    case 'Network.responseReceived': {
      const r = requests.get(p.requestId) || { at, url: p.response?.url }; r.status = p.response?.status; r.mime = p.response?.mimeType; requests.set(p.requestId, r);
      if (p.response?.status >= 400) summary.httpErrors.push({ at, url: p.response.url, status: p.response.status, type: p.type });
      break;
    }
    case 'Network.loadingFinished': { const r = requests.get(p.requestId); if (r) r.finished = true; break; }
    case 'Network.loadingFailed': {
      const r = requests.get(p.requestId) || {}; r.failed = p.errorText || true;
      summary.failedRequests.push({ at, url: r.url, method: r.method, type: p.type || r.type, errorText: p.errorText, canceled: p.canceled });
      break;
    }
    default:
  }
});
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', () => j(new Error('websocket error'))); });
function send(method, params = {}, timeoutS = 20) {
  if (closed) return Promise.reject(new Error('websocket closed'));
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`${method}: no reply in ${timeoutS}s`)); }, timeoutS * 1000);
    pending.set(id, { method, resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
const enabled = {};
for (const d of ['Page', 'Runtime', 'Console', 'Network', 'Log']) {
  try { await send(`${d}.enable`); enabled[d] = true; } catch (e) { enabled[d] = e.message; }
}
summary.enabled = enabled;

// The bridge does not await promises (awaitPromise comes back as {}), so every expression is run as a promise whose settled value
// is parked on a global of that frame and polled for with plain synchronous evaluations; the value travels as a JSON string.
let evalSeq = 0;
async function evaluateRaw(expression, contextId, timeoutS = 20) {
  const params = { expression, returnByValue: true, generatePreview: false };
  if (contextId != null) params.contextId = contextId;
  const r = await send('Runtime.evaluate', params, timeoutS);
  if (r.exceptionDetails) return { exception: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  return r.result?.value !== undefined ? r.result.value : (r.result?.description ?? r.result?.type);
}
async function evaluate(expression, contextId, timeoutS = 30) {
  const k = `__cdpSessionEval_${++evalSeq}`;
  const start = await evaluateRaw(`(() => { globalThis[${JSON.stringify(k)}] = undefined; Promise.resolve().then(() => (${expression}\n)).then((v) => { globalThis[${JSON.stringify(k)}] = { v }; }, (e) => { globalThis[${JSON.stringify(k)}] = { e: String(e && e.stack || e) }; }); return "started"; })()`, contextId);
  if (start !== 'started') return start; // a syntax error or an exception object
  const end = Date.now() + timeoutS * 1000;
  for (;;) {
    const r = await evaluateRaw(`(() => { const r = globalThis[${JSON.stringify(k)}]; if (!r) return null; delete globalThis[${JSON.stringify(k)}]; try { return JSON.stringify(r); } catch (e) { return JSON.stringify({ e: 'not serializable: ' + e.message }); } })()`, contextId);
    if (typeof r === 'string') { const o = JSON.parse(r); return 'e' in o ? { exception: o.e } : (o.v === undefined ? null : o.v); }
    if (r && typeof r === 'object' && r.exception) return r;
    if (Date.now() > end) return { exception: `no settled value in ${timeoutS}s` };
    await sleep(120);
  }
}
function flatten(node, parentId = null, acc = []) {
  if (!node) return acc;
  const f = node.frame || {};
  acc.push({ frameId: f.id, parentId: f.parentId ?? parentId, url: f.url, name: f.name || '' });
  for (const c of node.childFrames || []) flatten(c, f.id, acc);
  return acc;
}
async function frames() {
  let tree;
  try { tree = (await send('Page.getFrameTree')).frameTree; } catch { tree = (await send('Page.getResourceTree')).frameTree; }
  const list = flatten(tree);
  for (const f of list) f.context = contexts.get(f.frameId) ?? null;
  return list;
}

// Page-side helpers for the command palette, installed once per run in the top frame.
const LIB = `(() => {
  const key = (el, key, code, keyCode, extra) => {
    for (const type of ['keydown', 'keyup']) {
      const ev = new KeyboardEvent(type, Object.assign({ key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true }, extra || {}));
      if (ev.keyCode !== keyCode) { Object.defineProperty(ev, 'keyCode', { get: () => keyCode }); Object.defineProperty(ev, 'which', { get: () => keyCode }); }
      el.dispatchEvent(ev);
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const widget = () => { const w = document.querySelector('.quick-input-widget'); return w && w.style.display !== 'none' && w.getBoundingClientRect().height > 0 ? w : null; };
  const rows = () => [...document.querySelectorAll('.quick-input-widget .quick-input-list .monaco-list-row')].map((r) => ({
    label: (r.querySelector('.label-name') || r).textContent.trim(), aria: r.getAttribute('aria-label') || '', focused: r.classList.contains('focused') }));
  const type = (text) => {
    const input = widget().querySelector('.quick-input-box input');
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    return input;
  };
  const waitFor = async (fn, ms) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) return null; await sleep(100); } };
  globalThis.__cdpPalette = { key, sleep, widget, rows, type, waitFor,
    async openPalette() {
      if (widget()) { key(widget().querySelector('input') || document.body, 'Escape', 'Escape', 27); await sleep(300); }
      key(document.body, 'F1', 'F1', 112); // not the active element: a focused Monaco textarea swallows the synthetic key
      return !!(await waitFor(widget, 3000));
    },
    async escape() { const w = widget(); if (w) { key(w.querySelector('input') || document.body, 'Escape', 'Escape', 27); await sleep(300); } return !widget(); },
    async enter() { const w = widget(); if (!w) return false; key(w.querySelector('.quick-input-box input'), 'Enter', 'Enter', 13); await sleep(300); return true; },
  };
  return true;
})()`;

const h = {
  outdir, sleep, send, redact,
  evalTop: (expr, t) => evaluate(expr, null, t),
  async evalFrame(frameId, expr, t) { const c = contexts.get(frameId); if (c == null) return { error: 'no context for frame ' + frameId }; return evaluate(expr, c, t); },
  frames,
  mark(label) { const at = new Date().toISOString(); summary.marks.push({ at, label }); line({ method: 'Session.mark', params: { label } }); },
  save(name, value) { const f = path.join(outdir, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, redact(typeof value === 'string' ? value : JSON.stringify(value, null, 2)) + '\n'); return f; },
  // Run a command through the palette. Returns {ok, rows, chosen}. exact=false accepts a first row that starts with the label.
  async palette(label, { exact = true, prefix = '>' } = {}) {
    await evaluate(LIB);
    const opened = await evaluate('__cdpPalette.openPalette()');
    if (opened !== true) return { ok: false, why: 'palette did not open', opened };
    const rows = await evaluate(`(async () => { __cdpPalette.type(${JSON.stringify(prefix + label)}); await __cdpPalette.sleep(900); return __cdpPalette.rows().slice(0, 8); })()`);
    const first = Array.isArray(rows) ? rows.find((r) => r.focused) || rows[0] : null;
    const match = first && (exact ? first.label === label : first.label.startsWith(label));
    if (!match) { await evaluate('__cdpPalette.escape()'); return { ok: false, why: 'first row does not match', rows }; }
    h.mark(`palette Enter: ${label}`);
    await evaluate('__cdpPalette.enter()');
    return { ok: true, chosen: first.label, rows: rows.slice(0, 3) };
  },
  async probeAll(name, expr) {
    const list = await frames(); const res = [];
    for (const f of list) {
      if (f.context == null) { res.push({ ...f, error: 'no execution context announced' }); continue; }
      try { res.push({ ...f, value: await evaluate(expr, f.context) }); } catch (e) { res.push({ ...f, error: e.message }); }
    }
    h.save(`${name}.json`, res);
    return res;
  },
  async dom(name) {
    const list = await frames(); const index = []; let n = 0;
    const expr = '({ url: location.href, title: document.title, readyState: document.readyState, bodyText: (document.body && document.body.innerText || "").length, html: document.documentElement ? document.documentElement.outerHTML : "" })';
    for (const f of list) {
      n++;
      let slug = 'frame';
      try { const u = new URL(f.url); slug = `${u.host}${u.pathname}`.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-60); } catch { /* about:blank */ }
      const entry = { n, frameId: f.frameId, parentId: f.parentId, name: f.name, url: f.url, context: f.context };
      if (f.context == null) { entry.error = 'no execution context announced'; index.push(entry); continue; }
      try {
        const v = await evaluate(expr, f.context);
        if (v && typeof v === 'object' && 'html' in v) {
          const file = `${String(n).padStart(2, '0')}-${f.frameId.replace(/[^A-Za-z0-9.]+/g, '_')}-${slug}.html`;
          h.save(path.join(name, file), v.html);
          Object.assign(entry, { file, title: v.title, readyState: v.readyState, bodyTextLength: v.bodyText, htmlLength: v.html.length });
        } else entry.error = JSON.stringify(v);
      } catch (e) { entry.error = e.message; }
      index.push(entry);
    }
    h.save(path.join(name, 'index.json'), index);
    return index;
  },
};

const hard = setTimeout(() => { finish({ error: 'hard cap reached' }).then(() => process.exit(6)); }, opt.cap * 1000);
async function finish(result) {
  summary.finished = new Date().toISOString();
  summary.result = result;
  const firstMark = summary.marks[0]?.at;
  summary.requests = [...requests.values()].filter((r) => !firstMark || r.at >= firstMark);
  summary.requestsTotal = requests.size;
  try { fs.closeSync(fd); } catch { /* closed */ }
  fs.writeFileSync(`${base}-summary.json`, redact(summary) + '\n');
  out({ jsonl: `${base}.jsonl`, summary: `${base}-summary.json`, events: summary.events, requests: requests.size, consoleErrors: summary.consoleErrors.length,
    exceptions: summary.exceptions.length, failedRequests: summary.failedRequests.length, httpErrors: summary.httpErrors.length, enabled, result });
  try { ws.close(); } catch { /* closed */ }
}
let result;
try {
  await sleep(2000); // the replayed history
  h.mark('history replayed; scenario starts');
  const scenario = (await import(pathToFileURL(path.resolve(scenarioPath)).href)).default;
  result = await scenario(h);
} catch (e) { result = { error: e.stack || e.message }; }
clearTimeout(hard);
await finish(result);
process.exit(0);
