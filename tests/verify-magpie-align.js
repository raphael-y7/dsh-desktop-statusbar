/**
 * M6 Magpie 档位倍率对齐：客户端 `magpieServiceMultiplier` 与 Host `magpieTierMultiplier`
 * 必须对同一 (provider, model, description, tierName) 逐例给出同一个数。
 *
 * 为什么要有它：底栏按 client.js 现算、活跃总览/台账按 index.js 现算；两边是两份独立实现，
 * 只测各自「期望值」会漏掉口径漂移。本测试不写死唯一答案，核心断言是**两侧相等**，
 * 再对关键行钉住设计值（priority 2 / 1.5 / 1.5、非 priority 一律 1）。
 *
 * 覆盖：
 *   · 5 个 provider × 4 个 model × 3 个 tierName × 3 个 description = 180 例逐例相等；
 *   · M6-1 回归：先把 /v1/models service_tiers metadata 灌成 1.5x/2x，再断言非 priority 仍是 1
 *     （Host 不再回查 metadata，客户端本来就没有这条路径）；
 *   · M6-2 边界：provider 为空但模型 `remote-magpie/` 前缀、`foo-magpie` / `magpie-responses`
 *     等别名，两侧都按同一保留路由门判定；
 *   · 端到端单位费用：Host 真实 `tokenCost`（新 provider-aware 口径）与客户端真实 `costOf`
 *     对同一价格条目/用量算出的钱完全相等（含 provider 为空 + remote-magpie/ 前缀的边界）。
 *
 * 用隔离 DSH_HOME，不碰真实台账/配置。用法：node tests/verify-magpie-align.js
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const hostLib = require('./_host-lib.js');

const ROOT = path.join(__dirname, '..');
const CLIENT = path.join(ROOT, 'lib', 'client.js');
const TMP = path.join(__dirname, '.dsh-test-home-magpie-align-lib');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsb-magpie-align-'));
const HOST_EXPORTS = ['magpieTierMultiplier', 'noteMagpieServiceTiers', 'tokenCost', 'magpieChannelMultiplier'];

process.env.DSH_HOME = HOME;
globalThis.setInterval = () => 0;
/* 让 Host 在 import 时直接进入「已收到 platformFees 快照」的新口径（tokenCost 的 Magpie 分支）。 */
fs.mkdirSync(path.join(HOME, 'dsh-status-bar'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'dsh-status-bar', 'platform-fees.json'),
  JSON.stringify({ version: 1, fees: {} }), 'utf8');

/* ---------------------------------------------------------------- client 侧（VM 载入真实代码） */
function loadClientApi() {
  const code = fs.readFileSync(CLIENT, 'utf8');
  const fakeWindow = {
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({ ok: false }) }),
    __DSH_STATUSBAR_TEST__: true,
  };
  let captured = null;
  fakeWindow.__ModuleLoader__ = { load: (entry) => { captured = entry; } };
  const sandbox = {
    window: fakeWindow,
    document: { querySelector: () => null, createElement: () => ({ dataset: {}, style: {}, appendChild() {} }), head: { appendChild() {} } },
    console, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Symbol, Set, Map, Error,
    setTimeout: () => 0, clearTimeout: () => {},
  };
  sandbox.globalThis = sandbox;
  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init === undefined ? null : init }),
    useSyncExternalStore: (subscribe, snapshot) => snapshot(),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    Fragment: Symbol('Fragment'),
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'client.js' });
  const api = captured.factory((name) => {
    if (name === 'react') return reactStub;
    throw new Error('unexpected require: ' + name);
  }).__testClient;
  assert.ok(api !== undefined, 'client __testClient 导出缺失');
  return api;
}

/* 固定用「北京时间昨天 20:00」= 空闲时段，价格条目做成全天同价，避免峰谷干扰。 */
const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
const OFF_PEAK_AT = Date.UTC(
  bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate() - 1, 12, 0, 0
);

const PROVIDERS = ['magpie', 'remote-magpie', '', 'official-api', 'selen'];
const MODELS = ['work/codex/gpt-6.2-sol', 'orbis/gpt-6.1-sol', 'work/codex/gpt-6-luna', 'unknown-model'];
const TIERS = ['priority', 'standard', ''];
const DESCRIPTIONS = ['', 'priority: 2x', '1.5x'];

const label = (provider, model, description, tier) =>
  'provider=' + JSON.stringify(provider) + ' model=' + JSON.stringify(model)
  + ' description=' + JSON.stringify(description) + ' tier=' + JSON.stringify(tier);

function flatPrice(input) {
  const tier = { input, cacheRead: 0, cacheWrite: 0, output: 0 };
  return { tiered: false, currency: 'CNY', peak: { ...tier }, offPeak: { ...tier } };
}

async function main() {
  const client = loadClientApi();
  const hostSource = hostLib.prepare(TMP, HOST_EXPORTS);
  try {
    const host = await hostLib.loadHost(hostSource, 'magpie-align');

    /* ---- 1) 180 例矩阵：两侧逐例相等 ---- */
    let cases = 0;
    const mismatches = [];
    const rows = [];
    for (const provider of PROVIDERS) {
      for (const model of MODELS) {
        for (const tier of TIERS) {
          for (const description of DESCRIPTIONS) {
            const hostValue = host.magpieTierMultiplier(provider, model, description, tier);
            const clientValue = client.magpieServiceMultiplier(provider, model, description, tier);
            cases += 1;
            rows.push({ provider, model, tier, description, hostValue, clientValue });
            if (hostValue !== clientValue) {
              mismatches.push(label(provider, model, description, tier)
                + ' Host=' + hostValue + ' Client=' + clientValue);
            }
          }
        }
      }
    }
    assert.equal(mismatches.length, 0, 'M6 矩阵两侧不相等：\n' + mismatches.join('\n'));
    assert.equal(cases, 180, '矩阵例数必须是 180');

    /* 关键设计值：防止两边一起错。 */
    assert.equal(host.magpieTierMultiplier('magpie', 'work/codex/gpt-6.2-sol', null, 'priority'), 2,
      'Host magpie + gpt-6.2-sol priority → 2');
    assert.equal(client.magpieServiceMultiplier('magpie', 'work/codex/gpt-6.2-sol', null, 'priority'), 2,
      'Client magpie + gpt-6.2-sol priority → 2');
    assert.equal(host.magpieTierMultiplier('remote-magpie', 'work/codex/gpt-6-luna', null, 'priority'), 1.5,
      'Host remote-magpie + gpt-6-luna priority → 1.5');
    assert.equal(host.magpieTierMultiplier('magpie', 'orbis/gpt-6.1-sol', null, 'priority'), 1.5,
      'Host magpie + orbis/gpt-6.1-sol priority → 1.5');
    assert.equal(host.magpieTierMultiplier('magpie', 'work/codex/gpt-6.2-sol', null, 'standard'), 1,
      'Host 非 priority → 1');
    assert.equal(host.magpieTierMultiplier('magpie', 'work/codex/gpt-6.2-sol', 'priority: 2x', 'standard'), 2,
      '显式 description Nx 仍优先');

    /* ---- 2) M6-1 回归：metadata 里有 1.5x/2x，非 priority 两端仍必须是 1 ---- */
    host.noteMagpieServiceTiers({
      data: [
        { id: 'work/codex/gpt-6.2-sol', service_tiers: [
          { name: 'standard', description: '1.5x' },
          { name: 'fast', description: '2x' },
        ] },
        { id: 'orbis/gpt-6.1-sol', service_tiers: [{ name: 'standard', description: '1.5x' }] },
      ],
    });
    const metadataCases = [
      ['magpie', 'work/codex/gpt-6.2-sol', 'standard'],
      ['magpie', 'work/codex/gpt-6.2-sol', 'fast'],
      ['remote-magpie', 'work/codex/gpt-6.2-sol', 'standard'],
      ['magpie', 'orbis/gpt-6.1-sol', 'standard'],
    ];
    for (const [provider, model, tier] of metadataCases) {
      assert.equal(host.magpieTierMultiplier(provider, model, null, tier), 1,
        'Host 非 priority 不得回查 /v1/models metadata：' + label(provider, model, null, tier));
      assert.equal(client.magpieServiceMultiplier(provider, model, null, tier), 1,
        'Client 非 priority 固定 1：' + label(provider, model, null, tier));
    }
    console.log('M6-1 metadata regression: 4 例（standard/fast × 1.5x/2x metadata）Host=Client=1');

    /* ---- 3) M6-2 边界：只认 provider 前缀门，模型前缀不改变档位倍率 ---- */
    const boundaryCases = [
      ['', 'remote-magpie/group/work/codex/gpt-6.2-sol', null, 'priority', 1],
      ['official-api', 'remote-magpie/group/work/codex/gpt-6.2-sol', null, 'priority', 1],
      ['foo-magpie', 'work/codex/gpt-6.2-sol', null, 'priority', 1],
      ['my-magpie-proxy', 'work/codex/gpt-6.2-sol', null, 'priority', 1],
      ['magpie-responses', 'work/codex/gpt-6.2-sol', null, 'priority', 2],
      [' Magpie ', 'work/codex/gpt-6-luna', null, 'priority', 1.5],
    ];
    for (const [provider, model, description, tier, expected] of boundaryCases) {
      assert.equal(host.magpieTierMultiplier(provider, model, description, tier), expected,
        'Host 边界：' + label(provider, model, description, tier));
      assert.equal(client.magpieServiceMultiplier(provider, model, description, tier), expected,
        'Client 边界：' + label(provider, model, description, tier));
    }
    console.log('M6-2 boundary regression: provider 为空/remote-magpie 前缀、foo-magpie、magpie-responses、大小写 trim 全部 Host=Client');

    /* ---- 4) 端到端：Host 真实 tokenCost（provider-aware 新口径）== 客户端真实 costOf ---- */
    const BOOK = {
      'work/codex/gpt-6.2-sol': flatPrice(1),
      'orbis/gpt-6.1-sol': flatPrice(1),
      'work/codex/gpt-6-luna': flatPrice(1),
      'remote-magpie/group/work/codex/gpt-6.2-sol': flatPrice(1),
    };
    client.setConfig({ models: BOOK, relayPlatforms: {} });
    const parts = { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 };
    const e2eCases = [
      ['magpie', 'work/codex/gpt-6.2-sol', 'priority', 2],
      ['magpie', 'work/codex/gpt-6-luna', 'priority', 1.5],
      ['remote-magpie', 'orbis/gpt-6.1-sol', 'priority', 1.5],
      ['', 'remote-magpie/group/work/codex/gpt-6.2-sol', 'priority', 1],
    ];
    const e2eRows = [];
    for (const [provider, model, tier, expected] of e2eCases) {
      const hostCost = host.tokenCost(model, OFF_PEAK_AT, parts, provider, undefined, BOOK, undefined,
        { tier, description: null });
      const clientCost = client.costOf(parts, model, OFF_PEAK_AT, provider, tier, null);
      assert.equal(hostCost, clientCost,
        'E2E Host tokenCost != Client costOf：' + label(provider, model, null, tier)
        + ' Host=' + hostCost + ' Client=' + clientCost);
      assert.equal(hostCost, expected, 'E2E 单位费用期望值：' + label(provider, model, null, tier));
      e2eRows.push({ provider, model, tier, hostCost, clientCost, expected });
    }
    console.log('M6 E2E 单位费用（1M input tokens × ¥1/M）：'
      + e2eRows.map((one) => one.provider + '/' + one.model + ' priority Host=' + one.hostCost
        + ' Client=' + one.clientCost).join('；'));

    /* ---- 5) Magpie 通道倍率也只在 provider 真正属于 Magpie 保留路由时生效 ----
       否则 provider 为空但模型走 remote-magpie/ 的旧日志会多乘一次通道倍率，
       客户端并没有这个乘数，两边又对不上。 */
    const HOME2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsb-magpie-align-channel-'));
    fs.mkdirSync(path.join(HOME2, 'dsh-status-bar'), { recursive: true });
    fs.writeFileSync(path.join(HOME2, 'dsh-status-bar', 'relay-balance.json'), JSON.stringify({
      version: 2,
      channels: [{ channelKey: 'Magpie', feeMultiplier: 2 }],
    }), 'utf8');
    const homeBefore = process.env.DSH_HOME;
    try {
      process.env.DSH_HOME = HOME2;
      assert.equal(host.magpieChannelMultiplier('magpie'), 2, 'Magpie 通道：provider=magpie → 2');
      assert.equal(host.magpieChannelMultiplier('remote-magpie'), 2, 'Magpie 通道：provider=remote-magpie → 2（别名回退）');
      assert.equal(host.magpieChannelMultiplier('MAGPIE'), 2, 'Magpie 通道：大小写不同 → 2（别名回退）');
      assert.equal(host.magpieChannelMultiplier(''), 1, 'Magpie 通道：provider 空 → 1（不得套给模型前缀）');
      assert.equal(host.magpieChannelMultiplier('foo-magpie'), 1, 'Magpie 通道：foo-magpie 不是保留路由 → 1');
      assert.equal(host.magpieChannelMultiplier('official-api'), 1, 'Magpie 通道：官方 provider → 1');
    } finally {
      process.env.DSH_HOME = homeBefore;
      fs.rmSync(HOME2, { recursive: true, force: true });
    }
    console.log('M6 channel gate: magpie/remote-magpie/MAGPIE → 2；空 provider / foo-magpie / official-api → 1');

    /* ---- 汇总 ---- */
    const signatures = new Map();
    for (const row of rows) {
      const key = row.provider + '|' + row.model + '|' + row.tier + '|' + row.description;
      signatures.set(key, row.hostValue + '/' + row.clientValue);
    }
    console.log('M6 Magpie align matrix: ' + cases + ' 例，0 例不相等（Host magpieTierMultiplier == Client magpieServiceMultiplier）');
    console.log('MAGPIE ALIGN CHECKS PASSED');
  } finally {
    hostLib.cleanup(TMP);
    fs.rmSync(HOME, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
