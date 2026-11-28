/**
 * Gmail draft link cleaner
 *
 * Unwraps Gmail redirect links (https://www.google.com/url?q=<target>&source=gmail&ust=...&sa=E)
 * in drafts back to <target>. Runs every minute via a time-driven trigger and only looks at
 * drafts changed since the previous run. Only text/plain and text/html parts are touched;
 * attachments and all other MIME parts are passed through byte for byte.
 *
 * Setup:
 *   1. Enable the advanced "Gmail API" service (manifest below does it).
 *   2. Run selfTest() once and read the log.
 *   3. If it says OK, run install(). To stop: run uninstall().
 */

const LOOKBACK_SEC = 180;           // overlap between runs to cover search-index lag
const MAX_ATTEMPTS = 3;             // per draft per 6h, guards against rewrite loops
const PROP_LAST_RUN = 'lastRunEpoch';
const WRAP_RE = /https?:\/\/(?:www\.)?google\.[a-z.]+\/url\?[^\s"'<>]+/gi;

// ---------------------------------------------------------------- entry points

function cleanDrafts() {
  const props = PropertiesService.getUserProperties();
  const cache = CacheService.getUserCache();
  const now = Math.floor(Date.now() / 1000);
  const last = Number(props.getProperty(PROP_LAST_RUN)) || (now - 86400);
  const q = 'after:' + (last - LOOKBACK_SEC);

  let pageToken;
  do {
    const res = Gmail.Users.Drafts.list('me', { q: q, maxResults: 100, pageToken: pageToken });
    (res.drafts || []).forEach(function (d) {
      try {
        cleanDraft_(d.id, cache);
      } catch (e) {
        console.error('Draft ' + d.id + ': ' + e);
      }
    });
    pageToken = res.nextPageToken;
  } while (pageToken);

  props.setProperty(PROP_LAST_RUN, String(now));
}

function install() {
  uninstall();
  ScriptApp.newTrigger('cleanDrafts').timeBased().everyMinutes(1).create();
  console.log('Installed: cleanDrafts runs every minute.');
}

function uninstall() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'cleanDrafts'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
}

/**
 * 1) unit-checks the unwrapping, 2) checks that a draft written through the plain Gmail API
 * keeps clean links (i.e. the wrapping is the MCP connector's doing, not the API's).
 */
function selfTest() {
  const wrapped = 'https://www.google.com/url?q=https://github.com/hl7ch/ch-ems/pull/98&source=gmail&ust=1795870831016000&sa=E';
  const u = unwrapLinks_('see ' + wrapped + ' ok', false);
  console.log('Unwrap test: ' + (u.text === 'see https://github.com/hl7ch/ch-ems/pull/98 ok' ? 'OK' : 'FAILED -> ' + u.text));

  const url = 'https://github.com/hl7ch/ch-ems/pull/98';
  const mime = [
    'Subject: [TEST] apps script link check',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'Plain: ' + url,
    '--b1',
    'Content-Type: text/html; charset=UTF-8',
    '',
    '<p>Bare: ' + url + '</p><p><a href="' + url + '">PR 98</a></p>',
    '--b1--',
    ''
  ].join('\r\n');

  const d = Gmail.Users.Drafts.create({ message: { raw: Utilities.base64EncodeWebSafe(mime) } }, 'me');
  const back = bytesToBin_(toBytes_(Gmail.Users.Drafts.get('me', d.id, { format: 'raw' }).message.raw));
  const r = processEntity_(back);
  Gmail.Users.Drafts.remove('me', d.id);

  console.log(r.count === 0
    ? 'API test: OK - the Gmail API keeps links clean. Safe to run install().'
    : 'API test: PROBLEM - the Gmail API wrapped ' + r.count + ' link(s) itself. Do NOT install.');
}

// ---------------------------------------------------------------- per draft

function cleanDraft_(draftId, cache) {
  const key = 'attempts:' + draftId;
  const n = Number(cache.get(key) || 0);
  if (n >= MAX_ATTEMPTS) return;

  const draft = Gmail.Users.Drafts.get('me', draftId, { format: 'raw' });
  const raw = bytesToBin_(toBytes_(draft.message.raw));
  const r = processEntity_(raw);
  if (!r.changed) return;

  cache.put(key, String(n + 1), 21600);
  const resource = {
    id: draftId,
    message: { raw: Utilities.base64EncodeWebSafe(binToBytes_(r.text)) }
  };
  if (draft.message.threadId) resource.message.threadId = draft.message.threadId;
  Gmail.Users.Drafts.update(resource, 'me', draftId);
  console.log('Cleaned ' + r.count + ' link(s) in draft ' + draftId);
}

// ---------------------------------------------------------------- MIME handling
// The message is handled as a "binary string" (one char per byte, 0-255) so untouched
// parts round-trip exactly.

function processEntity_(entity) {
  const unchanged = { text: entity, changed: false, count: 0 };
  const m = entity.match(/\r?\n\r?\n/);
  if (!m) return unchanged;

  let head = entity.slice(0, m.index);
  const sep = m[0];
  const body = entity.slice(m.index + sep.length);
  const ctype = headerValue_(head, 'Content-Type') || 'text/plain; charset=us-ascii';
  const mime = ctype.split(';')[0].trim().toLowerCase();

  if (mime.indexOf('multipart/') === 0) {
    const boundary = param_(ctype, 'boundary');
    if (!boundary) return unchanged;
    const delim = '--' + boundary;
    const parts = body.split(delim);
    let changed = false, count = 0;
    for (let i = 1; i < parts.length; i++) {
      const p = parts[i];
      if (p.indexOf('--') === 0) break;                 // closing delimiter -> epilogue
      const lead = p.match(/^[ \t]*\r?\n/);
      if (!lead) continue;
      const trail = p.match(/\r?\n$/);
      const inner = p.slice(lead[0].length, trail ? p.length - trail[0].length : p.length);
      const r = processEntity_(inner);
      if (r.changed) {
        parts[i] = lead[0] + r.text + (trail ? trail[0] : '');
        changed = true;
        count += r.count;
      }
    }
    return changed ? { text: head + sep + parts.join(delim), changed: true, count: count } : unchanged;
  }

  if (mime !== 'text/plain' && mime !== 'text/html') return unchanged;

  const cte = (headerValue_(head, 'Content-Transfer-Encoding') || '7bit').trim().toLowerCase();
  const charset = param_(ctype, 'charset') || 'UTF-8';
  let bin;
  if (cte === 'base64') bin = bytesToBin_(Utilities.base64Decode(body.replace(/[^A-Za-z0-9+\/=]/g, '')));
  else if (cte === 'quoted-printable') bin = qpDecode_(body);
  else bin = body;

  const text = Utilities.newBlob(binToBytes_(bin)).getDataAsString(charset);
  const u = unwrapLinks_(text, mime === 'text/html');
  if (!u.count) return unchanged;

  const utf8 = Utilities.newBlob('').setDataFromString(u.text, 'UTF-8').getBytes();
  const b64 = Utilities.base64Encode(utf8).replace(/.{76}/g, '$&\r\n').replace(/\r\n$/, '');
  const newCtype = /;\s*charset\s*=/i.test(ctype)
    ? ctype.replace(/(;\s*charset\s*=\s*)("[^"]*"|[^;\s]+)/i, '$1UTF-8')
    : ctype + '; charset=UTF-8';
  head = setHeader_(head, 'Content-Type', newCtype);
  head = setHeader_(head, 'Content-Transfer-Encoding', 'base64');
  return { text: head + sep + b64, changed: true, count: u.count };
}

function unwrapLinks_(text, isHtml) {
  let count = 0;
  const out = text.replace(WRAP_RE, function (match) {
    const plain = isHtml ? match.replace(/&amp;/g, '&') : match;
    const qs = plain.slice(plain.indexOf('?') + 1);
    let q = null;
    qs.split('&').forEach(function (kv) {
      if (kv.indexOf('q=') === 0 && q === null) q = kv.slice(2);
    });
    if (!q) return match;
    let target;
    try { target = decodeURIComponent(q); } catch (e) { target = q; }
    if (!/^https?:\/\//i.test(target)) return match;
    count++;
    return isHtml ? target.replace(/&/g, '&amp;').replace(/"/g, '&quot;') : target;
  });
  return { text: out, count: count };
}

// ---------------------------------------------------------------- helpers

function headerValue_(head, name) {
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  const m = unfolded.match(new RegExp('^' + name + ':[ \\t]*([^\\r\\n]*)', 'im'));
  return m ? m[1] : null;
}

function setHeader_(head, name, value) {
  const re = new RegExp('^' + name + ':[^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*', 'im');
  if (re.test(head)) return head.replace(re, function () { return name + ': ' + value; });
  const nl = head.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  return head + nl + name + ': ' + value;
}

function param_(headerVal, name) {
  const m = headerVal.match(new RegExp(';\\s*' + name + '\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))', 'i'));
  return m ? (m[1] !== undefined ? m[1] : m[2]) : null;
}

function qpDecode_(s) {
  return s.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, function (_, h) {
    return String.fromCharCode(parseInt(h, 16));
  });
}

function toBytes_(raw) {
  if (Array.isArray(raw)) return raw;               // advanced service may return byte[]
  let s = String(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  while (s.length % 4) s += '=';
  return Utilities.base64DecodeWebSafe(s);
}

function bytesToBin_(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    const chunk = [];
    for (let j = i; j < Math.min(i + 8192, bytes.length); j++) chunk.push(bytes[j] & 0xff);
    out.push(String.fromCharCode.apply(null, chunk));
  }
  return out.join('');
}

function binToBytes_(s) {
  const out = new Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i) & 0xff;
    out[i] = c > 127 ? c - 256 : c;                  // Java signed bytes
  }
  return out;
}
