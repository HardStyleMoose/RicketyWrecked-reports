'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { run, parseReport, signature, betterTitle, firstMeaningful, compareVersions, isTestReport, gameUpdates, gameMessageId, stuckSnapshot, stuckSummary, stuckSignature, stuckTitle } = require('./reports');
const conflicts = require('./conflicts');

const NOW = new Date('2026-10-28T06:17:00Z');
const RELAY = 'https://ljp-reports.ricketywrecked.workers.dev';
const WEBHOOK = 'https://discord.com/api/webhooks/123/fake';
const PRIVATE_WEBHOOK = 'https://discord.com/api/webhooks/456/fake';
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const clone = value => structuredClone(value);
const bot = { login: 'github-actions[bot]', type: 'Bot' };
const tag = (kind, key) => '<!-- ljp-bot:' + kind + ':' + key + ' -->';
const defaultError = '[23:06:00.001] [Error  : Unity Log] NullReferenceException: value 42\n  at Foo.Bar ()';

function report(options = {}) {
  const {
    version = '1.2.0', description = 'It broke', errors = defaultError,
    role = 'menu', players = '0', language = 'en-US', category = 'other',
    reportId = '20261028-161430-818a5d', mods = [],
    fence = '\x60\x60\x60',
  } = options;
  return [
    '| Field | Value |', '| --- | --- |',
    '| Mod | LateJoinPlus ' + version + ' |',
    '| Game | 0.4.4.3 |', '| Role | ' + role + ' |',
    '| Level | Level - Main Menu |', '| Players | ' + players + ' |',
    '| Language | ' + language + ' |', '| Category | ' + category + ' |',
    '| Report | ' + reportId + ' |', '',
    '### Description', fence, description, fence, '',
    ...(errors === null ? [] : ['### Errors in this session', fence, errors, fence, '']),
    '### Mods (' + (mods.length + 1) + ')', fence,
    '- "LateJoinPlus" | "ricketywrecked.repo.latejoinplus" | "1.2.0"',
    ...mods,
    fence, '', '[Full sanitized report](https://example.com/report.txt)',
  ].join('\n');
}

function issue(number, options = {}) {
  return {
    number, node_id: 'I_' + number, title: '[1.2.0] other: It broke',
    body: report(), labels: [], state: 'open', state_reason: null,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, number)).toISOString(),
    closed_at: null, locked: false, user: { login: 'HardStyleMoose', type: 'User' },
    ...options,
  };
}

const sig = signature(parseReport(report()));
const has = (item, label) => item.labels.some(value =>
  (typeof value === 'string' ? value : value.name) === label);

function fake(initial = [], latest = '1.2.0') {
  const issues = new Map(initial.map(item => [item.number, clone(item)]));
  const comments = new Map();
  const labels = new Map();
  for (const item of initial) for (const label of item.labels) {
    const name = typeof label === 'string' ? label : label.name;
    labels.set(name, { name, color: 'ffffff' });
  }
  const calls = [];
  const warnings = [];
  const infos = [];
  const state = {
    latest, fetchMode: 'ok', pinFails: false, failClose: 0, raceLabel: null,
    fetchCount: 0, failAdd: null, failLock: 0,
    now: new Date(NOW), relayCalls: [], gameReplies: [], gameReplyResponse: () => ({ ok: true, status: 200 }),
    relayGet: 'ok', relayPost: 'ok',
    rules: { mods: [] }, env: {}, logs: new Map(), discordCalls: [], discordMode: 200,
    packages: {}, packageCalls: [], pulls: [], privateDiscordMode: 200,
  };
  function failure(status) { return Object.assign(new Error('Fake failure'), { status }); }
  function record(name, params) { calls.push({ name, ...clone(params) }); }
  const api = {};
  for (const name of ['listForRepo', 'listComments']) {
    api[name] = async params => {
      record(name, params);
      let data;
      if (name === 'listComments') {
        data = comments.get(params.issue_number) || [];
      } else {
        data = [...issues.values()].filter(item =>
          (params.state === 'all' || item.state === params.state) &&
          (!params.labels || params.labels.split(',').every(label => has(item, label))));
        data.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.number - b.number);
        if (params.direction !== 'asc') data.reverse();
      }
      const start = ((params.page || 1) - 1) * params.per_page;
      return { data: clone(data.slice(start, start + params.per_page)) };
    };
  }
  for (const name of ['get', 'getLabel', 'createLabel', 'addLabels', 'removeLabel',
    'createComment', 'updateComment', 'create', 'update', 'lock']) {
    api[name] = async params => {
      record(name, params);
      const item = issues.get(params.issue_number);
      let data;
      if (name === 'lock') {
        assert(!Object.hasOwn(params, 'lock_reason'));
        assert(!has(item, 'dashboard'));
        if (state.failLock > 0) { state.failLock--; throw failure(503); }
        item.locked = true;
        data = {};
      }
      if (name === 'get') data = item;
      if (name === 'getLabel') {
        if (!labels.has(params.name)) throw failure(404);
        data = labels.get(params.name);
      }
      if (name === 'createLabel') {
        if (state.raceLabel === params.name) {
          labels.set(params.name, clone(params));
          state.raceLabel = null;
          throw failure(422);
        }
        if (labels.has(params.name)) throw failure(422);
        labels.set(params.name, clone(params));
        data = params;
      }
      if (name === 'addLabels') {
        if (params.labels.includes(state.failAdd)) {
          state.failAdd = null;
          throw failure(503);
        }
        for (const name of params.labels) {
          assert(labels.has(name), 'Label must exist before use');
          if (!has(item, name)) item.labels.push({ name });
        }
        data = item.labels;
      }
      if (name === 'removeLabel') {
        item.labels = item.labels.filter(label =>
          (typeof label === 'string' ? label : label.name) !== params.name);
        data = item.labels;
      }
      if (name === 'createComment') {
        data = { id: calls.length, body: params.body, user: bot, created_at: state.now.toISOString() };
        if (!comments.has(item.number)) comments.set(item.number, []);
        comments.get(item.number).push(data);
      }
      if (name === 'updateComment') {
        data = [...comments.values()].flat().find(comment => comment.id === params.comment_id);
        assert(data, 'Comment to update must exist');
        data.body = params.body;
      }
      if (name === 'create') {
        const number = Math.max(0, ...issues.keys()) + 1;
        data = issue(number, params);
        issues.set(number, data);
      }
      if (name === 'update') {
        if (params.state === 'closed' && state.failClose > 0) {
          state.failClose--;
          throw failure(503);
        }
        for (const key of ['title', 'body', 'state', 'state_reason']) {
          if (Object.hasOwn(params, key)) item[key] = params[key];
        }
        if (params.state === 'closed') item.closed_at = state.now.toISOString();
        if (params.state === 'open') {
          item.closed_at = null;
          item.state_reason = null;
        }
        data = item;
      }
      return { data: clone(data) };
    };
  }
  const github = {
    rest: { issues: api, pulls: {
      async list(params) {
        record('listPulls', params);
        assert.equal(params.state, 'open');
        const start = (params.page - 1) * params.per_page;
        return { data: clone(state.pulls.slice(start, start + params.per_page)) };
      },
    }, repos: {
      async getContent(params) {
        record('getContent', params);
        if (!state.logs.has(params.path)) throw failure(404);
        return { data: { content: Buffer.from(state.logs.get(params.path)).toString('base64') } };
      },
    } },
    async paginate(method, params, mapper) {
      record('paginate', params);
      const result = [];
      for (let page = 1; ; page++) {
        const response = await method({ ...params, page });
        let done = false;
        result.push(...(mapper ? mapper(response, () => { done = true; }) : response.data));
        if (done || response.data.length < params.per_page) break;
      }
      return result;
    },
    async graphql(query, variables) {
      record('graphql', { query, variables });
      assert(query.includes('pinIssue'));
      if (state.pinFails) throw failure(403);
      return { pinIssue: { issue: { id: variables.id } } };
    },
  };
  const env = {
    issues, labels, comments, calls, warnings, infos, state, github,
    count(number, kind) {
      return (comments.get(number) || []).filter(comment =>
        comment.user.login === bot.login &&
        comment.body.includes('<!-- ljp-bot:' + kind + ':')).length;
    },
    dashboard() {
      return [...issues.values()].find(item =>
        item.title === 'Report dashboard' && has(item, 'dashboard'));
    },
    async fire(action = 'opened', number = 1, label, eventName = 'issues') {
      return run({
        github, now: state.now, rules: state.rules, env: state.env,
        context: {
          repo: { owner: 'HardStyleMoose', repo: 'RicketyWrecked-reports' },
          eventName,
          payload: { action, issue: clone(issues.get(number)), label: { name: label } },
        },
        core: { warning: message => warnings.push(message), info: message => infos.push(message) },
        fetch: async (url, options) => {
          if ([WEBHOOK, PRIVATE_WEBHOOK].some(webhook => url.startsWith(webhook))) {
            state.discordCalls.push({ url, ...options });
            assert(options.signal instanceof AbortSignal);
            assert.deepEqual(JSON.parse(options.body).allowed_mentions, { parse: [] });
            const isPrivate = url.startsWith(PRIVATE_WEBHOOK);
            const mode = isPrivate ? state.privateDiscordMode : state.discordMode;
            if (mode === 'network') throw new Error(isPrivate ? 'Network failure: ' + url : 'Network failure');
            const status = mode === 404 && options.method === 'POST' ? 200 :
              (typeof mode === 'number' ? mode : 200);
            return { ok: status >= 200 && status < 300, status,
              json: async () => {
                if (mode === 'json') throw new Error('Bad JSON');
                return { id: String(100 + state.discordCalls.length) };
              } };
          }
          if (url === RELAY + '/bot') {
            assert.equal(options.method, 'POST');
            assert.equal(options.redirect, 'manual');
            assert.equal(options.headers.Authorization, 'Bearer ' + state.env.BOT_REPLY_SECRET);
            const reply = JSON.parse(options.body);
            state.gameReplies.push(reply);
            return state.gameReplyResponse(reply);
          }
          if (url.startsWith(RELAY)) {
            assert([RELAY + '/', RELAY + '/report'].includes(url));
            state.relayCalls.push({ url, options });
            assert(options.signal instanceof AbortSignal);
            assert.equal(options.redirect, 'error');
            assert.equal(options.headers.Accept, 'application/json');
            const post = url.endsWith('/report');
            assert.equal(options.method, post ? 'POST' : 'GET');
            const mode = post ? state.relayPost : state.relayGet;
            if (mode === 'timeout') {
              throw Object.assign(new Error('SECRET'), { name: 'TimeoutError' });
            }
            if (mode === 'network') throw new Error('SECRET @person');
            const status = typeof mode === 'number' ? mode : 200;
            return {
              ok: status >= 200 && status < 300, status,
              json: async () => {
                if (mode === 'json' || status === 429) throw new Error('SECRET');
                if (mode === 'body-timeout') {
                  throw Object.assign(new Error('SECRET'), { name: 'AbortError' });
                }
                if (mode === 'invalid') return { ok: 'true', reason: 'SECRET @person' };
                if (mode === 'service') return { ok: true, service: 'wrong', open: true };
                if (mode === 'dry-run') return { ok: true, dryRun: false };
                return post ? { ok: true, dryRun: true } :
                  { ok: true, service: 'ljp-reports', open: mode !== 'closed' };
              },
            };
          }
          const packageMatch = url.match(/^https:\/\/thunderstore\.io\/api\/experimental\/package\/([\w.-]+\/[\w.-]+)\/$/);
          if (packageMatch && packageMatch[1] !== 'RicketyWrecked/LateJoinPlus') {
            const name = packageMatch[1];
            state.packageCalls.push({ name, url, options });
            assert(options.signal instanceof AbortSignal);
            assert.equal(options.headers.Accept, 'application/json');
            const version = state.packages[name];
            if (version === 'throw') throw new Error('Network failure');
            return { ok: version !== 'http', json: async () => {
              if (version === 'json') throw new Error('Bad JSON');
              return { latest: { version_number: version } };
            } };
          }
          state.fetchCount++;
          assert.equal(url, 'https://thunderstore.io/api/experimental/package/RicketyWrecked/LateJoinPlus/');
          assert(options.signal);
          if (state.fetchMode === 'throw') throw new Error('Network failure');
          return {
            ok: state.fetchMode !== 'http',
            json: async () => {
              if (state.fetchMode === 'json') throw new Error('Bad JSON');
              return { latest: { version_number: state.latest } };
            },
          };
        },
      });
    },
  };
  return env;
}

function commentText(env, number) {
  return (env.comments.get(number) || []).map(comment => comment.body).join('\n');
}

function section(env, title) {
  return env.dashboard().body.split('**' + title + '**\n\n')[1].split('\n\n**')[0];
}

const conflictRule = (guid = 'example.broken') => ({
  guid, name: 'Broken Mod', brokenUpTo: '1.0', evidence: ['BrokenMod\\.Crash'],
  problem: 'Crashes.', fix: 'Remove it.', kind: 'broken',
});
const modLine = (name, guid, version = '1.0') => '- "' + name + '" | "' + guid + '" | "' + version + '"';
const reportPath = 'reports/2026/11/20261116-165238-3d36b3.txt';
function storedReport(env, log, number = 1) {
  env.issues.get(number).body = report().replace('https://example.com/report.txt',
    'https://github.com/HardStyleMoose/RicketyWrecked-reports/blob/main/' + reportPath);
  env.state.logs.set(reportPath, log);
}
const discordPosts = env => env.state.discordCalls.filter(call => call.method === 'POST');
// A Discord call's text: the message plus its embed boxes (the conflict list is in boxes since 11-28).
const messageText = call => { const body = JSON.parse(call.body); return [body.content || '', ...(body.embeds || []).map(box => box.title + '\n' + box.description)].join('\n'); };
const cosmetics = '[Error : Unity Log] PlayerCosmetics: No colors equipped after 10 seconds, equipping default colors.';

test('loadRules validates package paths and fixed entries', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.join(require('node:os').tmpdir(), 'rw-updates-' + require('node:crypto').randomUUID() + '.json');
  const write = data => fs.writeFileSync(file, JSON.stringify(data));
  try {
    for (const value of ['', 'Team', 'Team/Name/extra', '../Team/Name', 'Team/Bad Name', null, 12]) {
      write({ mods: [{ ...conflictRule(), package: value }] });
      assert.throws(() => conflicts.loadRules(file), /Invalid Thunderstore package/);
    }
    write({ mods: [{ ...conflictRule(), package: 'Team_1/Name-2.3' }] });
    assert.equal(conflicts.loadRules(file).mods[0].package, 'Team_1/Name-2.3');
    for (const fixed of [{}, [null], [{}], [{ guid: 'x', name: 'X', fixedIn: 'bad', date: '2026-11-16' }]]) {
      write({ mods: [], fixed });
      assert.throws(() => conflicts.loadRules(file));
    }
    write({ mods: [], fixed: [{ guid: 'x', name: 'X', fixedIn: '1.2', date: '2026-11-16' }] });
    assert.equal(conflicts.loadRules(file).fixed.length, 1);
  } finally { fs.unlinkSync(file); }
});

test('updates are judged against packageVersion, not the plugin version in brokenUpTo', async () => {
  const env = fake([]);
  // Plugin reports 1.0.0 while its Thunderstore package is already 4.5.4: no update yet.
  env.state.rules = { mods: [{ ...conflictRule(), package: 'Team/Name', packageVersion: '4.5.4' }] };
  env.state.packages['Team/Name'] = '4.5.4';
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  await env.fire(null, null, null, 'schedule');
  const updates = () => discordPosts(env).map(call => messageText(call))
    .filter(text => text.startsWith('**Update:**'));
  assert.equal(updates().length, 0);
  env.state.packages['Team/Name'] = '4.6.0';
  await env.fire(null, null, null, 'schedule');
  assert.equal(updates().length, 1);
});

test('package checks cache per package, show updates and announce each guid/version only once', async () => {
  const env = fake([]);
  env.state.rules = { mods: [conflictRule(), conflictRule('example.second')].map(rule =>
    ({ ...rule, package: 'Team/Name' })) };
  env.state.packages['Team/Name'] = '1.2.0';
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  const timeout = AbortSignal.timeout;
  const delays = [];
  AbortSignal.timeout = ms => { delays.push(ms); return timeout(ms); };
  try { await env.fire(null, null, null, 'schedule'); }
  finally { AbortSignal.timeout = timeout; }
  assert.equal(env.state.packageCalls.length, 1);
  assert.equal(delays.filter(ms => ms === 15000).length, 5); // LJ+, package, two updates, list
  assert.equal(env.state.fetchCount, 1);
  const updates = () => discordPosts(env).map(call => messageText(call))
    .filter(text => text.startsWith('**Update:**'));
  assert.deepEqual(updates(), Array(2).fill('**Update:** Broken Mod 1.2.0 is out; new reports will show if it works now.'));
  assert.equal(messageText(env.state.discordCalls.at(-1)).match(/ - update 1\.2\.0 out, may be fixed/g).length, 2);
  await env.fire(null, null, null, 'workflow_dispatch');
  assert.equal(env.state.packageCalls.length, 2);
  assert.equal(updates().length, 2);
  await env.fire('closed', env.dashboard().number);
  assert.equal(env.state.packageCalls.length, 2); // issue events preserve update-out without probing
  assert(messageText(env.state.discordCalls.at(-1)).includes(' - update 1.2.0 out, may be fixed'));
  env.state.packages['Team/Name'] = '1.10.0';
  await env.fire(null, null, null, 'schedule');
  assert.equal(updates().length, 4);
  env.state.packages['Team/Name'] = '1.2.0';
  await env.fire(null, null, null, 'schedule');
  assert.equal(updates().length, 4); // remember all pairs, even after a rollback
});

test('package failures warn once per package and never fail the run', async () => {
  for (const mode of ['throw', 'http', 'json', 'invalid', undefined]) {
    const env = fake([]);
    env.state.rules = { mods: [conflictRule(), conflictRule('example.second')].map(rule =>
      ({ ...rule, package: 'Team/Bad' })) };
    env.state.packages['Team/Bad'] = mode;
    await env.fire(null, null, null, 'schedule');
    assert(env.dashboard());
    assert.equal(env.warnings.length, 1);
    assert(env.warnings[0].includes('Team/Bad'));
    assert.equal(env.state.packageCalls.length, 1);
    assert.equal(env.state.fetchCount, 1);
  }
});

test('only scheduled runs fetch packages and only capped newer releases count as updates', async () => {
  const env = fake([]);
  env.state.rules = { mods: [
    { ...conflictRule(), package: 'Team/Equal' },
    { ...conflictRule('other.guid'), package: 'Team/Uncapped', brokenUpTo: undefined },
  ] };
  env.state.packages = { 'Team/Equal': '1.0.0', 'Team/Uncapped': '99.0' };
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  await env.fire('closed', null);
  assert.equal(env.state.packageCalls.length, 0);
  await env.fire(null, null, null, 'schedule');
  assert.equal(env.state.packageCalls.length, 2);
  assert(!env.state.discordCalls.some(call => messageText(call).includes('**Update:**')));
  assert(!messageText(env.state.discordCalls.at(-1)).includes('may be fixed'));
});

test('fixed mods leave matching and the list and announce Works again once', async () => {
  const env = fake([]);
  const rule = conflictRule();
  env.state.rules = { mods: [rule] };
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  await env.fire(null, null, null, 'schedule');
  env.state.rules.fixed = [{ guid: rule.guid.toUpperCase(), name: rule.name, fixedIn: '1.2.0', date: '2026-11-16' }];
  assert.equal(conflicts.detect('BrokenMod.Crash', [{ guid: rule.guid, version: '1.0' }], env.state.rules).known.length, 0);
  assert(!conflicts.listMessage(env.state.rules, new Map()).includes('Broken Mod'));
  await env.fire(null, null, null, 'workflow_dispatch');
  await env.fire('closed', env.dashboard().number);
  const notes = discordPosts(env).map(call => messageText(call))
    .filter(text => text.startsWith('**Works again:**'));
  assert.deepEqual(notes, ['**Works again:** Broken Mod 1.2.0. Removed from the list.']);
  assert(!section(env, 'Possibly fixed').includes('Broken Mod'));
  assert(!messageText(env.state.discordCalls.at(-1)).includes('Broken Mod'));
});

test('disabled or failing Discord announcements retry after recovery without losing history', async () => {
  const env = fake([]);
  env.state.rules = { mods: [{ ...conflictRule(), package: 'Team/Name' }],
    fixed: [{ guid: 'fixed.guid', name: 'Fixed Mod', fixedIn: '2.0', date: '2026-11-16' }] };
  env.state.packages['Team/Name'] = '1.2.0';
  await env.fire(null, null, null, 'schedule');
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  env.state.discordMode = 503;
  await env.fire(null, null, null, 'schedule');
  env.state.discordMode = 200;
  await env.fire(null, null, null, 'schedule');
  const posts = discordPosts(env).length;
  env.state.env = {};
  await env.fire('closed', env.dashboard().number);
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  await env.fire(null, null, null, 'schedule');
  assert.equal(discordPosts(env).length, posts);
});

test('new reports label possible fixes, aggregate versions and retain closed report evidence', async () => {
  const env = fake([issue(1), issue(2)]);
  env.state.rules = { mods: [conflictRule()] };
  storedReport(env, modLine('Broken Mod', 'example.broken', '1.2.0'));
  await env.fire();
  assert(has(env.issues.get(1), 'mod-fixed:example.broken'));
  assert.equal(env.issues.get(1).state, 'open');
  assert(section(env, 'Possibly fixed').includes('| Broken Mod | 1.2.0 | #1 |'));
  // Use the issue body for the second report so the two stored logs stay independent.
  env.issues.get(2).body += '\n' + modLine('Broken Mod', 'example.broken', '1.10.0');
  await env.fire('opened', 2);
  await env.fire(null, null, null, 'schedule');
  assert(section(env, 'Possibly fixed').includes('| Broken Mod | 1.2.0, 1.10.0 |'));
  assert(section(env, 'Possibly fixed').includes('#1'));
  assert(section(env, 'Possibly fixed').includes('#2'));
  assert.equal(env.issues.get(2).state, 'closed'); // duplicate still counts as evidence
});

test('possible fixes require a numeric newer version and no rule evidence, and never recheck old reports', async () => {
  for (const [version, log, action, locked] of [
    ['1.0', '', 'opened', false], ['unknown', '', 'opened', false],
    ['1.2.0', 'BrokenMod.Crash', 'opened', false],
    ['1.2.0', '', 'closed', false], ['1.2.0', '', 'schedule', true],
  ]) {
    const env = fake([issue(1, { locked })]);
    env.state.rules = { mods: [conflictRule()] };
    storedReport(env, modLine('Broken Mod', 'example.broken', version) + '\n' + log);
    if (action === 'schedule') await env.fire(null, null, null, 'schedule');
    else await env.fire(action, 1);
    assert(!has(env.issues.get(1), 'mod-fixed:example.broken'));
    assert(!section(env, 'Possibly fixed').includes('Broken Mod'));
  }
});

test('possible-fix labels shorten long GUIDs without collisions or counting as broken mods', async () => {
  const guid = 'example.' + 'a'.repeat(70);
  assert.equal(conflicts.labelFor(guid, 'mod-fixed:').length, 50);
  assert.notEqual(conflicts.labelFor(guid + 'one', 'mod-fixed:'), conflicts.labelFor(guid + 'two', 'mod-fixed:'));
  const env = fake([issue(1)]);
  env.state.rules = { mods: [conflictRule(guid)] };
  storedReport(env, modLine('Broken Mod', guid, '1.2.0'));
  await env.fire();
  assert(has(env.issues.get(1), conflicts.labelFor(guid, 'mod-fixed:')));
  assert(section(env, 'Possibly fixed').includes('| Broken Mod | 1.2.0 | #1 |'));
  assert(env.dashboard().body.includes('| Broken Mod | <= 1.0 | Crashes. | Remove it. | 0 |'));
});

test('unavailable full logs cannot establish that broken evidence is absent', async () => {
  const env = fake([issue(1)]);
  env.state.rules = { mods: [conflictRule()] };
  storedReport(env, '');
  env.state.logs.clear();
  env.issues.get(1).body += '\n' + modLine('Broken Mod', 'example.broken', '1.2.0');
  await env.fire();
  assert(!has(env.issues.get(1), 'mod-fixed:example.broken'));
});

test('loadRules validates harmless lists, fields and regular expressions', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.join(require('node:os').tmpdir(), 'rw-harmless-' + require('node:crypto').randomUUID() + '.json');
  try {
    for (const harmless of [{}, [null], [{}], [{ pattern: 3, why: 'reason' }],
      [{ pattern: 'x', why: ' ' }], [{ pattern: '[', why: 'reason' }]]) {
      fs.writeFileSync(file, JSON.stringify({ mods: [], harmless }));
      assert.throws(() => conflicts.loadRules(file));
    }
    fs.writeFileSync(file, JSON.stringify({ mods: [], harmless: [{ pattern: 'message', why: 'reason' }] }));
    assert(conflicts.loadRules(file).harmless[0].harmlessRegex.test('MESSAGE'));
  } finally {
    fs.unlinkSync(file);
  }
});

test('harmlessOnly matches every configured message with variable IDs and deduplicates reasons', () => {
  const rules = conflicts.loadRules();
  const lines = [cosmetics,
    'Failed to find a PhotonView with ID=98765 for incoming OwnershipUpdate event',
    'Received RPC "SomeMethod" for viewID 456 but this PhotonView does not exist',
    "RPC method 'OtherMethod' not found on object with PhotonView 789",
    '[Recorder] Voice: MicWrapper: Microphone is no longer recording',
    'Connection lost. OnStatusChanged to TimeoutDisconnect', 'network disconnect report:',
    'Screen position out of view frustum', 'ValuablePropSwitch: No ValuableVolume found',
    "Can't remove PhotonView (Script) because EnemyParent (Script) depends on it",
    '[NoSaveDelete] Save folder not found',
    '[Fatal  :com.github.zehsteam.ExtractionPointConfirmButton] ExtractionPointPatch: Failed to spawn confirm button. GameObject is null.',
    '[Warning:R.E.P.O Fixes+] Suppressed exception in EnemyDirector.Start (1 so far): NullReferenceException',
    'OperationException : Failed to initialize localization, could not preload tables'];
  for (let i = 0; i < lines.length; i++) {
    assert.deepEqual(conflicts.harmlessOnly([lines[i].toUpperCase()], rules), [rules.harmless[i].why]);
  }
  assert.deepEqual(conflicts.harmlessOnly([...lines, cosmetics], rules), rules.harmless.map(rule => rule.why));
});

test('harmlessOnly rejects one real error and empty or frame-only error sections', () => {
  const rules = conflicts.loadRules();
  assert.equal(conflicts.harmlessOnly([cosmetics, 'NullReferenceException: real failure'], rules), null);
  for (const errors of [[], undefined, [' ', 'at Foo.Bar ()']]) {
    assert.equal(conflicts.harmlessOnly(errors, rules), null);
  }
});

test('harmlessOnly ignores blank lines, stack frames and repetition counts', () => {
  const rules = conflicts.loadRules();
  assert.deepEqual(conflicts.harmlessOnly([cosmetics, '', '  ', '  at Game.Method ()',
    'UnityEngine.Debug.Log ()', 'System.Reflection.Invoke ()', 'HarmonyLib.Patch ()',
    'Rethrow as Exception', '(wrapper managed-to-native) Foo ()', '(seen 345 times)'], rules),
  [rules.harmless[0].why]);
});

test('opened cosmetics report closes harmless once before matching an old closed signature', async () => {
  const body = report({ errors: cosmetics });
  const env = fake([issue(43, { body, state: 'closed', labels: [signature(parseReport(body))] }),
    issue(84, { body })]);
  env.state.rules = conflicts.loadRules();
  await env.fire('opened', 84);
  await env.fire('opened', 84);
  const item = env.issues.get(84);
  assert(has(item, 'harmless'));
  assert.equal(env.labels.get('harmless').color, 'c2e0c6');
  assert.equal(item.state, 'closed');
  assert.equal(item.state_reason, 'not_planned');
  assert.equal(env.count(84, 'harmless'), 1);
  assert.equal(env.comments.get(84).length, 1);
  assert(!commentText(env, 84).includes('Looks like'));
  assert(!item.labels.some(label => /^sig-/.test(label.name || label)));
  assert(commentText(env, 84).includes('- ' + env.state.rules.harmless[0].why));
  assert(env.dashboard().body.includes('Harmless game-message reports closed in the last 14 days: 1'));
});

test('harmless closure retries after failure and schedule handles locked reports without mod lists', async () => {
  const env = fake([issue(1, { locked: true, body: report({ errors: cosmetics }).split('### Mods')[0] })]);
  env.state.rules = conflicts.loadRules();
  env.state.failClose = 1;
  await env.fire(null, null, null, 'schedule');
  assert(env.warnings.some(message => message.includes('#1')));
  await env.fire(null, null, null, 'schedule');
  assert.equal(env.issues.get(1).state_reason, 'not_planned');
  assert.equal(env.count(1, 'harmless'), 1);
});

test('harmless lines with our own errors in the section or stored log stay open', async () => {
  for (const inLog of [false, true]) {
    const own = '[Error :LateJoinPlus] NullReferenceException in Foo';
    const env = fake([issue(1, { body: report({ errors: cosmetics + (inLog ? '' : '\n' + own) }) })]);
    env.state.rules = conflicts.loadRules();
    if (inLog) {
      storedReport(env, own);
      env.issues.get(1).body = env.issues.get(1).body.replace(defaultError, cosmetics);
    }
    await env.fire();
    assert.equal(env.issues.get(1).state, 'open');
    assert(!has(env.issues.get(1), 'harmless'));
  }
});

test('reports from games with mods not from Thunderstore are labelled once', async () => {
  const env = fake([issue(1)]);
  env.state.rules = conflicts.loadRules();
  storedReport(env, 'Not from Thunderstore: Some Imported Mod 1.0.0');
  await env.fire();
  await env.fire();
  assert(has(env.issues.get(1), 'unverified-mods'));
  assert.equal(env.count(1, 'unverified-mods'), 1);
});

test('reports without that line get no unverified label', async () => {
  const env = fake([issue(1)]);
  env.state.rules = conflicts.loadRules();
  storedReport(env, 'Patchers: Foo');
  await env.fire();
  assert(!has(env.issues.get(1), 'unverified-mods'));
});

test('suspects take precedence over harmless error lines', async () => {
  const env = fake([issue(1)]);
  env.state.rules = conflicts.loadRules();
  storedReport(env, modLine('Unknown Mod', 'example.unknown') + '\n[Error :Unknown Mod] Failed');
  env.issues.get(1).body = env.issues.get(1).body.replace(defaultError, cosmetics);
  await env.fire();
  await env.fire(null, null, null, 'schedule');
  assert(has(env.issues.get(1), 'suspect-mod'));
  assert.equal(env.issues.get(1).state, 'open');
  assert(!has(env.issues.get(1), 'harmless'));
});

test('dashboard harmless count includes only closures within the last 14 days', async () => {
  const at = offset => new Date(NOW.getTime() + offset).toISOString();
  const env = fake([
    issue(1, { labels: ['harmless'], state: 'closed', closed_at: at(-14 * 86400000) }),
    issue(2, { labels: ['harmless'], state: 'closed', closed_at: at(0) }),
    issue(3, { labels: ['harmless'], state: 'closed', closed_at: at(-14 * 86400000 - 1) }),
    issue(4, { labels: ['harmless'], state: 'closed', closed_at: at(1) }),
    issue(5, { labels: ['harmless'], state: 'open', closed_at: at(-1000) }),
    issue(6, { labels: ['harmless'], state: 'closed', closed_at: 'invalid' }),
    issue(7, { state: 'closed', closed_at: at(-1000) }),
  ]);
  await env.fire('closed', 1);
  assert(env.dashboard().body.includes('Harmless game-message reports closed in the last 14 days: 2'));
  assert(section(env, 'Open problems').includes('#5'));
});

test('parseMods reads sample list, CRLF, trims fields and deduplicates GUIDs', () => {
  assert.deepEqual(conflicts.parseMods('Mods (3):\r\n' +
    modLine(' Broken Mod ', 'example.broken', '1.0') + '\r\n' +
    modLine('duplicate', 'EXAMPLE.BROKEN') + '\r\n' + modLine('LateJoinPlus', 'ricketywrecked.repo.latejoinplus')), [
    { name: 'Broken Mod', guid: 'example.broken', version: '1.0' },
    { name: 'LateJoinPlus', guid: 'ricketywrecked.repo.latejoinplus', version: '1.0' },
  ]);
});

test('detect requires matching GUID, version and evidence, or version alone for empty evidence', () => {
  const rule = conflictRule();
  const mods = conflicts.parseMods(modLine('Broken Mod', rule.guid));
  assert.equal(conflicts.detect('BrokenMod.Crash', mods, { mods: [rule] }).known.length, 1);
  assert.equal(conflicts.detect('BrokenModXCrash', mods, { mods: [rule] }).known.length, 0);
  assert.equal(conflicts.detect('BrokenMod.Crash', [{ ...mods[0], guid: 'other.mod' }], { mods: [rule] }).known.length, 0);
  assert.equal(conflicts.detect('BrokenMod.Crash', [{ ...mods[0], version: '1.0.1' }], { mods: [rule] }).known.length, 0);
  assert.equal(conflicts.detect('', mods, { mods: [{ ...rule, evidence: [] }] }).known.length, 1);
  assert.equal(conflicts.detect('BrokenMod.Crash', [{ ...mods[0], version: 'unknown' }], { mods: [rule] }).known.length, 0);
});

test('evidence recognizes Who-patches postfix and a mod error source', () => {
  const mods = conflicts.parseMods(modLine('Wall Climb', 'example.wallclimb') + '\n' +
    modLine('Empress Spawn Browser', 'Empress.SpawnBrowser'));
  const found = conflicts.evidence("Who patches the methods in this log's errors:\n" +
    '  PlayerController.Update: example.wallclimb (postfix)\n\n' +
    '[Error :Empress Spawn Browser] Failed', mods);
  assert.deepEqual(found.map(s => s.mod.guid), ['example.wallclimb', 'Empress.SpawnBrowser']);
  assert.match(found[0].why[0], /postfix/);
});

const patchList = "Who patches the methods in this log's errors:\n" +
  '  ShopManager.ShopInitialize: toy.shelf (prefix)\n\n';
const patchMods = modLine('Shelf', 'toy.shelf') + '\n' + modLine('PaperShop', 'toy.papershop') + '\n';
const failedPatch = '[21:02:07.551] [Error  :Unity Log] AmbiguousMatchException: Ambiguous match found.\n' +
  'Stack trace:\nSystem.RuntimeType.GetMethodImplCommon ()\nHarmonyLib.PatchTools.GetOriginalMethod ()\n' +
  'Rethrow as HarmonyException: Ambiguous match for HarmonyMethod[(class=ShopManager, methodname=ShopInitialize, type=Normal, args=undefined)]\n' +
  'MonoMod.RuntimeDetour.ILHook.Apply ()\n'.repeat(15) +
  'MonoDetour.Interop.Apply ()\nAsyncLoggers.Patches.Start ()\nHarmonyLib.Harmony.PatchAll ()\n';

test('a failed patch names the loading mod past rethrows, never the successful prefix', () => {
  const mods = conflicts.parseMods(patchMods);
  const log = patchList + failedPatch;
  const frame = 'PaperShop.PluginBase.Awake ()';
  const found = conflicts.evidence(log + frame, mods);
  assert.deepEqual(found.map(s => s.mod.guid), ['toy.papershop']);
  assert.deepEqual(found[0].why, ['its patch on ShopManager.ShopInitialize failed while it was loading']);
  for (const stop of ['\n', '[21:02:08.000] [Error :Unity Log] Failed\n']) {
    assert.deepEqual(conflicts.evidence(log + stop + frame, mods), []);
  }
  assert.deepEqual(conflicts.evidence(log.replace('Stack trace:', 'Other:') + frame, mods), []);
  assert.deepEqual(conflicts.evidence(log + frame, conflicts.parseMods(modLine('PaperShopper', 'toy.papershopper'))), []);
  assert.deepEqual(conflicts.evidence(log + 'ShelfTools.Plugin.Awake ()', mods), []);
});

test('only runtime wrappers restore the prefix when the same method also failed to patch', () => {
  const mods = conflicts.parseMods(patchMods);
  const log = patchList + 'Failed to patch void ShopManager::ShopInitialize()\n';
  for (const frame of ['DMD<ShopManager::ShopInitialize>()', 'ShopManager:DMD<Game.ShopManager::ShopInitialize>()',
    '(wrapper dynamic-method) MonoMod.Utils.DynamicMethodDefinition.Hook<ShopManager::ShopInitialize>?123()',
    '  at (wrapper dynamic-method) ShopManager.DMD<ShopManager::ShopInitialize>()']) {
    assert.equal(conflicts.evidence(log + frame, mods)[0].mod.guid, 'toy.shelf');
  }
  for (const frame of ['', 'DMD<Other::ShopInitialize>()', 'ShopManager.ShopInitialize ()',
    'Invalid IL code in (wrapper dynamic-method) ShopManager:DMD<ShopManager::ShopInitialize>()']) {
    assert.deepEqual(conflicts.evidence(log + frame, mods), []);
  }
});

test('IL compile errors keep only rewrites on the failed target', () => {
  const log = patchList.trimEnd() + ', toy.shelf (postfix), toy.shelf (finalizer), toy.papershop (transpiler), ' +
    'toy.papershop (ilmanipulator)\n  Cart.Start: toy.shelf (transpiler)\n\n' +
    'Failed to patch void Cart::Start(): wrong arguments\n' +
    '[Error :HarmonyX] Failed to patch void ShopManager::ShopInitialize(): System.ArgumentException: bad field\n' +
    '[Error :Unity Log] ArgumentException: bad field\nRethrow as HarmonyException: IL Compile Error';
  const found = conflicts.evidence(log, conflicts.parseMods(patchMods));
  assert.deepEqual(found.map(s => s.mod.guid), ['toy.papershop']);
  assert.equal(found[0].why.length, 2);
});

test('timestamps protect our errors without adding guesses from other log tags', () => {
  for (const time of ['[21:02:07.551] ', '[21:02:07.5512345] ']) {
    assert(conflicts.ownErrors(time + '[Error :LateJoinPlus] Failed'));
    assert(!conflicts.ownErrors(time + '[Error :LateJoinPlus] First error this session: Failed'));
    assert.deepEqual(conflicts.evidence(time + '[Error :ShelfTools] Failed', conflicts.parseMods(patchMods)), []);
  }
});

test('evidence skips system frames with and without at, then finds PetCompanion', () => {
  const mods = conflicts.parseMods(modLine('Pet Companion', 'com.yanyan.repo.petcompanion'));
  for (const prefix of ['', 'at ']) {
    const found = conflicts.evidence('Stack trace:\n  ' + prefix + 'UnityEngine.Debug.Log ()\n  ' +
      prefix + 'PetCompanion.PetFollower.LateUpdate ()', mods);
    assert.equal(found.length, 1);
    assert.equal(found[0].mod.guid, mods[0].guid);
  }
  const unityMod = conflicts.parseMods(modLine('UnityTools', 'example.unitytools'));
  assert.equal(conflicts.evidence('Stack trace:\nUnityTools.Plugin.Update ()', unityMod).length, 1);
});

test('a method only mentioned in the log still names its patcher; a failed patch on it does not', () => {
  const mods = conflicts.parseMods(modLine('Wall Climb', 'example.wallclimb'));
  const who = "Who patches the methods in this log's errors:\n  PlayerController.Update: example.wallclimb (postfix)\n\n";
  assert.equal(conflicts.evidence(who + '[Info :Other] checked PlayerController.Update', mods).length, 1);
  assert.equal(conflicts.evidence(who + '[Error :Unity Log] Failed to patch PlayerController.Update: no', mods).length, 0);
});

test('a frame names the outermost mod first, then a mod whose code has a longer name', () => {
  const frame = text => 'Stack trace:\n' + text + ' ()';
  const nested = conflicts.parseMods(modLine('Cool Mod', 'example.coolmod') + '\n' + modLine('Hooks', 'example.hooks'));
  assert.deepEqual(conflicts.evidence(frame('CoolMod.Hooks.ShopPatch.Prefix'), nested).map(s => s.mod.name), ['Cool Mod']);
  const longer = conflicts.parseMods(modLine('Enemy Location', 'example.enemylocation'));
  assert.equal(conflicts.evidence(frame('EnemyPoint.PatchClass+EnemyLocationClass.Postfix'), longer).length, 1);
  const two = conflicts.parseMods(modLine('Third Person', 'a.thirdperson') + '\n' + modLine('Third Person', 'b.thirdperson'));
  assert.equal(conflicts.evidence(frame('RepoThirdPerson.Plugin.Awake'), two).length, 0);
});

test('libraries and our own mods never become suspects through any evidence source', () => {
  const mods = conflicts.parseMods([
    modLine('REPOLib', 'REPOLib'), modLine('MenuLib', 'nickklmao.menulib'),
    modLine('MenuLib', 'MenuLib'), modLine('LateJoinPlus', 'ricketywrecked.repo.latejoinplus'),
    modLine('Lobby Guard', 'ricketywrecked.repo.lobbyguard'),
  ].join('\n'));
  for (const mod of mods) {
    const log = "Who patches the methods in this log's errors:\n  Game.Update: " + mod.guid +
      ' (postfix)\n\n[Error :' + mod.name + '] Failed\nStack trace:\n  ' + mod.name.replace(/ /g, '') + '.Plugin.Update ()';
    assert.deepEqual(conflicts.evidence(log, mods), []);
  }
});

test('long GUID labels stay within 50 characters and do not merge shared prefixes', () => {
  const prefix = 'example.' + 'a'.repeat(60);
  assert.equal(conflicts.labelFor(prefix).length, 50);
  assert.notEqual(conflicts.labelFor(prefix + 'one'), conflicts.labelFor(prefix + 'two'));
  assert.equal(conflicts.labelFor('Example.Short'), 'mod:example.short');
});

test('opened known conflict labels, comments and closes once, with optional Discord', async () => {
  for (const enabled of [false, true]) {
    const env = fake([issue(1)]);
    env.state.rules = { mods: [conflictRule()] };
    if (enabled) env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
    storedReport(env, modLine('Broken Mod', 'example.broken') + '\nBrokenMod.Crash');
    await env.fire();
    await env.fire();
    const item = env.issues.get(1);
    assert(has(item, 'mod:example.broken'));
    assert(has(item, 'other-mod'));
    assert(!has(item, sig));
    assert.equal(item.state, 'closed');
    assert.equal(item.state_reason, 'not_planned');
    assert.equal(env.count(1, 'other-mod'), 1);
    assert.equal(env.calls.filter(call => call.name === 'update' && call.issue_number === 1 && call.state === 'closed').length, 1);
    assert.equal(discordPosts(env).length, enabled ? 2 : 0); // New conflict and the list.
    assert(discordPosts(env).every(call => call.url === WEBHOOK + '?wait=true'));
    if (enabled) assert.equal(discordPosts(env).filter(call => messageText(call).startsWith('**New:**')).length, 1);
    assert(env.calls.some(call => call.name === 'getContent' && call.path === reportPath));
  }
});

test('a known mod next to our own error is labelled and commented but stays open', async () => {
  assert(!conflicts.ownErrors('[Error  :LateJoinPlus] First error this session: x\n[Error  :R.E.P.O Fixes+] [Extra slots keep items] could not apply Y'));
  assert(conflicts.ownErrors('[Error  :LateJoinPlus] NullReferenceException in Foo'));
  const env = fake([issue(1)]);
  env.state.rules = { mods: [conflictRule()] };
  storedReport(env, modLine('Broken Mod', 'example.broken') + '\nBrokenMod.Crash\n[Error  :LateJoinPlus] NullReferenceException in Foo');
  await env.fire();
  const item = env.issues.get(1);
  assert(has(item, 'mod:example.broken'));
  assert(has(item, 'other-mod'));
  assert.equal(item.state, 'open');
  assert.equal(env.count(1, 'other-mod'), 1);
});

test('multiple known mods keep comma-separated markers idempotent after failed close', async () => {
  const env = fake([issue(1)]);
  env.state.rules = { mods: [conflictRule(), conflictRule('example.second')] };
  storedReport(env, modLine('Broken Mod', 'example.broken') + '\n' + modLine('Second', 'example.second') + '\nBrokenMod.Crash');
  env.state.failClose = 1;
  await assert.rejects(env.fire(), /Fake failure/);
  await env.fire();
  await env.fire();
  assert.equal(env.count(1, 'other-mod'), 1);
  assert(commentText(env, 1).includes(tag('other-mod', 'example.broken,example.second')));
  assert.equal(env.issues.get(1).state_reason, 'not_planned');
});

test('suspects work without known rules, stay open and continue signature logic', async () => {
  const env = fake([issue(1)]);
  storedReport(env, modLine('Empress Spawn Browser', 'Empress.SpawnBrowser') + '\n[Error :Empress Spawn Browser] Failed');
  await env.fire();
  await env.fire();
  await env.fire(null, null, null, 'schedule');
  assert(has(env.issues.get(1), 'suspect-mod'));
  assert(has(env.issues.get(1), 'mod:empress.spawnbrowser'));
  assert(has(env.issues.get(1), sig));
  assert.equal(env.count(1, 'suspect-mod'), 1);
  assert.equal(env.issues.get(1).state, 'open');
});

const correctionText = "Correction: this note named another mod before, but the errors don't show that it caused them. The owner will look at it.";
const oldSuspect = (number, extra = []) => issue(number, {
  locked: true, labels: ['suspect-mod', 'mod:toy.shelf', ...extra],
});
const oldNote = (id, key = 'toy.shelf') => ({ id, user: bot, body: 'Old note\n\n' + tag('suspect-mod', key) });
const daily = env => env.fire(null, null, null, 'schedule');

test('manual correction replaces the wrong note, retires duplicates and writes nothing on retry', async () => {
  const env = fake([oldSuspect(1, ['mod:toy.cart'])]);
  storedReport(env, patchMods + patchList + failedPatch + 'PaperShop.PluginBase.Awake ()');
  env.comments.set(1, [oldNote(101, 'toy.cart,toy.shelf'), oldNote(102)]);
  await env.fire(null, null, null, 'workflow_dispatch');
  const item = env.issues.get(1);
  assert(!has(item, 'mod:toy.shelf') && !has(item, 'mod:toy.cart'));
  assert(has(item, 'mod:toy.papershop') && has(item, 'suspect-mod'));
  const [first, second] = env.comments.get(1);
  assert(first.body.endsWith(tag('suspect-mod', 'toy.papershop')));
  assert(first.body.includes('ljp-bot:mailbox:') && !first.body.includes('toy.shelf'));
  assert.equal(second.body, correctionText);
  assert.equal(env.comments.get(1).length, 2);
  env.calls.length = 0;
  await daily(env);
  assert(!env.calls.some(call => call.name.startsWith('mod:') || call.name === 'suspect-mod' ||
    ['addLabels', 'updateComment', 'createComment'].includes(call.name)));
  assert.equal(item.state, 'open');
});

test('a corrected report stays open even on later runs with a harmless snippet', async () => {
  const env = fake([oldSuspect(1)]);
  env.state.rules = conflicts.loadRules();
  storedReport(env, patchMods + patchList + failedPatch);
  const item = env.issues.get(1);
  item.body = item.body.replace(defaultError, cosmetics);
  assert(conflicts.harmlessOnly(parseReport(item.body).errors, env.state.rules));
  env.comments.set(1, [oldNote(101)]);
  await daily(env);
  await daily(env);
  assert(!has(item, 'mod:toy.shelf') && !has(item, 'suspect-mod'));
  assert.equal(item.state, 'open');
  assert.equal(env.comments.get(1)[0].body, correctionText);
  assert.equal(env.calls.filter(call => call.name === 'updateComment').length, 1);
});

test('the same run sends only the corrected suspects to the game', async () => {
  const item = mailIssue(1, { locked: true, labels: ['suspect-mod', 'mod:toy.shelf'] });
  item.body = item.body.replace('https://example.com/report.txt', reportPath);
  const env = mailbox([item]);
  env.state.logs.set(reportPath, 'Mods (2):\n' + patchMods + '\n' + patchList + failedPatch + 'PaperShop.PluginBase.Awake ()');
  env.comments.set(1, [oldNote(101)]);
  await daily(env);
  await daily(env);
  assert.equal(env.state.gameReplies.length, 1);
  assert.match(env.state.gameReplies[0].text, /PaperShop/);
  assert.doesNotMatch(env.state.gameReplies[0].text, /Shelf/);
});

test('only verified marker GUIDs own labels, including hashed keys and long labels', async () => {
  const guid = 'toy.odd space.' + 'x'.repeat(55);
  const key = createHash('sha256').update(JSON.stringify([guid])).digest('hex');
  const env = fake([oldSuspect(1, [conflicts.labelFor(guid), 'mod:toy.owner'])]);
  storedReport(env, patchMods + patchList + failedPatch);
  env.comments.set(1, [oldNote(101), { ...oldNote(102), body: '- **Odd 1** (' + guid + '): failed.\n' +
    tag('suspect-mod', key) }, { ...oldNote(103, 'toy.owner'), user: { login: 'outsider', type: 'Bot' } },
    { ...oldNote(104), body: '- **Wrong 1** (toy.owner): failed.\n' + tag('suspect-mod', key) }]);
  await daily(env);
  await daily(env);
  const item = env.issues.get(1);
  assert(has(item, 'mod:toy.owner') && has(item, 'suspect-mod'));
  assert(!has(item, conflicts.labelFor(guid)) && !has(item, 'mod:toy.shelf'));
  assert.equal(env.comments.get(1)[2].body, oldNote(103, 'toy.owner').body);
});

test('missing stored logs leave suspects alone and one failed edit does not stop the next report', async () => {
  const env = fake([oldSuspect(1), oldSuspect(2), oldSuspect(3)]);
  for (const number of [1, 2, 3]) {
    storedReport(env, patchMods + patchList + failedPatch, number);
    env.comments.set(number, [oldNote(100 + number)]);
  }
  env.issues.get(3).body = env.issues.get(3).body.replace(reportPath, 'reports/inbox/missing.txt');
  const api = env.github.rest.issues, edit = api.updateComment;
  api.updateComment = params => {
    if (params.comment_id === 102) throw new Error('edit failed');
    return edit(params);
  };
  await daily(env);
  assert(env.warnings.some(message => message.includes('#2') && message.includes('edit failed')));
  assert.equal(env.comments.get(1)[0].body, correctionText);
  assert.equal(env.comments.get(3)[0].body, oldNote(103).body);
  assert(has(env.issues.get(3), 'mod:toy.shelf') && has(env.issues.get(3), 'suspect-mod'));
  await daily(env);
  assert(has(env.issues.get(2), 'suspect-mod'));
  api.updateComment = edit;
  await daily(env);
  assert(!has(env.issues.get(2), 'suspect-mod'));
});

test('closed issues never get suspect labels or comments from a delayed opened event', async () => {
  const env = fake([issue(1, { state: 'closed', state_reason: 'completed' })]);
  storedReport(env, modLine('Empress Spawn Browser', 'Empress.SpawnBrowser') + '\n[Error :Empress Spawn Browser] Failed');
  await env.fire();
  assert(!has(env.issues.get(1), 'suspect-mod'));
  assert.equal(env.count(1, 'suspect-mod'), 0);
  assert.equal(env.issues.get(1).state_reason, 'completed');
});

test('schedule applies grown rules to locked reports and avoids double close', async () => {
  const env = fake([issue(1, { locked: true, labels: ['fixed-in:1.2.0'] }), issue(2)]);
  env.state.rules = { mods: [conflictRule()] };
  for (const number of [1, 2]) storedReport(env, modLine('Broken Mod', 'example.broken') + '\nBrokenMod.Crash', number);
  await env.fire(null, null, null, 'schedule');
  await env.fire(null, null, null, 'schedule');
  for (const number of [1, 2]) {
    assert.equal(env.count(number, 'other-mod'), 1);
    assert.equal(env.count(number, 'released'), 0);
    assert.equal(env.issues.get(number).state_reason, 'not_planned');
    assert.equal(env.calls.filter(call => call.name === 'update' && call.issue_number === number && call.state === 'closed').length, 1);
  }
});

test('first known announcement counts closed conflicts but ignores earlier suspects', async () => {
  for (const previous of ['other-mod', 'suspect-mod']) {
    const env = fake([issue(1, { labels: ['mod:example.broken', previous], state: 'closed' }), issue(2)]);
    env.state.rules = { mods: [conflictRule()] };
    env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
    storedReport(env, modLine('Broken Mod', 'example.broken') + '\nBrokenMod.Crash', 2);
    await env.fire('opened', 2);
    const announcements = discordPosts(env).filter(call => messageText(call).startsWith('**New:**'));
    assert.equal(announcements.length, previous === 'other-mod' ? 0 : 1);
    assert(env.calls.some(call => call.name === 'listForRepo' && call.labels === 'mod:example.broken' && call.state === 'all'));
  }
});

test('promoting an existing suspect to known still sends the first announcement', async () => {
  const env = fake([issue(1, { labels: ['mod:example.broken', 'mod:example.other', 'suspect-mod'], locked: true })]);
  env.comments.set(1, [oldNote(101, 'example.broken,example.other')]);
  env.state.rules = { mods: [conflictRule()] };
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  storedReport(env, modLine('Broken Mod', 'example.broken') + '\nBrokenMod.Crash');
  await env.fire(null, null, null, 'schedule');
  assert(!has(env.issues.get(1), 'suspect-mod'));
  assert(!has(env.issues.get(1), 'mod:example.other')); // a stale suspect label goes
  assert(has(env.issues.get(1), 'mod:example.broken'));
  assert.equal(discordPosts(env).filter(call => messageText(call).startsWith('**New:**')).length, 1);
});

test('dashboard has both mod tables and preserves Discord id through unchanged edits and 404', async () => {
  const env = fake([issue(1, { labels: ['other-mod', 'mod:example.broken'], state: 'closed' }),
    issue(2, { labels: ['suspect-mod', 'mod:example.suspect'], locked: true })]);
  env.state.rules = { mods: [conflictRule()] };
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  await env.fire('closed', 1);
  assert.match(env.dashboard().body, /\*\*Mods that break the game\*\*/);
  assert.match(env.dashboard().body, /\| Mod \| Versions \| Problem \| Fix \| Reports \|/);
  assert.match(env.dashboard().body, /\*\*Suspected mods\*\*/);
  assert.match(env.dashboard().body, /\| example.suspect \| 1 \| #2 \|/);
  const hidden = env.dashboard().body.match(/<!-- ljp-bot:discord-list:(\d+):([a-f0-9]+) -->/);
  assert(hidden);
  await env.fire('closed', 1);
  assert.equal(discordPosts(env).length, 1);
  assert.equal(env.state.discordCalls.at(-1).method, 'PATCH');
  assert.equal(env.state.discordCalls.at(-1).url, WEBHOOK + '/messages/' + hidden[1]);
  assert(env.dashboard().body.endsWith(hidden[0]));
  env.state.discordMode = 404;
  await env.fire('closed', 1);
  assert.equal(discordPosts(env).length, 2);
  assert(!env.dashboard().body.endsWith(hidden[0]));
  const replacement = env.dashboard().body.match(/<!-- ljp-bot:discord-list:.* -->/)[0];
  env.state.env = {};
  await env.fire('closed', 1);
  assert(env.dashboard().body.endsWith(replacement));
});

test('dashboard counts known mods whose GUIDs need shortened labels', async () => {
  const guid = 'example.' + 'a'.repeat(60);
  const env = fake([issue(1, { labels: ['other-mod', conflicts.labelFor(guid)], state: 'closed' })]);
  env.state.rules = { mods: [conflictRule(guid)] };
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  await env.fire('closed', 1);
  assert.match(env.dashboard().body, /\| Broken Mod \| <= 1.0 \| Crashes\. \| Remove it\. \| 1 \|/);
  assert(messageText(discordPosts(env)[0]).includes('(1 report)'));
});

function suspect(number, guid) {
  return issue(number, { labels: ['suspect-mod', 'mod:' + guid], locked: true });
}

const suspectHash = guid => createHash('sha1').update(guid).digest('hex').slice(0, 8);
const privatePosts = env => discordPosts(env).filter(call => call.url.startsWith(PRIVATE_WEBHOOK));
const privateMarker = (env, kind) => env.dashboard().body.split('\n')
  .find(line => line.startsWith('<!-- ljp-bot:' + kind + ':'));
const privateHistory = (env, kind) => JSON.parse(Buffer.from(
  privateMarker(env, kind).split(':')[2].split(' ')[0], 'base64').toString('utf8'));
const pull = (number, title, login = 'dependabot[bot]') => ({ number, title, user: { login } });

test('private suspect digest tells new mods once and keeps both markers on issues events', async () => {
  const env = fake([suspect(1, 'example.first'), suspect(2, 'example.second')]);
  env.state.env.DISCORD_WEBHOOK = PRIVATE_WEBHOOK;
  env.state.pulls = [pull(9, 'Bump tools')];
  await env.fire(null, null, null, 'schedule');
  const digest = messageText(privatePosts(env)[0]);
  assert(digest.startsWith('**Newly suspected mods** (not proven, the errors only point at them)\n'));
  assert.match(digest, /`example\.first`.*1 open report.*\[#1\]\(https:\/\/github\.com\/HardStyleMoose\/RicketyWrecked-reports\/issues\/1\)/);
  assert.match(digest, /`example\.second`.*\[#2\]/);
  assert.deepEqual(privateHistory(env, 'suspects-told'), ['example.first', 'example.second'].map(suspectHash));
  const kinds = ['suspects-told', 'suspects-day', 'dependabot-told'];
  const markers = kinds.map(kind => privateMarker(env, kind));
  await env.fire(null, null, null, 'schedule');
  assert.equal(privatePosts(env).length, 2);
  env.issues.set(10, suspect(10, 'example.third'));
  const listed = env.calls.filter(call => call.name === 'listPulls').length;
  await env.fire('closed', 1);
  assert.deepEqual(kinds.map(kind => privateMarker(env, kind)), markers);
  assert.equal(env.calls.filter(call => call.name === 'listPulls').length, listed);
  assert.equal(privatePosts(env).length, 2);
  await env.fire(null, null, null, 'workflow_dispatch');
  assert.equal(privatePosts(env).length, 2);
  env.state.now = new Date('2026-10-29T06:17:00Z');
  await env.fire(null, null, null, 'schedule');
  assert.equal(privatePosts(env).length, 3);
  assert.match(messageText(privatePosts(env)[2]), /`example\.third`/);
  assert(!messageText(privatePosts(env)[2]).includes('example.first'));
});

test('suspect digest ranks open reports, links at most three and stores mods past ten', async () => {
  const items = Array.from({ length: 12 }, (_, i) => suspect(i + 1, 'example.mod-' + i));
  items.push(...[13, 14, 15].map(number => suspect(number, 'example.mod-11')));
  items.push(issue(16, { ...suspect(16, 'example.mod-11'), state: 'closed' }));
  const env = fake(items);
  env.state.env.DISCORD_WEBHOOK = PRIVATE_WEBHOOK;
  await env.fire(null, null, null, 'workflow_dispatch');
  const digest = JSON.parse(privatePosts(env)[0].body).content;
  const lines = digest.split('\n');
  assert.equal(lines.length, 12);
  assert.match(lines[1], /^`example\.mod-11` — 4 open reports:/);
  assert.equal(lines[1].match(/\[#\d+\]/g).length, 3);
  assert.match(lines.at(-1), new RegExp('and 2 more on the dashboard.*\/issues\/' + env.dashboard().number + '\\)'));
  assert(digest.length < 1900);
  assert.equal(privateHistory(env, 'suspects-told').length, 12);
  env.state.now = new Date('2026-10-29T06:17:00Z');
  await env.fire(null, null, null, 'schedule');
  assert.equal(privatePosts(env).length, 1);
});

test('suspect digest fits long rows and keeps the newest 1000 hashes', async () => {
  const history = Array.from({ length: 1000 }, (_, i) => suspectHash('old.' + i));
  const guids = Array.from({ length: 10 }, (_, i) => 'example.' + i + 'a'.repeat(35));
  const items = guids.flatMap((guid, i) => [1, 2, 3].map(n => suspect(i * 3 + n, guid)));
  const body = tag('suspects-told', Buffer.from(JSON.stringify(history)).toString('base64'));
  const env = fake([...items, issue(31, { title: 'Report dashboard', labels: ['dashboard'], body })]);
  env.state.env.DISCORD_WEBHOOK = PRIVATE_WEBHOOK;
  await env.fire(null, null, null, 'schedule');
  const digest = JSON.parse(privatePosts(env)[0].body).content;
  assert(digest.length < 1900);
  assert.match(digest, /and \d+ more on the dashboard/);
  assert.deepEqual(privateHistory(env, 'suspects-told'), [...history.slice(10), ...guids.map(suspectHash)]);
});

test('private and conflict posts use separate webhooks and skip known, fixed and unsafe suspects', async () => {
  const guid = 'example.' + 'a'.repeat(60);
  const env = fake([suspect(1, 'example.new (v1)_ok'), suspect(2, conflicts.labelFor(guid).slice(4)),
    suspect(3, 'example.fixed'), suspect(4, 'bad`<@123>')]);
  env.state.rules = { mods: [conflictRule(guid)], fixed: [{ guid: 'Example.Fixed', name: 'Fixed Mod',
    fixedIn: '1.2', date: '2026-10-01' }] };
  env.state.env.DISCORD_WEBHOOK = PRIVATE_WEBHOOK;
  env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
  env.state.pulls = [pull(8, 'Bump tools')];
  await env.fire(null, null, null, 'schedule');
  assert.equal(privatePosts(env).length, 2);
  assert.deepEqual(privateHistory(env, 'suspects-told'), [suspectHash('example.new (v1)_ok')]);
  for (const call of discordPosts(env)) {
    const isPrivate = /^\*\*(Newly suspected mods|Dependabot):?\*\*/.test(messageText(call));
    assert(call.url.startsWith(isPrivate ? PRIVATE_WEBHOOK : WEBHOOK));
  }
  assert.equal(discordPosts(env).length, 4);
});

test('failed private posts keep history and retry the next day without logging the webhook', async () => {
  const env = fake([suspect(1, 'example.first')]);
  env.state.env.DISCORD_WEBHOOK = PRIVATE_WEBHOOK;
  env.state.pulls = [pull(8, 'Bump tools')];
  env.state.privateDiscordMode = 'network';
  await env.fire(null, null, null, 'schedule');
  assert.equal(privatePosts(env).length, 2);
  assert.equal(privateMarker(env, 'suspects-told'), undefined);
  assert.equal(privateMarker(env, 'dependabot-told'), undefined);
  assert.equal(env.warnings.length, 2);
  assert(env.warnings.every(warning => !warning.includes(PRIVATE_WEBHOOK)));
  env.state.privateDiscordMode = 200;
  env.state.now = new Date('2026-10-29T06:17:00Z');
  await env.fire(null, null, null, 'schedule');
  assert.equal(privatePosts(env).length, 4);
  assert.deepEqual(privateHistory(env, 'suspects-told'), [suspectHash('example.first')]);
  assert.deepEqual(privateHistory(env, 'dependabot-told'), [[8, 'Bump tools']]);
  const kinds = ['suspects-told', 'suspects-day', 'dependabot-told'];
  const markers = kinds.map(kind => privateMarker(env, kind));
  env.issues.set(10, suspect(10, 'example.second'));
  env.state.pulls = [pull(8, 'Bump tools and tests')];
  env.state.privateDiscordMode = 503;
  env.state.now = new Date('2026-10-30T06:17:00Z');
  await env.fire(null, null, null, 'schedule');
  assert.equal(privatePosts(env).length, 6);
  assert.deepEqual(kinds.map(kind => privateMarker(env, kind)), markers);
});

test('Dependabot posts new titles, ignores owner requests and drops closed history', async () => {
  const env = fake();
  const title = 'Bump `tools` ' + 'a'.repeat(160);
  env.state.env.DISCORD_WEBHOOK = PRIVATE_WEBHOOK;
  env.state.pulls = [...Array.from({ length: 100 }, (_, i) => pull(i + 20, 'Owner change', 'HardStyleMoose')),
    pull(8, title)];
  await env.fire(null, null, null, 'schedule');
  await env.fire(null, null, null, 'schedule');
  assert.equal(privatePosts(env).length, 1);
  assert.equal(JSON.parse(privatePosts(env)[0].body).content, '**Dependabot:** ' +
    title.replace(/`/g, '').slice(0, 150) + '\nhttps://github.com/HardStyleMoose/RicketyWrecked-reports/pull/8');
  env.state.pulls = [pull(8, 'Bump tools and tests')];
  await env.fire(null, null, null, 'workflow_dispatch');
  assert.equal(privatePosts(env).length, 2);
  assert.deepEqual(privateHistory(env, 'dependabot-told'), [[8, title], [8, 'Bump tools and tests']]);
  env.state.pulls = [];
  await env.fire(null, null, null, 'schedule');
  assert.equal(privatePosts(env).length, 2);
  assert.deepEqual(privateHistory(env, 'dependabot-told'), []);
});

test('a throwing pulls.list preserves Dependabot history and still writes the dashboard', async () => {
  const env = fake();
  env.state.env.DISCORD_WEBHOOK = PRIVATE_WEBHOOK;
  env.state.pulls = [pull(8, 'Bump tools')];
  await env.fire(null, null, null, 'schedule');
  const marker = privateMarker(env, 'dependabot-told');
  env.github.rest.pulls.list = async () => { throw new Error(PRIVATE_WEBHOOK); };
  env.state.now = new Date('2026-10-29T06:17:00Z');
  await env.fire(null, null, null, 'schedule');
  assert(env.dashboard().body.includes('Updated 2026-10-29T06:17:00.000Z'));
  assert.equal(privateMarker(env, 'dependabot-told'), marker);
  assert.equal(privatePosts(env).length, 1);
  assert.deepEqual(env.warnings, ['Dependabot requests could not be listed.']);
});

test('missing private webhook skips new posts and keeps notification state as it was', async () => {
  const env = fake([suspect(1, 'example.first')]);
  env.state.pulls = [pull(8, 'Bump tools')];
  const kinds = ['suspects-told', 'suspects-day', 'dependabot-told'];
  await env.fire(null, null, null, 'schedule');
  assert.deepEqual(kinds.map(kind => privateMarker(env, kind)), [undefined, undefined, undefined]);
  assert.equal(privatePosts(env).length, 0);
  assert(!env.calls.some(call => call.name === 'listPulls'));
  env.state.env.DISCORD_WEBHOOK = PRIVATE_WEBHOOK;
  await env.fire(null, null, null, 'schedule');
  const markers = kinds.map(kind => privateMarker(env, kind));
  env.state.env.DISCORD_WEBHOOK = ' ';
  env.state.pulls = [];
  env.issues.set(10, suspect(10, 'example.second'));
  env.state.now = new Date('2026-10-29T06:17:00Z');
  await env.fire(null, null, null, 'schedule');
  assert.deepEqual(kinds.map(kind => privateMarker(env, kind)), markers);
  assert.equal(privatePosts(env).length, 2);
  assert.equal(env.calls.filter(call => call.name === 'listPulls').length, 1);
});

test('Discord failures never fail triage and preserve the last list marker for retry', async () => {
  for (const mode of [503, 'network', 'json']) {
    const env = fake([issue(1)]);
    env.state.rules = { mods: [conflictRule()] };
    env.state.env.DISCORD_CONFLICTS_WEBHOOK = WEBHOOK;
    await env.fire('closed', 1);
    const hidden = env.dashboard().body.match(/<!-- ljp-bot:discord-list:.* -->/)[0];
    env.state.discordMode = mode;
    storedReport(env, modLine('Broken Mod', 'example.broken') + '\nBrokenMod.Crash');
    await env.fire();
    assert.equal(env.issues.get(1).state_reason, 'not_planned');
    assert(env.warnings.some(warning => warning.startsWith('Discord:')));
    if (mode !== 'json') {
      assert(env.warnings.some(warning => warning.startsWith('Discord list:')));
      assert(env.dashboard().body.endsWith(hidden));
    }
  }
});

test('parse complete relay report and CRLF', () => {
  assert.deepEqual(parseReport(report().replace(/\n/g, '\r\n')), {
    version: '1.2.0', game: '0.4.4.3', role: 'menu', level: 'Level - Main Menu',
    players: '0', language: 'en-US', category: 'other',
    reportId: '20261028-161430-818a5d', description: 'It broke',
    errors: defaultError.split('\n').map(line => line.trim()),
    mods: [{ name: 'LateJoinPlus', guid: 'ricketywrecked.repo.latejoinplus', version: '1.2.0' }],
  });
  assert.equal(parseReport('A hand-made issue'), null);
  assert.equal(parseReport('### Description\n\x60\x60\x60\n| Report | forged |\n\x60\x60\x60'), null);
});

test('variable fences preserve embedded fences and headings', () => {
  const description = 'hello\n\x60\x60\x60\n### Errors in this session\n| Report | fake |\nworld';
  const result = parseReport(report({ description, fence: '\x60\x60\x60\x60\x60' }));
  assert.equal(result.description, description);
  assert.equal(result.reportId, '20261028-161430-818a5d');
  assert.deepEqual(result.errors, defaultError.split('\n').map(line => line.trim()));
});

test('missing and explicitly empty error sections have no signature', () => {
  for (const errors of [null, '', 'None.', 'There were none.', 'No errors in this session.']) {
    assert.deepEqual(parseReport(report({ errors })).errors, []);
    assert.equal(signature(parseReport(report({ errors }))), null);
  }
});

test('signature normalizes timestamps, source padding, numbers, hex, GUIDs and frames', () => {
  const a = parseReport(report({ errors:
    '[01:02:03.456] [Error  : Unity Log] Failed 12 0xAFF abcdef12 01234567-89ab-cdef-0123-456789abcdef\n' +
    ' at Foo.Call<System.Int32> () [0x0012]\n at Different.Second ()' }));
  const b = parseReport(report({ version: '9.8.0', errors:
    '[23:59:59.000] [Error:Unity Log] Failed 99 0x123 deadbeef fedcba98-7654-3210-fedc-ba9876543210\n' +
    'at Foo.Call<List<String>> () [0xFF]\nat Other.Second ()' }));
  b.level = 'Different level';
  const expected = 'sig-' + createHash('sha1')
    .update('Unity Log Failed N X X X\nat Foo.Call ()').digest('hex').slice(0, 7);
  assert.equal(signature(a), expected);
  assert.equal(signature(b), expected);
  assert.notEqual(signature({ errors: ['Other error', 'at Foo.Call ()'] }), expected);
  assert.notEqual(signature({ errors: [a.errors[0], 'at Different.First ()'] }), expected);
  assert.match(signature({ errors: ['Error without frame'] }), /^sig-[0-9a-f]{7}$/);
});

test('numeric dotted versions and strict test classification', () => {
  assert.equal(compareVersions('1.10.0', '1.9.3'), 1);
  assert.equal(compareVersions('1.2', '1.2.0.0'), 0);
  assert.equal(compareVersions('01.2', '1.2'), 0);
  assert.equal(compareVersions('1.2.0', '1.2.1'), -1);
  assert.throws(() => compareVersions('oops', '1.0'), TypeError);
  for (const description of [' TEST ', 'Testing', 'Setup test from CLI']) {
    assert(isTestReport({ description }));
  }
  for (const description of ['', 'test crash', 'a setup test', 'testing now']) {
    assert(!isTestReport({ description }));
  }
});

test('manual and removal requests remain open and comments are idempotent', async () => {
  const env = fake([issue(1, { body: 'Help', title: 'Hand-made issue' }),
    issue(2, { body: 'Please remove', title: 'Remove report 123' })]);
  await env.fire('opened', 1);
  await env.fire('opened', 2);
  await env.fire('opened', 2);
  assert(has(env.issues.get(1), 'manual'));
  assert.equal(env.count(1, 'removal'), 0);
  assert(has(env.issues.get(2), 'removal-request'));
  assert.equal(env.count(2, 'removal'), 1);
  assert(commentText(env, 2).includes('Thanks — the owner will remove it.'));
  assert.equal(env.issues.get(1).state, 'open');
  assert.equal(env.issues.get(2).state, 'open');
  assert(!section(env, 'Open problems').includes('#1'));
  assert(!section(env, 'Open problems').includes('#2'));
});

test('test reports close completed without signature or old-version labels', async () => {
  const env = fake([issue(1, { body: report({ description: ' SETUP TEST local', version: '0.1' }) })]);
  await env.fire();
  await env.fire();
  const item = env.issues.get(1);
  assert(has(item, 'test'));
  assert(!has(item, sig));
  assert(!has(item, 'old-version'));
  assert.equal(item.state_reason, 'completed');
  assert.equal(env.count(1, 'test'), 1);
  assert(commentText(env, 1).startsWith('Test report received — closing it.'));
  assert(!section(env, 'Open problems').includes('#1'));
});

test('signature label creation, old-version advice and open duplicate routing', async () => {
  const env = fake([issue(1), issue(2, { body: report({ version: '1.1.0' }) })]);
  env.state.raceLabel = sig;
  await env.fire('opened', 1);
  assert.equal(env.labels.get(sig).color, 'ededed');
  assert.equal(env.labels.get(sig).description, 'Same error');
  await env.fire('opened', 2);
  await env.fire('opened', 2);
  assert.equal(env.issues.get(2).state_reason, 'not_planned');
  assert(has(env.issues.get(2), 'duplicate'));
  assert(has(env.issues.get(2), 'old-version'));
  assert.equal(env.count(1, 'seen'), 1);
  assert.equal(env.count(2, 'duplicate'), 1);
  assert.equal(env.count(2, 'old-version'), 1);
  assert(commentText(env, 1).includes('Seen again in #2 (v1.1.0, menu, 0 players, en-US).'));
  assert(commentText(env, 2).includes('Same problem as #1 — following it there. Thanks!'));
  assert(commentText(env, 2).includes('This was sent from LateJoinPlus 1.1.0, and 1.2.0 is out.'));
  assert(section(env, 'Open problems').includes('| #1 | 2 | 1.1.0, 1.2.0 |'));
});

test('duplicates select oldest eligible original across multiple pages', async () => {
  const data = [issue(1, { labels: [sig, 'test'] }),
    issue(2, { labels: [sig, 'dashboard'] }), issue(3, { labels: [sig] })];
  for (let i = 4; i <= 110; i++) data.push(issue(i, { labels: [sig] }));
  const env = fake(data);
  await env.fire('opened', 110);
  assert(commentText(env, 110).includes('Same problem as #3'));
  assert(env.calls.some(call => call.name === 'listForRepo' && call.page === 2));
  assert(env.calls.filter(call => call.name === 'paginate' && !call.issue_number)
    .every(call => call.state === 'all' && call.per_page === 100));
});

test('no signature means no duplicate, even with identical descriptions', async () => {
  const env = fake([issue(1, { body: report({ errors: null }) }),
    issue(2, { body: report({ errors: null }) })]);
  await env.fire('opened', 1);
  await env.fire('opened', 2);
  assert.equal(env.issues.get(1).state, 'open');
  assert.equal(env.issues.get(2).state, 'open');
  assert(!has(env.issues.get(2), 'duplicate'));
  assert(section(env, 'Open problems').includes('| #1 | 1 |'));
  assert(section(env, 'Open problems').includes('| #2 | 1 |'));
});

test('older than a released fix closes fixed-already, completed', async () => {
  const env = fake([issue(1, { labels: [sig, 'fixed-in:1.3.0'], state: 'closed' }),
    issue(2)]);
  await env.fire('opened', 2);
  await env.fire('opened', 2);
  assert(has(env.issues.get(2), 'fixed-already'));
  assert(!has(env.issues.get(2), 'duplicate'));
  assert.equal(env.issues.get(2).state_reason, 'completed');
  assert.equal(env.count(2, 'fixed-already'), 1);
  assert(commentText(env, 2).includes('This is fixed in LateJoinPlus 1.3.0. Please update in r2modman.'));
});

test('equal or newer report reopens a fixed original and survives the next schedule', async () => {
  for (const version of ['1.2.0', '1.3.0']) {
    const env = fake([issue(1, { labels: [sig, 'fixed-in:1.2.0'], state: 'closed' }),
      issue(2, { body: report({ version }) })], '1.3.0');
    await env.fire('opened', 2);
    await env.fire('opened', 2);
    await env.fire(null, null, null, 'schedule');
    assert.equal(env.issues.get(1).state, 'open');
    assert(has(env.issues.get(1), 'regression'));
    assert(!has(env.issues.get(1), 'fixed-in:1.2.0'));
    assert.equal(env.count(1, 'regression'), 1);
    assert.equal(env.count(1, 'seen'), 0);
    assert.equal(env.issues.get(2).state_reason, 'not_planned');
    assert(commentText(env, 1).includes(
      'It happened again in v' + version + ' (#2), after the fix in 1.2.0.'));
  }
});

test('closed original without a fix only gets a related link', async () => {
  const env = fake([issue(1, { labels: [sig], state: 'closed' }), issue(2)]);
  await env.fire('opened', 2);
  await env.fire('opened', 2);
  assert.equal(env.issues.get(2).state, 'open');
  assert.equal(env.count(2, 'related'), 1);
  assert(commentText(env, 2).includes('Looks like #1.'));
  assert(!has(env.issues.get(2), 'duplicate'));
});

test('retry after failed duplicate close does not repeat comments', async () => {
  const env = fake([issue(1, { labels: [sig] }), issue(2)]);
  env.state.failClose = 1;
  await assert.rejects(env.fire('opened', 2));
  assert(env.dashboard());
  await env.fire('opened', 2);
  assert.equal(env.count(1, 'seen'), 1);
  assert.equal(env.count(2, 'duplicate'), 1);
  assert.equal(env.issues.get(2).state_reason, 'not_planned');
});

test('retry after partial regression resumes the recorded operation', async () => {
  const env = fake([issue(1, { labels: [sig, 'fixed-in:1.2.0'], state: 'closed' }), issue(2)]);
  env.state.failAdd = 'regression';
  await assert.rejects(env.fire('opened', 2));
  await env.fire('opened', 2);
  assert.equal(env.issues.get(1).state, 'open');
  assert.equal(env.count(1, 'regression'), 1);
  assert.equal(env.count(2, 'duplicate'), 1);
});

test('untrusted comment markers cannot suppress bot comments', async () => {
  const env = fake([issue(1, { body: 'remove', title: 'Remove report 123' })]);
  env.comments.set(1, [{ body: tag('removal', 1), user: { login: 'HardStyleMoose', type: 'User' } }]);
  await env.fire();
  assert.equal(env.count(1, 'removal'), 1);
});

test('fixed-in label announces once, waits, then dispatch closes and removes regression', async () => {
  const env = fake([issue(1, { labels: ['fixed-in:1.10.0', 'regression'] })], '1.9.3');
  await env.fire('labeled', 1, 'fixed-in:1.10.0');
  await env.fire('labeled', 1, 'fixed-in:1.10.0');
  assert.equal(env.issues.get(1).state, 'open');
  assert.equal(env.count(1, 'fix-ready'), 1);
  assert(commentText(env, 1).includes('A fix is ready and will be in LateJoinPlus 1.10.0.'));
  assert(section(env, 'Fix waiting for release').includes('| #1 | 1.10.0 |'));
  env.state.latest = '1.10.0';
  await env.fire(null, null, null, 'workflow_dispatch');
  await env.fire(null, null, null, 'workflow_dispatch');
  assert.equal(env.count(1, 'released'), 1);
  assert.equal(env.issues.get(1).state_reason, 'completed');
  assert(!has(env.issues.get(1), 'regression'));
  assert(commentText(env, 1).includes(
    'Fixed in LateJoinPlus 1.10.0 — update in r2modman. If it still happens, send a new report from the game.'));
  assert(section(env, 'Fixed in the last 14 days').includes('| #1 | 1.10.0 |'));
});

test('dispatch posts a fix-ready note a replaced labeled run missed, once', async () => {
  const env = fake([issue(1, { labels: ['fixed-in:1.10.0'] }), issue(2, { labels: ['fixed-in:1.10.0'] })], '1.9.3');
  await env.fire('labeled', 1, 'fixed-in:1.10.0');
  await env.fire(null, null, null, 'workflow_dispatch');
  await env.fire(null, null, null, 'schedule');
  assert.equal(env.count(1, 'fix-ready'), 1);
  assert.equal(env.count(2, 'fix-ready'), 1);
  assert.equal(env.issues.get(2).state, 'open');
});

test('already released fixed-in closes immediately; retry repairs failed close', async () => {
  const env = fake([issue(1, { labels: ['fixed-in:1.2.0'] })], '1.3.0');
  env.state.failClose = 1;
  await assert.rejects(env.fire('labeled', 1, 'fixed-in:1.2.0'));
  await env.fire('labeled', 1, 'fixed-in:1.2.0');
  assert.equal(env.count(1, 'fix-ready'), 1);
  assert.equal(env.count(1, 'released'), 1);
  assert.equal(env.issues.get(1).state_reason, 'completed');
});

test('schedule checks all open fixes and uses the highest of multiple fix labels', async () => {
  const env = fake([
    issue(1, { labels: ['fixed-in:1.1.0', 'fixed-in:1.3.0'] }),
    issue(2, { labels: ['fixed-in:1.2.0'] }),
    issue(3, { labels: ['fixed-in:1.1.0'], state: 'closed' }),
  ]);
  await env.fire(null, null, null, 'schedule');
  assert.equal(env.issues.get(1).state, 'open');
  assert.equal(env.issues.get(2).state_reason, 'completed');
  assert.equal(env.count(3, 'released'), 0);
  assert.equal(env.state.fetchCount, 1);
});

test('malformed or removed fixed-in labels do not trigger release checks', async () => {
  const env = fake([issue(1, { labels: ['fixed-in:1.2.0'] })]);
  for (const name of ['fixed-in:1', 'fixed-in:1.2.3.4.5', 'fixed-in:1.2-beta',
    'fixed-in:1.2.0\n', 'fixed-in:9.9', 'other']) {
    await env.fire('labeled', 1, name);
  }
  assert.equal(env.count(1, 'fix-ready'), 0);
  assert.equal(env.count(1, 'released'), 0);
});

test('reopened and closed only refresh the dashboard, even for released fixes', async () => {
  const env = fake([issue(1, { labels: ['fixed-in:1.2.0'] })]);
  await env.fire('reopened');
  await env.fire('closed');
  assert.equal(env.issues.get(1).state, 'open');
  assert.equal(env.count(1, 'released'), 0);
  assert.equal(env.count(1, 'fix-ready'), 0);
  assert(env.dashboard());
});

test('fetch failures warn once per run, preserve open fixes and still refresh dashboard', async () => {
  for (const mode of ['throw', 'http', 'json', 'invalid']) {
    const env = fake([issue(1, { labels: ['fixed-in:1.0'] })]);
    env.state.fetchMode = mode;
    if (mode === 'invalid') env.state.latest = 'not-a-version';
    await env.fire(null, null, null, 'schedule');
    assert.equal(env.issues.get(1).state, 'open');
    assert.equal(env.warnings.length, 1);
    assert.equal(env.state.fetchCount, 1);
    assert(env.dashboard().body.includes('Thunderstore: unavailable.'));
  }
});

test('fetch failure does not prevent duplicate routing', async () => {
  const env = fake([issue(1, { labels: [sig] }), issue(2)]);
  env.state.fetchMode = 'throw';
  await env.fire('opened', 2);
  assert.equal(env.issues.get(2).state_reason, 'not_planned');
  assert(!has(env.issues.get(2), 'old-version'));
});

test('comments paginate: a bot marker past page one still prevents a repost', async () => {
  const env = fake([issue(1, { title: 'Remove report 123', body: 'remove' })]);
  env.comments.set(1, Array.from({ length: 101 }, (_, index) => ({
    id: index, body: index === 100 ? tag('removal', 1) : 'Earlier comment',
    user: index === 100 ? bot : { login: 'person', type: 'User' },
  })));
  await env.fire();
  assert.equal(env.count(1, 'removal'), 1);
  assert(!env.calls.some(call => call.name === 'createComment'));
});

test('comments keep untrusted metadata short and never echo the description', async () => {
  const long = '@somebody ' + 'secret '.repeat(1000);
  const env = fake([issue(1, { labels: [sig] }), issue(2, {
    body: report({ description: long, role: long, language: '@person', players: '$(bad)' }),
  })]);
  await env.fire('opened', 2);
  const text = commentText(env, 1) + commentText(env, 2);
  assert(!text.includes('@'));
  assert(!text.includes('secret'));
  assert(text.includes('unknown'));
  for (const call of env.calls.filter(call => call.name === 'createComment')) {
    assert(call.body.length < 400);
  }
});

test('fixed-in labels can be created on demand when missing from the repository lookup', async () => {
  const env = fake([issue(1, { labels: ['fixed-in:2.0'] })]);
  env.labels.delete('fixed-in:2.0');
  await env.fire('labeled', 1, 'fixed-in:2.0');
  assert.equal(env.labels.get('fixed-in:2.0').color, '0e8a16');
});

test('dashboard groups only linked duplicates; versions and last-seen use reports', async () => {
  const env = fake([
    issue(1, { labels: [sig], body: report({ version: '1.9.0' }) }),
    issue(2, { labels: [sig, 'duplicate'], state: 'closed', body: report({ version: '1.10.0' }) }),
    issue(3, { labels: [sig, 'duplicate'], state: 'closed', body: report({ version: '1.9.0' }) }),
    issue(4, { labels: [sig], state: 'closed', body: report({ version: '8.0' }) }),
    issue(5, { labels: [sig, 'duplicate'], state: 'closed', body: report({ version: '9.0' }) }),
    issue(6, { labels: [sig, 'test'] }),
    issue(7, { labels: ['manual'] }),
    issue(8, { labels: ['removal-request'] }),
    issue(9, { body: report({ errors: null }) }),
    issue(10, { body: report({ errors: null }) }),
  ]);
  env.comments.set(2, [{ body: tag('duplicate', 1), user: bot }]);
  env.comments.set(3, [{ body: tag('duplicate', 1), user: bot }]);
  env.comments.set(5, [{ body: tag('duplicate', 99), user: bot }]);
  await env.fire('closed', 1);
  const open = section(env, 'Open problems');
  assert(open.includes('| #1 | 3 | 1.9.0, 1.10.0 | 2026-01-01 | other |'));
  assert(!open.includes('8.0'));
  assert(!open.includes('9.0 |'));
  assert(open.indexOf('| #1 |') < open.indexOf('| #10 |'));
  assert(open.indexOf('| #10 |') < open.indexOf('| #9 |'));
  for (const number of [6, 7, 8]) assert(!open.includes('| #' + number + ' |'));
});

test('needs-info requires an open relay, empty description and no errors', async () => {
  const env = fake([
    issue(1, { body: report({ errors: null, description: ' ' }) }),
    issue(2, { body: report({ description: '' }) }),
    issue(3, { body: report({ errors: null, description: ' ' }), state: 'closed' }),
    issue(4, { body: '' }),
  ]);
  await env.fire('closed', 1);
  assert(has(env.issues.get(1), 'needs-info'));
  for (const number of [2, 3, 4]) assert(!has(env.issues.get(number), 'needs-info'));
  assert(section(env, 'Needs info').includes('| #1 |'));
  assert.equal(env.labels.get('needs-info').color, 'd4c5f9');
});

test('dashboard shows waiting fixes and only fixes closed within 14 days', async () => {
  const daysAgo = n => new Date(NOW.getTime() - n * 86400000).toISOString();
  const env = fake([
    issue(1, { labels: ['fixed-in:9.0'] }),
    issue(2, { labels: ['fixed-in:1.0'], state: 'closed', closed_at: daysAgo(13) }),
    issue(3, { labels: ['fixed-in:1.0'], state: 'closed', closed_at: daysAgo(15) }),
    issue(4, { state: 'closed', closed_at: daysAgo(1) }),
    issue(5, { labels: ['test', 'fixed-in:1.0'], state: 'closed', closed_at: daysAgo(1) }),
  ]);
  await env.fire('closed', 1);
  assert(section(env, 'Fix waiting for release').includes('| #1 | 9.0 |'));
  const recent = section(env, 'Fixed in the last 14 days');
  assert(recent.includes('| #2 | 1.0 |'));
  for (const number of [3, 4, 5]) assert(!recent.includes('| #' + number + ' |'));
});

test('dashboard is created once, rewrites its body, ignores pin failures and skips opened triage', async () => {
  const env = fake([]);
  env.state.pinFails = true;
  await env.fire(null, null, null, 'workflow_dispatch');
  const dash = env.dashboard();
  dash.body = 'stale';
  await env.fire('opened', dash.number);
  assert.equal(env.calls.filter(call => call.name === 'create').length, 1);
  assert.equal(env.calls.filter(call => call.name === 'createComment').length, 0);
  assert(!has(dash, 'manual'));
  assert(dash.body.startsWith('Updated '));
  assert(dash.body.includes('Latest LateJoinPlus on Thunderstore: 1.2.0.'));
  assert.equal(env.labels.get('dashboard').color, '5319e7');
  assert.equal(env.infos.length, 2);
});

test('dashboard safely renders hostile titles and category fields', async () => {
  const env = fake([issue(1, {
    title: '<img src=x> @person | [click](bad)\nsecond line ' + 'x'.repeat(500),
    body: report({ errors: null, category: '@person <script>' }),
  })]);
  await env.fire('closed', 1);
  const body = env.dashboard().body;
  assert(!body.includes('<img'));
  assert(!body.includes('<script>'));
  assert(!body.includes('@person'));
  assert(!body.includes('second line'));
  assert(body.includes('&#124;'));
  assert(body.includes('&lt;img'));
});

test('dashboard caps open rows at 50 and excludes pull requests', async () => {
  const items = Array.from({ length: 60 }, (_, index) =>
    issue(index + 1, { body: report({ errors: null }) }));
  items.push(issue(61, { pull_request: { url: 'https://example.com/pr' } }));
  const env = fake(items);
  await env.fire('closed', 1);
  const open = section(env, 'Open problems');
  assert.equal((open.match(/^\| #/gm) || []).length, 50);
  assert(!open.includes('| #61 |'));
  assert(open.includes('| #60 |'));
});

test('pagination stops at 1000 and finds an older existing dashboard separately', async () => {
  const items = Array.from({ length: 1050 }, (_, index) =>
    issue(index + 1, { body: report({ errors: null }) }));
  items[0] = issue(1, { title: 'Report dashboard', labels: ['dashboard'] });
  const env = fake(items);
  await env.fire('closed', 1050);
  assert.equal(env.dashboard().number, 1);
  assert(!env.calls.some(call => call.name === 'create'));
  const scans = env.calls.filter(call => call.name === 'listForRepo' && !call.labels);
  assert.equal(Math.max(...scans.map(call => call.page)), 10);
  assert(env.dashboard().body.includes('limited to 1,000'));
  assert(!section(env, 'Open problems').includes('| #2 |'));
});

test('both description headings parse safely, including the relay no-error placeholder', () => {
  for (const heading of ['Description', "Player's description"]) {
    const body = report({ description: 'test', errors: 'No matching error lines.' })
      .replace('### Description', '### ' + heading);
    const parsed = parseReport(body);
    assert.equal(parsed.description, 'test');
    assert.equal(signature(parsed), null);
    assert(isTestReport(parsed));
  }
});

test('every relay triage path locks once with no reason, after triage', async () => {
  const cases = [
    [issue(1)],
    [issue(1, { body: report({ description: 'test' }) })],
    [issue(1, { body: report({ version: '1.0' }) })],
    [issue(1, { body: report({ errors: null }) })],
    [issue(1, { labels: [sig] }), issue(2)],
    [issue(1, { labels: [sig, 'fixed-in:9.0'], state: 'closed' }), issue(2)],
    [issue(1, { labels: [sig], state: 'closed' }), issue(2)],
  ];
  for (const items of cases) {
    const env = fake(items);
    const number = items.at(-1).number;
    await env.fire('opened', number);
    await env.fire('opened', number);
    assert.equal(env.issues.get(number).locked, true);
    const locks = env.calls.filter(call => call.name === 'lock');
    assert.equal(locks.length, 1);
    assert.equal(locks[0].issue_number, number);
    const lockIndex = env.calls.indexOf(locks[0]);
    assert(env.calls.slice(lockIndex + 1).every(call =>
      call.name !== 'createComment' || call.issue_number !== number));
    assert.equal(env.dashboard().locked, false);
  }
  const locked = fake([issue(1, { locked: true })]);
  await locked.fire();
  assert(!locked.calls.some(call => call.name === 'lock'));
});

test('non-owner issues close and lock, even copied relay bodies and removal requests', async () => {
  for (const body of ['Hand-made message', report()]) {
    const env = fake([issue(1, { body, title: 'Remove report SECRET',
      user: { login: 'attacker', type: 'User' } })]);
    await env.fire();
    await env.fire();
    await env.fire('reopened');
    const item = env.issues.get(1);
    assert.equal(item.state_reason, 'not_planned');
    assert.equal(item.locked, true);
    assert(has(item, 'manual'));
    assert(!has(item, 'removal-request'));
    assert.equal(env.count(1, 'game-only'), 1);
    assert.equal(commentText(env, 1),
      'Please send reports from the game (LateJoinPlus menu → Send a bug report).\n\n' + tag('game-only', 1));
    assert(!env.dashboard().body.includes('SECRET'));
    assert.equal(env.calls.filter(call => call.name === 'lock').length, 1);
  }
  const owner = fake([issue(1, { body: 'Hand-made' })]);
  await owner.fire();
  assert(has(owner.issues.get(1), 'manual'));
  assert.equal(owner.issues.get(1).state, 'open');
  assert.equal(owner.issues.get(1).locked, false);
});

test('locking and outsider closing recover from partial failures without repeated comments', async () => {
  const env = fake([issue(1, { body: 'Hand-made', user: { login: 'outsider' } })]);
  env.state.failClose = 1;
  await assert.rejects(env.fire());
  assert(env.issues.get(1).locked);
  await env.fire();
  assert.equal(env.count(1, 'game-only'), 1);
  assert.equal(env.issues.get(1).state_reason, 'not_planned');

  const relay = fake([issue(1, { body: report({ description: 'test' }) })]);
  relay.state.failLock = 1;
  await assert.rejects(relay.fire());
  assert(relay.dashboard());
  await relay.fire();
  assert(relay.issues.get(1).locked);
  assert.equal(relay.count(1, 'test'), 1);

  const failedTriage = fake([issue(1), issue(2)]);
  await failedTriage.fire('opened', 1);
  failedTriage.state.failClose = 1;
  await assert.rejects(failedTriage.fire('opened', 2));
  assert(failedTriage.issues.get(2).locked);
});

test('dashboard is never locked, even if it has a different author', async () => {
  const env = fake([issue(1, { title: 'Report dashboard', labels: ['dashboard'],
    user: bot })]);
  await env.fire();
  assert.equal(env.issues.get(1).state, 'open');
  assert(!env.calls.some(call => call.name === 'lock' || call.name === 'createComment'));
});

test('volume warning counts recently closed test or duplicate reports once, only above 20', async () => {
  const now = NOW.getTime();
  const at = ms => new Date(now + ms).toISOString();
  const entries = Array.from({ length: 20 }, (_, index) => issue(index + 1, {
    labels: [index % 2 ? 'test' : 'duplicate'], state: 'closed',
    closed_at: at(-3600000),
  }));
  entries.push(
    issue(21, { labels: ['test'], state: 'closed', closed_at: at(-86400001) }),
    issue(22, { labels: ['test'], state: 'open', closed_at: at(-1000) }),
    issue(23, { labels: ['test'], state: 'closed', closed_at: at(3600000) }),
    issue(24, { labels: ['test'], state: 'closed', closed_at: 'invalid' }),
    issue(25, { labels: ['test'], state: 'closed', closed_at: at(-1000), body: 'manual' }),
    issue(26, { labels: ['dashboard', 'test'], state: 'closed', closed_at: at(-1000) }),
    issue(27, { labels: ['manual', 'test'], state: 'closed', closed_at: at(-1000) }),
  );
  const env = fake(entries);
  await env.fire('closed', 1);
  assert(!env.dashboard().body.includes('Unusual volume'));
  env.issues.set(40, issue(40, { labels: ['test', 'duplicate'], state: 'closed',
    closed_at: at(-1000) }));
  await env.fire('closed', 1);
  assert(env.dashboard().body.startsWith('Unusual volume in the last 24 h: 21 reports.'));
});

test('dashboard displays the error title without rewriting it', async () => {
  const title = '[1.2.0] other: NullReferenceException: value 42';
  const env = fake([issue(1, { title })]);
  await env.fire();
  assert(section(env, 'Open problems').includes(
    '\\[1.2.0\\] other: NullReferenceException: value 42'));
  assert(section(env, 'Open problems').includes('| Title |'));
});

test('scheduled and dispatch health checks validate both endpoints and the dry-run body', async () => {
  for (const event of ['schedule', 'workflow_dispatch']) {
    const env = fake([]);
    const timeout = AbortSignal.timeout;
    const delays = [];
    AbortSignal.timeout = ms => { delays.push(ms); return timeout(ms); };
    try {
      await env.fire(null, null, null, event);
    } finally {
      AbortSignal.timeout = timeout;
    }
    assert.deepEqual(delays, [15000, 10000, 10000]);
    assert.equal(env.state.relayCalls.length, 2);
    const [get, post] = env.state.relayCalls;
    assert.equal(get.url, RELAY + '/');
    assert.equal(get.options.body, undefined);
    assert.equal(post.url, RELAY + '/report');
    assert.equal(post.options.headers['Content-Type'], 'application/json');
    const body = JSON.parse(post.options.body);
    assert.match(body.installId, /^[0-9a-f]{32}$/);
    assert.deepEqual(body, {
      v: 1, mod: 'LateJoinPlus', modVersion: '0.0', gameVersion: '0.0',
      installId: body.installId, category: 'other', description: 'health check',
      role: 'menu', level: '', players: 0, language: 'en-US', mods: [], log: '', test: true,
    });
    assert(env.dashboard().body.startsWith('Relay: OK (checked 2026-10-28T06:17:00Z)'));
    assert(env.dashboard().body.includes('<!-- relay:ok:2026-10-28T06:17:00Z -->'));
    await env.fire(null, null, null, event);
    assert.notEqual(JSON.parse(env.state.relayCalls[3].options.body).installId, body.installId);
    assert.equal(env.calls.filter(call => call.name === 'create').length, 1);
    assert.equal(env.calls.filter(call => call.name === 'createComment').length, 0);
  }
});

test('429 on dry run is healthy, but 429 on GET is a problem', async () => {
  const env = fake([]);
  env.state.relayPost = 429;
  await env.fire(null, null, null, 'schedule');
  assert(env.dashboard().body.startsWith('Relay: OK'));
  env.state.relayGet = 429;
  env.state.relayCalls = [];
  await env.fire(null, null, null, 'schedule');
  assert(env.dashboard().body.startsWith('**Relay problem:** HTTP 429'));
  assert.equal(env.state.relayCalls.length, 1);
});

test('health failures use fixed reasons and never expose response or exception text', async () => {
  for (const endpoint of ['relayGet', 'relayPost']) {
    const cases = [
      ['timeout', 'timeout'], ['body-timeout', 'timeout'], ['json', 'not JSON'],
      [503, 'HTTP 503'], ['network', 'network error'], ['invalid', 'invalid response'],
      ...(endpoint === 'relayGet' ? [['closed', 'closed'], ['service', 'invalid response']] :
        [['dry-run', 'invalid response']]),
    ];
    for (const [mode, reason] of cases) {
      const env = fake([]);
      env.state[endpoint] = mode;
      await env.fire(null, null, null, 'workflow_dispatch');
      const body = env.dashboard().body;
      assert(body.startsWith('**Relay problem:** ' + reason +
        ' (checked 2026-10-28T06:17:00Z). Reports from the game may be failing.'));
      assert(body.includes('<!-- relay:fail:2026-10-28T06:17:00Z:' + reason + ' -->'));
      assert(!body.includes('SECRET'));
      assert(!body.includes('@person'));
      assert.equal(env.state.relayCalls.length, endpoint === 'relayGet' ? 1 : 2);
    }
  }
});

test('issue events preserve both stored health results without probing the relay', async () => {
  for (const mode of ['ok', 'closed']) {
    const env = fake([]);
    env.state.relayGet = mode;
    await env.fire(null, null, null, 'schedule');
    const first = env.dashboard().body.split('\n\n').slice(0, 2);
    env.state.now = new Date('2026-10-29T12:00:00Z');
    env.state.relayCalls = [];
    for (const action of ['opened', 'closed', 'reopened', 'labeled']) {
      await env.fire(action, env.dashboard().number);
      assert.deepEqual(env.dashboard().body.split('\n\n').slice(0, 2), first);
    }
    assert.equal(env.state.relayCalls.length, 0);
  }
});

test('missing or hostile stored results are not echoed and do not cause an issue-event probe', async () => {
  for (const body of [
    '', '<!-- relay:fail:2026-10-28T06:17:00Z:SECRET @person -->',
    '<!-- relay:fail:2026-10-28T06:17:00Z:closed\nSECRET -->',
    '<!-- relay:ok:2026-02-30T06:17:00Z -->',
    '<!-- relay:ok:2026-10-28T06:17:00Z:closed -->',
    '<!-- relay:fail:2026-10-28T06:17:00Z -->',
  ]) {
    const env = fake([issue(1, { title: 'Report dashboard', labels: ['dashboard'], body })]);
    await env.fire('closed', 1);
    assert.equal(env.state.relayCalls.length, 0);
    assert(!env.dashboard().body.includes('relay:'));
    assert(!env.dashboard().body.includes('SECRET'));
  }
});

test('next scheduled check replaces a stored failure with a fresh healthy result', async () => {
  const env = fake([]);
  env.state.relayGet = 500;
  await env.fire(null, null, null, 'schedule');
  env.state.relayGet = 'ok';
  env.state.now = new Date('2026-10-29T06:17:00Z');
  await env.fire(null, null, null, 'schedule');
  assert(env.dashboard().body.startsWith('Relay: OK (checked 2026-10-29T06:17:00Z)'));
  assert(!env.dashboard().body.includes('relay:fail'));
  assert(!env.dashboard().body.includes('HTTP 500'));
});

test('reminders are hidden more than 30 UTC calendar days before their dates', async () => {
  const env = fake([]);
  for (const date of ['2026-10-28', '2027-03-28']) {
    env.state.now = new Date(date + 'T23:59:59Z');
    await env.fire('closed', null);
    assert(!env.dashboard().body.includes('**Reminders**'));
  }
  env.state.now = new Date('2027-09-27T23:59:59Z');
  await env.fire('closed', null);
  assert(!env.dashboard().body.includes("relay's GitHub token"));
});

test('reminders appear at exactly 30 days and on the due date, on every run type', async () => {
  for (const event of ['issues', 'schedule', 'workflow_dispatch']) {
    const env = fake([]);
    for (const date of ['2027-03-29', '2027-04-28']) {
      env.state.now = new Date(date + 'T00:00:00Z');
      await env.fire('closed', null, null, event);
      assert(env.dashboard().body.includes('**Reminders**'));
      assert(env.dashboard().body.includes(
        'Only-you limit on issues/comments ends 2027-04-28: renew it (see the check-reports notes).'));
      assert(!env.dashboard().body.includes("relay's GitHub token"));
    }
    for (const date of ['2027-09-28', '2027-10-28']) {
      env.state.now = new Date(date + 'T23:59:59Z');
      await env.fire('closed', null, null, event);
      assert(env.dashboard().body.includes(
        "The relay's GitHub token expires 2027-10-28: make a new one and run " +
        '`npx wrangler secret put GITHUB_TOKEN` in tools/bug-relay.'));
    }
  }
});

test('past renewal dates use bold ended and expired wording', async () => {
  const env = fake([]);
  env.state.now = new Date('2027-04-29T00:00:00Z');
  await env.fire('closed', null);
  assert(env.dashboard().body.includes('**Only-you limit on issues/comments ended 2027-04-28**'));
  env.state.now = new Date('2027-10-29T00:00:00Z');
  await env.fire('closed', null);
  assert(env.dashboard().body.includes('**Only-you limit on issues/comments ended 2027-04-28**'));
  assert(env.dashboard().body.includes("**The relay's GitHub token expired 2027-10-28**"));
});

test('enrolled duplicate receives a fix only after Thunderstore confirms release and the original remains fixed', async () => {
  const original = issue(1, {labels:[sig,'fixed-in:1.3.0'],state:'closed'});
  const enrolled = issue(2, {state:'closed', created_at:NOW.toISOString(),
    body:report().replace('20261028-161430-818a5d','mail-' + 'a'.repeat(32))});
  const env = fake([original,enrolled], '1.2.0');
  env.state.env.BOT_REPLY_SECRET = 'test-only-bot';
  env.comments.set(1,[{user:bot,body:tag('released','1.3.0')}]);
  env.comments.set(2,[{user:bot,body:tag('duplicate','1')}]);
  await env.fire('closed',2);
  assert.equal(env.state.gameReplies.length,1);
  assert.match(env.state.gameReplies[0].text, /#1/);
  env.state.latest = '1.3.0';
  env.issues.get(1).state = 'open';
  env.issues.get(1).labels.push('regression');
  await env.fire('closed',2);
  assert.equal(env.state.gameReplies.length,1);
  env.issues.get(1).state = 'closed';
  env.issues.get(1).labels.pop();
  await env.fire('closed',2);
  assert.equal(env.state.gameReplies.length,2);
  assert.match(env.state.gameReplies[1].text, /Fixed in LateJoinPlus 1.3.0/);
  await env.fire('closed',2);
  assert.equal(env.state.gameReplies.length,2);
});

function mailIssue(number, options = {}, reportOptions = {}) {
  const reportId = 'mail-' + number.toString(16).padStart(32, '0');
  return issue(number, { created_at: NOW.toISOString(),
    body: report({ reportId, ...reportOptions }), ...options });
}

function mailbox(items, latest) {
  const env = fake(items, latest);
  env.state.env.BOT_REPLY_SECRET = 'test-only-bot';
  return env;
}

function mailboxReply(env, number, tagKind, key, text) {
  const comment = env.comments.get(number)?.find(item => item.body.endsWith(tag(tagKind, key)));
  assert(comment, 'Expected posted marker ' + tag(tagKind, key));
  const kind = tagKind === 'fixed-already' ? 'released' : tagKind;
  const update = { kind, key: String(key), text };
  assert.deepEqual(gameUpdates([comment]), [update]);
  assert(text.length < 600);
  const id = gameMessageId(number, update);
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.notEqual(id, gameMessageId(number + 1, update));
  assert.notEqual(id, gameMessageId(number, { ...update, key: '104' }));
  assert.notEqual(id, gameMessageId(number, { ...update, kind: 'another-kind' }));
  const replies = env.state.gameReplies.filter(reply => reply.issue === number && reply.text === text);
  assert(replies.length > 0, 'Expected delivery for ' + tagKind);
  for (const reply of replies) assert.deepEqual(reply, { issue: number, action: 'send', id, text });
  return replies.length;
}

test('fix-ready is delivered before release and successful notices are skipped on later runs', async () => {
  const env = mailbox([mailIssue(1, { labels: ['fixed-in:1.2.4', 'regression'], locked: true })]);
  const waiting = 'A fix for this is coming in LateJoinPlus 1.2.4.';
  const released = 'Fixed in LateJoinPlus 1.2.4. Please update in your mod manager.';
  await env.fire('labeled', 1, 'fixed-in:1.2.4');
  assert.equal(mailboxReply(env, 1, 'fix-ready', '1.2.4', waiting), 1);
  assert.equal(env.state.gameReplies.length, 1);
  assert.equal(env.count(1, 'released'), 0);
  env.state.latest = '1.2.4';
  await env.fire(null, null, null, 'schedule');
  await env.fire('closed', 1);
  assert.equal(mailboxReply(env, 1, 'fix-ready', '1.2.4', waiting), 1);
  assert.equal(mailboxReply(env, 1, 'released', '1.2.4', released), 1);
});

test('fixed-already waits for Thunderstore and shares the published fix ID', async () => {
  const env = mailbox([issue(1, { labels: [sig, 'fixed-in:1.2.4'], state: 'closed' }), mailIssue(2)]);
  await env.fire('opened', 2);
  assert(commentText(env, 2).endsWith(tag('fixed-already', '1.2.4')));
  assert.deepEqual(env.state.gameReplies, []);
  env.state.latest = '1.2.4';
  env.state.fetchMode = 'throw';
  await env.fire('closed', 2);
  assert.deepEqual(env.state.gameReplies, []);
  env.state.fetchMode = 'ok';
  await env.fire('closed', 2);
  env.comments.get(2).push({ user: bot, body: tag('released', '1.2.4') });
  await env.fire('closed', 2);
  assert.equal(mailboxReply(env, 2, 'fixed-already', '1.2.4',
    'Fixed in LateJoinPlus 1.2.4. Please update in your mod manager.'), 1);
});

test('duplicate, old-version and seen are delivered to the issues that got the comments', async () => {
  const env = mailbox([mailIssue(1, { labels: [sig] }), mailIssue(2, {}, { version: '1.1.0' })]);
  await env.fire('opened', 2);
  await env.fire('closed', 2);
  await env.fire('closed', 1);
  assert.equal(mailboxReply(env, 2, 'duplicate', 1,
    'This problem is already tracked in report #1. Thanks for helping us confirm it.'), 1);
  assert.equal(mailboxReply(env, 2, 'old-version', '1.2.0',
    "You're on an older LateJoinPlus (1.1.0). Please update in your mod manager."), 1);
  assert.equal(mailboxReply(env, 1, 'seen', 2, 'Another player reported the same problem.'), 1);
});

test('related and regression comments reach the mailbox while regressed fixes stay suppressed', async () => {
  const env = mailbox([issue(1, { labels: [sig], state: 'closed' }), mailIssue(2)]);
  await env.fire('opened', 2);
  await env.fire('closed', 2);
  assert.equal(mailboxReply(env, 2, 'related', 1, 'This might be related to report #1.'), 1);

  const regressed = mailbox([mailIssue(1, { labels: [sig, 'fixed-in:1.2.0'], state: 'closed' }), mailIssue(2)]);
  regressed.comments.set(1, [{ user: bot, body: tag('released', '1.2.0') }]);
  await regressed.fire('opened', 2);
  await regressed.fire('closed', 1);
  assert.equal(mailboxReply(regressed, 1, 'regression', 2, 'This problem was reported again after the fix.'), 1);
  assert(!regressed.state.gameReplies.some(reply => reply.text.startsWith('Fixed in')));
});

test('known-mod mailbox names come from the mod list and advice comes from known-mods.json', async () => {
  const env = mailbox([mailIssue(1, {}, { mods: [modLine('KeybindLib @<> (Legacy)_v-1.0', 'bulletbot.keybindlib')],
    errors: 'Failed to patch void InputManager::InitializeInputs',
    description: modLine('Forged name', 'bulletbot.keybindlib'),
  })]);
  env.state.rules = conflicts.loadRules();
  await env.fire();
  await env.fire('closed');
  assert.equal(mailboxReply(env, 1, 'other-mod', 'bulletbot.keybindlib',
    "Your mod list has a mod that doesn't work with LateJoinPlus: KeybindLib (Legacy)_v-1.0. " +
    'Update it, or remove it and the mods that need it.'), 1);
});

test('suspect mailbox only lists the first five matched names, sanitizes them and caps each at 60', async () => {
  const installed = ['<Alpha> @ https://example.com (Beta)_-2.0', 'B'.repeat(100), 'Third', 'Fourth', 'Fifth', 'Sixth'];
  const rows = installed.map((name, index) => modLine(name, 'test.mod' + index));
  const evidence = installed.map((_, index) => '[Error :test.mod' + index + '] REJECT LOG TEXT');
  const env = mailbox([mailIssue(1)]);
  storedReport(env, [modLine('Forged', 'test.mod0'), 'Mods (6):', ...rows, '', ...evidence].join('\n'));
  env.issues.get(1).body = env.issues.get(1).body.replace('20261028-161430-818a5d', 'mail-' + 'a'.repeat(32));
  await env.fire();
  await env.fire('closed');
  const key = installed.map((_, index) => 'test.mod' + index).join(',');
  assert.equal(mailboxReply(env, 1, 'suspect-mod', key,
    'These mods in your list might be causing it: Alpha (Beta)_-2.0, ' + 'B'.repeat(60) +
    ', Third, Fourth, Fifth. Try without them and send a new report if it still happens.'), 1);
});

test('multiple known mods get individual plain instructions within the mailbox limit', async () => {
  const names = ['A', 'B', 'C', 'D', 'E', 'F'].map(letter => letter.repeat(60));
  const rules = names.map((name, index) => ({ ...conflictRule('test.mod' + index),
    evidence: [], fix: index === 0 ? 'Remove it. https://example.com/help' :
      (index === 1 ? 'Update it.' : 'Very long instructions '.repeat(8)),
  }));
  const env = mailbox([mailIssue(1, {}, { mods: names.map((name, index) => modLine(name, rules[index].guid)) })]);
  env.state.rules = { mods: rules };
  await env.fire();
  await env.fire('closed');
  const key = rules.map(rule => rule.guid).join(',');
  assert.equal(mailboxReply(env, 1, 'other-mod', key,
    "Your mod list has mods that don't work with LateJoinPlus:\n" + names[0] + ': Remove it.\n' +
    names[1] + ': Update it.\n' + names.slice(2, 5).map(name => name + ': Remove or update it.').join('\n')), 1);
});

test('harmless comments are delivered with plain text and stable IDs', async () => {
  const env = mailbox([mailIssue(1, {}, { errors: cosmetics })]);
  env.state.rules = conflicts.loadRules();
  await env.fire();
  await env.fire('closed');
  assert.equal(mailboxReply(env, 1, 'harmless', 1,
    'The report showed only game messages. If the game misbehaved, send a new report describing what happened.'), 1);
});

test('test, outsider and removal notices are marked but have no eligible mailbox', async () => {
  const env = mailbox([mailIssue(1, {}, { description: 'test' }),
    mailIssue(2, { user: { login: 'outsider', type: 'User' } }),
    issue(3, { title: 'Remove report', body: 'Please remove my report.' })]);
  for (const [number, kind, text] of [
    [1, 'test', 'Test report received. We closed it.'],
    [2, 'game-only', 'Please send reports from the LateJoinPlus menu in the game.'],
    [3, 'removal', 'Thanks. The owner will remove the report.'],
  ]) {
    await env.fire('opened', number);
    assert(commentText(env, number).endsWith(tag(kind, number)));
    assert.deepEqual(gameUpdates(env.comments.get(number)), [{ kind, key: String(number), text }]);
  }
  await env.fire(null, null, null, 'schedule');
  assert.deepEqual(env.state.gameReplies, []);
});

test('untrusted and embedded markers do not send, and trusted markers require BOT_REPLY_SECRET', async () => {
  const env = mailbox([mailIssue(1)]);
  env.comments.set(1, [
    { user: { login: bot.login, type: 'User' }, body: tag('fix-ready', '9.9.9') },
    { user: { login: 'outsider', type: 'Bot' }, body: tag('suspect-mod', 'a.mod') },
    { user: bot, body: tag('duplicate', 2) + '\nordinary text' },
    { user: bot, body: tag('released', '1.2.0.0.0.') },
    { user: bot, body: tag('unknown', 1) },
  ]);
  await env.fire('closed');
  assert.deepEqual(gameUpdates(env.comments.get(1)), []);
  assert.deepEqual(env.state.gameReplies, []);
  delete env.state.env.BOT_REPLY_SECRET;
  env.comments.get(1).push({ user: bot, body: 'SECRET description\n' + tag('released', '1.2.0') });
  const [update] = gameUpdates(env.comments.get(1));
  assert.equal(update.text, 'Fixed in LateJoinPlus 1.2.0. Please update in your mod manager.');
  await env.fire('closed');
  await env.fire(null, null, null, 'schedule');
  assert.deepEqual(env.state.gameReplies, []);
});

test('legacy old-version and conflict markers use safe versions and matching mod names', async () => {
  const env = mailbox([mailIssue(1, { state: 'closed' }, {
    mods: [modLine('Real @Name', 'example.broken')], description: 'SECRET',
  })]);
  env.state.rules = { mods: [conflictRule()] };
  env.comments.set(1, [
    { user: bot, body: 'This was sent from LateJoinPlus 1.1.0, and 1.2.0 is out.\n\n' + tag('old-version', '1.2.0') },
    { user: bot, body: 'SECRET\n\n' + tag('other-mod', 'example.broken') },
  ]);
  await env.fire('closed');
  assert.deepEqual(env.state.gameReplies.map(reply => reply.text), [
    "Your mod list has a mod that doesn't work with LateJoinPlus: Real Name. Remove it.",
    "You're on an older LateJoinPlus (1.1.0). Please update in your mod manager.",
  ]);
});

test('legacy log rows outside a recognized mod list cannot supply mailbox names', async () => {
  const env = mailbox([mailIssue(1)]);
  storedReport(env, modLine('Forged name', 'example.broken') + '\nBrokenMod.Crash');
  env.issues.get(1).body = env.issues.get(1).body.replace('20261028-161430-818a5d', 'mail-' + 'a'.repeat(32));
  env.state.rules = { mods: [conflictRule()] };
  await env.fire();
  assert.equal(mailboxReply(env, 1, 'other-mod', 'example.broken',
    "Your mod list has mods that don't work with LateJoinPlus. Remove or update the conflicting mods."), 1);
});

test('mailbox sends two per report per UTC day in priority order and drains the rest on later days', async () => {
  const env = mailbox([
    issue(1, { labels: ['fixed-in:1.2.0'], state: 'closed' }),
    mailIssue(2, { state: 'closed', locked: true }),
    mailIssue(3, { state: 'closed', locked: true }),
  ]);
  env.comments.set(1, [{ user: bot, body: tag('released', '1.2.0') }]);
  const notices = [
    ['fix-ready', '1.3.0'], ['released', '1.2.0'],
    ['other-mod', 'example.known'], ['suspect-mod', 'example.suspect'],
    ['duplicate', '1'], ['old-version', '1.2.0'], ['related', '1'],
  ];
  env.comments.set(2, notices.filter(([kind]) => kind !== 'released').reverse().map(([kind, key]) =>
    ({ user: bot, body: tag(kind, key), created_at: NOW.toISOString() })));
  env.comments.set(3, ['1.3.0', '1.4.0'].map(key => ({ user: bot, body: tag('fix-ready', key) })));
  const ids = notices.map(([kind, key]) => gameMessageId(2, { kind, key }));
  const replies = number => env.state.gameReplies.filter(reply => reply.issue === number);
  const schedule = () => env.fire(null, null, null, 'schedule');

  env.state.now = new Date('2026-10-28T23:59:00Z');
  await schedule();
  assert.deepEqual(replies(2).map(reply => reply.id), ids.slice(0, 2));
  assert.equal(replies(3).length, 2);
  await env.fire('closed', 2);
  assert.equal(replies(2).length, 2);

  for (const [day, total] of [[29, 4], [30, 6], [31, 7]]) {
    env.state.now = new Date(Date.UTC(2026, 9, day));
    await schedule();
    assert.deepEqual(replies(2).map(reply => reply.id), ids.slice(0, total));
    assert.equal(replies(3).length, 2);
  }
  assert.equal(env.count(2, 'mailbox-delivery'), 1);
});

test('only kind-6 notices older than seven days are dropped, using the comment creation time', async () => {
  const week = 7 * 86400000;
  const old = new Date(NOW.getTime() - week - 1).toISOString();
  const boundary = new Date(NOW.getTime() - week).toISOString();
  const env = mailbox([mailIssue(1, { state: 'closed', created_at: '2026-10-15T00:00:00Z' })]);
  env.comments.set(1, [
    ...['related', 'seen', 'regression', 'harmless'].map(kind =>
      ({ user: bot, body: tag(kind, 2), created_at: old, updated_at: NOW.toISOString() })),
    { user: bot, body: tag('seen', 3), created_at: boundary },
    { user: bot, body: tag('fix-ready', '1.3.0'), created_at: old },
  ]);
  await env.fire('closed');
  env.state.now = new Date(NOW.getTime() + 86400000);
  await env.fire(null, null, null, 'schedule');
  assert.deepEqual(env.state.gameReplies.map(reply => reply.id), [
    gameMessageId(1, { kind: 'fix-ready', key: '1.3.0' }),
    gameMessageId(1, { kind: 'seen', key: '3' }),
  ]);
});

test('the relay daily limit defers remaining notices quietly until the next UTC day', async () => {
  const env = mailbox([mailIssue(1, { state: 'closed' })]);
  const versions = ['1.3.0', '1.4.0', '1.5.0'];
  env.comments.set(1, versions.map(key => ({ user: bot, body: tag('fix-ready', key) })));
  const success = env.state.gameReplyResponse;
  env.state.gameReplyResponse = () => env.state.gameReplies.length === 1 ? success() :
    { ok: false, status: 429, json: async () => ({ error: 'daily limit' }) };
  const ids = versions.map(key => gameMessageId(1, { kind: 'fix-ready', key }));

  await env.fire('closed');
  await env.fire('closed');
  assert.deepEqual(env.state.gameReplies.map(reply => reply.id), ids.slice(0, 2));
  assert.deepEqual(env.warnings, []);

  env.state.now = new Date('2026-10-29T00:00:00Z');
  env.state.gameReplyResponse = success;
  await env.fire(null, null, null, 'schedule');
  assert.deepEqual(env.state.gameReplies.map(reply => reply.id), [ids[0], ids[1], ids[1], ids[2]]);
  assert.deepEqual(env.warnings, []);
});

test('other relay 429 responses still warn and retry the same notice', async () => {
  const env = mailbox([mailIssue(1, { state: 'closed' })]);
  env.comments.set(1, [{ user: bot, body: tag('fix-ready', '1.3.0') }]);
  const success = env.state.gameReplyResponse;
  env.state.gameReplyResponse = () =>
    ({ ok: false, status: 429, json: async () => ({ error: 'busy' }) });
  await env.fire('closed');
  assert.deepEqual(env.warnings, ['Game reply for #1 is pending (HTTP 429).']);
  assert.equal(env.count(1, 'mailbox-delivery'), 0);

  env.state.gameReplyResponse = success;
  await env.fire('closed');
  assert.equal(env.state.gameReplies.length, 2);
  assert.equal(env.state.gameReplies[0].id, env.state.gameReplies[1].id);
});

// Owner 11-28: reports were grouped and titled by a harmless first line (#491 filed under #424 only
// because both began with a Fixes+ "Suppressed exception" note; many titled "PlayerCosmetics...").
test('grouping and titles skip harmless lines, Fixes+ caught-error notes and stack lines', () => {
  const rules = conflicts.loadRules();
  const caught = '[Warning:R.E.P.O Fixes+] Suppressed exception in PhysGrabber.PhysGrabBeamDeactivateRPC (sender already left) (1 so far): NullReferenceException: Object reference not set to an instance of an object';
  const cosmeticsLine = '[Error  : Unity Log] PlayerCosmetics: No colors equipped after 10 seconds, equipping default colors.';
  const real = '[Error  : Unity Log] ArgumentException: Undefined target method for patch method static void Foo.Patches.BarPatch::Postfix()';
  assert.equal(firstMeaningful([caught, '(seen 3 times in total)', cosmeticsLine, real, 'at Foo.Bar ()'], rules), 3);
  assert.equal(firstMeaningful([caught, cosmeticsLine], rules), 0, 'all harmless: falls back to the first line');
  const base = { version: '1.2.2', category: 'join', errors: [real, 'at Foo.Bar ()'] };
  const noisy = { ...base, errors: [caught, cosmeticsLine, real, 'at Foo.Bar ()'] };
  assert.equal(signature(noisy, rules), signature(base, rules), 'the same real error groups together whatever comes before it');
  assert.notEqual(signature({ ...base, errors: [caught, 'Something else broke'] }, rules), signature(noisy, rules),
    'two different errors behind the same Fixes+ note are no longer grouped');
  assert.equal(betterTitle('[1.2.2] join: [Warning:R.E.P.O Fixes+] Suppressed exception in PhysGrabber.PhysGrabB', noisy, rules),
    '[1.2.2] join: ArgumentException: Undefined target method for patch method static voi');
  assert.equal(betterTitle('[1.2.2] join: x', base, rules), null, 'already titled by its first line');
  assert.equal(betterTitle('[1.2.2] join: x', { ...base, errors: [caught] }, rules), null, 'nothing better to say');
});

test('known-mods.json names the 11-28 mods and treats Fixes+ caught errors as harmless', () => {
  const rules = conflicts.loadRules();
  for (const guid of ['com.rune580.reposteamnetworking', 'com.deegamenchill.crewupgrades', 'UnderratedJunk.CustomPaintings',
    'PunFixedRegion', 'xDVitxD.REPO.disable_noise_reduction', 'com.mods.betterreviveexperience', 'com.empress.repo.mysterybox', 'flipf17.DeadTTS']) {
    assert.ok(rules.mods.some(rule => rule.guid === guid), guid);
  }
  assert.ok(rules.harmless.some(rule => rule.harmlessRegex.test('[Warning:R.E.P.O Fixes+] Suppressed exception in EnemyDirector.Start (1 so far): x')));
});

// Owner 11-28: the list outgrew one 2000-character Discord message and was cut off mid-line.
test('the Discord conflict list keeps every mod in one message, in embed boxes within Discord limits', () => {
  const rules = conflicts.loadRules();
  const many = { ...rules, game: '0.5.4', mods: Array.from({ length: 40 }, (_, i) => ({
    guid: 'test.mod' + i, name: 'Test Mod ' + i, kind: 'broken', brokenUpTo: '1.0.' + i,
    problem: 'has a patch that no longer fits this game version, which breaks something somewhere.', fix: 'Remove it.' })) };
  const payload = conflicts.listPayload(many, new Map(), new Date('2026-11-28T00:00:00Z'));
  assert.ok(payload.content.includes('R.E.P.O 0.5.4') && payload.content.length < 2000);
  assert.ok(payload.embeds.length >= 2 && payload.embeds.length <= 10);
  assert.ok(payload.embeds.every(box => box.description.length <= 4096 && box.title.length <= 256));
  assert.ok(payload.embeds.reduce((sum, box) => sum + box.title.length + box.description.length, 0) <= 6000);
  const text = conflicts.listMessage(many, new Map(), new Date('2026-11-28T00:00:00Z'));
  for (let i = 0; i < 40; i++) assert.ok(text.includes('**Test Mod ' + i + '**'), 'mod ' + i + ' is listed');
  assert.ok(!text.includes('and more on GitHub'));
  const tooMany = { ...many, mods: Array.from({ length: 90 }, (_, i) => ({ ...many.mods[0], guid: 'test.more' + i, name: 'More ' + i })) };
  const over = conflicts.listPayload(tooMany, new Map());
  assert.ok(over.embeds.at(-1).description.endsWith('… and more on GitHub.'), 'a list past 6000 characters says so');
  assert.ok(over.embeds.reduce((sum, box) => sum + box.title.length + box.description.length, 0) <= 6000);
  const body = JSON.parse(conflicts.discordBody(payload));
  assert.equal(body.flags, 0, 'boxes are shown, not suppressed');
  assert.equal(JSON.parse(conflicts.discordBody('**New:** x')).flags, 4, 'plain notes still hide link previews');
  const real = conflicts.listPayload(rules, new Map());
  assert.ok(!conflicts.listMessage(rules, new Map()).includes('and more on GitHub'), 'today\'s list fits entirely');
  assert.ok(real.content.includes('R.E.P.O ' + rules.game));
});

test('stuck reports are grouped and named by their loading snapshot, not by noise errors', () => {
  const log = (holding, step, extra = '') => 'Player picked: Stuck on a loading screen\n' +
    'Loading snapshot: role=host; screen=Start; seconds=' + (60 + step.length) + '; wait=build; step=' + step +
    '; holding=' + holding + '; hostLJ=self; players=6; table=Player 3 40% (valuables)' + extra + '; failed=none\n' +
    '[Error  : Unity Log] PlayerCosmetics: No colors equipped after 10 seconds';
  const a = stuckSnapshot(log('Player 3', 'Valuable'));
  const b = stuckSnapshot(log('Player 7, Player 9', 'Valuable', ', Player 9 10% (rooms)'));
  assert.equal(a.wait, 'build');
  assert.equal(stuckSummary(a), 'level build waiting for other players (Valuable)');
  assert.equal(stuckSignature(a), stuckSignature(b), 'other names, numbers and tables still group together');
  assert.notEqual(stuckSignature(a), stuckSignature(stuckSnapshot(log('none', 'Valuable'))));
  assert.equal(stuckTitle('1.2.4', a), '[1.2.4] stuck: level build waiting for other players (Valuable)');
  const missing = stuckSnapshot('Loading snapshot: role=client; wait=build; step=-; holding=none; hostLJ=yes; failed=level Military');
  assert.equal(stuckSummary(missing), 'missing mod content: level Military');
  assert.equal(stuckSignature(missing), stuckSignature(stuckSnapshot('Loading snapshot: role=client; wait=scene; failed=item Cauldron')));
  assert.equal(stuckSummary(stuckSnapshot('Loading snapshot: role=client; wait=results; hostLJ=no; failed=none')), 'host without LateJoinPlus, results wait');
  assert.equal(stuckSnapshot('Player picked: Stuck on a loading screen\nno snapshot here'), null);
  assert.equal(stuckSnapshot(''), null);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log('PASS ' + name);
    } catch (error) {
      failed++;
      console.error('FAIL ' + name + '\n' + error.stack);
    }
  }
  console.log((tests.length - failed) + '/' + tests.length + ' passed');
  if (failed) process.exitCode = 1;
})();
