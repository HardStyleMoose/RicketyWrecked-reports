'use strict';

const { createHash, randomBytes } = require('node:crypto');
const conflicts = require('./conflicts.js');

const OUTSIDER_LIMIT_ENDS = '2027-04-28';
const GITHUB_TOKEN_ENDS = '2027-10-28';
const RELAY = 'https://ljp-reports.ricketywrecked.workers.dev';
const RELAY_TIMEOUT_MS = 10000;
const DAY_MS = 86400000;
const MAILBOX_DAILY_LIMIT = 2;

const ENDPOINT =
  'https://thunderstore.io/api/experimental/package/RicketyWrecked/LateJoinPlus/';
const FIX = /^fixed-in:(\d+(?:\.\d+){1,3})$/;
const SIG = /^sig-[0-9a-f]{7}$/;
const LIMIT = 5000; // 1000 left out the oldest open reports
const BOT = 'github-actions[bot]';
const COLORS = {
  regression: 'd73a4a',
  'old-version': 'fbca04',
  'fixed-already': '0e8a16',
  test: 'c5def5',
  'needs-info': 'd4c5f9',
  manual: 'bfdadc',
  'removal-request': 'b60205',
  dashboard: '5319e7',
  duplicate: 'ededed',
  'other-mod': 'e4e669',
  'suspect-mod': 'fef2c0',
  harmless: 'c2e0c6',
  'unverified-mods': 'f9d0c4',
};
const MOD = /^mod:/;

function parseReport(body) {
  const fields = Object.create(null);
  const sections = Object.create(null);
  let section = '';
  let fence = 0;
  let header = true;
  for (const line of String(body || '').replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      const close = line.match(/^\s*(\x60{3,})\s*$/);
      if (close && close[1].length >= fence) {
        fence = 0;
      } else if (section) {
        sections[section].push(line);
      }
      continue;
    }
    const heading = line.match(/^###\s+(.+?)\s*$/);
    if (heading) {
      header = false;
      section = heading[1];
      if (!sections[section]) sections[section] = [];
      continue;
    }
    const open = line.match(/^\s*(\x60{3,})[^\x60]*$/);
    if (open) {
      fence = open[1].length;
      continue;
    }
    if (header) {
      const row = line.match(/^\s*\|\s*([^|]+?)\s*\|\s*(.*?)\s*\|\s*$/);
      if (row) fields[row[1].trim()] = row[2].trim();
    }
  }
  if (!Object.hasOwn(fields, 'Report')) return null;
  const errors = (sections['Errors in this session'] || [])
    .map(line => line.trim())
    .filter(line => line && !/^(?:(?:there (?:were|are) )?none[.!]?|(?:there (?:were|are) )?no errors\b.*|No matching error lines\.)$/i.test(line));
  const [, modLines = []] = Object.entries(sections).find(([name]) => /^Mods(?: \(\d+\))?$/.test(name)) || [];
  return {
    version: (fields.Mod || '').replace(/^LateJoinPlus\s+/i, '').trim(),
    game: fields.Game || '',
    role: fields.Role || '',
    level: fields.Level || '',
    players: fields.Players || '',
    language: fields.Language || '',
    category: fields.Category || '',
    reportId: fields.Report || '',
    description: (sections["Player's description"] || sections.Description || []).join('\n').trim(),
    errors,
    mods: conflicts.parseMods(modLines.join('\n')),
  };
}

// Lines that say nothing about what went wrong (owner 11-28: unrelated reports were grouped and titled
// by them): stack and repeat lines, REPO Fixes+'s "Suppressed exception" notes (Fixes+ caught a game
// error and kept the game running) and the game's own harmless messages from known-mods.json.
const NOT_A_MESSAGE = /^(?:at\s|\(seen \d+ times|Stack trace:|Rethrow as\s)/i;
const CAUGHT_BY_FIXES = /Suppressed exception in /i;

function firstMeaningful(lines, rules = null) {
  const harmless = (rules && rules.harmless) || [];
  const index = lines.findIndex(line => !NOT_A_MESSAGE.test(line) && !CAUGHT_BY_FIXES.test(line) &&
    !harmless.some(rule => rule.harmlessRegex && rule.harmlessRegex.test(line)));
  return index < 0 ? 0 : index;
}

// The same shape as the relay's title ("[1.2.2] join: <error, 70 characters>"), from the first line that
// says what went wrong. Null when the title already starts that way or the report has no such line.
function betterTitle(title, report, rules = null) {
  const lines = (report.errors || []).map(line => line.trim()).filter(Boolean);
  if (!lines.length || !report.version || !report.category) return null;
  const index = firstMeaningful(lines, rules);
  if (index === 0) return null;
  const message = lines[index]
    .replace(/^\s*\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s*/, '')
    .replace(/^\s*\[(?:Error|Fatal|Warning)(?:\s*:\s*[^\]]*)?\]\s*/i, '')
    .trim().slice(0, 70);
  if (!message) return null;
  const better = '[' + report.version + '] ' + report.category + ': ' + message;
  return better === title ? null : better;
}

// LJ+ 1.2.4+ stuck-loading reports carry one line saying what the loading screen was waiting for
// (owner 11-28: 137 of 179 open reports were one-click "stuck" reports, titled and grouped by
// unrelated first errors). Fields: role, screen, seconds, wait, step, holding, hostLJ, players,
// table, failed. Null when the report has no such line.
function stuckSnapshot(log) {
  const line = String(log || '').match(/^Loading snapshot:\s*(.+)$/m);
  if (!line) return null;
  const fields = Object.create(null);
  for (const part of line[1].split(/;\s*/)) {
    const pair = part.match(/^([a-zA-Z]+)=(.*)$/);
    if (pair) fields[pair[1]] = pair[2].trim();
  }
  return fields.wait ? fields : null;
}

const none = value => !value || /^(?:none|-|unknown)$/i.test(value);

// Short and the same for the same cause, so the dashboard groups them: no names, numbers or tables.
function stuckSummary(snap) {
  const step = none(snap.step) ? '' : ' (' + snap.step.replace(/\d+/g, 'N') + ')';
  if (!none(snap.failed)) return 'missing mod content: ' + snap.failed;
  if (snap.hostLJ === 'no') return 'host without LateJoinPlus, ' + snap.wait + ' wait';
  const who = none(snap.holding) ? 'own game' : 'other players';
  switch (snap.wait) {
    case 'build': return 'level build waiting for ' + who + step;
    case 'final': return 'final wait for ' + who;
    case 'scene': return 'players still loading the level';
    case 'results': return 'waiting for results screens';
    default: return snap.wait + ' wait, ' + who + step;
  }
}

function stuckSignature(snap) {
  const key = 'stuck|' + stuckSummary(snap).replace(/missing mod content: .*/, 'missing mod content') + '|' + (snap.role || '');
  return 'sig-' + createHash('sha1').update(key).digest('hex').slice(0, 7);
}

function stuckTitle(version, snap) {
  return ('[' + version + '] stuck: ' + stuckSummary(snap)).slice(0, 90);
}

function signature(report, rules = null) {
  const all = (report.errors || []).map(line => line.trim()).filter(Boolean);
  if (!all.length) return null;
  const lines = all.slice(firstMeaningful(all, rules));
  function normalize(value, frame = false) {
    let result = value
      .replace(/\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s*/g, '')
      .replace(/\[\s*Error\s*:\s*([^\]]+)\]/gi, '$1');
    if (frame) {
      result = result.replace(/\[\s*0x[0-9a-f]+\s*\]/gi, '');
      while (/<[^<>]*>/.test(result)) result = result.replace(/<[^<>]*>/g, '');
    }
    return result
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, 'X')
      .replace(/\b0x[0-9a-f]+\b/gi, 'X')
      .replace(/\b[0-9a-f]{8,}\b/gi, 'X')
      .replace(/\d+/g, 'N')
      .replace(/\s+/g, ' ')
      .trim();
  }
  const frame = lines.slice(1).find(line => /^at\s+/.test(line));
  const key = normalize(lines[0]) + (frame ? '\n' + normalize(frame, true) : '');
  return 'sig-' + createHash('sha1').update(key).digest('hex').slice(0, 7);
}

function validVersion(value) {
  return typeof value === 'string' && /^\d+(?:\.\d+)*$/.test(value) &&
    value.length <= 50;
}

function compareVersions(a, b) {
  if (!validVersion(a) || !validVersion(b)) {
    throw new TypeError('Expected numeric dotted versions');
  }
  const left = a.split('.').map(BigInt);
  const right = b.split('.').map(BigInt);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i] || 0n;
    const y = right[i] || 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function isTestReport(report) {
  const value = report.description.trim().toLowerCase();
  return value === 'test' || value === 'testing' || value.startsWith('setup test');
}

const labels = issue => (issue.labels || []).map(label =>
  typeof label === 'string' ? label : label.name);
const has = (issue, name) => labels(issue).includes(name);
const sigOf = issue => labels(issue).find(name => SIG.test(name));
const fixes = issue => labels(issue).map(name => name.match(FIX))
  .filter(Boolean).map(match => match[1]).sort(compareVersions);
const fixOf = issue => fixes(issue).at(-1);
const oldest = (a, b) => String(a.created_at).localeCompare(String(b.created_at)) ||
  a.number - b.number;
const excluded = issue => ['test', 'dashboard', 'manual', 'removal-request']
  .some(name => has(issue, name));
const marker = (kind, key) => '<!-- ljp-bot:' + kind + ':' + key + ' -->';

const versionReplies = {
  'fix-ready': version => 'A fix for this is coming in LateJoinPlus ' + version + '.',
  released: version => 'Fixed in LateJoinPlus ' + version + '. Please update in your mod manager.',
};
const issueReplies = {
  duplicate: issue => 'This problem is already tracked in report #' + issue + '. Thanks for helping us confirm it.',
  related: issue => 'This might be related to report #' + issue + '.',
  seen: () => 'Another player reported the same problem.',
  regression: () => 'This problem was reported again after the fix.',
  harmless: () => 'The report showed only game messages. If the game misbehaved, send a new report describing what happened.',
  removal: () => 'Thanks. The owner will remove the report.',
  test: () => 'Test report received. We closed it.',
  'game-only': () => 'Please send reports from the LateJoinPlus menu in the game.',
};
const mailboxPriority = new Map([
  ['fix-ready', 1], ['released', 1],
  ['other-mod', 2],
  ['suspect-mod', 3],
  ['duplicate', 4],
  ['old-version', 5],
  ['related', 6], ['seen', 6], ['regression', 6], ['harmless', 6],
]);

function conflictKey(matches) {
  const guids = matches.map(({ mod }) => mod.guid.toLowerCase()).sort();
  const key = guids.join(',');
  return guids.every(guid => /^[a-z0-9._-]+$/.test(guid)) ? key :
    createHash('sha256').update(JSON.stringify(guids)).digest('hex');
}

const correction = "Correction: this note named another mod before, but the errors don't show that it caused them. The owner will look at it.";

function suspectNotes(items) {
  const notes = [], owned = new Set();
  for (const comment of items) {
    if (!trusted(comment)) continue;
    const body = (comment.body || '').trimEnd();
    const key = body.split(/\r?\n/).at(-1).match(/^<!-- ljp-bot:suspect-mod:([a-z0-9.,_-]+) -->$/)?.[1];
    if (!key) continue;
    notes.push(comment);
    let guids = key.split(',');
    if (/^[a-f0-9]{64}$/.test(key)) {
      // The visible list is evidence of ownership only if it reproduces the marker.
      guids = [...body.matchAll(/^- \*\*.*?\*\* \((.+?)\): /gm)].map(match => match[1]);
      if (conflictKey(guids.map(guid => ({ mod: { guid } }))) !== key) continue;
    }
    for (const guid of guids) owned.add(conflicts.labelFor(guid));
  }
  return { notes, owned };
}

function conflictDetails(details, key, { mods = [], rules = [] }) {
  if (details) {
    const entries = storedState(details, 'mailbox');
    return entries.length <= 5 && entries.every(entry => Array.isArray(entry) && entry.length === 2 &&
      typeof entry[0] === 'string' && /^[a-z0-9 ._()\-]{1,60}$/i.test(entry[0]) &&
      typeof entry[1] === 'string') ? entries : [];
  }
  // Older markers only stored GUIDs. Recover names from the issue's mod list when present.
  const guids = new Set(key.split(','));
  return conflicts.mailboxMods(mods.filter(mod => guids.has(mod.guid.toLowerCase())).map(mod => ({
    mod, rule: rules.find(rule => rule.guid.toLowerCase() === mod.guid.toLowerCase()),
  })), mods);
}

// Only structured, trusted triage markers select player-facing text.
function gameUpdates(items, options = {}) {
  const result = [];
  for (const comment of items) {
    if (!trusted(comment)) continue;
    const body = (comment.body || '').trimEnd();
    const lines = body.split(/\r?\n/);
    const match = lines.at(-1).match(/^<!-- ljp-bot:([a-z-]+):([a-z0-9.,_-]+) -->$/);
    if (!match) continue;
    const [, tag, key] = match;
    const details = lines.at(-2);
    // Both comments describe the same published fix and share the original relay ID.
    const kind = tag === 'fixed-already' ? 'released' : tag;
    if (mailboxPriority.get(kind) === 6 && Date.parse(comment.created_at) < options.minLowPriorityTime) {
      continue;
    }
    let text;
    if (Object.hasOwn(versionReplies, kind) && validVersion(key)) {
      text = versionReplies[kind](key);
    } else if (Object.hasOwn(issueReplies, kind) && /^[1-9]\d{0,9}$/.test(key)) {
      text = issueReplies[kind](key);
    } else if (kind === 'old-version' && validVersion(key)) {
      const [installed] = storedState(details, 'mailbox');
      const version = installed ?? lines[0].match(/^This was sent from LateJoinPlus ([\d.]+), and /)?.[1];
      const display = validVersion(version) && compareVersions(version, key) < 0 ? ' (' + version + ')' : '';
      text = "You're on an older LateJoinPlus" + display + '. Please update in your mod manager.';
    } else if (kind === 'other-mod' || kind === 'suspect-mod') {
      text = conflicts.mailboxComment(kind, conflictDetails(
        details?.startsWith('<!-- ljp-bot:mailbox:') ? details : null, key, options));
    }
    if (text && text.length < 600) result.push({ kind, key, text });
  }
  return result;
}

function gameMessageId(issue,update) {
  const hash = createHash('sha256').update(['game-reply-v1',issue,update.kind,update.key].join(':')).digest('hex');
  return [hash.slice(0,8),hash.slice(8,12),'5'+hash.slice(13,16),'8'+hash.slice(17,20),hash.slice(20,32)].join('-');
}
const trusted = comment => comment.user?.login === BOT && comment.user?.type === 'Bot';
const versionText = value => validVersion(value) ? value : 'unknown';
const shortField = value => /^[a-zA-Z0-9 _-]{1,40}$/.test(value) ? value : 'unknown';
const dateText = value => /^\d{4}-\d\d-\d\dT/.test(value || '') ?
  value.slice(0, 10) : 'unknown';

function cell(value, limit = 120) {
  return String(value || '—').split(/\r?\n/)[0].slice(0, limit)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/@/g, '&#64;').replace(/\|/g, '&#124;')
    .replace(/([\\\x60*_[\]~])/g, '\\$1');
}

function table(headers, rows) {
  return [
    '| ' + headers.join(' | ') + ' |',
    '| ' + headers.map(() => '---').join(' | ') + ' |',
    ...(rows.length ? rows.map(row => '| ' + row.join(' | ') + ' |') :
      ['| None | ' + headers.slice(1).map(() => '—').join(' | ') + ' |']),
  ].join('\n');
}

function storedRelay(body) {
  // Accept only our timestamp format and fixed reasons; never echo arbitrary text.
  const match = String(body || '').match(
    /^<!-- relay:(ok|fail):(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)(?::(HTTP [1-5]\d\d|timeout|not JSON|closed|invalid response|network error))? -->$/m);
  if (!match || (match[1] === 'fail') !== Boolean(match[3])) return null;
  const date = new Date(match[2]);
  if (!Number.isFinite(date.getTime()) ||
      date.toISOString().replace('.000Z', 'Z') !== match[2]) return null;
  return { ok: match[1] === 'ok', checked: match[2], reason: match[3] };
}

function relayLines(result) {
  if (!result) return [];
  const { ok, checked, reason } = result;
  return [
    ok ? 'Relay: OK (checked ' + checked + ')' :
      '**Relay problem:** ' + reason + ' (checked ' + checked +
        '). Reports from the game may be failing.',
    '<!-- relay:' + (ok ? 'ok:' : 'fail:') + checked +
      (ok ? '' : ':' + reason) + ' -->',
  ];
}

async function checkRelay(fetch, now) {
  const checked = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  async function request(path, body) {
    const signal = AbortSignal.timeout(RELAY_TIMEOUT_MS);
    try {
      const response = await fetch(RELAY + path, {
        method: body ? 'POST' : 'GET',
        headers: { Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        redirect: 'error',
        signal,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      // Only the dry run may be rate limited and still count as healthy.
      if (body && response.status === 429) return null;
      if (!response.ok) {
        return Number.isInteger(response.status) &&
          response.status >= 100 && response.status <= 599 ?
          'HTTP ' + response.status : 'invalid response';
      }
      let data;
      try {
        data = await response.json();
      } catch (error) {
        if (signal.aborted || ['TimeoutError', 'AbortError'].includes(error?.name)) {
          return 'timeout';
        }
        return 'not JSON';
      }
      if (!body && data?.open === false) return 'closed';
      if (data?.ok !== true || (body ? data?.dryRun !== true :
          data?.service !== 'ljp-reports' || data?.open !== true)) {
        return 'invalid response';
      }
      return null;
    } catch (error) {
      return signal.aborted || ['TimeoutError', 'AbortError'].includes(error?.name) ?
        'timeout' : 'network error';
    }
  }
  let reason = await request('/');
  if (!reason) {
    reason = await request('/report', {
      v: 1, mod: 'LateJoinPlus', modVersion: '0.0', gameVersion: '0.0',
      installId: randomBytes(16).toString('hex'), category: 'other',
      description: 'health check', role: 'menu', level: '', players: 0,
      language: 'en-US', mods: [], log: '', test: true,
    });
  }
  return { ok: !reason, checked, reason };
}

function reminders(now) {
  const today = now.toISOString().slice(0, 10);
  const days = date => (Date.parse(date + 'T00:00:00Z') -
    Date.parse(today + 'T00:00:00Z')) / 86400000;
  const lines = [];
  if (days(OUTSIDER_LIMIT_ENDS) <= 30) {
    lines.push('- ' + (OUTSIDER_LIMIT_ENDS < today ?
      '**Only-you limit on issues/comments ended ' + OUTSIDER_LIMIT_ENDS + '**' :
      'Only-you limit on issues/comments ends ' + OUTSIDER_LIMIT_ENDS) +
      ': renew it (see the check-reports notes).');
  }
  if (days(GITHUB_TOKEN_ENDS) <= 30) {
    lines.push('- ' + (GITHUB_TOKEN_ENDS < today ?
      "**The relay's GitHub token expired " + GITHUB_TOKEN_ENDS + '**' :
      "The relay's GitHub token expires " + GITHUB_TOKEN_ENDS) +
      ': make a new one and run `npx wrangler secret put GITHUB_TOKEN` in tools/bug-relay.');
  }
  return lines.length ? ['**Reminders**', lines.join('\n')] : [];
}

function stateMatch(body, kind) {
  return String(body || '').match(new RegExp(
    '^<!-- ljp-bot:' + kind + ':([A-Za-z0-9+/=]+) -->$', 'm'));
}

// JSON is base64 encoded so GUIDs cannot terminate a hidden dashboard comment.
function storedState(body, kind) {
  const match = stateMatch(body, kind);
  try {
    const value = JSON.parse(Buffer.from(match?.[1] || '', 'base64').toString('utf8'));
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function stateLine(kind, values) {
  return '\n\n<!-- ljp-bot:' + kind + ':' +
    Buffer.from(JSON.stringify(values)).toString('base64') + ' -->';
}

async function run({ github, context, core, fetch, now: fixedTime, env = process.env, rules = null }) {
  const clock = () => fixedTime ?? new Date();
  const now = clock();
  const api = github.rest.issues;
  const repo = context.repo;
  const commentCache = new Map();
  const logCache = new Map();
  const notifiedIssues = new Map();
  const webhook = String(env.DISCORD_CONFLICTS_WEBHOOK || '').trim();
  const privateWebhook = String(env.DISCORD_WEBHOOK || '').trim();
  if (!rules) {
    try {
      rules = conflicts.loadRules();
    } catch (error) {
      core.warning('conflicts/known-mods.json could not be read: ' + error.message);
      rules = { mods: [] };
    }
  }
  rules = { ...rules, mods: conflicts.activeRules(rules) };
  const ensured = new Set();
  const packagePromises = new Map();
  let latestPromise;
  let capped = false;

  async function list(extra = {}) {
    let count = 0;
    return github.paginate(api.listForRepo, {
      ...repo, state: 'all', per_page: 100,
      sort: 'created', direction: 'desc', ...extra,
    }, (response, done) => {
      const items = response.data.slice(0, LIMIT - count);
      count += items.length;
      if (count >= LIMIT) {
        capped = true;
        done();
      }
      return items.filter(issue => !issue.pull_request);
    });
  }

  async function latest() {
    if (!latestPromise) {
      latestPromise = (async () => {
        try {
          const response = await fetch(ENDPOINT, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(15000),
          });
          if (!response.ok) throw new Error('HTTP failure');
          const version = (await response.json())?.latest?.version_number;
          if (!validVersion(version)) throw new Error('Invalid version');
          return version;
        } catch {
          core.warning('Thunderstore is unavailable; release closing is skipped this run.');
          return null;
        }
      })();
    }
    return latestPromise;
  }

  function packageLatest(name) {
    if (!packagePromises.has(name)) {
      packagePromises.set(name, (async () => {
        try {
          if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error('Invalid package');
          const response = await fetch('https://thunderstore.io/api/experimental/package/' + name + '/', {
            headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000),
          });
          if (!response.ok) throw new Error('HTTP failure');
          const version = (await response.json())?.latest?.version_number;
          if (!validVersion(version)) throw new Error('Invalid version');
          return version;
        } catch {
          core.warning('Thunderstore package ' + name + ' is unavailable; its update check is skipped this run.');
          return null;
        }
      })());
    }
    return packagePromises.get(name);
  }

  async function ensureLabel(name) {
    if (ensured.has(name)) return;
    try {
      await api.getLabel({ ...repo, name });
    } catch (error) {
      if (error.status !== 404) throw error;
      try {
        await api.createLabel({
          ...repo, name,
          color: COLORS[name] || (FIX.test(name) ? '0e8a16' : (MOD.test(name) ? 'e4e669' : 'ededed')),
          description: SIG.test(name) ? 'Same error' :
            (FIX.test(name) ? 'Fix release version' :
              (MOD.test(name) ? 'Another mod caused it' : name.replace(/-/g, ' '))),
        });
      } catch (createError) {
        if (createError.status !== 422) throw createError;
        // Another actor may have created it between our GET and POST.
        await api.getLabel({ ...repo, name });
      }
    }
    ensured.add(name);
  }

  async function add(issue, name) {
    if (has(issue, name)) return;
    await ensureLabel(name);
    await api.addLabels({ ...repo, issue_number: issue.number, labels: [name] });
    issue.labels = [...(issue.labels || []), { name }];
  }

  async function remove(issue, name) {
    if (!has(issue, name)) return;
    try {
      await api.removeLabel({ ...repo, issue_number: issue.number, name });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    issue.labels = (issue.labels || []).filter(label =>
      (typeof label === 'string' ? label : label.name) !== name);
  }

  async function update(issue, change) {
    const response = await api.update({ ...repo, issue_number: issue.number, ...change });
    Object.assign(issue, response.data);
  }

  async function close(issue, reason) {
    if (issue.state !== 'closed' || issue.state_reason !== reason) {
      await update(issue, { state: 'closed', state_reason: reason });
    }
  }

  async function lock(issue) {
    if (has(issue, 'dashboard') || issue.locked) return;
    await api.lock({ ...repo, issue_number: issue.number });
    issue.locked = true;
  }

  async function comments(issue) {
    if (!commentCache.has(issue.number)) {
      commentCache.set(issue.number, await github.paginate(api.listComments, {
        ...repo, issue_number: issue.number, per_page: 100,
      }));
    }
    return commentCache.get(issue.number);
  }

  async function marked(issue, kind, key) {
    const tag = marker(kind, key);
    return (await comments(issue)).some(comment =>
      trusted(comment) && (comment.body || '').split('\n').includes(tag));
  }

  async function sendGameUpdates(issue) {
    if (!env.BOT_REPLY_SECRET || issue.user?.login !== repo.owner || has(issue, 'test') ||
        !issue.created_at || now - new Date(issue.created_at) > 30 * DAY_MS) return;
    const report = parseReport(issue.body);
    if (!/^mail-[a-f0-9]{32}$/.test(report?.reportId || '') || isTestReport(report)) return;
    const items = await comments(issue);
    const checkpoint = items.find(comment =>
      trusted(comment) && (comment.body || '').startsWith('<!-- ljp-bot:mailbox-delivery:'));
    const [limitedOn = null, ...history] = storedState(checkpoint?.body, 'mailbox-delivery');
    const delivered = new Map(history);
    const atLimit = day => day === limitedOn ||
      [...delivered.values()].filter(sentOn => sentOn === day).length >= MAILBOX_DAILY_LIMIT;
    if (atLimit(clock().toISOString().slice(0, 10))) return;

    const own = gameUpdates(items, {
      mods: report.mods, rules: rules.mods, minLowPriorityTime: clock() - 7 * DAY_MS,
    });
    const updates = own.filter(item => mailboxPriority.has(item.kind) &&
      (item.kind !== 'released' || !has(issue, 'regression')));
    // A report marked as a regression never gets "fixed" through the report it duplicates (review 11-24).
    for (const related of has(issue, 'regression') ? [] : own.filter(item => item.kind === 'duplicate')) {
      const {data: original} = await api.get({...repo, issue_number: Number(related.key)});
      if (original?.state !== 'closed' || has(original, 'regression')) continue;
      const fixed = fixOf(original);
      const notices = gameUpdates(await comments(original));
      updates.push(...notices.filter(item => item.kind === 'released' && item.key === fixed));
    }
    updates.sort((a, b) => mailboxPriority.get(a.kind) - mailboxPriority.get(b.kind));
    const seen = new Set(delivered.keys());
    let nextLimitedOn = null;
    for (const update of updates) {
      const id = gameMessageId(issue.number, update);
      if (seen.has(id)) continue;
      seen.add(id);
      if (update.kind === 'released') {
        const current = await latest();
        if (!current || compareVersions(current, update.key) < 0) continue;
      }
      const day = clock().toISOString().slice(0, 10);
      if (atLimit(day)) break;
      try {
        const response = await fetch(RELAY + '/bot', {
          method:'POST',redirect:'manual',signal:AbortSignal.timeout(RELAY_TIMEOUT_MS),
          headers:{'Content-Type':'application/json',Authorization:'Bearer '+env.BOT_REPLY_SECRET},
          body:JSON.stringify({issue:issue.number,action:'send',id,text:update.text})
        });
        if (response.status === 200) {
          delivered.set(id, day);
        } else if (response.status === 429) {
          // Any "slow down" stops this report's sends for now; only the relay's own daily cap waits a day
          // (review 11-24: a Cloudflare 429 with another body kept sending).
          if ((await response.json().catch(() => null))?.error === 'daily limit') nextLimitedOn = day;
          else core.warning('Game reply for #' + issue.number + ' is pending (HTTP 429).');
          break;
        } else if (!response.ok && response.status !== 404 && response.status !== 410) {
          core.warning('Game reply for #' + issue.number + ' is pending (HTTP ' + response.status + ').');
        }
      } catch { core.warning('Game reply for #' + issue.number + ' is pending.'); }
    }
    if (delivered.size === history.length && !nextLimitedOn) return;
    // These comments are already loaded for triage. Keep one delivery record on each report.
    const body = stateLine('mailbox-delivery', [nextLimitedOn, ...delivered]).trim();
    try {
      if (checkpoint) {
        await api.updateComment({ ...repo, comment_id: checkpoint.id, body });
        checkpoint.body = body;
      } else {
        const response = await api.createComment({ ...repo, issue_number: issue.number, body });
        items.push(response.data);
      }
    } catch {
      core.warning('Game reply delivery record for #' + issue.number + ' could not be saved.');
    }
  }

  function commentBody(kind, key, message, details) {
    return message + (details ? stateLine('mailbox', details) + '\n' : '\n\n') + marker(kind, key);
  }

  async function once(issue, kind, key, message, details = null) {
    notifiedIssues.set(issue.number, issue);
    if (await marked(issue, kind, key)) return;
    const response = await api.createComment({
      ...repo, issue_number: issue.number,
      body: commentBody(kind, key, message, details),
    });
    (await comments(issue)).push(response.data);
  }

  async function correctSuspects(issue, suspects, mods) {
    const { notes, owned } = suspectNotes(await comments(issue));
    const keep = new Set(suspects.map(({ mod }) => conflicts.labelFor(mod.guid)));
    for (const name of keep) await add(issue, name);
    // Keep the old markers until label removal succeeds, so a retry still knows what we own.
    for (const name of owned) if (!keep.has(name)) await remove(issue, name);
    const key = conflictKey(suspects);
    const message = conflicts.suspectComment(suspects);
    const details = conflicts.mailboxMods(suspects, mods);
    const body = commentBody('suspect-mod', key, message, details);
    const keeper = suspects.length && (notes.find(note => note.body === body) || notes[0]);
    if (suspects.length && !keeper) await once(issue, 'suspect-mod', key, message, details);
    for (const note of notes) {
      const replacement = note === keeper ? body : correction;
      if (note.body === replacement) continue;
      await api.updateComment({ ...repo, comment_id: note.id, body: replacement });
      note.body = replacement;
    }
    if (!labels(issue).some(name => MOD.test(name))) await remove(issue, 'suspect-mod');
  }

  // The stored report has the full log (stack frames, "Who patches ..."); the issue body only a snippet.
  async function storedLog(issue) {
    if (!logCache.has(issue.number)) {
      let text = '';
      const link = String(issue.body || '').match(/\]\((?:https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/main\/)?(reports\/(?:\d{4}\/\d{2}|inbox)\/[0-9a-z-]+\.txt)\)/);
      if (link) {
        try {
          const response = await github.rest.repos.getContent({ ...repo, path: link[1] });
          if (response.data?.content) text = Buffer.from(response.data.content, 'base64').toString('utf8');
        } catch (error) {
          core.info('Stored report for #' + issue.number + ' is unavailable: ' + error.message);
        }
      }
      logCache.set(issue.number, text);
    }
    return logCache.get(issue.number);
  }

  async function discord(content) {
    if (!webhook) return null;
    try {
      return await conflicts.discordSend(fetch, webhook, content);
    } catch (error) {
      core.warning('Discord: ' + error.message);
      return null;
    }
  }

  // Another mod in the player's list explains the errors. Known mods close the report; suspects
  // are labelled for the owner. Returns true when the report was closed here.
  async function otherMod(issue, newReport = false) {
    // Queued opened events may arrive after closing; never re-triage a closed report.
    if (issue.state !== 'open') return has(issue, 'other-mod') || has(issue, 'harmless');
    const log = await storedLog(issue);
    const reviewing = has(issue, 'suspect-mod') && !has(issue, 'other-mod');
    const report = parseReport(issue.body);
    const storedList = log ? conflicts.storedMods(log) : null;
    const modList = report?.mods || [];
    // An empty stored list falls back to the log's own mod lines (review 11-24: [] is truthy and skipped it).
    const mods = log ? (storedList?.length ? storedList : conflicts.parseMods(log)) : modList;
    if (newReport && (log || !String(issue.body).includes('](reports/') &&
        !String(issue.body).includes('/blob/main/reports/'))) {
      for (const { rule } of possibleFixes(log || issue.body, conflicts.parseMods(log || issue.body))) {
        await add(issue, conflicts.labelFor(rule.guid, 'mod-fixed:'));
      }
    }
    const { known, suspects } = conflicts.detect(log || issue.body, mods, rules);
    if (known.length) {
      const fresh = [];
      for (const { mod } of known) {
        const name = conflicts.labelFor(mod.guid);
        if (!has(issue, 'other-mod')) {
          // list() includes closed reports; a previous suspect is not a known conflict yet.
          const others = (await list({ labels: name })).filter(other =>
            other.number !== issue.number && has(other, 'other-mod'));
          if (!others.length) fresh.push(mod.guid.toLowerCase());
        }
        await add(issue, name);
      }
      await add(issue, 'other-mod');
      await remove(issue, 'suspect-mod');
      // Earlier suspect labels would count as known conflicts in the dashboard and Discord totals.
      const keep = new Set(known.map(k => conflicts.labelFor(k.mod.guid)));
      for (const name of labels(issue)) {
        if (MOD.test(name) && !keep.has(name)) await remove(issue, name);
      }
      // Our own mods logging an error too (not the relay's "First error this session" line) means
      // the other mod may not be the whole story: the owner looks, the report stays open.
      const ours = conflicts.ownErrors(log || issue.body);
      await once(issue, 'other-mod', conflictKey(known),
        conflicts.knownComment(known) + (ours ? '\n\nLateJoinPlus or Fixes+ logged errors in this session as well, so the owner will still look at it.' : ''),
        conflicts.mailboxMods(known, storedList || modList));
      if (!ours) await close(issue, 'not_planned');
      for (const { rule, mod } of known) {
        if (fresh.includes(mod.guid.toLowerCase())) {
          await discord(conflicts.newMessage(rule, mod, issue.number));
        }
      }
      return true;
    }
    if (reviewing) {
      // Without the full log there's nothing to check the old label against.
      if (!log.trim()) return false;
      await correctSuspects(issue, suspects, storedList || modList);
      return false;
    }
    if (suspects.length && issue.state === 'open') {
      for (const { mod } of suspects) await add(issue, conflicts.labelFor(mod.guid));
      await add(issue, 'suspect-mod');
      await once(issue, 'suspect-mod', conflictKey(suspects),
        conflicts.suspectComment(suspects), conflicts.mailboxMods(suspects, storedList || modList));
    }
    const harmless = conflicts.harmlessOnly(report?.errors, rules);
    if (!suspects.length && !has(issue, 'suspect-mod') && harmless &&
        !conflicts.ownErrors(log) && !conflicts.ownErrors(issue.body)) {
      // The issue snippet can omit the failed patch. Leave corrected reports for the owner.
      if ((await comments(issue)).some(item => trusted(item) && item.body === correction)) return false;
      await add(issue, 'harmless');
      await once(issue, 'harmless', issue.number,
        "No mod error in this report. These lines are the game's own messages:\n" +
        harmless.map(why => '- ' + why).join('\n') +
        '\n\nNothing to fix; if the game misbehaved, send a new report with a description of what happened.');
      await close(issue, 'not_planned');
      return true;
    }
    return false;
  }

  async function duplicate(issue, original) {
    await add(issue, 'duplicate');
    await once(issue, 'duplicate', original.number,
      'Same problem as #' + original.number + ' — following it there. Thanks!');
    await close(issue, 'not_planned');
  }

  async function regression(original, issue, report) {
    await add(original, 'regression');
    // These fixes demonstrably failed. Keeping them would immediately re-close
    // the reopened issue on the next daily release check.
    for (const version of fixes(original)) {
      if (compareVersions(version, report.version) <= 0) {
        await remove(original, 'fixed-in:' + version);
      }
    }
    if (original.state !== 'open') await update(original, { state: 'open' });
    await duplicate(issue, original);
  }

  async function opened(issue) {
    if (has(issue, 'dashboard')) return;
    const report = parseReport(issue.body);
    if (!report) {
      if (issue.title.startsWith('Remove report')) {
        await add(issue, 'removal-request');
        await once(issue, 'removal', issue.number, 'Thanks — the owner will remove it.');
      } else {
        await add(issue, 'manual');
      }
      return;
    }
    if (isTestReport(report)) {
      await add(issue, 'test');
      await once(issue, 'test', issue.number, 'Test report received — closing it.');
      await close(issue, 'completed');
      return;
    }

    // Resume a partially completed close without repeating routing or reopening
    // an original that may since have received another fix.
    for (const comment of await comments(issue)) {
      if (!trusted(comment)) continue;
      const duplicateTag = (comment.body || '').match(/^<!-- ljp-bot:duplicate:(\d+) -->$/m);
      const fixedTag = (comment.body || '').match(/^<!-- ljp-bot:fixed-already:([\d.]+) -->$/m);
      if (duplicateTag || fixedTag) {
        await add(issue, duplicateTag ? 'duplicate' : 'fixed-already');
        await close(issue, duplicateTag ? 'not_planned' : 'completed');
        return;
      }
    }

    // LateJoinPlus names mods that weren't installed from Thunderstore; it isn't supported with them.
    if (/^Not from Thunderstore: /m.test((await storedLog(issue)) || issue.body || '')) {
      await add(issue, 'unverified-mods');
      await once(issue, 'unverified-mods', 1,
        'This game had mods that weren\'t installed from Thunderstore (the report lists them under "Not from Thunderstore"). ' +
        'LateJoinPlus is only supported with mods from Thunderstore: please try without them, and if it still happens, send a new report from the game.');
    }
    if (await otherMod(issue, true)) return;

    // A stuck-loading report is grouped and named by what the loading screen waited for.
    const snap = stuckSnapshot(await storedLog(issue));
    const sig = snap ? stuckSignature(snap) : signature(report, rules);
    if (sig) await add(issue, sig);
    // Name it after what went wrong, not a harmless first line (the relay takes the first error-ish line).
    const stuckName = snap && report.version ? stuckTitle(report.version, snap) : null;
    const better = issue.state === 'open' &&
      (snap ? (stuckName && stuckName !== issue.title ? stuckName : null) : betterTitle(issue.title, report, rules));
    if (better) await update(issue, { title: better });
    const current = await latest();
    if (current && validVersion(report.version) &&
        compareVersions(report.version, current) < 0) {
      await add(issue, 'old-version');
      await once(issue, 'old-version', current,
        'This was sent from LateJoinPlus ' + report.version + ', and ' + current +
        ' is out. Please update in r2modman; if it still happens, send a new report from the game.',
        [report.version]);
    }
    if (!sig) return;

    const candidates = (await list({ labels: sig, direction: 'asc' }))
      .filter(other => other.number !== issue.number &&
        !has(other, 'test') && !has(other, 'dashboard'))
      .sort(oldest);
    const original = candidates[0];
    // An opened event can arrive late: never make an older issue point forward.
    if (!original || oldest(original, issue) >= 0) return;

    if (validVersion(report.version) &&
        await marked(original, 'regression', issue.number)) {
      await regression(original, issue, report);
      return;
    }
    if (original.state === 'open') {
      await once(original, 'seen', issue.number,
        'Seen again in #' + issue.number + ' (v' + versionText(report.version) +
        ', ' + shortField(report.role) + ', ' +
        (/^\d{1,6}$/.test(report.players) ? report.players : 'unknown') +
        ' players, ' + shortField(report.language) + ').');
      await duplicate(issue, original);
      return;
    }
    const fixed = fixOf(original);
    if (fixed && validVersion(report.version)) {
      if (compareVersions(report.version, fixed) >= 0) {
        // Record intent before mutating state, so a failed run can resume it.
        await once(original, 'regression', issue.number,
          'It happened again in v' + report.version + ' (#' + issue.number +
          '), after the fix in ' + fixed + '.');
        await regression(original, issue, report);
      } else {
        await add(issue, 'fixed-already');
        await once(issue, 'fixed-already', fixed,
          'This is fixed in LateJoinPlus ' + fixed + '. Please update in r2modman.');
        await close(issue, 'completed');
      }
      return;
    }
    await once(issue, 'related', original.number, 'Looks like #' + original.number + '.');
  }

  async function releaseCheck(issues) {
    const current = await latest();
    if (!current) return;
    for (const issue of issues) {
      if (issue.state !== 'open' || has(issue, 'dashboard')) continue;
      // Multiple fix labels mean the newest promised fix must be released.
      const fixed = fixOf(issue);
      if (!fixed || compareVersions(current, fixed) < 0) continue;
      await once(issue, 'released', fixed,
        'Fixed in LateJoinPlus ' + fixed +
        ' — update in r2modman. If it still happens, send a new report from the game.');
      await remove(issue, 'regression');
      await close(issue, 'completed');
    }
  }

  // One message in the known-mod-conflicts channel holds the list; it's edited when the list
  // changes. The message id and the last content's hash live in a hidden dashboard line.
  async function discordList(previousBody, modCounts, updates) {
    const previous = String(previousBody || '').match(/^<!-- ljp-bot:discord-list:(\d+):([0-9a-f]+) -->$/m);
    // Keep the id while the webhook is off, so re-enabling it reuses the same message.
    if (!webhook) return previous ? '\n\n' + previous[0] : '';
    // One message: the heading as text, the list in embed boxes (it no longer fits 2000 characters).
    const content = conflicts.listPayload(rules, modCounts, now, updates);
    const hash = createHash('sha1').update(JSON.stringify(content)).digest('hex').slice(0, 12);
    let id = previous ? previous[1] : null;
    // Even unchanged content needs an edit to notice a message deleted in Discord.
    try {
      if (!id || !(await conflicts.discordEdit(fetch, webhook, id, content))) {
        id = await conflicts.discordSend(fetch, webhook, content);
      }
    } catch (error) {
      core.warning('Discord list: ' + error.message);
      return previous ? '\n\n' + previous[0] : '';
    }
    return id ? '\n\n<!-- ljp-bot:discord-list:' + id + ':' + hash + ' -->' : '';
  }

  function possibleFixes(text, mods) {
    return rules.mods.flatMap(rule => {
      const mod = mods.find(mod => mod.guid.toLowerCase() === rule.guid.toLowerCase());
      if (!mod || !validVersion(mod.version) || !validVersion(rule.brokenUpTo) ||
          compareVersions(mod.version, rule.brokenUpTo) <= 0) return [];
      const regex = rule.regex || (rule.evidence || []).map(source => new RegExp(source, 'i'));
      return regex.some(re => re.test(text)) ? [] : [{ rule, mod }];
    });
  }

  async function modUpdates(previousBody) {
    const pairs = kind => storedState(previousBody, kind).filter(pair =>
      Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && validVersion(pair[1]));
    const announced = new Map(pairs('updates').map(pair => [JSON.stringify(pair), pair]));
    const fixed = new Set(storedState(previousBody, 'fixed').filter(guid => typeof guid === 'string'));
    const updates = new Map(pairs('update-out'));
    // Thunderstore package versions often differ from the plugin versions in reports (Spawn Browser:
    // plugin 4.0.0, package 4.5.4), so an update is judged against the package version the rule was
    // written for (packageVersion), never against brokenUpTo.
    const baseline = rule => rule.packageVersion || rule.brokenUpTo;
    const eligible = rules.mods.filter(rule => rule.package && validVersion(baseline(rule)));
    if (['schedule', 'workflow_dispatch'].includes(context.eventName)) {
      // Check every package, including uncapped rules; only capped rules can be update-out.
      await Promise.all(rules.mods.filter(rule => rule.package).map(rule => packageLatest(rule.package)));
      for (const rule of eligible) {
        const version = await packageLatest(rule.package);
        const guid = rule.guid.toLowerCase();
        if (!version) continue;
        updates.delete(guid);
        if (compareVersions(version, baseline(rule)) > 0) updates.set(guid, version);
      }
    }
    for (const [guid, version] of updates) {
      const rule = eligible.find(rule => rule.guid.toLowerCase() === guid);
      if (!rule || compareVersions(version, baseline(rule)) <= 0) { updates.delete(guid); continue; }
      const pair = [guid, version];
      const key = JSON.stringify(pair);
      if (!announced.has(key) && await discord('**Update:** ' + rule.name + ' ' + version +
          ' is out; new reports will show if it works now.')) announced.set(key, pair);
    }
    for (const mod of rules.fixed || []) {
      const guid = mod.guid.toLowerCase();
      if (!fixed.has(guid) && await discord('**Works again:** ' + mod.name + ' ' + mod.fixedIn +
          '. Removed from the list.')) fixed.add(guid);
    }
    return { updates, markers: stateLine('updates', [...announced.values()]) +
      stateLine('fixed', [...fixed]) + stateLine('update-out', [...updates]) };
  }

  async function privateNotifications(dash, suspectRows) {
    const previous = kind => {
      const match = stateMatch(dash.body, kind);
      return match ? '\n\n' + match[0] : '';
    };
    const suspects = 'suspects-told';
    const day = 'suspects-day';
    const dependabot = 'dependabot-told';
    let suspectState = previous(suspects) + previous(day);
    let pullState = previous(dependabot);
    if (!privateWebhook || !['schedule', 'workflow_dispatch'].includes(context.eventName)) {
      return suspectState + pullState;
    }

    const url = 'https://github.com/' + repo.owner + '/' + repo.repo;
    const today = now.toISOString().slice(0, 10);
    try {
      if (storedState(dash.body, day)[0] !== today) {
        const known = new Set([...rules.mods, ...(rules.fixed || [])].flatMap(rule =>
          [rule.guid.toLowerCase(), conflicts.labelFor(rule.guid).slice(4)]));
        const told = new Set(storedState(dash.body, suspects));
        const pending = [];
        for (const [guid, issues] of suspectRows) {
          if (/[^a-z0-9 ._()-]/.test(guid) || !guid || known.has(guid)) continue;
          const hash = createHash('sha1').update(guid).digest('hex').slice(0, 8);
          if (!told.has(hash)) pending.push({ guid, issues, hash });
        }
        if (pending.length) {
          pending.sort((a, b) => b.issues.length - a.issues.length || a.guid.localeCompare(b.guid));
          const heading = '**Newly suspected mods** (not proven, the errors only point at them)';
          const lines = pending.slice(0, 10).map(({ guid, issues }) =>
            '`' + guid + '` — ' + issues.length + ' open ' + (issues.length === 1 ? 'report' : 'reports') +
            ': ' + issues.slice(0, 3).map(issue => '[#' + issue.number + '](' + url + '/issues/' + issue.number + ')').join(' '));
          const message = () => {
            const more = pending.length - lines.length;
            return [heading, ...lines, ...(more ?
              ['[and ' + more + ' more on the dashboard](' + url + '/issues/' + dash.number + ')'] : [])].join('\n');
          };
          while (message().length >= 1900 && lines.length) lines.pop();
          if (!await conflicts.discordSend(fetch, privateWebhook, message())) throw new Error();
          for (const { hash } of pending) told.add(hash);
          suspectState = stateLine(suspects, [...told].slice(-1000)) + stateLine(day, [today]);
        }
      }
    } catch {
      core.warning('Discord suspected mods could not be posted.');
    }

    try {
      const pulls = (await github.paginate(github.rest.pulls.list, { ...repo, state: 'open', per_page: 100 }))
        .filter(pull => pull.user?.login === 'dependabot[bot]');
      const open = new Set(pulls.map(pull => pull.number));
      const history = storedState(dash.body, dependabot);
      const told = new Map(history.filter(pair => Array.isArray(pair) && open.has(pair[0]))
        .map(pair => [JSON.stringify(pair), pair]));
      for (const pull of pulls) {
        const pair = [pull.number, pull.title];
        const key = JSON.stringify(pair);
        if (told.has(key)) continue;
        try {
          const title = pull.title.replace(/`/g, '').replace(/[\r\n]+/g, ' ').slice(0, 150);
          const content = '**Dependabot:** ' + title + '\n' + url + '/pull/' + pull.number;
          if (!await conflicts.discordSend(fetch, privateWebhook, content)) throw new Error();
          told.set(key, pair);
        } catch {
          core.warning('Discord Dependabot request #' + pull.number + ' could not be posted.');
        }
      }
      const next = [...told.values()];
      if (JSON.stringify(next) !== JSON.stringify(history)) pullState = stateLine(dependabot, next);
    } catch {
      core.warning('Dependabot requests could not be listed.');
    }
    return suspectState + pullState;
  }

  async function dashboard() {
    const current = await latest();
    const all = await list();
    let dash = all.filter(issue =>
      has(issue, 'dashboard') && issue.title === 'Report dashboard').sort(oldest)[0];
    if (!dash) {
      dash = (await list({ labels: 'dashboard', direction: 'asc' }))
        .filter(issue => issue.title === 'Report dashboard').sort(oldest)[0];
    }

    const problems = all.filter(issue => !excluded(issue));
    const groups = new Map();
    const needs = [];
    const waiting = [];
    const recent = [];
    const cutoff = now.getTime() - 14 * 86400000;
    const harmlessClosed = all.filter(issue => has(issue, 'harmless') && issue.state === 'closed' &&
      Date.parse(issue.closed_at) >= cutoff && Date.parse(issue.closed_at) <= now.getTime()).length;
    const unusual = all.filter(issue =>
      issue.state === 'closed' && !has(issue, 'dashboard') && !has(issue, 'manual') &&
      (has(issue, 'test') || has(issue, 'duplicate')) && parseReport(issue.body) &&
      Date.parse(issue.closed_at) >= now.getTime() - 86400000 &&
      Date.parse(issue.closed_at) <= now.getTime()).length;
    for (const issue of problems) {
      const report = parseReport(issue.body);
      const fixed = fixOf(issue);
      if (issue.state === 'open') {
        const sig = sigOf(issue);
        const key = sig || 'issue-' + issue.number;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(issue);
        if (fixed) waiting.push([issue, fixed]);
        if (report && !sig && !signature(report, rules) && !report.description.trim()) {
          await add(issue, 'needs-info');
          needs.push(issue);
        }
      } else if (fixed && Date.parse(issue.closed_at) >= cutoff &&
                 Date.parse(issue.closed_at) <= now.getTime()) {
        recent.push([issue, fixed]);
      }
    }

    // Counts per other mod, from the mod: labels (no extra API calls).
    const modCounts = new Map();
    const suspectRows = new Map();
    for (const issue of all) {
      if (has(issue, 'dashboard')) continue;
      for (const name of labels(issue)) {
        if (!MOD.test(name)) continue;
        const guid = name.slice(4);
        if (has(issue, 'other-mod')) modCounts.set(guid, (modCounts.get(guid) || 0) + 1);
        else if (has(issue, 'suspect-mod') && issue.state === 'open') {
          if (!suspectRows.has(guid)) suspectRows.set(guid, []);
          suspectRows.get(guid).push(issue);
        }
      }
    }
    const knownRows = rules.mods.map(rule => [rule.name, rule.brokenUpTo ? '<= ' + rule.brokenUpTo : 'all',
      cell(rule.problem, 90), cell(rule.fix, 40), String(modCounts.get(conflicts.labelFor(rule.guid).slice(4)) || 0)])
      .sort((a, b) => Number(b[4]) - Number(a[4]) || a[0].localeCompare(b[0]));
    const possible = new Map();
    for (const issue of all) {
      if (has(issue, 'dashboard') || !labels(issue).some(name => name.startsWith('mod-fixed:'))) continue;
      const text = await storedLog(issue) || issue.body;
      for (const { rule, mod } of possibleFixes(text, conflicts.parseMods(text))) {
        if (!has(issue, conflicts.labelFor(rule.guid, 'mod-fixed:'))) continue;
        const guid = rule.guid.toLowerCase();
        if (!possible.has(guid)) possible.set(guid, { rule, versions: new Set(), reports: [] });
        possible.get(guid).versions.add(mod.version);
        possible.get(guid).reports.push('#' + issue.number);
      }
    }
    const possibleRows = [...possible.values()].sort((a, b) => a.rule.name.localeCompare(b.rule.name))
      // A common mod (REPOLib) is in nearly every report, so the list is capped (12-13: ~300 numbers).
      .map(({ rule, versions, reports }) => [cell(rule.name), [...versions].sort(compareVersions).join(', '),
        reports.slice(0, 6).join(' ') + (reports.length > 6 ? ' and ' + (reports.length - 6) + ' more' : '')]);
    const suspectTable = [...suspectRows].map(([guid, issues]) => [guid, String(issues.length),
      issues.sort(oldest).slice(0, 6).map(issue => '#' + issue.number).join(' ')])
      .sort((a, b) => Number(b[1]) - Number(a[1]) || a[0].localeCompare(b[0]));

    const rows = [];
    for (const [key, open] of groups) {
      open.sort(oldest);
      const root = open[0];
      const numbers = new Set(open.map(issue => String(issue.number)));
      const seen = [...open];
      if (SIG.test(key)) {
        for (const issue of problems) {
          if (issue.state !== 'closed' || !has(issue, 'duplicate') ||
              sigOf(issue) !== key) continue;
          const pointsHere = (await comments(issue)).some(comment => {
            if (!trusted(comment)) return false;
            const match = (comment.body || '').match(/^<!-- ljp-bot:duplicate:(\d+) -->$/m);
            return match && numbers.has(match[1]);
          });
          if (pointsHere) seen.push(issue);
        }
      }
      const versions = [...new Set(seen.map(issue => parseReport(issue.body)?.version)
        .filter(validVersion))].sort(compareVersions);
      const last = seen.map(issue => issue.created_at).sort().at(-1);
      rows.push({
        count: seen.length, last, number: root.number,
        values: ['#' + root.number, String(seen.length),
          versions.join(', ') || 'unknown', dateText(last),
          cell(parseReport(root.body)?.category || 'unknown', 40), cell(root.title)],
      });
    }
    rows.sort((a, b) => b.count - a.count ||
      String(b.last).localeCompare(String(a.last)) || a.number - b.number);
    waiting.sort((a, b) => oldest(a[0], b[0]));
    needs.sort(oldest);
    recent.sort((a, b) => String(b[0].closed_at).localeCompare(String(a[0].closed_at)));
    const relay = ['schedule', 'workflow_dispatch'].includes(context.eventName) ?
      await checkRelay(fetch, now) : storedRelay(dash?.body);
    const modState = await modUpdates(dash?.body);
    const body = [
      ...relayLines(relay),
      ...reminders(now),
      ...(unusual > 20 ? ['Unusual volume in the last 24 h: ' + unusual + ' reports.'] : []),
      'Updated ' + now.toISOString() + '. Latest LateJoinPlus on Thunderstore: ' +
        (current || 'unavailable') + '.',
      'Harmless game-message reports closed in the last 14 days: ' + harmlessClosed,
      ...(capped ? ['Issue scans are limited to 5,000 entries; older reports may be omitted.'] : []),
      '**Open problems**',
      table(['Issue', 'Seen', 'Versions', 'Last seen', 'Category', 'Title'],
        rows.slice(0, 50).map(row => row.values)),
      '**Fix waiting for release**',
      table(['Issue', 'Version'], waiting.map(([issue, fixed]) =>
        ['#' + issue.number, fixed])),
      '**Fixed in the last 14 days**',
      table(['Issue', 'Version', 'Closed'], recent.map(([issue, fixed]) =>
        ['#' + issue.number, fixed, dateText(issue.closed_at)])),
      '**Needs info**',
      table(['Issue', 'Date'], needs.map(issue =>
        ['#' + issue.number, dateText(issue.created_at)])),
      '**Mods that break the game** (conflicts/known-mods.json; reports with them are closed on arrival)',
      table(['Mod', 'Versions', 'Problem', 'Fix', 'Reports'], knownRows),
      '**Possibly fixed**',
      table(['Mod', 'Newer version seen', 'Reports'], possibleRows),
      '**Suspected mods** (open reports whose errors point at a mod with no rule yet)',
      table(['Mod', 'Reports', 'Issues'], suspectTable),
    ].join('\n\n') + modState.markers + await discordList(dash?.body, modCounts, modState.updates);

    await ensureLabel('dashboard');
    const created = !dash;
    if (created) {
      dash = (await api.create({
        ...repo, title: 'Report dashboard', body, labels: ['dashboard'],
      })).data;
    }
    const privateState = await privateNotifications(dash, suspectRows);
    if (!created || privateState) await update(dash, { body: body + privateState });
    try {
      await github.graphql(
        'mutation($id: ID!) { pinIssue(input: {issueId: $id}) { issue { id } } }',
        { id: dash.node_id });
    } catch {
      core.info('Dashboard pinning was unavailable; the dashboard is still updated.');
    }
  }

  try {
    if (context.eventName === 'issues') {
      const payload = context.payload;
      if (payload.issue && !payload.issue.pull_request) {
        // Refresh mutable state: queued events can contain stale labels/state.
        const issue = (await api.get({
          ...repo, issue_number: payload.issue.number,
        })).data;
        const outsider = payload.issue.user?.login !== repo.owner;
        try {
          if (!has(issue, 'dashboard') && outsider) {
            // The relay posts as the owner. A copied report body is not proof of origin.
            await add(issue, 'manual');
            await once(issue, 'game-only', issue.number,
              'Please send reports from the game (LateJoinPlus menu → Send a bug report).');
            await close(issue, 'not_planned');
          } else {
            if (payload.action === 'opened') await opened(issue);
            if (payload.action === 'labeled') {
              const match = String(payload.label?.name || '').match(FIX);
              if (match && has(issue, match[0]) && !has(issue, 'dashboard')) {
                await ensureLabel(match[0]);
                await once(issue, 'fix-ready', match[1],
                  'A fix is ready and will be in LateJoinPlus ' + match[1] + '.');
                await releaseCheck([issue]);
              }
            }
          }
        } finally {
          // Protect every triage exit, including partial failures and retries.
          if (outsider || parseReport(issue.body)) await lock(issue);
          if (!outsider) await sendGameUpdates(issue);
          for (const notified of notifiedIssues.values()) {
            if (notified.number !== issue.number) await sendGameUpdates(notified);
          }
        }
      }
    } else if (['schedule', 'workflow_dispatch'].includes(context.eventName)) {
      const all = await list();
      const failed = new Set();
      function warn(issue, error) {
        failed.add(issue.number);
        core.warning('Could not check report #' + issue.number + ': ' + error.message);
      }
      // In a burst a waiting run can be replaced, so a report's own run may never happen.
      // Every triaged report is locked, so an unlocked one still needs it.
      for (const issue of all) {
        if (issue.state === 'open' && !issue.locked && !has(issue, 'dashboard') && parseReport(issue.body)) {
          try {
            await opened(issue);
            await lock(issue);
          } catch (error) {
            warn(issue, error);
          }
        }
      }
      // New rules in conflicts/known-mods.json apply to reports that are already open.
      for (const issue of all) {
        if (failed.has(issue.number)) continue;
        if (issue.state === 'open' && !excluded(issue) && !has(issue, 'other-mod') && parseReport(issue.body)) {
          try {
            await otherMod(issue);
          } catch (error) {
            warn(issue, error);
          }
        }
      }
      // Several fixed-in labels at once (2026-11-11: 13 in a minute) replaced each other's waiting
      // runs, so most reports never got their "fix is ready" note. Post any that are missing.
      for (const issue of all) {
        if (failed.has(issue.number) || issue.state !== 'open' || has(issue, 'dashboard')) continue;
        for (const name of labels(issue)) {
          const match = String(name).match(FIX);
          if (match) {
            await once(issue, 'fix-ready', match[1],
              'A fix is ready and will be in LateJoinPlus ' + match[1] + '.');
          }
        }
      }
      // Never relay an old accusation after a partial edit.
      const checked = all.filter(issue => !failed.has(issue.number));
      await releaseCheck(checked);
      for (const issue of checked) await sendGameUpdates(issue);
    }
  } finally {
    // Re-read after mutations; bot-generated events do not run another workflow.
    await dashboard();
  }
}

module.exports = { run, parseReport, signature, betterTitle, firstMeaningful, stuckSnapshot, stuckSummary, stuckSignature, stuckTitle,compareVersions, isTestReport, gameUpdates, gameMessageId };
