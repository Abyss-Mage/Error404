// One Vercel function handles every /api/* and /shots/* request (see vercel.json); dev-server.js runs it locally.
const crypto = require('node:crypto');
const { Redis } = require('@upstash/redis');

const MAX_SHOT = 3 * 1024 * 1024; // base64 makes this ~4 MB, under Vercel's 4.5 MB request limit
const MAX_BODY = 4.4 * 1024 * 1024;
const SHOT_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const SHOT_NAME = /^[\w-]+\.(png|jpg|webp)$/;
const MAX_SHOTS = 5; // per report

// Vercel's Upstash integration sets KV_* names; a direct Upstash setup uses UPSTASH_REDIS_*.
const redisUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

// Redis HGETALL replies with a flat [field, value, field, value, ...] list; turn it into an object.
function pairsToObject(flat) {
  if (!flat) return null;
  if (!Array.isArray(flat)) return flat;
  if (!flat.length) return null;
  const out = {};
  for (let i = 0; i < flat.length; i += 2) out[flat[i]] = flat[i + 1];
  return out;
}

// Only these hash commands are used. Values stay raw strings (we JSON.parse them ourselves),
// which is why automatic deserialization is off and hgetall needs pairsToObject.
function upstashStore() {
  const redis = new Redis({ url: redisUrl, token: redisToken, automaticDeserialization: false });
  return {
    hset: (key, fields) => redis.hset(key, fields),
    hget: (key, field) => redis.hget(key, field),
    hgetall: async (key) => pairsToObject(await redis.hgetall(key)),
    hdel: (key, ...fields) => redis.hdel(key, ...fields),
    hexists: async (key, field) => Boolean(await redis.hexists(key, field)),
    del: (...keys) => redis.del(...keys),
    hincrby: async (key, field, by) => Number(await redis.hincrby(key, field, by)),
    expire: (key, seconds) => redis.expire(key, seconds),
  };
}

// shortcut: local data is lost on restart; put Upstash keys in .env to keep it.
function memoryStore() {
  const data = {};
  return {
    hset: async (key, fields) => { Object.assign((data[key] ||= {}), fields); },
    hget: async (key, field) => data[key]?.[field] ?? null,
    hgetall: async (key) => (data[key] && Object.keys(data[key]).length ? { ...data[key] } : null),
    hdel: async (key, ...fields) => { fields.forEach((f) => delete data[key]?.[f]); },
    hexists: async (key, field) => Boolean(data[key] && field in data[key]),
    del: async (...keys) => { keys.forEach((k) => delete data[k]); },
    hincrby: async (key, field, by) => ((data[key] ||= {})[field] = Number(data[key][field] || 0) + by),
    expire: async () => {},
  };
}

const store = redisUrl ? upstashStore() : memoryStore();

// Keys: "workspaces" token -> workspace JSON, "issues:<token>" id -> issue JSON,
// "shots:<token>" name -> base64 image, "comments:<token>" id -> comment JSON (with its issueId),
// "reporter-keys" hash of project key -> token.
const parseAll = (hash) => Object.values(hash || {}).map((v) => JSON.parse(v));

const token = () => crypto.randomBytes(24).toString('base64url');

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Upload is too large'), { status: 413 }));
        req.removeAllListeners('data');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks));
        if (body && typeof body === 'object') return resolve(body);
      } catch {}
      reject(Object.assign(new Error('Invalid request'), { status: 400 }));
    });
    req.on('error', reject);
  });
}

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

/* ---------- Sessions and brute-force protection ---------- */

const MIN_KEY_LENGTH = 16;
const LOGIN_WINDOW_SECONDS = 15 * 60;
const MAX_FAILED_LOGINS = 10;
const SESSION_SECONDS = 30 * 24 * 3600;

function readCookie(req, name) {
  const match = new RegExp(`(?:^|;\\s*)${name}=([a-f0-9]{64})`).exec(req.headers.cookie || '');
  return match && match[1];
}

function setCookie(req, res, name, value, maxAge) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`);
}

// Admin and reporter sign-ins share one counter per connection, so guessing either kind of key is capped.
const failBucket = () => `login-fails:${Math.floor(Date.now() / 1000 / LOGIN_WINDOW_SECONDS)}`;
const clientIp = (req) => req.headers['x-real-ip'] || req.socket.remoteAddress || 'unknown'; // Vercel sets x-real-ip

async function assertNotLockedOut(req) {
  if (Number(await store.hget(failBucket(), clientIp(req))) >= MAX_FAILED_LOGINS) {
    fail(429, 'Too many wrong keys from this connection. Wait 15 minutes and try again.');
  }
}

async function recordFailedLogin(req) {
  const bucket = failBucket();
  await store.hincrby(bucket, clientIp(req), 1);
  await store.expire(bucket, LOGIN_WINDOW_SECONDS * 2);
}

/* ---------- Admins ---------- */

// ADMIN_KEYS="Sam:key1,Alex:key2" gives each teammate their own key, so one can be revoked without
// touching the others. ADMIN_KEY alone is a single admin called "Admin". Short keys are ignored.
function admins() {
  const list = (process.env.ADMIN_KEYS || '').split(',').map((entry) => {
    const at = entry.indexOf(':');
    return { name: entry.slice(0, at).trim(), key: entry.slice(at + 1).trim() };
  });
  if (process.env.ADMIN_KEY) list.push({ name: 'Admin', key: process.env.ADMIN_KEY.trim() });
  const valid = list.filter((a) => a.name && a.key.length >= MIN_KEY_LENGTH);
  return valid.length ? valid : fail(500, `No admin keys of at least ${MIN_KEY_LENGTH} characters are set on the server`);
}

// The cookie is a hash of the key: the key itself never leaves the server,
// and removing a key from the env signs that person out everywhere.
const adminCookieFor = (key) => sha256(`error404-session:${key}`).toString('hex');

function findAdmin(req) {
  const cookie = readCookie(req, 'admin');
  return cookie && admins().find((a) => safeEqual(cookie, adminCookieFor(a.key)));
}

const currentAdmin = (req) => findAdmin(req) || fail(401, 'Sign in required');

/* ---------- Reporters: one key per project ---------- */

// No 0/O, 1/I/L: clients type these keys by hand. 12 chars from 31 symbols is about 59 bits,
// and sign-in attempts are rate limited.
const KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const normalizeKey = (key) => String(key).toUpperCase().replace(/[^A-Z0-9]/g, '');
const newReporterKey = () => Array.from({ length: 12 }, () => KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)])
  .join('').replace(/(.{4})(?=.)/g, '$1-');
// The reporter cookie and the lookup index both use this hash, so regenerating a key signs out its old sessions.
const reporterHash = (key) => sha256(`error404-reporter:${normalizeKey(key)}`).toString('hex');

async function workspaceFor(workspaceToken) {
  const json = await store.hget('workspaces', workspaceToken);
  return json ? JSON.parse(json) : fail(404, 'Workspace not found');
}

async function saveWorkspace(workspace) {
  await store.hset('workspaces', { [workspace.token]: JSON.stringify(workspace) });
}

// "reporter-keys" maps a key hash to a project token, or to "client:<id>" for a client key.
async function issueKey(record, target) {
  if (record.reporterKey) await store.hdel('reporter-keys', reporterHash(record.reporterKey));
  record.reporterKey = newReporterKey();
  await store.hset('reporter-keys', { [reporterHash(record.reporterKey)]: target });
}

async function setReporterKey(workspace) {
  await issueKey(workspace, workspace.token);
  await saveWorkspace(workspace);
}

const saveClient = (client) => store.hset('clients', { [client.id]: JSON.stringify(client) });

async function clientFor(id) {
  const json = await store.hget('clients', id);
  return json ? JSON.parse(json) : fail(404, 'Client not found');
}

// Which projects the signed-in reporter may see: one for a project key, the client's list for a client key.
async function reporterAccess(req) {
  const cookie = readCookie(req, 'reporter');
  const target = cookie && (await store.hget('reporter-keys', cookie));
  if (!target) fail(401, 'Enter your key to continue');
  if (!target.startsWith('client:')) return { tokens: [target], client: null };
  const json = await store.hget('clients', target.slice('client:'.length));
  if (!json) fail(401, 'Enter your key to continue');
  const client = JSON.parse(json);
  return { tokens: client.projects, client: client.name };
}

// URLs become links on the page, so block javascript: and friends.
function httpUrl(value, label, optional) {
  const url = text(value, 500);
  if (!url && optional) return '';
  let protocol;
  try { protocol = new URL(url).protocol; } catch {}
  if (protocol !== 'http:' && protocol !== 'https:') fail(400, `${label} must start with http:// or https://`);
  return url;
}

// Shared by create and edit. The webhook URL is a secret (it lets anyone post to the channel): admins only.
function projectFields(body) {
  const name = text(body.name, 100);
  const envName = text(body.envName, 50);
  if (!name || !envName) fail(400, 'Name and environment are required');
  return { name, envName, envUrl: httpUrl(body.envUrl, 'Environment URL'), webhookUrl: httpUrl(body.webhookUrl, 'Alert webhook URL', true) };
}

// Clients may only be linked to projects that exist.
async function clientProjects(list) {
  if (!Array.isArray(list)) fail(400, 'Invalid request');
  const existing = await store.hgetall('workspaces');
  return [...new Set(list)].filter((t) => typeof t === 'string' && existing && existing[t]);
}

/* ---------- Reports: status, priority, screenshots, comments ---------- */

// "check" = fixed, waiting for the tester to confirm. fixed and wont-fix are closed.
const STATUSES = ['open', 'needs-info', 'check', 'fixed', 'wont-fix'];
const PRIORITIES = ['low', 'normal', 'urgent'];
const isClosed = (status) => status === 'fixed' || status === 'wont-fix';

// Reports made before these fields existed have `done` and a single `shot`.
const normalize = (i) => ({ ...i, status: i.status || (i.done ? 'fixed' : 'open'), shots: i.shots || (i.shot ? [i.shot] : []), priority: i.priority || 'normal', page: i.page || '' });

async function loadIssue(workspaceToken, id) {
  const json = await store.hget(`issues:${workspaceToken}`, id);
  return normalize(JSON.parse(json || fail(404, 'Report not found')));
}

const issueRecord = ({ comments, shot, ...issue }) => ({ [issue.id]: JSON.stringify(issue) });
const saveIssues = (workspaceToken, issues) => store.hset(`issues:${workspaceToken}`, Object.assign({}, ...issues.map(issueRecord)));

// `by` is who closed or fixed it; reopening clears it, a tester's confirmation keeps the fixer.
function setStatus(issue, status, by) {
  issue.status = status;
  issue.done = isClosed(status); // kept for older pages and the agent's status filter
  if (status === 'open' || status === 'needs-info') issue.doneBy = null;
  else if (by) issue.doneBy = by;
}

function applyChanges(issue, body, by) {
  const status = typeof body.done === 'boolean' ? (body.done ? 'fixed' : 'open') : body.status;
  if (status !== undefined) setStatus(issue, STATUSES.includes(status) ? status : fail(400, 'Unknown status'), by);
  if (body.priority !== undefined) issue.priority = PRIORITIES.includes(body.priority) ? body.priority : fail(400, 'Unknown priority');
}

async function publicIssues(workspaceToken) {
  const [issues, comments] = await Promise.all([store.hgetall(`issues:${workspaceToken}`), store.hgetall(`comments:${workspaceToken}`)]);
  const byIssue = {};
  for (const c of parseAll(comments).sort((a, b) => a.at - b.at)) (byIssue[c.issueId] ||= []).push(c);
  return parseAll(issues).map((i) => ({ ...normalize(i), comments: byIssue[i.id] || [] }));
}

async function addComment(workspaceToken, issue, author, role, body) {
  const comment = { id: crypto.randomUUID(), issueId: issue.id, author, role, text: text(body, 2000) || fail(400, 'Write a comment first'), at: Date.now() };
  await store.hset(`comments:${workspaceToken}`, { [comment.id]: JSON.stringify(comment) });
  return comment;
}

// Admins, or reporters whose key covers this project. Returns who is acting. The tester page asks to act
// as the tester, so an admin who is also signed in with a project key isn't mistaken for the tester there.
async function viewer(req, workspaceToken, asTester) {
  const admin = findAdmin(req);
  if (admin && !(asTester && readCookie(req, 'reporter'))) return { name: admin.name, role: 'admin' };
  const { tokens, client } = await reporterAccess(req);
  if (!tokens.includes(workspaceToken)) fail(404, 'Project not found');
  return { name: client, role: 'tester' };
}

// Browser and OS from the request itself; screen size and language come from the page.
const UA_BROWSERS = [['Edge', /Edg(?:e|A|iOS)?\/(\d+)/], ['Opera', /OPR\/(\d+)/], ['Samsung Internet', /SamsungBrowser\/(\d+)/],
  ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/], ['Chrome', /(?:Chrome|CriOS)\/(\d+)/], ['Safari', /Version\/(\d+)[\d.]* (?:Mobile\/\S+ )?Safari/]];
const UA_SYSTEMS = [['Windows', /Windows/], ['Android', /Android/], ['iOS', /iPhone|iPad|iPod/], ['macOS', /Mac OS X/], ['ChromeOS', /CrOS/], ['Linux', /Linux/]];
function reportContext(req, raw) {
  const ua = String(req.headers['user-agent'] || '');
  const browser = UA_BROWSERS.map(([name, re]) => [name, re.exec(ua)]).find(([, m]) => m);
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    browser: browser ? `${browser[0]} ${browser[1][1]}` : '',
    os: (UA_SYSTEMS.find(([, re]) => re.test(ua)) || [''])[0],
    screen: text(c.screen, 20), viewport: text(c.viewport, 20), language: text(c.language, 35), timeZone: text(c.timeZone, 60),
  };
}

/* ---------- Alerts: a Slack or Discord webhook per project ---------- */

const originOf = (req) => `${req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`;

// Awaited (with a short timeout) because Vercel may stop the function once the response is sent.
// A broken webhook never fails the report itself.
async function notify(w, message) {
  if (!w.webhookUrl) return;
  const discord = /(^|\.)discord(app)?\.com$/.test(new URL(w.webhookUrl).hostname);
  // Tester text must not ping a whole channel: Discord gets no mentions, Slack gets its control characters escaped.
  const body = discord ? { content: message, allowed_mentions: { parse: [] } }
    : { text: message.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') };
  try {
    const res = await fetch(w.webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    if (!res.ok) console.error(`Webhook for ${w.name} answered ${res.status}`);
  } catch (error) {
    console.error(`Webhook for ${w.name} failed: ${error.message}`);
  }
}

/* ---------- MCP: lets a coding agent work through one project's problems ---------- */

// Agent tokens are per project, sent as "Authorization: Bearer <token>". New token = old one stops working.
const agentHash = (t) => sha256(`error404-agent:${t}`).toString('hex');

async function setAgentToken(workspace) {
  if (workspace.agentToken) await store.hdel('agent-tokens', agentHash(workspace.agentToken));
  workspace.agentToken = `e404_${crypto.randomBytes(24).toString('base64url')}`;
  await store.hset('agent-tokens', { [agentHash(workspace.agentToken)]: workspace.token });
  await saveWorkspace(workspace);
}

async function agentWorkspace(req) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  const workspaceToken = bearer && (await store.hget('agent-tokens', agentHash(bearer[1])));
  if (!workspaceToken) fail(401, 'Missing or invalid agent token');
  return workspaceFor(workspaceToken);
}

const MCP_TOOLS = [
  {
    name: 'list_problems',
    description: 'List bug reports and feature requests testers made in this project, urgent first, then newest: number, type, priority, title, details, page, reporter, status, and how many screenshots and comments it has.',
    inputSchema: { type: 'object', properties: {
      status: { type: 'string', enum: ['open', 'closed', 'all'], description: 'open: anything not fixed or declined (includes needs info and waiting for a check). Default: open.' },
      type: { type: 'string', enum: ['bug', 'feature', 'all'], description: 'Bugs, feature requests, or both. Default: all.' },
    } },
  },
  {
    name: 'get_problem',
    description: 'Get one problem by its number, with its screenshots, comments, and the tester\'s browser, OS and screen size.',
    inputSchema: { type: 'object', properties: { number: { type: 'integer', description: 'The problem number, e.g. 3 for #3.' } }, required: ['number'] },
  },
  {
    name: 'mark_fixed',
    description: 'Mark a problem fixed once you have fixed it; the tester is asked to check it. Set fixed to false to reopen it.',
    inputSchema: { type: 'object', properties: { number: { type: 'integer' }, fixed: { type: 'boolean', description: 'Default: true.' } }, required: ['number'] },
  },
  {
    name: 'add_comment',
    description: 'Comment on a problem the tester can read, e.g. to ask what they did. Set needs_info to true to mark it as waiting for their answer.',
    inputSchema: { type: 'object', properties: { number: { type: 'integer' }, text: { type: 'string' }, needs_info: { type: 'boolean', description: 'Default: false.' } }, required: ['number', 'text'] },
  },
];

const STATUS_TEXT = { open: 'open', 'needs-info': 'needs info from the tester', check: 'fixed, waiting for the tester to check', fixed: 'fixed', 'wont-fix': 'won\'t fix' };
const PRIORITY_ORDER = { urgent: 0, normal: 1, low: 2 };

const problemSummary = (i) => ({
  number: i.number, type: i.type === 'feature' ? 'feature request' : 'bug', priority: i.priority, title: i.title, details: i.details || undefined,
  page: i.page || undefined, reporter: i.reporter || 'Anonymous', status: STATUS_TEXT[i.status], fixedBy: i.doneBy || undefined,
  reportedAt: new Date(i.createdAt).toISOString(), screenshots: i.shots.length, comments: i.comments.length,
});

async function callTool(w, name, args) {
  const issues = await publicIssues(w.token);
  const find = () => (Number.isInteger(args.number) && issues.find((i) => i.number === args.number)) || fail(404, `There is no problem #${args.number} in ${w.name}.`);
  if (name === 'list_problems') {
    const status = args.status === 'fixed' ? 'closed' : args.status || 'open';
    const type = args.type || 'all';
    const problems = issues
      .filter((i) => status === 'all' || (status === 'closed') === isClosed(i.status))
      .filter((i) => type === 'all' || (i.type || 'bug') === type)
      .sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || b.createdAt - a.createdAt).map(problemSummary);
    return [{ type: 'text', text: JSON.stringify({ project: w.name, environment: `${w.envName}: ${w.envUrl}`, problems }, null, 2) }];
  }
  if (name === 'get_problem') {
    const issue = find();
    const detail = { ...problemSummary(issue), context: issue.context, comments: issue.comments.map((c) => ({ author: c.author, text: c.text, at: new Date(c.at).toISOString() })) };
    const content = [{ type: 'text', text: JSON.stringify(detail, null, 2) }];
    for (const shot of issue.shots) {
      const data = await store.hget(`shots:${w.token}`, shot);
      if (data) content.push({ type: 'image', data, mimeType: SHOT_TYPES[shot.split('.').pop()] });
    }
    return content;
  }
  if (name === 'mark_fixed') {
    const issue = find();
    setStatus(issue, args.fixed === false ? 'open' : 'check', 'AI agent');
    await saveIssues(w.token, [issue]);
    return [{ type: 'text', text: args.fixed === false ? `#${issue.number} is open again.` : `#${issue.number} is marked fixed. The tester is asked to check it.` }];
  }
  if (name === 'add_comment') {
    const issue = find();
    await addComment(w.token, issue, 'AI agent', 'agent', args.text);
    if (args.needs_info) {
      setStatus(issue, 'needs-info');
      await saveIssues(w.token, [issue]);
    }
    return [{ type: 'text', text: `Commented on #${issue.number}${args.needs_info ? ' and marked it as needing info' : ''}.` }];
  }
  return fail(404, `Unknown tool: ${name}`);
}

// shortcut: stateless JSON replies only (no SSE stream or sessions), which is all these tools need;
// switch to @modelcontextprotocol/sdk if the server ever needs to push notifications.
async function handleMcp(req, res) {
  const w = await agentWorkspace(req);
  const msg = await readJson(req);
  if (msg.id === undefined) { res.writeHead(202); return res.end(); } // notifications get no reply
  const reply = (result) => send(res, 200, { jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: msg.params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'error404', version: '1.0.0' },
        instructions: `Bug reports from testers of "${w.name}" (${w.envName}: ${w.envUrl}). List open problems, read one with its screenshots, fix it in the code, then mark it fixed. If a report is unclear, ask the tester with add_comment.`,
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: MCP_TOOLS });
    case 'tools/call':
      try {
        return reply({ content: await callTool(w, msg.params?.name, msg.params?.arguments || {}) });
      } catch (error) {
        if (!error.status) throw error;
        return reply({ content: [{ type: 'text', text: error.message }], isError: true });
      }
    default:
      return send(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
}

/* ---------- Screenshots ---------- */

// Trust the bytes, not the client's content type; this also rules out SVG, which can carry scripts.
function imageExtension(buf) {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

async function saveScreenshot(workspaceToken, base64) {
  if (!base64) return null;
  if (typeof base64 !== 'string') fail(400, 'Invalid screenshot');
  const buf = Buffer.from(base64, 'base64');
  if (buf.length > MAX_SHOT) fail(413, 'Screenshot must be 3 MB or smaller');
  const ext = imageExtension(buf) || fail(400, 'Screenshot must be a PNG, JPEG or WebP image');
  const name = `${crypto.randomUUID()}.${ext}`;
  await store.hset(`shots:${workspaceToken}`, { [name]: buf.toString('base64') });
  return name;
}

/* ---------- Routes ---------- */

const routes = [
  ['POST', /^\/api\/login$/, async (req, res) => {
    await assertNotLockedOut(req);
    const { key } = await readJson(req);
    const admin = typeof key === 'string' && admins().find((a) => safeEqual(key.trim(), a.key));
    if (!admin) {
      await recordFailedLogin(req);
      fail(401, 'That key isn’t right. Check for extra spaces and try again.');
    }
    setCookie(req, res, 'admin', adminCookieFor(admin.key), SESSION_SECONDS);
    send(res, 200, { name: admin.name });
  }],

  ['POST', /^\/api\/logout$/, (req, res) => {
    setCookie(req, res, 'admin', '', 0);
    send(res, 200, { ok: true });
  }],

  ['GET', /^\/api\/workspaces$/, async (req, res) => {
    const admin = currentAdmin(req);
    const workspaces = parseAll(await store.hgetall('workspaces')).sort((a, b) => a.createdAt - b.createdAt);
    await Promise.all(workspaces.map(async (w) => {
      if (!w.reporterKey) await setReporterKey(w); // workspaces made before project keys existed
      w.issues = await publicIssues(w.token);
    }));
    const clients = parseAll(await store.hgetall('clients')).sort((a, b) => a.createdAt - b.createdAt);
    send(res, 200, { admin: admin.name, workspaces, clients });
  }],

  ['POST', /^\/api\/workspaces$/, async (req, res) => {
    currentAdmin(req);
    const workspace = { token: token(), ...projectFields(await readJson(req)), createdAt: Date.now() };
    await setReporterKey(workspace);
    send(res, 201, { ...workspace, issues: [] });
  }],

  ['PATCH', /^\/api\/workspaces\/([\w-]+)$/, async (req, res, workspaceToken) => {
    currentAdmin(req);
    const workspace = Object.assign(await workspaceFor(workspaceToken), projectFields(await readJson(req)));
    await saveWorkspace(workspace);
    send(res, 200, workspace);
  }],

  // Deleting a project removes everything hanging off it: reports, screenshots, comments, keys, agent token, client links.
  ['DELETE', /^\/api\/workspaces\/([\w-]+)$/, async (req, res, workspaceToken) => {
    currentAdmin(req);
    const workspace = await workspaceFor(workspaceToken);
    if (workspace.reporterKey) await store.hdel('reporter-keys', reporterHash(workspace.reporterKey));
    if (workspace.agentToken) await store.hdel('agent-tokens', agentHash(workspace.agentToken));
    await store.del(`issues:${workspaceToken}`, `shots:${workspaceToken}`, `comments:${workspaceToken}`);
    await store.hdel('issue-numbers', workspaceToken);
    await store.hdel('workspaces', workspaceToken);
    await Promise.all(parseAll(await store.hgetall('clients')).filter((c) => c.projects.includes(workspaceToken)).map((c) => {
      c.projects = c.projects.filter((t) => t !== workspaceToken);
      return saveClient(c);
    }));
    send(res, 200, { ok: true });
  }],

  ['DELETE', /^\/api\/workspaces\/([\w-]+)\/issues\/([\w-]+)$/, async (req, res, workspaceToken, id) => {
    currentAdmin(req);
    const issue = await loadIssue(workspaceToken, id);
    const comments = parseAll(await store.hgetall(`comments:${workspaceToken}`)).filter((c) => c.issueId === id).map((c) => c.id);
    if (issue.shots.length) await store.hdel(`shots:${workspaceToken}`, ...issue.shots);
    if (comments.length) await store.hdel(`comments:${workspaceToken}`, ...comments);
    await store.hdel(`issues:${workspaceToken}`, id);
    send(res, 200, { ok: true });
  }],

  ['DELETE', /^\/api\/clients\/([\w-]+)$/, async (req, res, id) => {
    currentAdmin(req);
    const client = await clientFor(id);
    await store.hdel('reporter-keys', reporterHash(client.reporterKey));
    await store.hdel('clients', id);
    send(res, 200, { ok: true });
  }],

  ['POST', /^\/api\/workspaces\/([\w-]+)\/agent-token$/, async (req, res, workspaceToken) => {
    currentAdmin(req);
    const workspace = await workspaceFor(workspaceToken);
    await setAgentToken(workspace);
    send(res, 200, { agentToken: workspace.agentToken });
  }],

  ['POST', /^\/api\/mcp$/, handleMcp],
  ['GET', /^\/api\/mcp$/, (req, res) => { res.writeHead(405, { Allow: 'POST' }); res.end(); }], // no server-to-client stream

  ['POST', /^\/api\/clients$/, async (req, res) => {
    currentAdmin(req);
    const body = await readJson(req);
    const name = text(body.name, 100) || fail(400, 'A client name is required');
    const client = { id: crypto.randomUUID(), name, projects: await clientProjects(body.projects || []), createdAt: Date.now() };
    await issueKey(client, `client:${client.id}`);
    await saveClient(client);
    send(res, 201, client);
  }],

  ['PATCH', /^\/api\/clients\/([\w-]+)$/, async (req, res, id) => {
    currentAdmin(req);
    const client = await clientFor(id);
    const body = await readJson(req);
    if (body.name !== undefined) client.name = text(body.name, 100) || fail(400, 'A client name is required');
    if (body.projects !== undefined) client.projects = await clientProjects(body.projects);
    await saveClient(client);
    send(res, 200, client);
  }],

  ['POST', /^\/api\/clients\/([\w-]+)\/key$/, async (req, res, id) => {
    currentAdmin(req);
    const client = await clientFor(id);
    await issueKey(client, `client:${client.id}`);
    await saveClient(client);
    send(res, 200, { reporterKey: client.reporterKey });
  }],

  ['POST', /^\/api\/workspaces\/([\w-]+)\/key$/, async (req, res, workspaceToken) => {
    currentAdmin(req);
    const workspace = await workspaceFor(workspaceToken);
    await setReporterKey(workspace);
    send(res, 200, { reporterKey: workspace.reporterKey });
  }],

  // Status and priority, for one report or many at once ({ ids: [...] }).
  ['PATCH', /^\/api\/workspaces\/([\w-]+)\/issues(?:\/([\w-]+))?$/, async (req, res, workspaceToken, id) => {
    const admin = currentAdmin(req);
    const body = await readJson(req);
    const ids = id ? [id] : Array.isArray(body.ids) && body.ids.length <= 500 ? [...new Set(body.ids)] : fail(400, 'Invalid request');
    const issues = await Promise.all(ids.map((i) => loadIssue(workspaceToken, String(i))));
    issues.forEach((issue) => applyChanges(issue, body, admin.name));
    if (issues.length) await saveIssues(workspaceToken, issues);
    send(res, 200, id ? issues[0] : { issues });
  }],

  // Admins and the project's testers talk on a report. A tester's answer moves "needs info" back to open.
  ['POST', /^\/api\/workspaces\/([\w-]+)\/issues\/([\w-]+)\/comments$/, async (req, res, workspaceToken, id) => {
    const body = await readJson(req);
    const who = await viewer(req, workspaceToken, body.as === 'tester');
    const issue = await loadIssue(workspaceToken, id);
    const author = who.name || text(body.name, 100) || 'Tester';
    const comment = await addComment(workspaceToken, issue, author, who.role, body.text);
    if (who.role === 'tester') {
      if (issue.status === 'needs-info') {
        setStatus(issue, 'open');
        await saveIssues(workspaceToken, [issue]);
      }
      await notify(await workspaceFor(workspaceToken), `${author} commented on #${issue.number} "${issue.title}": ${comment.text}\n${originOf(req)}/admin`);
    }
    send(res, 201, { comment, status: issue.status });
  }],

  // The tester confirms a fix ("works now") or sends it back ("still broken").
  ['POST', /^\/api\/workspaces\/([\w-]+)\/issues\/([\w-]+)\/verify$/, async (req, res, workspaceToken, id) => {
    const body = await readJson(req);
    const who = await viewer(req, workspaceToken, body.as === 'tester');
    if (typeof body.works !== 'boolean') fail(400, 'Invalid request');
    const issue = await loadIssue(workspaceToken, id);
    if (issue.status !== 'check') fail(409, 'This report isn’t waiting for a check any more. Reload to see where it is.');
    setStatus(issue, body.works ? 'fixed' : 'open');
    await saveIssues(workspaceToken, [issue]);
    const author = who.name || text(body.name, 100) || 'The tester';
    await notify(await workspaceFor(workspaceToken), `${author} ${body.works ? 'confirmed the fix for' : 'says this is still broken:'} #${issue.number} "${issue.title}"\n${originOf(req)}/admin`);
    send(res, 200, issue);
  }],

  ['POST', /^\/api\/reporter\/login$/, async (req, res) => {
    await assertNotLockedOut(req);
    const { key } = await readJson(req);
    const hash = typeof key === 'string' && normalizeKey(key).length === 12 && reporterHash(key);
    const target = hash && (await store.hget('reporter-keys', hash));
    if (!target) {
      await recordFailedLogin(req);
      fail(401, 'That key isn’t right. Check it with the person who sent it.');
    }
    setCookie(req, res, 'reporter', hash, SESSION_SECONDS);
    send(res, 200, { ok: true });
  }],

  ['POST', /^\/api\/reporter\/logout$/, (req, res) => {
    setCookie(req, res, 'reporter', '', 0);
    send(res, 200, { ok: true });
  }],

  ['GET', /^\/api\/reporter$/, async (req, res) => {
    const { tokens, client } = await reporterAccess(req);
    const projects = await Promise.all(tokens.map(async (t) => {
      const json = await store.hget('workspaces', t);
      if (!json) return null;
      const { name, envName, envUrl } = JSON.parse(json);
      return { token: t, name, envName, envUrl, issues: await publicIssues(t) };
    }));
    send(res, 200, { client, projects: projects.filter(Boolean) });
  }],

  // Screenshots upload one per request (Vercel caps a request at 4.5 MB), then the report lists them by name.
  // shortcut: a screenshot uploaded but never attached stays stored until the project is deleted; sweep them if storage grows.
  ['POST', /^\/api\/reporter\/shots$/, async (req, res) => {
    const { tokens } = await reporterAccess(req);
    const body = await readJson(req);
    if (!tokens.includes(body.project)) fail(404, 'Project not found');
    send(res, 201, { name: await saveScreenshot(body.project, body.shot || fail(400, 'Invalid screenshot')) });
  }],

  ['POST', /^\/api\/reporter\/issues$/, async (req, res) => {
    const { tokens, client } = await reporterAccess(req);
    const body = await readJson(req);
    const workspaceToken = body.project;
    if (!tokens.includes(workspaceToken)) fail(404, 'Project not found');
    const title = text(body.title, 200);
    if (!title) fail(400, 'A title is required');
    const names = [...new Set(Array.isArray(body.shots) ? body.shots : [])];
    if (names.length > MAX_SHOTS) fail(400, `Add up to ${MAX_SHOTS} screenshots`);
    for (const name of names) {
      if (typeof name !== 'string' || !SHOT_NAME.test(name) || !(await store.hexists(`shots:${workspaceToken}`, name))) fail(400, 'A screenshot didn’t upload. Remove it and add it again.');
    }
    const inline = await saveScreenshot(workspaceToken, body.shot); // pages from before multi-screenshot send one inline
    const issue = {
      id: crypto.randomUUID(),
      title,
      details: text(body.details, 5000),
      reporter: client || text(body.reporter, 100), // a client key already says who is reporting
      type: body.type === 'feature' ? 'feature' : 'bug',
      shots: inline ? [inline, ...names] : names,
      page: httpUrl(body.page, 'The page link', true),
      context: reportContext(req, body.context),
      status: 'open',
      priority: 'normal',
      done: false,
      createdAt: Date.now(),
      number: await store.hincrby('issue-numbers', workspaceToken, 1), // atomic, so two reports never share a number
    };
    await saveIssues(workspaceToken, [issue]);
    const w = await workspaceFor(workspaceToken);
    await notify(w, `New ${issue.type === 'feature' ? 'feature request' : 'bug'} #${issue.number} in ${w.name} (${w.envName}): ${title}${issue.reporter ? ` (from ${issue.reporter})` : ''}\n${originOf(req)}/admin`);
    send(res, 201, { ...issue, comments: [] });
  }],

  // Only admins, or reporters signed in to this project, can see its screenshots.
  ['GET', /^\/shots\/([\w-]+)\/([\w-]+\.(png|jpg|webp))$/, async (req, res, workspaceToken, name, ext) => {
    await viewer(req, workspaceToken).catch(() => fail(404, 'Not found'));
    const base64 = (await store.hget(`shots:${workspaceToken}`, name)) || fail(404, 'Not found');
    res.writeHead(200, { 'Content-Type': SHOT_TYPES[ext], 'Cache-Control': 'private, max-age=31536000, immutable' });
    res.end(Buffer.from(base64, 'base64'));
  }],
];

module.exports = async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    for (const [method, pattern, handler] of routes) {
      const match = req.method === method && pattern.exec(pathname);
      if (match) return await handler(req, res, ...match.slice(1));
    }
    fail(404, 'Not found');
  } catch (error) {
    if (!error.status) console.error(error);
    send(res, error.status || 500, { error: error.status ? error.message : 'Something went wrong' });
  }
};

module.exports.pairsToObject = pairsToObject;
