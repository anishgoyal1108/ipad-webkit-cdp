// Shared by cdp.mjs and cdp-session.mjs: listing the bridge's targets, choosing one, and redaction.
import fs from 'node:fs';
import path from 'node:path';

const envList = (name, sep) => (process.env[name] || '').split(sep).map((s) => s.trim()).filter(Boolean);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Redaction is off unless asked for. Two sources:
//   files   each file holds one secret; its trimmed content, and the URL-encoded form of it, becomes <redacted-token>
//   params  URL parameter names; `name=value` becomes `name=<redacted>`, also where the `=` is percent-encoded once or twice
// CDP_REDACT_FILES (separated like PATH) and CDP_REDACT_PARAMS (comma-separated) add to what the flags give.
// A file that cannot be read, or that holds fewer than 16 characters, is an error: better no output than an unredacted one.
export function makeRedactor({ files = [], params = [] } = {}) {
  files = [...files, ...envList('CDP_REDACT_FILES', path.delimiter)];
  params = [...params, ...envList('CDP_REDACT_PARAMS', ',')];
  const secrets = [];
  for (const f of files) {
    let v;
    try { v = fs.readFileSync(f, 'utf8').trim(); } catch (e) { throw new Error(`cannot read the redact file ${f} (${e.code || e.message})`); }
    if (v.length < 16) throw new Error(`the redact file ${f} holds fewer than 16 characters; a value that short is not matched`);
    secrets.push(v, encodeURIComponent(v));
  }
  const rules = params.map((p) => new RegExp(
    `(${escapeRe(p)}=)[^&#"'\\s<>\\\\]+|(${escapeRe(p)}(?:%3D|%253D))[^&#"'\\s<>\\\\%]+`, 'gi'));
  return (s) => {
    if (typeof s !== 'string') s = JSON.stringify(s, null, 2);
    for (const re of rules) s = s.replace(re, '$1$2<redacted>');
    for (const v of secrets) s = s.split(v).join('<redacted-token>');
    return s;
  };
}

// The bridge's own list first; the Chrome-style /json list when it has none.
export async function listTargets(host, port, timeoutS) {
  const base = `http://${host}:${port}`;
  let r;
  try { r = await fetch(`${base}/api/targets`, { signal: AbortSignal.timeout(timeoutS * 1000) }); }
  catch (e) { throw Object.assign(new Error(`bridge not reachable at ${base} (${e.message})`), { exitCode: 3 }); }
  if (r.ok) return (await r.json()).targets;
  r = await fetch(`${base}/json`, { signal: AbortSignal.timeout(timeoutS * 1000) });
  return await r.json();
}

export const appOf = (t) => `${t.application?.name || ''} ${t.application?.bundle || ''} ${t.application?.host || ''}`.trim();
export const describe = (t) => ({ id: t.id, app: appOf(t), title: t.title });

// --page: a target id, or a substring of its title, URL or app name. --app: a substring of the app's name or bundle id
// (case-insensitive). With neither, the first target that is a page. Returns { target, candidates }.
export function pickTarget(targets, { page = null, app = null } = {}) {
  let list = targets;
  if (app) list = list.filter((t) => appOf(t).toLowerCase().includes(app.toLowerCase()));
  if (page) list = list.filter((t) => t.id === page || `${t.title} ${t.url} ${appOf(t)}`.includes(page));
  else list = list.filter((t) => !/javascript/i.test(t.type || ''));
  if (!list.length) {
    const asked = [page ? `--page ${page}` : '', app ? `--app ${app}` : ''].filter(Boolean).join(' ') || 'a page';
    throw Object.assign(new Error(`no target matches ${asked}. Targets: ${JSON.stringify(targets.map(describe))}`), { exitCode: 4 });
  }
  return { target: list[0], candidates: list };
}
