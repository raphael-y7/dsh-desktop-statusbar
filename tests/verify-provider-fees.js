/*
 * Provider fee regression: drive the real Host projection and HTTP routes with
 * an isolated DSH_HOME and compressed session logs.
 * Run: node tests/verify-provider-fees.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const INDEX = path.join(ROOT, 'lib', 'index.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-provider-fees-'));
const STATUS = path.join(HOME, 'dsh-status-bar');
const SESSIONS = path.join(HOME, 'sessions');
const PROFILE_DIR = path.join(HOME, 'profiles', 'desktop');
const LEDGER_FILE = path.join(STATUS, 'usage-ledger.json');
const API = '/dsh-desktop-statusbar/api';
const PROVIDER_A = 'fee-provider-a';
const PROVIDER_B = 'fee-provider-b';
const M = 1000000;
const BEIJING_OFFSET = 8 * 3600 * 1000;

/* Use yesterday at 20:00 Beijing time: always off-peak and inside the ledger window. */
const bjNow = new Date(Date.now() + BEIJING_OFFSET);
const OFF_PEAK_AT = Date.UTC(
  bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate() - 1, 12, 0, 0
);
/* 2025-01-06 was a Monday outside the built-in 2026 holiday calendar. */
const PEAK_AT = Date.UTC(2025, 0, 6, 2, 0, 0);
const DAY = (() => {
  const at = new Date(OFF_PEAK_AT);
  return at.getFullYear() + '-' + String(at.getMonth() + 1).padStart(2, '0')
    + '-' + String(at.getDate()).padStart(2, '0');
})();

process.env.DSH_HOME = HOME;
globalThis.setInterval = () => 0;

function writeSession(id, parentSession, events) {
  const dir = path.join(SESSIONS, id);
  fs.mkdirSync(dir, { recursive: true });
  const header = { type: 'session', id, parentSession };
  const lines = [header].concat(events).map((event) => JSON.stringify(event));
  fs.writeFileSync(path.join(dir, 'usage.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')));
}

function assistantMessage(seq, time, provider, model, inputTokens, turn = 1, step = seq) {
  const source = { kind: 'model', model };
  if (provider !== undefined) source.provider = provider;
  return {
    type: 'assistant/message',
    seq,
    time,
    data: { turn, step, message: { source }, usage: { inputTokens } },
  };
}

function zeroTier() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

function tierPrice(input, output = 0) {
  const tier = { input, cacheRead: 0, cacheWrite: 0, output };
  return { tiered: false, currency: 'CNY', feeConfigured: true, feeMultiplier: 1, peak: { ...tier }, offPeak: { ...tier } };
}

/* USD 价格条目：USD 历史用例用。fee === undefined 表示"没配置倍率"（应转欠账）。 */
function usdTierPrice(input, output = 0, fee) {
  const tier = { input, cacheRead: 0, cacheWrite: 0, output };
  const entry = { tiered: false, currency: 'USD', peak: { ...tier }, offPeak: { ...tier } };
  if (fee !== undefined) {
    entry.feeConfigured = true;
    entry.feeMultiplier = fee;
  }
  return entry;
}

/* 普通 CNY 价格条目：不带 feeMultiplier / feeConfigured。用于「relay 缺倍率」与「Magpie 默认模型价」。 */
function plainTierPrice(input, output = 0) {
  const tier = { input, cacheRead: 0, cacheWrite: 0, output };
  return { tiered: false, currency: 'CNY', peak: { ...tier }, offPeak: { ...tier } };
}

function hit(handler, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const listeners = {};
    const req = {
      url: pathname,
      method: options.method || 'GET',
      /* relay 配置 GET 会校验 Host 与 TCP 对端：假 req 补本机 Host / 回环 socket。 */
      headers: { host: '127.0.0.1:19387' },
      socket: { remoteAddress: '127.0.0.1' },
      on(name, fn) {
        listeners[name] = (listeners[name] || []).concat(fn);
        return req;
      },
      destroy() {},
    };
    let status = null;
    let text = null;
    const res = {
      writeHead(code) { status = code; },
      end(body) { text = body; },
    };
    Promise.resolve(handler(req, res)).then(() => {
      resolve({ status, body: text === null ? null : JSON.parse(text) });
    }, reject);
    if (options.body !== undefined) {
      for (const fn of listeners.data || []) fn(options.body);
    }
    for (const fn of listeners.end || []) fn();
  });
}

function addUsage(projection, state, event) {
  const next = projection.apply(state, event);
  projection.stateSchema.parse(next);
  return next;
}

async function main() {
  fs.mkdirSync(STATUS, { recursive: true });
  fs.mkdirSync(SESSIONS, { recursive: true });
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.patch.yml'), [
    '- id: llm-pi-ai # provider-fees fixture',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      fee-provider-a:',
    '        baseURL: https://relay-a.invalid/v1',
    '      fee-provider-b:',
    '        baseURL: https://relay-b.invalid/v1',
    '      plain-provider:',
    '        baseURL: http://127.0.0.1:19999/v1',
    '      official-api:',
    '        baseURL: https://api.deepseek.com/v1',
    '      workbuddy-points:',
    '        baseURL: https://relay-points.invalid/v1',
    '      qoder-points:',
    '        baseURL: https://api.qoder.invalid/v1',
  ].join('\n'));
  const nineAm = new Date();
  nineAm.setHours(9, 0, 0, 0);
  fs.writeFileSync(path.join(STATUS, 'exchange-rate.json'), JSON.stringify({
    rate: 6.7,
    fetchedAt: Math.max(Date.now(), nineAm.getTime() + 1000),
    source: 'provider-fees-test',
  }));

  const mod = await import(pathToFileURL(INDEX).href);
  const projections = [];
  let handler = null;
  const secrets = new Map();
  const credentials = {
    resolve: async (ref) => secrets.has(ref) ? { value: secrets.get(ref), source: 'test' } : null,
    set: async (ref, value) => { secrets.set(ref, value); },
    unset: async (ref) => { secrets.delete(ref); },
  };
  const realFetchBeforeApply = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 503 });
  try {
    mod.apply({
      logger: { info() {}, warn() {}, error() {} },
      effect: (fn) => fn(),
      sessionProjections: { register: (projection) => { projections.push(projection); return () => {}; } },
      webServer: { register: (route) => {
        if (route.path === API) handler = route.handler;
        return () => {};
      } },
      credentials,
      get: (name) => name === 'credentials' ? credentials : undefined,
    });
  } finally {
    globalThis.fetch = realFetchBeforeApply;
  }
  assert.equal(typeof handler, 'function', 'Host API route captured through mod.apply');
  const usageProjection = projections.find((projection) => projection.key === 'desktopStatusbarUsage');
  assert.ok(usageProjection, 'sessionUsage projection captured through mod.apply');

  const post = (pathname, body) => hit(handler, pathname, { method: 'POST', body: JSON.stringify(body) });
  const postRelay = async (channelKey, endpoint, feeMultiplier) => {
    const result = await post(API + '/relay-balance-config', {
      channelKey,
      endpoint,
      currency: 'USD',
      balancePath: '$.data.balance',
      feeMultiplier,
      token: 'fixture-token-not-a-secret',
      userId: 'fixture-user',
    });
    assert.equal(result.status, 200, 'relay config write succeeded for ' + channelKey + ': ' + JSON.stringify(result.body));
    return result.body;
  };
  const postMagpie = async (feeMultiplier) => {
    const result = await post(API + '/relay-balance-config', { channelKey: 'Magpie', feeMultiplier });
    assert.equal(result.status, 200, 'Magpie multiplier config write succeeded');
    return result.body;
  };
  const removeMagpie = async () => {
    const result = await post(API + '/relay-balance-config', { channelKey: 'Magpie', remove: true });
    assert.equal(result.status, 200, 'Magpie channel removal succeeded: ' + JSON.stringify(result.body));
    return result.body;
  };
  const postPrices = (models) => post(API + '/prices', { models });
  const daily = () => hit(handler, API + '/daily-usage?force=1');
  const initialLedger = await daily();
  assert.equal(initialLedger.status, 200, 'startup ledger queue settled through the real route');

  await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 2);
  await postRelay(PROVIDER_B, 'https://relay-b.invalid/balance', 4);
  await postMagpie(1.5);

  /* Projection dataflow: message provider, routed attempt provider, summary provider,
     missing-provider default, and a config change between calls. */
  assert.ok(usageProjection.stateVersion > 8, 'usage projection version bumped to replay old states');
  let state = usageProjection.init();
  state = addUsage(usageProjection, state, assistantMessage(1, OFF_PEAK_AT, PROVIDER_A, 'shared-model', 10));
  state = addUsage(usageProjection, state, assistantMessage(2, OFF_PEAK_AT, PROVIDER_B, 'shared-model', 20));
  state = addUsage(usageProjection, state, {
    type: 'model/selection', seq: 3, time: OFF_PEAK_AT + 10,
    data: { provider: PROVIDER_B, model: 'attempt-model' },
  });
  state = addUsage(usageProjection, state, {
    type: 'assistant/attempt', seq: 4, time: OFF_PEAK_AT + 20,
    data: { turn: 1, step: 4, stream: [{ type: 'usage', usage: { inputTokens: 30 } }] },
  });
  state = addUsage(usageProjection, state, {
    type: 'compaction/summary', seq: 5, time: OFF_PEAK_AT + 30,
    data: { model: 'summary-model', provider: PROVIDER_A, usage: { inputTokens: 40 } },
  });
  state = addUsage(usageProjection, state, assistantMessage(6, OFF_PEAK_AT + 40, undefined, 'shared-model', 50));
  state = addUsage(usageProjection, state, {
    type: 'compaction/summary', seq: 7, time: OFF_PEAK_AT + 50,
    data: { model: 'summary-no-provider', usage: { inputTokens: 60 } },
  });
  const changed = await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 5);
  assert.equal(changed.ok, true, 'relay multiplier can change through real route');
  state = addUsage(usageProjection, state, assistantMessage(8, OFF_PEAK_AT + 60, PROVIDER_A, 'shared-model', 70));

  assert.equal(state.calls.length, 7, 'all usage events with a model were projected');
  /* v10 合同：session calls 只持久 provider，倍率由客户端按当前非密配置动态算。
     这里同时反证 calls 上没有 feeMultiplier 快照字段（否则会重新引入事件时刻语义）。 */
  assert.deepEqual(state.calls.map((call) => call.provider), [
    PROVIDER_A, PROVIDER_B, PROVIDER_B, PROVIDER_A, '', '', PROVIDER_A,
  ], 'provider 只取事件来源，不按 model 或旧 route 推断');
  assert.deepEqual(state.calls.map((call) => call.feeMultiplier === undefined), [
    true, true, true, true, true, true, true,
  ], 'session call 不保存事件时刻的 feeMultiplier 快照');
  assert.equal(state.calls[2].model, 'attempt-model', 'assistant/attempt uses its preceding route model');
  assert.equal(state.calls[4].model, 'shared-model', 'same model is retained separately across providers');
  assert.equal(state.calls[5].model, 'summary-no-provider', 'summary model comes from data.model');
  assert.equal(state.overflowByProvider, undefined, 'provider-aware overflow 已删除（客户端零引用）');

  let noRoute = usageProjection.init();
  noRoute = addUsage(usageProjection, noRoute, {
    type: 'assistant/attempt', seq: 9, time: OFF_PEAK_AT,
    data: { turn: 1, step: 1, stream: [{ type: 'usage', usage: { inputTokens: 100 } }] },
  });
  assert.equal(noRoute.calls.length, 0, 'attempt without same-route model is not model-inferred');

  /* Overflow must retain three independent provider/model/multiplier/tier bins. */
  let overflowState = usageProjection.init();
  let seq = 1;
  const overflowCall = (provider, time, step) => ({
    type: 'assistant/message', seq: seq++, time,
    data: {
      turn: 2, step,
      message: { source: { kind: 'model', provider, model: 'overflow-model' } },
      usage: { inputTokens: 1 },
    },
  });
  overflowState = addUsage(usageProjection, overflowState, overflowCall(PROVIDER_A, OFF_PEAK_AT, 1));
  overflowState = addUsage(usageProjection, overflowState, overflowCall(PROVIDER_A, PEAK_AT, 2));
  await postRelay(PROVIDER_B, 'https://relay-b.invalid/balance', 2);
  overflowState = addUsage(usageProjection, overflowState, overflowCall(PROVIDER_B, OFF_PEAK_AT, 3));
  await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 7);
  overflowState = addUsage(usageProjection, overflowState, overflowCall(PROVIDER_A, OFF_PEAK_AT, 4));
  for (let i = 5; i <= 4004; i += 1) {
    overflowState = addUsage(usageProjection, overflowState, overflowCall('overflow-filler', OFF_PEAK_AT, i));
  }
  assert.equal(overflowState.calls.length, 4000, 'MAX_CALLS tail is retained');
  /* overflow 按 provider+model 聚合：4 条被挤掉，A 的 offPeak 2 条 / peak 1 条，B 的 offPeak 1 条。 */
  const ovA = overflowState.overflow[PROVIDER_A + '\u0000' + 'overflow-model'];
  const ovB = overflowState.overflow[PROVIDER_B + '\u0000' + 'overflow-model'];
  assert.deepEqual([ovA.peak.input, ovA.offPeak.input], [1, 2],
    'overflow 按 provider+model 聚合：A 两条 offPeak、一条 peak');
  assert.equal(ovB.offPeak.input, 1, 'overflow 保留 B 自己的桶');
  assert.equal(ovA.provider, PROVIDER_A, 'overflow 条目自带 provider');
  assert.equal(ovA.model, 'overflow-model', 'overflow 条目自带 model');

  /* Ledger route: two providers, same model, hand-computable prices. */
  await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 2);
  await postRelay(PROVIDER_B, 'https://relay-b.invalid/balance', 3);
  let priceBook = {
    'fee-model': tierPrice(1),
    'sub-model': tierPrice(2),
  };
  let posted = await postPrices(priceBook);
  assert.equal(posted.status, 200, 'initial prices accepted');
  writeSession('ledger-session', null, [
    assistantMessage(1, OFF_PEAK_AT, PROVIDER_A, 'fee-model', M),
    assistantMessage(2, OFF_PEAK_AT, PROVIDER_B, 'fee-model', M),
  ]);
  let report = await daily();
  assert.equal(report.status, 200, 'daily usage route returned HTTP 200');
  let day = report.body.days.find((entry) => entry.date === DAY);
  assert.ok(day, 'daily usage includes test date ' + DAY);
  assert.equal(day.cost, 5, 'same model: 1 * multiplier 2 + 1 * multiplier 3 = 5');
  assert.equal(day.costByCurrency.CNY, 5, 'costByCurrency also reflects provider multipliers');

  /* A multiplier-only change does not rewrite already settled ledger history. */
  let disk = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  disk.days[DAY].legacyCost = 77;
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(disk));
  await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 5);
  report = await daily();
  day = report.body.days.find((entry) => entry.date === DAY);
  assert.equal(day.cost, 5, 'changing provider multiplier does not reprice historical cost');
  assert.equal(day.costByCurrency.CNY, 5, 'historical costByCurrency is unchanged');
  assert.equal(JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')).days[DAY].legacyCost, 77,
    'legacyCost snapshot survives multiplier-only change');

  /* Same-model debt separates provider and multiplier; another model separates the model key. */
  await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 7);
  const ledgerEvents = [
    assistantMessage(1, OFF_PEAK_AT, PROVIDER_A, 'fee-model', M),
    assistantMessage(2, OFF_PEAK_AT, PROVIDER_B, 'fee-model', M),
    assistantMessage(3, OFF_PEAK_AT, PROVIDER_A, 'fee-model', M),
  ];
  writeSession('ledger-session', null, ledgerEvents);
  report = await daily();
  day = report.body.days.find((entry) => entry.date === DAY);
  assert.equal(day.cost, 12, 'new priced provider-A call adds 7; prior 5 remains');
  const recordDebt = async (seq, provider, model) => {
    ledgerEvents.push(assistantMessage(seq, OFF_PEAK_AT, provider, model, M));
    writeSession('ledger-session', null, ledgerEvents);
    const next = await daily();
    const nextDay = next.body.days.find((entry) => entry.date === DAY);
    assert.equal(nextDay.cost, 12, 'unpriced usage does not alter settled cost');
  };
  await recordDebt(4, PROVIDER_A, 'debt-model');
  await postRelay(PROVIDER_B, 'https://relay-b.invalid/balance', 7);
  await recordDebt(5, PROVIDER_B, 'debt-model');
  await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 8);
  await recordDebt(6, PROVIDER_A, 'debt-model');
  await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 7);
  await recordDebt(7, PROVIDER_A, 'alternate-debt-model');

  disk = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  assert.equal(disk.days[DAY].unpricedByProvider, undefined, '欠账不再有第二份 day 桶');
  const debts = disk.entries.filter((entry) => entry.st === 'unpriced');
  assert.equal(debts.length, 4, '每次调用一条 unpriced entry（A 两次、B 一次、alternate 一次）');
  assert.ok(debts.every((debt) => debt.k === 'offPeak' && debt.tok.i > 0),
    'each unpriced entry preserves peak/offPeak token partitions');
  for (const [provider, model, tokens] of [
    [PROVIDER_A, 'debt-model', M * 2],
    [PROVIDER_B, 'debt-model', M],
    [PROVIDER_A, 'alternate-debt-model', M],
  ]) {
    const sum = debts.filter((debt) => debt.p === provider && debt.m === model)
      .reduce((total, debt) => total + debt.tok.i, 0);
    assert.equal(sum, tokens, 'unpriced entries aggregate ' + provider + ' / ' + model + ' / tokens ' + tokens);
  }

  /* Insert a pre-Stage2B model-only legacy debt entry, which must settle at multiplier 1. */
  disk.days[DAY].unpriced = disk.days[DAY].unpriced || {};
  disk.days[DAY].unpriced['legacy-debt-model'] = {
    peak: zeroTier(),
    offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 },
  };
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(disk));
  await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 9);
  await postRelay(PROVIDER_B, 'https://relay-b.invalid/balance', 9);
  report = await daily();
  day = report.body.days.find((entry) => entry.date === DAY);
  assert.equal(day.cost, 12, 'later multiplier change leaves settled history alone before debt settlement');

  priceBook = {
    ...priceBook,
    'debt-model': tierPrice(1),
    'alternate-debt-model': tierPrice(1),
    'legacy-debt-model': tierPrice(1),
  };
  posted = await postPrices(priceBook);
  assert.equal(posted.status, 200, 'prices route accepted debt model prices');
  assert.equal(posted.body.settled.entries, 5, 'four provider-scoped unpriced entries and one legacy debt entry settle');
  assert.equal(posted.body.settled.amount, 5, 'snapshots 2 + 1 + 1 and legacy multiplier 1 = 5');
  report = await daily();
  day = report.body.days.find((entry) => entry.date === DAY);
  assert.equal(day.cost, 17, 'historical 12 + settled debt 5 = 17');
  assert.equal(day.costByCurrency.CNY, 17, 'debt settlement updates currency bucket by 5');
  assert.equal(JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')).days[DAY].legacyCost, 77,
    'legacyCost snapshot is not rewritten by multiplier changes or debt settlement');

  /* A real parent/child session pair exercises the real subagent route. */
  await postRelay(PROVIDER_A, 'https://relay-a.invalid/balance', 9);
  writeSession('parent-session', null, []);
  writeSession('child-session', 'parent-session', [
    assistantMessage(1, OFF_PEAK_AT, PROVIDER_A, 'sub-model', M),
  ]);
  const subagent = await hit(handler, API + '/subagent-usage?sessionId=parent-session&since=0');
  assert.equal(subagent.status, 200, 'real subagent route returned HTTP 200');
  assert.equal(subagent.body.total.calls, 1, 'one child usage call counted');
  assert.equal(subagent.body.total.cost, 18, 'subagent cost = base 2 * provider multiplier 9 exactly once');
  assert.equal(subagent.body.children[0].cost, 18, 'child detail uses the same exact multiplied amount');

  /* Relay matching is exact; the balance amount itself is never fee-multiplied. */
  const realFetch = globalThis.fetch;
  const fetched = [];
  let balanceFixture = { data: { balance: '12.34' } };
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    return new Response(JSON.stringify(balanceFixture), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const exact = await hit(handler, API + '/balance?provider=' + encodeURIComponent(PROVIDER_A)
      + '&model=fee-model&force=1');
    assert.equal(exact.status, 200, 'exact relay balance route returned HTTP 200');
    assert.equal(exact.body.ok, true, 'exact channel configuration was used');
    assert.equal(exact.body.total, '12.34', 'balance total is not multiplied by feeMultiplier');
    assert.deepEqual(fetched, ['https://relay-a.invalid/balance'], 'provider A exact channel only was fetched');

    /* balanceDivisor: optional per-channel unit divisor, applied before formatting. */
    const divisorWrite = await post(API + '/relay-balance-config', {
      channelKey: PROVIDER_A,
      balanceDivisor: 500000,
    });
    assert.equal(divisorWrite.status, 200,
      'balanceDivisor accepted on ordinary relay channel: ' + JSON.stringify(divisorWrite.body));
    const divisorGet = await hit(handler, API + '/relay-balance-config');
    const channelA = divisorGet.body.channels.find((one) => one.channelKey === PROVIDER_A);
    const channelB = divisorGet.body.channels.find((one) => one.channelKey === PROVIDER_B);
    assert.equal(channelA.balanceDivisor, 500000, 'balanceDivisor round-trips through GET');
    assert.equal(channelA.feeMultiplier, 9, 'unrelated relay fields keep their values');
    assert.equal(channelB.balanceDivisor, 1, 'channels without balanceDivisor default to 1');

    balanceFixture = { data: { balance: '5000000' } };
    const scaled = await hit(handler, API + '/balance?provider=' + encodeURIComponent(PROVIDER_A)
      + '&model=fee-model&force=1');
    assert.equal(scaled.body.ok, true, 'scaled relay balance usable');
    assert.equal(scaled.body.total, '10.00',
      '5000000 / balanceDivisor 500000 = 10.00, not multiplied by feeMultiplier 9');

    const invalidDivisor = await post(API + '/relay-balance-config', { channelKey: PROVIDER_A, balanceDivisor: 0 });
    assert.equal(invalidDivisor.status, 400, 'non-positive balanceDivisor rejected');
    const magpieDivisor = await post(API + '/relay-balance-config', { channelKey: 'Magpie', balanceDivisor: 500000 });
    assert.equal(magpieDivisor.status, 400, 'Magpie channel rejects balanceDivisor');

    /* Model-level relay config: channelKey is the model name, used only when the provider misses. */
    const modelChannel = 'model-channel-probe';
    const modelChannelWrite = await post(API + '/relay-balance-config', {
      channelKey: modelChannel,
      endpoint: 'https://relay-model.invalid/balance',
      currency: 'CNY',
      balancePath: '$.data.balance',
      feeMultiplier: 1,
      token: 'model-channel-token',
      userId: 'model-channel-user',
    });
    assert.equal(modelChannelWrite.status, 200,
      'model-keyed relay channel accepted: ' + JSON.stringify(modelChannelWrite.body));
    balanceFixture = { data: { balance: '7.77' } };
    const modelFallbackMark = fetched.length;
    const byModel = await hit(handler, API + '/balance?provider=' + encodeURIComponent('unknown-relay-provider')
      + '&model=' + encodeURIComponent(modelChannel) + '&force=1');
    assert.equal(byModel.status, 200, 'model fallback returned HTTP 200');
    assert.equal(byModel.body.ok, true, 'model fallback used the model-keyed relay channel');
    assert.equal(byModel.body.total, '7.77', 'model fallback formats the relay balance');
    assert.deepEqual(fetched.slice(modelFallbackMark), ['https://relay-model.invalid/balance'],
      'model fallback fetched only the model-keyed endpoint');

    const providerWinsMark = fetched.length;
    await hit(handler, API + '/balance?provider=' + encodeURIComponent(PROVIDER_A)
      + '&model=' + encodeURIComponent(modelChannel) + '&force=1');
    assert.deepEqual(fetched.slice(providerWinsMark), ['https://relay-a.invalid/balance'],
      'exact provider channel wins over a model-keyed channel');

    const magpieMark = fetched.length;
    await hit(handler, API + '/balance?provider=Magpie&model=' + encodeURIComponent(modelChannel) + '&force=1');
    /* 3.1.2 起 queryMagpieBalance 会查四个端点（/v1/magpie/quotas + /v1/models + /v1/magpie/accounts + /v1/magpie/usage/requests?limit=20），多 4 次 fetch；
   这里钉住「不按模型名回退到单条 channel」，而不是旧的 4 次总数。 */
assert.equal(fetched.length, magpieMark + 4, 'Magpie 走 quotas + models + accounts + usage/requests 四个端点，不按模型名回退');

    /* Magpie 与未知 provider 每次只探测 Magpie 的 quotas + models + accounts + usage/requests 四个端点（4 次 fetch），
       绝不按模型名回退到单条 relay channel。 */
    const magpieOnlyMark = fetched.length;
    await hit(handler, API + '/balance?provider=Magpie&model=fee-model&force=1');
    assert.equal(fetched.length, magpieOnlyMark + 4, 'Magpie 只查 quotas + models + accounts + usage/requests');
    const unknownMark = fetched.length;
    await hit(handler, API + '/balance?provider=unconfigured-provider&model=deepseek-flash&force=1');
    assert.equal(fetched.length, unknownMark + 4, 'unknown provider 只探测 Magpie 四个端点');
    const suffixMark = fetched.length;
    await hit(handler, API + '/balance?provider=' + encodeURIComponent(PROVIDER_A + '-suffix')
      + '&model=fee-model&force=1');
    assert.equal(fetched.length, suffixMark + 4, 'provider 名后缀不精确命中 relay，只探测 Magpie 四个端点');
  } finally {
    globalThis.fetch = realFetch;
  }

  /* Price-entry feeMultiplier: the client relay station stores it on each model entry. */
  const dayCostNow = async () => {
    const next = await daily();
    const entry = next.body.days.find((one) => one.date === DAY);
    assert.ok(entry, 'daily usage still has test date ' + DAY);
    return entry.cost;
  };
  const costBeforeEntryFee = await dayCostNow();
  priceBook = {
    ...priceBook,
    'fee-entry-model': Object.assign(tierPrice(1, 0), { feeMultiplier: 2 }),
    'plain-entry-model': tierPrice(1, 0),
    'zero-fee-entry-model': Object.assign(tierPrice(1, 0), { feeMultiplier: 0 }),
    'negative-fee-entry-model': Object.assign(tierPrice(1, 0), { feeMultiplier: -1 }),
    'string-fee-entry-model': Object.assign(tierPrice(1, 0), { feeMultiplier: 'x' }),
  };
  posted = await postPrices(priceBook);
  assert.equal(posted.status, 200, 'price book with feeMultiplier entries accepted');
  writeSession('price-entry-fee-session', null, [
    assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'fee-entry-model', M),
    assistantMessage(2, OFF_PEAK_AT, 'plain-provider', 'plain-entry-model', M),
    assistantMessage(3, OFF_PEAK_AT, 'plain-provider', 'zero-fee-entry-model', M),
    assistantMessage(4, OFF_PEAK_AT, 'plain-provider', 'negative-fee-entry-model', M),
    assistantMessage(5, OFF_PEAK_AT, 'plain-provider', 'string-fee-entry-model', M),
  ]);
  const costAfterEntryFee = await dayCostNow();
  assert.equal(costAfterEntryFee - costBeforeEntryFee, 6,
    'feeMultiplier 2 doubles one call; missing/0/-1/"x" fall back to 1 (2 + 1 + 1 + 1 + 1 = 6)');

  /* The provider channel multiplier and the price-entry multiplier multiply. */
  const costBeforeProduct = await dayCostNow();
  writeSession('price-entry-fee-product-session', null, [
    assistantMessage(1, OFF_PEAK_AT, PROVIDER_A, 'fee-entry-model', M),
  ]);
  const costAfterProduct = await dayCostNow();
  assert.equal(costAfterProduct - costBeforeProduct, 18,
    'channel multiplier 9 * price-entry multiplier 2 = 18 for a 1 CNY call');

  /* Debt settlement applies the price-entry multiplier on both debt paths.
     The model name must not token-match any priced key, or it would be priced instead of debited. */
  writeSession('price-entry-fee-debt-session', null, [
    assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'zzz-debt-probe', M),
  ]);
  const costWithDebt = await dayCostNow();
  assert.equal(costWithDebt, costAfterProduct, 'unpriced model does not change settled cost');

  disk = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  disk.days[DAY].unpriced = disk.days[DAY].unpriced || {};
  disk.days[DAY].unpriced['legacy-fee-debt-model'] = {
    peak: zeroTier(),
    offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 },
  };
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(disk));

  priceBook = {
    ...priceBook,
    'zzz-debt-probe': Object.assign(tierPrice(1, 0), { feeMultiplier: 2 }),
    'legacy-fee-debt-model': Object.assign(tierPrice(1, 0), { feeMultiplier: 2 }),
  };
  posted = await postPrices(priceBook);
  assert.equal(posted.status, 200, 'prices for fee debts accepted');
  assert.equal(posted.body.settled.entries, 2, 'provider-scoped and legacy debts both settle');
  assert.equal(posted.body.settled.amount, 4,
    'each 1 CNY debt * price-entry multiplier 2 = 2, total 4');
  const costAfterDebt = await dayCostNow();
  assert.equal(costAfterDebt - costWithDebt, 4, 'settled debt adds the multiplied amount to day cost');

  /* Tolerant model-name matching: provider prefix + separator variants hit the same price entry.
     remote-magpie/ 前缀归 Magpie，先清空通道配置让倍率=1，避免残留配置干扰命中价断言。 */
  await removeMagpie();
  const tolerantBefore = await dayCostNow();
  priceBook = {
    ...priceBook,
    'claude-opus-5.5': tierPrice(1, 0),
  };
  posted = await postPrices(priceBook);
  assert.equal(posted.status, 200, 'tolerant-matching price book accepted');
  writeSession('tolerant-match-session', null, [
    assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'remote-magpie/group/claude-opus-5-5', M),
  ]);
  const tolerantAfter = await dayCostNow();
  assert.equal(tolerantAfter - tolerantBefore, 1,
    'prefixed + dashed model name hits the claude-opus-5.5 price entry (compact-name match)');

  /* Compact match must be exact: deepseek-v4 must not borrow the deepseek-v4-pro price. */
  const mismatchBefore = await dayCostNow();
  priceBook = {
    ...priceBook,
    'deepseek-v4-pro': tierPrice(1, 0),
  };
  posted = await postPrices(priceBook);
  assert.equal(posted.status, 200, 'mismatch-guard price book accepted');
  writeSession('tolerant-mismatch-session', null, [
    assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'deepseek-v4', M),
  ]);
  const mismatchAfter = await dayCostNow();
  assert.equal(mismatchAfter, mismatchBefore,
    'deepseek-v4 must not borrow deepseek-v4-pro price (compact strings differ)');
  const mismatchLedger = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  assert.equal(mismatchLedger.entries.some((one) => one.st === 'unpriced' && one.m === 'deepseek-v4'),
    true, 'deepseek-v4 is recorded as unpriced entry instead of borrowing a similar key');
  console.log('Tolerant matching: prefixed/dashed names hit the same price; deepseek-v4 stays unpriced.');


  /* ---- task-10：provider 归属（official / points / relay）与按归属计价 ---- */
  const affiliationBefore = await dayCostNow();
  const affiliationBook = Object.assign({}, priceBook, {
    'aff-official-model': Object.assign(tierPrice(1, 0), { feeMultiplier: 2, feeConfigured: true }),
  });
  let affPosted = await postPrices(affiliationBook);
  assert.equal(affPosted.status, 200, 'affiliation price book accepted');
  writeSession('aff-official-session', null, [assistantMessage(1, OFF_PEAK_AT, 'official-api', 'aff-official-model', M)]);
  let affAfter = await dayCostNow();
  assert.equal(affAfter - affiliationBefore, 1, 'official provider 忽略价格条目倍率，按官方价 1 计费');
  writeSession('aff-relay-session', null, [assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'aff-official-model', M)]);
  affAfter = await dayCostNow();
  assert.equal(affAfter - affiliationBefore, 3, 'relay provider 按价格条目倍率 2 计费（1 + 2）');
  writeSession('aff-points-session', null, [assistantMessage(1, OFF_PEAK_AT, 'workbuddy-points', 'aff-official-model', M)]);
  writeSession('aff-qoder-session', null, [assistantMessage(1, OFF_PEAK_AT, 'qoder-points', 'aff-official-model', M)]);
  affAfter = await dayCostNow();
  assert.equal(affAfter - affiliationBefore, 5, 'WorkBuddy / Qoder 积分制仍按官方价（各 1）');

  /* relay 缺倍率：不按官方价结算，记 provider 欠账；补 feeConfigured 后按倍率结算并触发指纹变更 */
  const missingBefore = await dayCostNow();
  const missingBook = Object.assign({}, affiliationBook, {
    'aff-relay-missing': { tiered: false, currency: 'CNY', peak: { ...zeroTier(), input: 1 }, offPeak: { ...zeroTier(), input: 1 } },
  });
  affPosted = await postPrices(missingBook);
  assert.equal(affPosted.status, 200, 'relay missing-fee price book accepted');
  writeSession('aff-missing-session', null, [assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'aff-relay-missing', M)]);
  const missingAfter = await dayCostNow();
  assert.equal(missingAfter, missingBefore, 'relay 缺 feeConfigured 不产生官方价费用');
  const missingLedger = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  const missingDebt = missingLedger.entries.filter((one) => one.st === 'unpriced'
    && one.p === 'plain-provider' && one.m === 'aff-relay-missing');
  assert.equal(missingDebt.length, 1, 'relay 缺倍率记录 provider 欠账 entry');
  assert.equal(missingDebt[0].fm === undefined ? 1 : missingDebt[0].fm, 1, '缺倍率按 1 处理（不按官方价）');
  const missingFixed = Object.assign({}, missingBook, {
    'aff-relay-missing': Object.assign(tierPrice(1, 0), { feeMultiplier: 3, feeConfigured: true }),
  });
  affPosted = await postPrices(missingFixed);
  assert.equal(affPosted.body.changed, true, 'feeConfigured / feeMultiplier 变化触发价格指纹变更并结算');
  assert.equal(affPosted.body.settled.entries, 1, '补齐倍率后结算 1 条欠账');
  assert.equal(affPosted.body.settled.amount, 3, '按补上的倍率 3 结算');
  const missingAfterFix = await dayCostNow();
  assert.equal(missingAfterFix - missingBefore, 3, '补齐倍率后费用增加 3');

  console.log('Provider affiliation: official 忽略条目倍率；relay 按条目倍率；WorkBuddy/Qoder 按官方价；缺倍率记欠账。');

  /* ---- v4 审计前置条件：没有 platformFees 快照时，历史重建必须推迟、不得打完成标记 ----
     3.0.9 的致命点之一：启动预扫 refreshWeekUsage(false) 早于客户端 /api/prices，
     clientPlatformFees=null 时按旧口径计价 = 空转，却仍然把 providerPricingAuditVersion
     置成"已审计"，新算法从此永远不跑。这里钉住新语义：即使日志就在盘上，没有快照也
     一个数字都不改、版本不动、也不留 .bak-provider-pricing。 */
  const auditAtConfigured = OFF_PEAK_AT - 3 * 24 * 3600 * 1000;
  const auditAtMissing = OFF_PEAK_AT - 4 * 24 * 3600 * 1000;
  const auditAtOfficial = OFF_PEAK_AT - 5 * 24 * 3600 * 1000;
  const auditAtPoints = OFF_PEAK_AT - 6 * 24 * 3600 * 1000;
  const dateOf = (at) => { const d = new Date(at); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const auditDayConfigured = dateOf(auditAtConfigured);
  const auditDayMissing = dateOf(auditAtMissing);
  const auditDayOfficial = dateOf(auditAtOfficial);
  const auditDayPoints = dateOf(auditAtPoints);
  const auditDayNoLog = dateOf(auditAtPoints - 24 * 3600 * 1000);
  priceBook = Object.assign({}, priceBook, {
    'audit-relay-model': Object.assign(tierPrice(1, 0), { feeMultiplier: 2, feeConfigured: true }),
    'audit-missing-model': { tiered: false, currency: 'CNY', peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }, offPeak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 } },
    'audit-official-model': Object.assign(tierPrice(1, 0), { feeMultiplier: 2, feeConfigured: true }),
    'audit-points-model': Object.assign(tierPrice(1, 0), { feeMultiplier: 2, feeConfigured: true }),
  });
  affPosted = await postPrices(priceBook);
  assert.equal(affPosted.status, 200, 'audit price book accepted');
  writeSession('audit-configured-session', null, [assistantMessage(1, auditAtConfigured, 'plain-provider', 'audit-relay-model', M)]);
  writeSession('audit-missing-session', null, [assistantMessage(1, auditAtMissing, 'plain-provider', 'audit-missing-model', M)]);
  writeSession('audit-official-session', null, [assistantMessage(1, auditAtOfficial, 'official-api', 'audit-official-model', M)]);
  writeSession('audit-points-session', null, [assistantMessage(1, auditAtPoints, 'workbuddy-points', 'audit-points-model', M)]);
  const auditLedger = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  auditLedger.providerPricingAuditVersion = 2;
  const seedAuditDay = (cost) => ({ input: M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 1, cost: cost, costByCurrency: { CNY: cost } });
  auditLedger.days[auditDayConfigured] = seedAuditDay(1);
  auditLedger.days[auditDayMissing] = seedAuditDay(1);
  auditLedger.days[auditDayOfficial] = seedAuditDay(1);
  auditLedger.days[auditDayPoints] = seedAuditDay(1);
  auditLedger.days[auditDayNoLog] = seedAuditDay(7);
  auditLedger.seen['audit-configured-session'] = [1];
  auditLedger.seen['audit-missing-session'] = [1];
  auditLedger.seen['audit-official-session'] = [1];
  auditLedger.seen['audit-points-session'] = [1];
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(auditLedger));
  const auditBackupPath = LEDGER_FILE + '.bak-provider-pricing';
  try { fs.rmSync(auditBackupPath, { force: true }); } catch (error) { /* none */ }
  report = await daily();
  const auditCost = (dayKey) => { const diskNow = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')); return diskNow.days[dayKey] === undefined ? undefined : diskNow.days[dayKey].cost; };
  assert.equal(auditCost(auditDayConfigured), 1, '没有 platformFees 快照：已配置 relay 历史保持原值 1（不空转重算）');
  assert.equal(auditCost(auditDayMissing), 1, '没有 platformFees 快照：缺倍率历史保持原值 1');
  assert.equal(auditCost(auditDayOfficial), 1, '没有 platformFees 快照：official 历史保持原值');
  assert.equal(auditCost(auditDayPoints), 1, '没有 platformFees 快照：points 历史保持原值');
  assert.equal(auditCost(auditDayNoLog), 7, '没有 platformFees 快照：缺日志日期保持原值');
  const auditDisk = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  assert.equal(auditDisk.providerPricingAuditVersion, undefined, '没有 platformFees 快照：废弃的审计版本字段不再写入');
  assert.equal(fs.existsSync(auditBackupPath), false, '没有 platformFees 快照：不创建 .bak-provider-pricing');
  assert.deepStrictEqual(auditDisk.seen['audit-configured-session'], [1], '审计推迟不影响 seen');
  console.log('History audit precondition: 无 platformFees 快照 → 不重算、版本保持 2、无备份。');

  /* ---- v4 审计前置条件（续）：USD / 更老版本台账在没有 platformFees 时同样不许重算 ----
     3.0.9 的旧审计会按“官方价基线”增量改账，USD 历史也因此被改错。v4 的规则统一：
     没有快照 = 不知道 provider 真实倍率 = 不碰任何历史数字，版本保持原值等下次。 */
  const auditUsdAtFee = OFF_PEAK_AT - 8 * 24 * 3600 * 1000;
  const auditUsdAtDebt = OFF_PEAK_AT - 9 * 24 * 3600 * 1000;
  const auditUsdAtV1 = OFF_PEAK_AT - 12 * 24 * 3600 * 1000;
  const auditUsdDayFee = dateOf(auditUsdAtFee);
  const auditUsdDayDebt = dateOf(auditUsdAtDebt);
  const auditUsdDayV1 = dateOf(auditUsdAtV1);
  priceBook = Object.assign({}, priceBook, {
    'audit-usd-relay-fee': usdTierPrice(1, 0, 2),
    'audit-usd-relay-debt': usdTierPrice(1),
    'audit-usd-v1-model': usdTierPrice(1),
  });
  affPosted = await postPrices(priceBook);
  assert.equal(affPosted.status, 200, 'USD audit precondition price book accepted');
  writeSession('audit-usd-fee-session', null, [assistantMessage(1, auditUsdAtFee, 'plain-provider', 'audit-usd-relay-fee', M)]);
  writeSession('audit-usd-debt-session', null, [assistantMessage(1, auditUsdAtDebt, 'plain-provider', 'audit-usd-relay-debt', M)]);
  writeSession('audit-usd-v1-session', null, [assistantMessage(1, auditUsdAtV1, 'plain-provider', 'audit-usd-v1-model', M)]);
  const usdSeed = (usd, cny = 0) => ({
    input: M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 1,
    cost: usd + cny, costByCurrency: { CNY: cny, USD: usd },
  });
  const seedUsdAuditLedger = (version) => {
    const next = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    next.providerPricingAuditVersion = version;
    next.days[auditUsdDayFee] = usdSeed(1);
    next.days[auditUsdDayDebt] = usdSeed(1);
    next.days[auditUsdDayV1] = usdSeed(1, 5);
    next.seen['audit-usd-fee-session'] = [1];
    next.seen['audit-usd-debt-session'] = [1];
    next.seen['audit-usd-v1-session'] = [1];
    fs.writeFileSync(LEDGER_FILE, JSON.stringify(next));
  };
  const usdDayOnDisk = (key) => JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')).days[key];
  seedUsdAuditLedger(1);
  report = await daily();
  assert.equal(usdDayOnDisk(auditUsdDayFee).cost, 1, '无 platformFees：USD relay 有倍率历史保持 1（不按旧口径重算）');
  assert.equal(usdDayOnDisk(auditUsdDayDebt).cost, 1, '无 platformFees：USD relay 缺倍率历史保持 1');
  assert.equal(usdDayOnDisk(auditUsdDayV1).cost, 6, '无 platformFees：旧版 USD+CNY 历史保持 6');
  assert.equal(JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')).providerPricingAuditVersion, undefined,
    '无 platformFees：废弃的审计版本字段不再写入');
  seedUsdAuditLedger('');
  report = await daily();
  assert.equal(usdDayOnDisk(auditUsdDayFee).cost, 1, '无 platformFees：无版本标记的台账也不重算');
  assert.equal(JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')).providerPricingAuditVersion, '',
    '无 platformFees：未触发写盘时旧字段原样保留，但不再驱动任何计算');
  console.log('USD history precondition: 无 platformFees → USD/老版本历史全部保持原值、版本不动。');

  /* ---- Magpie 子代理费用：只走子代理聚合路径，按实际模型价计，缺倍率默认 1 ---- */
  priceBook = Object.assign({}, priceBook, {
    'deepseek-chat': plainTierPrice(2, 0),
    'deepseek-reasoner': Object.assign(tierPrice(1, 0), { feeMultiplier: 2 }),
    'plain-unpriced-model': plainTierPrice(2, 0),
    'gpt-5-parent': tierPrice(1, 0),
  });
  const magpiePost = await postPrices(priceBook);
  assert.equal(magpiePost.status, 200, 'Magpie subagent price book accepted');

  const subagentCost = async (parentId, childId, childProvider, childModel, parentProvider, parentModel) => {
    const parentEvents = parentProvider === undefined ? [] : [assistantMessage(1, OFF_PEAK_AT, parentProvider, parentModel, M)];
    writeSession(parentId, null, parentEvents);
    writeSession(childId, parentId, [assistantMessage(1, OFF_PEAK_AT, childProvider, childModel, M)]);
    const res = await hit(handler, API + '/subagent-usage?sessionId=' + encodeURIComponent(parentId) + '&since=0');
    assert.equal(res.status, 200, 'subagent route 200 for ' + parentId);
    return { total: res.body.total, child: res.body.children[0] };
  };

  /* 父会话用 GPT 模型；子代理 provider magpie + DeepSeek 模型。Magpie 通道倍率=1 时按模型价 2 计（非零）。 */
  await postMagpie(1);
  let magpieRes = await subagentCost('magpie-parent-default', 'magpie-child-default', 'magpie', 'deepseek-chat', 'openai', 'gpt-5-parent');
  assert.equal(magpieRes.total.calls, 1, 'Magpie 子代理 1 次调用');
  assert.equal(magpieRes.total.cost, 2, 'Magpie 子代理默认按模型价 2 计（缺倍率默认 1，非零）');
  assert.equal(magpieRes.child.cost, 2, 'Magpie 子代理明细与 total 一致');

  /* 显式 Magpie 通道倍率 1.5，provider 别名 remote-magpie：2 × 1.5 = 3（准确乘算）。 */
  await postMagpie(1.5);
  magpieRes = await subagentCost('magpie-parent-fee', 'magpie-child-fee', 'remote-magpie', 'deepseek-chat');
  assert.equal(magpieRes.total.cost, 3, '显式 Magpie 通道倍率 1.5 × 模型价 2 = 3');

  /* 价格条目自带 feeMultiplier 2：模型价 1 × 通道 1.5 × 条目 2 = 3。 */
  magpieRes = await subagentCost('magpie-parent-entry', 'magpie-child-entry', 'magpie', 'deepseek-reasoner');
  assert.equal(magpieRes.total.cost, 3, 'Magpie 通道 1.5 × 价格条目 feeMultiplier 2 × 模型价 1 = 3');

  /* 普通 relay 缺 feeConfigured：子代理聚合仍按旧行为，不按官方价误计（0）。 */
  magpieRes = await subagentCost('plain-parent-sub', 'plain-child-sub', 'plain-provider', 'plain-unpriced-model');
  assert.equal(magpieRes.total.cost, 0, '普通 relay 缺 feeConfigured 时子代理费用仍为 0（不按官方价误计）');

  /* 真正没有 Magpie 通道倍率配置：移除通道后，Magpie + DeepSeek 子代理仍按模型价 2 × 1 计费（非零）。 */
  await removeMagpie();
  magpieRes = await subagentCost('magpie-parent-nocfg', 'magpie-child-nocfg', 'magpie', 'deepseek-chat');
  assert.equal(magpieRes.total.calls, 1, '无 Magpie 配置时子代理仍计 1 次调用');
  assert.equal(magpieRes.total.cost, 2, '无 Magpie 通道倍率配置时按模型价 2 × 默认 1 计（非零）');
  assert.equal(magpieRes.child.cost, 2, '无 Magpie 配置时子代理明细同为 2');

  /* 重新显式配置 Magpie 倍率 3：2 × 3 = 6，恢复后仍准确乘算。 */
  await postMagpie(3);
  magpieRes = await subagentCost('magpie-parent-restored', 'magpie-child-restored', 'magpie', 'deepseek-chat');
  assert.equal(magpieRes.total.cost, 6, '恢复显式 Magpie 倍率 3 后准确乘算 2 × 3 = 6');
  await postMagpie(1.5);

  /* ---- Magpie 主会话（非子代理）：走通用 tokenCost 也必须按「缺倍率默认 1」计价 ---- */
  /* 用户报的缺陷：主会话里 provider=magpie / 模型 remote-magpie/ 时，providerAffiliation 判为 relay，
     tokenCost 走「缺 feeConfigured 就返回 0 / 记欠账」，于是走 Magpie 的调用有时不被计费。
     修复后：Magpie 归属缺倍率默认 1；配置了通道倍率 / 条目倍率仍照乘。 */
  priceBook = Object.assign({}, priceBook, {
    'magpie-main-model': plainTierPrice(2, 0),
    'magpie-main-entry': Object.assign(tierPrice(1, 0), { feeMultiplier: 2 }),
  });
  await postPrices(priceBook);
  const magpieDayCost = async () => {
    const rep = await daily();
    const d = rep.body.days.find((entry) => entry.date === DAY);
    return d === undefined ? 0 : d.cost;
  };
  /* a) 主会话 provider=magpie，无任何倍率配置 ⇒ 按模型价 2 计（非零，且 ≠ 欠账） */
  await removeMagpie();
  let before = await magpieDayCost();
  writeSession('main-magpie-nocfg', null, [assistantMessage(1, OFF_PEAK_AT, 'magpie', 'magpie-main-model', M)]);
  let after = await magpieDayCost();
  assert.equal(after - before, 2, '主会话 Magpie 无配置：按模型价 2 计（修复前为 0）');
  { const diskEntries = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')).entries || [];
    assert.ok(diskEntries.every((one) => !(one.st === 'unpriced' && one.m === 'magpie-main-model')),
      '主会话 Magpie 无配置不再挂欠账'); }

  /* b) remote-magpie/ 是局域网 Magpie 的模型命名空间：即使 provider 为空，模型前缀本身
     也归 Magpie，按模型价计（非零）、不挂欠账。不再降级成通用 relay。 */
  await removeMagpie();
  before = await magpieDayCost();
  writeSession('main-prefix-magpie', null, [assistantMessage(1, OFF_PEAK_AT, '', 'remote-magpie/group/magpie-main-model', M)]);
  after = await magpieDayCost();
  assert.equal(after - before, 2, 'provider 为空 + remote-magpie/ 前缀：按 Magpie 模型价 2 计（非零）');
  /* 欠账读台账文件（/api/daily-usage 的响应体不暴露这类欠账，与其它审计用例一致从盘上读）。 */
  const prefixDiskEntries = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')).entries || [];
  assert.ok(prefixDiskEntries.every((one) => !(one.st === 'unpriced' && one.m === 'remote-magpie/group/magpie-main-model')),
    'provider 为空 + remote-magpie/ 前缀不再挂欠账');

  /* c) 配置 Magpie 通道倍率 2 ⇒ 2 × 2 = 4（配置必须生效） */
  await removeMagpie();
  await postMagpie(2);
  before = await magpieDayCost();
  writeSession('main-magpie-chan2', null, [assistantMessage(1, OFF_PEAK_AT, 'magpie', 'magpie-main-model', M)]);
  after = await magpieDayCost();
  assert.equal(after - before, 4, '主会话 Magpie 通道倍率 2 ⇒ 2 × 2 = 4');

  /* d) 通道倍率 1.5 × 价格条目 feeMultiplier 2 × 模型价 1 = 3（与子代理口径一致） */
  await removeMagpie();
  await postMagpie(1.5);
  before = await magpieDayCost();
  writeSession('main-magpie-entry', null, [assistantMessage(1, OFF_PEAK_AT, 'magpie', 'magpie-main-entry', M)]);
  after = await magpieDayCost();
  assert.equal(after - before, 3, '主会话 Magpie 通道 1.5 × 条目 2 × 模型价 1 = 3');

  /* e) 反证：普通自建 relay（plain-provider）主会话缺 feeConfigured 仍记 0 / 欠账（行为不许改） */
  await removeMagpie();
  before = await magpieDayCost();
  writeSession('main-plain-relay', null, [assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'plain-unpriced-model', M)]);
  after = await magpieDayCost();
  assert.equal(after - before, 0, '普通 relay 主会话缺倍率仍为 0（不按官方价误计）');
  { const diskEntries = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8')).entries || [];
    assert.ok(diskEntries.some((one) => one.st === 'unpriced' && one.p === 'plain-provider' && one.m === 'plain-unpriced-model'),
      '普通 relay 主会话缺倍率仍记欠账（行为不变）'); }

  /* ---- provider+model 平台倍率隔离（新口径：收到 platformFees 快照后不再读公共 entry.feeMultiplier） ---- */
  const isoBook = Object.assign({}, priceBook, {
    /* 故意把公共条目倍率写成 0.3（模拟 Orbi 写回旧公共条目的缺陷数据）：新口径必须忽略它。 */
    'iso-shared': Object.assign(tierPrice(1, 0), { feeMultiplier: 0.3, feeConfigured: true }),
    'iso-legacy-noprov': tierPrice(1, 0),
    'orbis/gpt-6.1-sol': tierPrice(1, 0),
    'work/codex/gpt-6.2-sol': tierPrice(1, 0),
    'work/codex/gpt-6-luna': tierPrice(1, 0),
  });
  const isoFees = { Orbi: { 'iso-shared': 0.3, 'iso-legacy-noprov': 0.3 }, Selen: { 'iso-shared': 2 } };
  const isoPosted = await post(API + '/prices', { models: isoBook, platformFees: isoFees });
  assert.equal(isoPosted.status, 200, 'prices + platformFees snapshot accepted');

  const isoDelta = async (provider, model, sessionId) => {
    const beforeIso = await dayCostNow();
    writeSession(sessionId, null, [assistantMessage(1, OFF_PEAK_AT, provider, model, M)]);
    const afterIso = await dayCostNow();
    return afterIso - beforeIso;
  };
  /* 累加多次会带浮点尾巴，用容差比较。 */
  const near = (actual, expected, tag) => assert.ok(Math.abs(actual - expected) < 1e-9, tag + '（实际 ' + actual + '）');
  near(await isoDelta('orbi', 'iso-shared', 'iso-orbi'), 0.3, 'Orbi 平台倍率 0.3 只作用于自己的 provider');
  near(await isoDelta('selen', 'iso-shared', 'iso-selen'), 2, '同模型 Selen 平台倍率 2（与 Orbi 互不影响）');
  near(await isoDelta('magpie', 'iso-shared', 'iso-magpie'), 1, 'Magpie 同名模型按模型价 1，不被 Orbi 0.3 串线');
  near(await isoDelta('official-api', 'iso-shared', 'iso-official'), 1, '官方 provider 同名模型按官方价 1，不被平台倍率串线');
  near(await isoDelta('remote-selen', 'iso-shared', 'iso-remote-selen'), 2, 'remote-selen 含唯一平台名 Selen → 2');
  near(await isoDelta('plain-provider', 'iso-shared', 'iso-plain'), 0, '无平台条目的 relay 不按官方价误计');

  /* 旧台账 model-only 欠账（无 provider）不套第三方倍率：按基础价 1 结算，不乘 Orbi 0.3。 */
  {
    const beforeLegacy = await dayCostNow();
    disk = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    disk.days[DAY].unpriced = disk.days[DAY].unpriced || {};
    disk.days[DAY].unpriced['iso-legacy-noprov'] = {
      peak: zeroTier(), offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 },
    };
    fs.writeFileSync(LEDGER_FILE, JSON.stringify(disk));
    report = await daily();
    const afterLegacy = await dayCostNow();
    assert.equal(afterLegacy - beforeLegacy, 1, '无 provider 的旧欠账按基础价 ×1 结算，不套 Orbi 0.3');
  }

  /* Magpie 服务档位：priority 1.5 / 2 / 1.5（纯函数 + 主会话 ledger 双重验证）。 */
  /* Magpie 档位倍率只能来自明确 tier/description：无 tier 时按 1（不按模型名猜）。 */
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'orbis/gpt-6.1-sol'), 1, '无 tier 时 orbis/gpt-6.1-sol 按 1，不按模型名猜');
  assert.equal(mod.magpieTierMultiplierForTest('remote-magpie', 'work/codex/gpt-6.2-sol'), 1, '无 tier 时 work/codex/gpt-6.2-sol 按 1（关闭快速不再×2）');
  assert.equal(mod.magpieTierMultiplierForTest('magpie-responses', 'work/codex/gpt-6-luna'), 1, '无 tier 时 work/codex/gpt-6-luna 按 1');
  /* 显式 metadata description 里的 Nx 仍生效。 */
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'orbis/gpt-6.1-sol', 'priority: 1.5x'), 1.5, '显式 description 1.5x → 1.5');
  assert.equal(mod.magpieTierMultiplierForTest('remote-magpie', 'work/codex/gpt-6.2-sol', 'priority: 2x'), 2, '显式 description 2x → 2');
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'work/codex/gpt-6-luna', 'priority 1.5×'), 1.5, '显式 description 1.5× → 1.5');
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'gpt-6.1-sol'), 1, '缺 provider 前缀的 gpt-6.1-sol 不套档位');
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'unknown-model'), 1, '未知 tier 按 1');
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'foo', 'service tier: 3x'), 3, 'metadata 明确 Nx 优先');
  /* M6：tier 明确为 priority 时才按客户端同一张表给倍率；其它未知 tier 仍按 1。 */
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'work/codex/gpt-6.2-sol', null, 'priority'), 2,
    'Host priority + work/codex/gpt-6.2-sol → 2（与客户端 magpieServiceMultiplier 一致）');
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'work/codex/gpt-6-luna', null, 'priority'), 1.5,
    'Host priority + work/codex/gpt-6-luna → 1.5');
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'orbis/gpt-6.1-sol', null, 'priority'), 1.5,
    'Host priority + orbis/gpt-6.1-sol → 1.5');
  assert.equal(mod.magpieTierMultiplierForTest('magpie', 'work/codex/gpt-6.2-sol', null, 'unknown'), 1,
    '未知 tier 名仍按 1（不按模型名猜）');
  near(await isoDelta('magpie', 'orbis/gpt-6.1-sol', 'iso-tier-61'), 1, '无 tier 时 Magpie 主会话按基础价 1（不按模型名乘 1.5）');
  near(await isoDelta('magpie', 'work/codex/gpt-6.2-sol', 'iso-tier-62'), 1, '关闭快速（无 tier）时 work/codex/gpt-6.2-sol 按 1，不乘 2');
  near(await isoDelta('magpie', 'work/codex/gpt-6-luna', 'iso-tier-luna'), 1, '无 tier 时 work/codex/gpt-6-luna 按 1');

  /* M6 端到端：当前 priority 档位由真实的 /api/magpie-tier 路由写入 Host，再让台账按同一档位记账。
     期望值就是客户端 magpieServiceMultiplier 对同 provider/model 的返回值（×2 / ×1.5）。 */
  const reportMagpieTier = async (sessionId, tier, description) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).indexOf('/v1/magpie/route') !== -1) {
        return new Response(JSON.stringify({ route: { tier: tier, tierDescription: description } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return realFetch(url);
    };
    try {
      return await hit(handler, API + '/magpie-tier?session=' + encodeURIComponent(sessionId));
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  let tierReply = await reportMagpieTier('iso-tier-62-priority', 'priority', null);
  assert.equal(tierReply.status, 200, 'magpie-tier 路由返回 HTTP 200');
  assert.equal(tierReply.body.tier, 'priority', 'magpie-tier 路由把当前 tier 回给客户端');
  const tier62 = await isoDelta('magpie', 'work/codex/gpt-6.2-sol', 'iso-tier-62-priority');
  near(tier62, 2,
    'Host 台账 priority ×2 与客户端 magpieServiceMultiplier 同额（work/codex/gpt-6.2-sol）');
  tierReply = await reportMagpieTier('iso-tier-luna-priority', 'priority', '');
  assert.equal(tierReply.body.tier, 'priority', 'magpie-tier 路由第二次返回 priority');
  const tierLuna = await isoDelta('magpie', 'work/codex/gpt-6-luna', 'iso-tier-luna-priority');
  near(tierLuna, 1.5,
    'Host 台账 priority ×1.5 与客户端同额（work/codex/gpt-6-luna）');
  tierReply = await reportMagpieTier('iso-tier-61-priority', 'priority', 'priority 1.5x');
  assert.equal(tierReply.body.tier, 'priority', 'magpie-tier 路由第三次返回 priority');
  const tier61 = await isoDelta('magpie', 'orbis/gpt-6.1-sol', 'iso-tier-61-priority');
  near(tier61, 1.5,
    'Host 台账 priority ×1.5 与客户端同额（orbis/gpt-6.1-sol）');

  console.log('M6 Magpie priority: Host 台账实测 ' + tier62 + ' / ' + tierLuna + ' / ' + tier61
    + ' = 客户端 magpieServiceMultiplier 的 ×2 / ×1.5 / ×1.5；无 tier 仍 ×1。');
  console.log('Magpie 主会话: 无配置按模型价非零 / remote-magpie 前缀同上 / 通道与条目倍率照乘 / 普通 relay 缺倍率仍 0 且记欠账。');
  console.log('Magpie subagent: 默认模型价非零 / 无配置默认 1 倍 / 显式通道与条目倍率准确 / 普通 relay 缺倍率仍 0。');
  /* ---- 历史重建正确性：干净 3.0.8 台账里按旧条目倍率记错的 4，**只有用户显式**
     POST rebuild-from-logs 才允许按真实 provider+model 倍率重算成 Orbi0.3 + Selen2 = 2.3。
     默认 daily / 加载一律保持 4（旧账冻结）。 ---- */
  {
    const v2At = OFF_PEAK_AT - 20 * 24 * 3600 * 1000;
    const v2d = new Date(v2At);
    const v2Day = v2d.getFullYear() + '-' + String(v2d.getMonth() + 1).padStart(2, '0') + '-' + String(v2d.getDate()).padStart(2, '0');
    writeSession('v2-audit-session', null, [
      assistantMessage(1, v2At, 'orbi', 'iso-shared', M),
      assistantMessage(2, v2At, 'selen', 'iso-shared', M),
    ]);
    disk = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    disk.providerPricingAuditVersion = 2;
    disk.days[v2Day] = { input: 2 * M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 2, cost: 4, costByCurrency: { CNY: 4 } };
    disk.seen['v2-audit-session'] = [1, 2];
    fs.writeFileSync(LEDGER_FILE, JSON.stringify(disk));
    /* 默认 daily：绝不自动重建，旧值 4 必须原样保留。 */
    report = await daily();
    const v2Untouched = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    near(v2Untouched.days[v2Day].cost, 4, '默认 daily 不自动重算：v2 历史保持原值 4');
    assert.equal(v2Untouched.providerPricingAuditVersion, undefined, '默认 daily 不再写废弃的审计版本字段');
    /* 显式手动 rebuild-from-logs：只改指定这一天，按真实倍率重算成 2.3。 */
    const v2Rebuild = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: v2Day, to: v2Day }),
    });
    assert.equal(v2Rebuild.status, 200, 'v2 手动 rebuild-from-logs 200');
    assert.equal(v2Rebuild.body.rebuiltDays, 1, 'v2 手动重建恰好 1 天');
    const v2After = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    near(v2After.days[v2Day].cost, 2.3, 'v2 手动重建为真实倍率 Orbi0.3+Selen2=2.3（实际 ' + v2After.days[v2Day].cost + '）');
    assert.equal(v2After.providerPricingAuditVersion, undefined, '手动重建也不写废弃的审计版本字段');
  }
  console.log('History v2 串线：默认保持 4；手动 rebuild-from-logs 后 4 → 2.3（Orbi0.3 + Selen2）');
  console.log('PROVIDER FEE CHECKS PASSED');
  console.log('Projection: message/attempt/summary providers, missing-provider defaults, provider-only calls (no event multiplier), replay version.');
  console.log('Overflow: 4004 calls retain 4000 and keep provider/model/peak buckets separate.');
  console.log('Ledger: provider rates, immutable history, provider debt snapshot, legacy multiplier=1 settlement.');
  console.log('Routes: real parent/child subagent cost and exact relay matching; balance total remains unscaled.');
  console.log('Price entries: per-model feeMultiplier multiplies cost and debt; missing/0/-1/"x" fall back to 1.');
}

main().catch((error) => {
  console.error('PROVIDER FEE CHECKS FAILED:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
}).finally(() => {
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch (error) { /* best effort test cleanup */ }
});
