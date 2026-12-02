const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createBlacklistStore } = require('../src/blacklist-store');
const { canManageBlacklist, canRunDeepSearch, parseAdminIds } = require('../src/authorization');
const { enforceBlacklist } = require('../src/blacklist-enforcement');
const { sendBlacklistNotice } = require('../src/blacklist-notifications');
const { resolveGuildName } = require('../src/source-guild-name');
const { createCommands } = require('../src/commands');
const { createPagesPublisher } = require('../src/pages-publisher');
const { lookupRobloxUser } = require('../src/roblox-lookup');
const { normalizeHttpUrl } = require('../src/url-validation');
const { parseReport, sendReport } = require('../src/report-webhook');
const { createReportServer } = require('../src/report-server');
const { parseAppeal, sendAppeal } = require('../src/appeal-webhook');

test('admin ID configuration trims values and ignores empty entries', () => {
  const adminIds = parseAdminIds(' 123, ,456,123 ');

  assert.deepEqual([...adminIds], ['123', '456']);
  assert.equal(adminIds.has('789'), false);
  assert.deepEqual([...parseAdminIds('')], []);
});

test('source role and Ban Members permission authorize blacklist changes', () => {
  const common = {
    userId: 'user-1',
    guildId: 'source-guild',
    sourceGuildId: 'source-guild',
    adminRoleId: 'blacklist-role',
  };

  assert.equal(canManageBlacklist({ ...common, roleIds: ['blacklist-role'] }), true);
  assert.equal(canManageBlacklist({ ...common, roleIds: [], hasBanPermission: true }), true);
  assert.equal(canManageBlacklist({ ...common, roleIds: [] }), false);
  assert.equal(canManageBlacklist({ ...common, guildId: 'other-guild', roleIds: ['blacklist-role'] }), false);
});

test('deep search requires Ban Members permission', () => {
  assert.equal(canRunDeepSearch(true), true);
  assert.equal(canRunDeepSearch(false), false);
});

test('blacklist entries are unique per user and server', () => {
  const store = createBlacklistStore(':memory:');

  try {
    assert.equal(store.add('guild-a', 'user-1', 'reason', 'mod-1', '', '', '', 'relayuser', 'rbxuser'), true);
    assert.equal(store.add('guild-a', 'user-1', 'duplicate', 'mod-2'), false);
    assert.equal(store.add('guild-b', 'user-1', '', 'mod-2'), true);
    assert.equal(store.get('guild-a', 'user-1').reason, 'reason');
    assert.equal(store.get('guild-a', 'user-1').username, 'relayuser');
    const blacklistId = store.get('guild-a', 'user-1').blacklist_id;
    assert.match(blacklistId, /^RB-[A-F0-9]{12}$/);
    assert.equal(store.get('guild-a', 'user-1').roblox_username, 'rbxuser');
    assert.equal(store.getByBlacklistId('guild-a', blacklistId).user_id, 'user-1');
    assert.equal(store.updateEntry('guild-a', blacklistId, {
      user_id: 'user-2',
      username: 'newname',
      roblox_username: 'newroblox',
      reason: 'updated reason',
      proof_url: 'https://proof.example/evidence',
      proof_image_url: '',
      proof_image_type: '',
    }), true);
    assert.equal(store.get('guild-a', 'user-2').blacklist_id, blacklistId);
    assert.equal(store.get('guild-a', 'user-2').roblox_username, 'newroblox');
    store.recordHistory('guild-a', 'user-2', 'added', 'mod-1', store.get('guild-a', 'user-2'));
    store.recordHistory('guild-a', 'user-2', 'removed', 'mod-2', store.get('guild-a', 'user-2'), 'Appeal accepted');
    assert.deepEqual(store.history('guild-a', 'user-2', 2).map((entry) => entry.action), ['removed', 'added']);
    assert.deepEqual(store.removedUserIds('guild-a'), []);
    assert.equal(store.list('guild-a').length, 1);
    assert.deepEqual(
      store.listAll().map((entry) => entry.guild_id),
      ['guild-a', 'guild-b'],
    );
    assert.equal(store.remove('guild-a', 'user-2'), true);
    assert.deepEqual(store.removedUserIds('guild-a'), ['user-2']);
    assert.equal(store.get('guild-a', 'user-2'), undefined);
    assert.ok(store.get('guild-b', 'user-1'));
    assert.equal(store.addManagedBan('target-guild', 'guild-a', 'user-2'), true);
    assert.deepEqual(store.listManagedBans('target-guild', 'guild-a'), [
      { target_guild_id: 'target-guild', source_guild_id: 'guild-a', user_id: 'user-2' },
    ]);
    assert.equal(store.removeManagedBan('target-guild', 'guild-a', 'user-2'), true);
    assert.deepEqual(store.listManagedBans('target-guild', 'guild-a'), []);
  } finally {
    store.close();
  }
});

test('existing blacklist entries receive stable unique IDs during migration', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'blacklist-migration-'));
  const databasePath = path.join(directory, 'blacklist.sqlite');
  const legacyDatabase = new Database(databasePath);
  legacyDatabase.exec(`
    CREATE TABLE blacklist (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      proof_url TEXT NOT NULL DEFAULT '',
      proof_image_url TEXT NOT NULL DEFAULT '',
      proof_image_type TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (guild_id, user_id)
    );
    INSERT INTO blacklist (guild_id, user_id, created_by)
    VALUES ('guild-a', '12345678901234567', 'mod-1');
  `);
  legacyDatabase.close();

  try {
    const store = createBlacklistStore(databasePath);
    const migratedId = store.get('guild-a', '12345678901234567').blacklist_id;
    store.close();

    const reopenedStore = createBlacklistStore(databasePath);
    try {
      assert.match(migratedId, /^RB-[A-F0-9]{12}$/);
      assert.equal(reopenedStore.get('guild-a', '12345678901234567').blacklist_id, migratedId);
      assert.equal(reopenedStore.get('guild-a', '12345678901234567').roblox_username, '');
      const database = new Database(databasePath);
      database.prepare('INSERT INTO blacklist (guild_id, user_id, created_by) VALUES (?, ?, ?)').run(
        'guild-b',
        '22345678901234567',
        'mod-2',
      );
      database.close();
      assert.equal(reopenedStore.ensureBlacklistIds(), 1);
      assert.match(reopenedStore.get('guild-b', '22345678901234567').blacklist_id, /^RB-[A-F0-9]{12}$/);
    } finally {
      reopenedStore.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('blacklist proof URLs only allow HTTP and HTTPS protocols', () => {
  assert.equal(normalizeHttpUrl('https://evidence.example/image.png'), 'https://evidence.example/image.png');
  assert.equal(normalizeHttpUrl('http://evidence.example/case'), 'http://evidence.example/case');
  assert.equal(normalizeHttpUrl('javascript:alert(1)'), '');
  assert.equal(normalizeHttpUrl('not a url'), '');
});

test('report validation requires a valid ID, reason, and URL or image proof', () => {
  assert.throws(() => parseReport({ userId: 'bad', reason: 'Reason', proofUrl: 'https://example.com' }), /valid Discord user ID/);
  assert.throws(() => parseReport({ userId: '12345678901234567', reason: 'x', proofUrl: 'https://example.com' }), /Reason must/);
  assert.throws(() => parseReport({
    userId: '12345678901234567',
    reporterName: 'reporter',
    reason: 'Valid reason',
  }), /proof URL or upload/);
  assert.equal(parseReport({
    userId: '12345678901234567',
    reporterName: 'reporter',
    reason: 'Valid reason',
    proofUrl: 'https://example.com/report',
  }).proofUrl, 'https://example.com/report');
});

test('report webhook includes review fields and image evidence', async () => {
  let sent;
  const report = parseReport({
    userId: '12345678901234567',
    reason: 'Detailed report reason',
    proofUrl: 'https://example.com/proof',
    proofImage: {
      contentType: 'image/png',
      dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString('base64'),
    },
    reporterId: 'moderator-1',
    source: 'Discord',
  });

  await sendReport({ send: async (payload) => { sent = payload; } }, report);

  assert.equal(sent.embeds[0].data.title, 'New user report for review');
  assert.ok(sent.embeds[0].data.fields.some((field) => field.name === 'Reported user ID'));
  assert.ok(sent.embeds[0].data.fields.some((field) => field.name === 'Proof URL'));
  assert.equal(sent.files[0].name, 'proof.png');
});

test('appeal validation requires the user ID, original reason, and appeal statement', () => {
  const appeal = parseAppeal({
    userId: '12345678901234567',
    blacklistReason: 'Original blacklist reason',
    appealStatement: 'I would like admins to review this decision.',
  });

  assert.equal(appeal.userId, '12345678901234567');
  assert.throws(() => parseAppeal({ ...appeal, appealStatement: 'short' }), /Appeal explanation/);
});

test('appeal webhook sends the explanation for admin review', async () => {
  let sent;
  const appeal = parseAppeal({
    userId: '12345678901234567',
    blacklistReason: 'Original blacklist reason',
    appealStatement: 'Please review this blacklist decision.',
  });

  await sendAppeal({ send: async (payload) => { sent = payload; } }, appeal);

  assert.equal(sent.embeds[0].data.title, 'Blacklist appeal for review');
  assert.ok(sent.embeds[0].data.fields.some((field) => field.name === 'Why the appeal should be accepted'));
});

test('website report endpoint restricts origins and forwards sanitized reports', async (t) => {
  let sentReport;
  const server = createReportServer({
    webhook: {},
    allowedOrigin: 'https://blacklist-bot.github.io',
    sendReportFn: async (_webhook, report) => { sentReport = report; },
    logger: { error() {} },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/api/reports`;
  const body = JSON.stringify({
    userId: '12345678901234567',
    reason: 'Please review this account',
    proofUrl: 'https://example.com/evidence',
    reporterName: 'spoofed-moderator',
    source: 'Discord',
  });

  const blocked = await fetch(endpoint, {
    method: 'POST',
    headers: { Origin: 'https://untrusted.example', 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(blocked.status, 403);

  const accepted = await fetch(endpoint, {
    method: 'POST',
    headers: { Origin: 'https://blacklist-bot.github.io', 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(accepted.status, 202);
  assert.equal(sentReport.source, 'Website');
  assert.equal(sentReport.reporterName, 'Website visitor');
  assert.equal(sentReport.userId, '12345678901234567');
});

test('website appeal endpoint sends validated appeals only to the appeal webhook', async (t) => {
  let sentAppeal;
  let appealWebhookUsed;
  const server = createReportServer({
    webhook: { name: 'reports' },
    appealWebhook: { name: 'appeals' },
    allowedOrigin: 'https://blacklist-bot.github.io',
    sendAppealFn: async (webhook, appeal) => {
      appealWebhookUsed = webhook.name;
      sentAppeal = appeal;
    },
    logger: { error() {} },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/appeals`, {
    method: 'POST',
    headers: { Origin: 'https://blacklist-bot.github.io', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      userId: '12345678901234567',
      blacklistReason: 'Original blacklist reason',
      appealStatement: 'Please reconsider this blacklist decision.',
    }),
  });

  assert.equal(response.status, 202);
  assert.equal(appealWebhookUsed, 'appeals');
  assert.equal(sentAppeal.userId, '12345678901234567');
  assert.equal(sentAppeal.source, undefined);
});

test('website reports use a fixed reporter label without requiring sign-in', () => {
  const report = parseReport({
    userId: '12345678901234567',
    reason: 'Please review this account',
    proofUrl: 'https://example.com/evidence',
    source: 'Website',
  });
  assert.equal(report.reporterName, 'Website visitor');
});

test('deep search bans every blacklist ID and skips users already banned', async () => {
  const bannedIds = [];
  const guild = {
    id: 'guild-1',
    bans: { fetch: async () => new Map([['already-banned', {}]]) },
    members: {
      ban: async (userId) => bannedIds.push(userId),
    },
  };
  const entries = [
    { user_id: 'already-banned' },
    { user_id: 'member-user' },
    { user_id: 'not-in-server' },
  ];

  const store = {
    listManagedBans: () => [],
    addManagedBan: () => true,
    removeManagedBan: () => true,
  };
  const result = await enforceBlacklist(guild, entries, () => 'test reason', store, 'source-guild');

  assert.deepEqual(bannedIds, ['member-user', 'not-in-server']);
  assert.deepEqual(result, {
    checkedCount: 3,
    bannedCount: 2,
    alreadyBannedCount: 1,
    unbannedCount: 0,
    failedCount: 0,
  });
});

test('deep search only bans a duplicate user once when listed by multiple servers', async () => {
  const bannedIds = [];
  const guild = {
    id: 'target-guild',
    bans: { fetch: async () => new Map() },
    members: { ban: async (userId) => bannedIds.push(userId) },
  };
  const entries = [
    { guild_id: 'source-a', user_id: 'shared-user' },
    { guild_id: 'source-b', user_id: 'shared-user' },
  ];

  const store = {
    listManagedBans: () => [],
    addManagedBan: () => true,
    removeManagedBan: () => true,
  };
  const result = await enforceBlacklist(guild, entries, () => 'test reason', store, 'source-guild');

  assert.deepEqual(bannedIds, ['shared-user']);
  assert.equal(result.checkedCount, 1);
  assert.equal(result.bannedCount, 1);
});

test('deep search unbans only managed users removed from the source list', async () => {
  const store = createBlacklistStore(':memory:');
  const bannedIds = [];
  const unbannedIds = [];
  store.add('source-guild', 'still-blacklisted', '', 'mod');
  store.addManagedBan('target-guild', 'source-guild', 'removed-from-list');

  const guild = {
    id: 'target-guild',
    bans: { fetch: async () => new Map([
      ['removed-from-list', {}],
      ['manual-ban', {}],
    ]) },
    members: {
      ban: async (userId) => bannedIds.push(userId),
      unban: async (userId) => unbannedIds.push(userId),
    },
  };

  try {
    const result = await enforceBlacklist(
      guild,
      store.list('source-guild'),
      () => 'test reason',
      store,
      'source-guild',
    );

    assert.deepEqual(bannedIds, ['still-blacklisted']);
    assert.deepEqual(unbannedIds, ['removed-from-list']);
    assert.equal(store.listManagedBans('target-guild', 'source-guild').length, 1);
    assert.deepEqual(result, {
      checkedCount: 1,
      bannedCount: 1,
      alreadyBannedCount: 0,
      unbannedCount: 1,
      failedCount: 0,
    });
  } finally {
    store.close();
  }
});

test('deep search still unbans managed users when the source list is empty', async () => {
  const store = createBlacklistStore(':memory:');
  const unbannedIds = [];
  store.addManagedBan('target-guild', 'source-guild', 'removed-user');
  const guild = {
    id: 'target-guild',
    bans: { fetch: async () => new Map([['removed-user', {}]]) },
    members: {
      ban: async () => assert.fail('No active blacklist entries should be banned'),
      unban: async (userId) => unbannedIds.push(userId),
    },
  };

  try {
    const result = await enforceBlacklist(guild, [], () => 'unused', store, 'source-guild');

    assert.deepEqual(unbannedIds, ['removed-user']);
    assert.equal(store.listManagedBans('target-guild', 'source-guild').length, 0);
    assert.deepEqual(result, {
      checkedCount: 0,
      bannedCount: 0,
      alreadyBannedCount: 0,
      unbannedCount: 1,
      failedCount: 0,
    });
  } finally {
    store.close();
  }
});

test('blacklist notification DMs the user with the reason', async () => {
  let sentMessage;
  const client = {
    users: {
      fetch: async () => ({ send: async (message) => { sentMessage = message; } }),
    },
  };

  const sent = await sendBlacklistNotice(client, 'user-1', { name: 'Source server' }, 'Reason text');

  assert.equal(sent, true);
  assert.match(sentMessage.embeds[0].data.title, /blacklisted/i);
  assert.match(sentMessage.embeds[0].data.description, /Source server/);
  assert.equal(sentMessage.embeds[0].data.fields[0].value, 'Reason text');
});

test('blacklist notification failure does not throw', async () => {
  const previousWarn = console.warn;
  console.warn = () => {};

  try {
    const sent = await sendBlacklistNotice({ users: { fetch: async () => { throw new Error('DMs unavailable'); } } }, 'user-1', { name: 'Source server' }, '');
    assert.equal(sent, false);
  } finally {
    console.warn = previousWarn;
  }
});

test('source guild name is resolved from cache or fetched by ID', async () => {
  assert.equal(
    await resolveGuildName({ guilds: { cache: new Map([['source-id', { name: 'Main server' }]]) } }, 'source-id'),
    'Main server',
  );

  assert.equal(
    await resolveGuildName({ guilds: { cache: new Map(), fetch: async () => ({ name: 'Main server' }) } }, 'source-id'),
    'Main server',
  );
});

test('source guild name falls back without exposing its ID when unavailable', async () => {
  const name = await resolveGuildName({
    guilds: { cache: new Map(), fetch: async () => { throw new Error('not found'); } },
  }, 'source-id');

  assert.equal(name, 'source server');
});

test('slash-command descriptions use Relay. Blacklists and stay within Discord limits', () => {
  const commands = createCommands();
  const blacklist = commands.find((command) => command.name === 'blacklist');
  const deepSearch = commands.find((command) => command.name === 'deep-search');
  const reportUser = commands.find((command) => command.name === 'report-user');
  const checkUser = commands.find((command) => command.name === 'check-user');
  const robloxSearch = commands.find((command) => command.name === 'roblox-search');

  assert.equal(blacklist.description, 'Manage Relay. Blacklists');
  assert.equal(blacklist.options.find((option) => option.name === 'list').description, 'List users in Relay. Blacklists');
  assert.equal(deepSearch.description, 'Ban users in Relay. Blacklists');
  assert.ok(blacklist.options.some((option) => option.name === 'edit'));
  assert.ok(reportUser.options.some((option) => option.name === 'user_id' && option.required));
  assert.ok(reportUser.options.some((option) => option.name === 'reason' && option.required));
  assert.ok(reportUser.options.some((option) => option.name === 'proof_url' && !option.required));
  assert.ok(reportUser.options.some((option) => option.name === 'proof_image' && !option.required));
  assert.ok(checkUser.options.some((option) => option.name === 'user_id' && option.required));
  assert.ok(robloxSearch.options.some((option) => option.name === 'username' && option.required));
  assert.ok(commands.every((command) => command.description.length <= 100));
  assert.ok(blacklist.options.every((option) => option.description.length <= 100));
  const add = blacklist.options.find((option) => option.name === 'add');
  const edit = blacklist.options.find((option) => option.name === 'edit');
  assert.ok(add.options.some((option) => option.name === 'proof_url' && option.required === false));
  assert.ok(add.options.some((option) => option.name === 'proof_image' && option.required === false));
  assert.ok(add.options.some((option) => option.name === 'roblox_username' && option.required === false));
  assert.ok(edit.options.some((option) => option.name === 'blacklist_id' && option.required));
  assert.ok(edit.options.some((option) => option.name === 'user_id' && option.required === false));
  assert.ok(edit.options.some((option) => option.name === 'proof_url' && option.required === false));
  assert.ok(edit.options.some((option) => option.name === 'proof_image' && option.required === false));
  assert.ok(edit.options.some((option) => option.name === 'clear_proof' && option.required === false));
});

test('Roblox lookup resolves username and returns public account details', async () => {
  const requests = [];
  const responses = new Map([
    ['https://users.roblox.com/v1/usernames/users', { data: [{ id: 123, name: 'TestUser', displayName: 'Test Display' }] }],
    ['https://users.roblox.com/v1/users/123', {
      id: 123,
      name: 'TestUser',
      displayName: 'Test Display',
      description: 'Public bio',
      created: '2020-01-02T03:04:05.000Z',
      isBanned: false,
      hasVerifiedBadge: true,
    }],
    ['https://friends.roblox.com/v1/users/123/followers/count', { count: 42 }],
    ['https://friends.roblox.com/v1/users/123/friends/count', { count: 7 }],
  ]);
  const account = await lookupRobloxUser(' TestUser ', {
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => responses.get(url) };
    },
  });

  assert.deepEqual(account, {
    id: '123',
    username: 'TestUser',
    displayName: 'Test Display',
    description: 'Public bio',
    createdAt: '2020-01-02T03:04:05.000Z',
    isBanned: false,
    hasVerifiedBadge: true,
    followers: 42,
    friends: 7,
  });
  assert.equal(requests[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    usernames: ['TestUser'],
    excludeBannedUsers: false,
  });
});

test('Roblox lookup validates usernames and handles accounts that are not found', async () => {
  let fetchCount = 0;
  await assert.rejects(lookupRobloxUser('bad username', {
    fetchImpl: async () => { fetchCount += 1; },
  }), /3 to 20 letters/);
  assert.equal(fetchCount, 0);

  const account = await lookupRobloxUser('ValidName', {
    fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }),
  });
  assert.equal(account, null);
});

test('Pages publisher writes only public IDs and dates to the repository snapshot', async () => {
  const requests = [];
  const publisher = createPagesPublisher({
    token: 'test-token',
    repository: 'owner/repo',
    branch: 'main',
    logger: { warn() {}, error() {} },
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      if (!options.method) return { ok: false, status: 404 };
      return { ok: true, status: 201 };
    },
  });

  const published = await publisher.publish([{
    user_id: '123456789012345678',
    blacklist_id: 'RB-0123456789AB',
    username: 'relayuser',
    roblox_username: 'robloxuser',
    created_at: '2026-10-26 12:00:00',
    reason: 'Public reason',
    proof_url: 'https://evidence.example/case',
    proof_image_url: 'https://cdn.example/proof.png',
    proof_image_type: 'image/png',
    created_by: 'moderator-id',
    guild_id: 'source-guild',
  }], 'Relay. Blacklists');

  const requestBody = JSON.parse(requests[1].options.body);
  const snapshot = JSON.parse(Buffer.from(requestBody.content, 'base64').toString('utf8'));
  assert.equal(published, true);
  assert.equal(snapshot.sourceGuildName, 'Relay. Blacklists');
  assert.deepEqual(snapshot.entries, [{
    userId: '123456789012345678',
    blacklistId: 'RB-0123456789AB',
    username: 'relayuser',
    robloxUsername: 'robloxuser',
    addedAt: '2026-10-26 12:00:00',
    updatedAt: '2026-10-26 12:00:00',
    reason: 'Public reason',
    proofUrl: 'https://evidence.example/case',
    proofImageUrl: 'https://cdn.example/proof.png',
    proofImageType: 'image/png',
  }]);
  assert.equal(JSON.stringify(snapshot).includes('moderator-id'), false);
  assert.equal(requests[1].options.headers.Authorization, 'Bearer test-token');
  assert.equal(requests[2].options.method, 'POST');
  assert.match(requests[2].url, /\/dispatches$/);
  assert.deepEqual(JSON.parse(requests[2].options.body), { event_type: 'blacklist-data-updated' });
});

test('Pages publisher retries a conflicting snapshot write against the latest content', async () => {
  const requests = [];
  let readCount = 0;
  let writeCount = 0;
  const publisher = createPagesPublisher({
    token: 'test-token',
    repository: 'owner/repo',
    logger: { warn() {}, error() {} },
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      if (!options.method) {
        readCount += 1;
        const snapshot = {
          entries: [{ userId: '111111111111111111', username: 'existing', addedAt: '2026-01-01' }],
        };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha: readCount === 1 ? 'old-sha' : 'new-sha',
            content: Buffer.from(JSON.stringify(snapshot)).toString('base64'),
          }),
        };
      }
      if (options.method === 'POST') return { ok: true, status: 204 };
      writeCount += 1;
      if (writeCount === 1) {
        return { ok: false, status: 409, json: async () => ({ message: 'Conflict' }) };
      }
      return { ok: true, status: 200 };
    },
  });

  const published = await publisher.publish([{
    user_id: '222222222222222222',
    blacklist_id: 'RB-0123456789AB',
    created_at: '2026-02-01',
  }], 'Relay. Blacklists');

  assert.equal(published, true);
  assert.equal(readCount, 2);
  assert.equal(writeCount, 2);
  const finalBody = JSON.parse(requests.filter((request) => request.options.method === 'PUT').at(-1).options.body);
  assert.equal(finalBody.sha, 'new-sha');
  const snapshot = JSON.parse(Buffer.from(finalBody.content, 'base64').toString('utf8'));
  assert.deepEqual(snapshot.entries.map((entry) => entry.userId).sort(), [
    '111111111111111111',
    '222222222222222222',
  ]);
});

test('Pages publisher explains that 401 indicates a rejected token, not missing permissions', async () => {
  const errors = [];
  const publisher = createPagesPublisher({
    token: 'invalid-token',
    fallbackToken: '',
    repository: 'owner/repo',
    logger: { warn() {}, error(message) { errors.push(message); } },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({ message: 'Bad credentials' }),
    }),
  });

  assert.equal(await publisher.publish([], 'Relay. Blacklists'), false);
  assert.match(errors[0], /Bad credentials/);
  assert.match(errors[0], /credential was rejected/);
  assert.match(errors[0], /no alternate GITHUB_TOKEN\/GH_TOKEN credential was configured/);
  assert.match(errors[0], /not that Contents permissions are missing/);
});

test('Pages publisher gives repository permission guidance for 403 responses', async () => {
  const errors = [];
  const publisher = createPagesPublisher({
    token: 'valid-token-without-repository-access',
    fallbackToken: '',
    repository: 'owner/repo',
    logger: { warn() {}, error(message) { errors.push(message); } },
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      json: async () => ({ message: 'Resource not accessible by integration' }),
    }),
  });

  assert.equal(await publisher.publish([], 'Relay. Blacklists'), false);
  assert.match(errors[0], /Contents read\/write permission/);
});

test('Pages publisher retries with the configured GitHub token when the Pages token is rejected', async () => {
  const requests = [];
  const warnings = [];
  const publisher = createPagesPublisher({
    token: 'rejected-pages-token',
    fallbackToken: 'valid-github-token',
    repository: 'owner/repo',
    logger: { warn(message) { warnings.push(message); }, error() {} },
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      if (options.headers.Authorization === 'Bearer rejected-pages-token') {
        return { ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) };
      }
      if (!options.method) {
        return { ok: true, status: 200, json: async () => ({ sha: 'current-sha', content: Buffer.from('{"entries":[]}').toString('base64') }) };
      }
      return { ok: true, status: 200 };
    },
  });

  assert.equal(await publisher.publish([], 'Relay. Blacklists'), true);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer rejected-pages-token');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer valid-github-token');
  assert.equal(requests[2].options.headers.Authorization, 'Bearer valid-github-token');
  assert.equal(requests[3].options.headers.Authorization, 'Bearer valid-github-token');
  assert.equal(warnings.length, 1);
});

test('Pages publisher reports when the snapshot is saved but deployment dispatch is denied', async () => {
  const errors = [];
  const publisher = createPagesPublisher({
    token: 'test-token',
    repository: 'owner/repo',
    logger: { warn() {}, error(message) { errors.push(message); } },
    fetchImpl: async (url, options = {}) => {
      if (!options.method) {
        return { ok: false, status: 404 };
      }
      if (options.method === 'PUT') return { ok: true, status: 201 };
      return { ok: false, status: 403, json: async () => ({ message: 'Resource not accessible by integration' }) };
    },
  });

  assert.equal(await publisher.publish([], 'Relay. Blacklists'), false);
  assert.match(errors[0], /Snapshot was saved, but Pages deployment could not be triggered/);
  assert.match(errors[0], /Contents read\/write permission/);
});

test('Pages sync preserves prior records unless an explicit removal is recorded', async () => {
  const requests = [];
  const existingData = {
    sourceGuildName: 'Relay. Blacklists',
    entries: [
      { userId: '111111111111111111', username: 'prior-entry', addedAt: '2026-10-25 12:00:00' },
      { userId: '222222222222222222', username: 'removed-entry', addedAt: '2026-10-24 12:00:00' },
    ],
  };
  const publisher = createPagesPublisher({
    token: 'test-token',
    repository: 'owner/repo',
    logger: { warn() {}, error() {} },
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      if (!options.method) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha: 'current-sha',
            content: Buffer.from(JSON.stringify(existingData)).toString('base64'),
          }),
        };
      }
      if (options.method === 'POST') return { ok: true, status: 204 };
      return { ok: true, status: 200 };
    },
  });

  const published = await publisher.publish([
    { user_id: '333333333333333333', username: 'new-entry', created_at: '2026-10-26 12:00:00' },
  ], 'Relay. Blacklists', ['222222222222222222']);

  const updateBody = JSON.parse(requests[1].options.body);
  const snapshot = JSON.parse(Buffer.from(updateBody.content, 'base64').toString('utf8'));
  assert.equal(published, true);
  assert.deepEqual(snapshot.entries.map((entry) => entry.userId), [
    '333333333333333333',
    '111111111111111111',
  ]);
});

test('snapshot tombstones prevent stale syncs from restoring removed records but allow a later add', async () => {
  let snapshot = {
    sourceGuildName: 'Relay. Blacklists',
    removedUserHashes: [],
    entries: [{ userId: '222222222222222222', username: 'removed-entry', addedAt: '2026-10-24 12:00:00' }],
  };
  const publisher = createPagesPublisher({
    token: 'test-token',
    repository: 'owner/repo',
    logger: { warn() {}, error() {} },
    fetchImpl: async (url, options = {}) => {
      if (!options.method) {
        return { ok: true, status: 200, json: async () => ({ sha: 'current-sha', content: Buffer.from(JSON.stringify(snapshot)).toString('base64') }) };
      }
      if (options.method === 'POST') return { ok: true, status: 204 };
      snapshot = JSON.parse(Buffer.from(JSON.parse(options.body).content, 'base64').toString('utf8'));
      return { ok: true, status: 200 };
    },
  });
  const removedId = '222222222222222222';
  const removedHash = createHash('sha256').update(removedId).digest('hex');

  await publisher.publish([], 'Relay. Blacklists', [removedId]);
  assert.deepEqual(snapshot.entries, []);
  assert.deepEqual(snapshot.removedUserHashes, [removedHash]);
  assert.equal(JSON.stringify(snapshot).includes(removedId), false);

  await publisher.publish([
    { user_id: removedId, username: 'stale-copy', created_at: '2026-10-24 12:00:00' },
  ], 'Relay. Blacklists');
  assert.deepEqual(snapshot.entries, []);

  await publisher.publish([
    { user_id: removedId, username: 're-added', created_at: '2026-11-01 12:00:00' },
  ], 'Relay. Blacklists', [], [removedId]);
  assert.deepEqual(snapshot.entries.map((entry) => entry.userId), [removedId]);
  assert.deepEqual(snapshot.removedUserHashes, []);
});