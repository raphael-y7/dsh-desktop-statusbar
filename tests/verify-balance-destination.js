/**
 * 余额请求目的地安全回归：
 *   · 官方适配器的凭据只能发往精确官方主机（HTTPS）；provider 名含官方关键词但
 *     模型页指向第三方 baseURL 时，必须按中转站走，且只能使用该 provider 自己的专用凭据；
 *   · 官方适配器共享 refs（如 MOONSHOT_API_KEY）不得被自动借给第三方 baseURL；
 *   · 带凭据的请求遇到 3xx 必须拒绝，不得跟随到别的域。
 *
 * 全程 mock fetch，不访问任何真实网关。用法：node tests/verify-balance-destination.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

globalThis.setInterval = () => 0;

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsb-balance-destination-'));
process.env.DSH_HOME = HOME;
fs.mkdirSync(path.join(HOME, 'dsh-status-bar'), { recursive: true });
const nineAm = new Date();
nineAm.setHours(9, 0, 0, 0);
fs.writeFileSync(path.join(HOME, 'dsh-status-bar', 'exchange-rate.json'), JSON.stringify({
  rate: 6.6768,
  fetchedAt: Math.max(Date.now(), nineAm.getTime() + 1000),
  source: 'test-fixture',
}));

const INDEX = path.join(__dirname, '..', 'lib', 'index.js');

function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => 'application/json' },
    json: async () => body,
  };
}

async function main() {
  const mod = await import('file:///' + INDEX.replace(/\\/g, '/'));
  const credentials = {
    resolve: async (ref) => {
      const values = {
        MOONSHOT_API_KEY: 'official-moonshot-key-0001',
        MOONSHOT_RELAY_API_KEY: 'relay-moonshot-key-0002',
        DEEPSEEK_API_KEY: 'official-deepseek-key-0003',
        X_AI_API_KEY: 'official-xai-key-0004',
        GROK_API_KEY: 'official-grok-key-0005',
      };
      const key = String(ref).toUpperCase();
      return Object.prototype.hasOwnProperty.call(values, key)
        ? { value: values[key], source: 'test' }
        : null;
    },
  };

  const makeApp = (providers) => {
    let handler = null;
    /* apply 里的版本自检会发 fetch；测试期间先兜底失败，避免访问真实 registry。 */
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => response(503, { error: 'offline-test' });
    try {
      mod.apply({
        logger: { info: () => {} },
        effect: (fn) => fn(),
        sessionProjections: { register: () => () => {} },
        webServer: {
          getOrigin: () => 'http://127.0.0.1:19387',
          register: (route) => {
            if (route.path === '/dsh-desktop-statusbar/api') handler = route.handler;
            return () => {};
          },
        },
        credentials,
        get: (name) => {
          if (name === 'credentials') return credentials;
          if (name === 'settings') return { describe: () => [{ ns: 'include:llm-pi-ai', value: { providers } }] };
          return undefined;
        },
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.ok(handler !== null, 'balance route registered');
    return (query) => new Promise((resolve) => {
      const req = { url: '/dsh-desktop-statusbar/api/balance' + query, method: 'GET' };
      const res = {
        writeHead: (status) => { res.status = status; },
        end: (text) => resolve({ status: res.status, body: JSON.parse(text) }),
      };
      handler(req, res);
    });
  };

  /* 1) provider 子串命中官方关键词 + 第三方 baseURL：只允许使用该 provider 的专用 key，
        绝不能把 MOONSHOT_API_KEY 发到 relay.example。 */
  {
    const app = makeApp({
      'moonshot-relay': { baseURL: 'https://relay.example/v1', apiKeyEnv: 'MOONSHOT_RELAY_API_KEY' },
    });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), headers: (init && init.headers) || {} });
      if (String(url) === 'https://relay.example/v1/usage') {
        return response(200, { data: { balance: 12.34, currency: 'USD' } });
      }
      return response(404, { error: 'not-found' });
    };
    const got = await app('?provider=' + encodeURIComponent('moonshot-relay') + '&model=kimi-k2&force=1');
    assert.strictEqual(got.body.ok, true, '中转 provider 通用探测可用: ' + JSON.stringify(got.body));
    assert.strictEqual(got.body.source, 'generic-relay', '走通用中转探测，而不是官方适配器');
    assert.strictEqual(got.body.total, '12.34', '通用探测解析余额');
    for (const call of calls) {
      assert.strictEqual(call.url.startsWith('https://relay.example/'), true, '只请求该 provider 自己的 baseURL: ' + call.url);
      assert.notStrictEqual(call.headers.authorization, 'Bearer official-moonshot-key-0001',
        '不得把 MOONSHOT_API_KEY 发到第三方 baseURL');
    }
    assert.ok(calls.some((one) => one.headers.authorization === 'Bearer relay-moonshot-key-0002'),
      '使用 provider 显式绑定的专用 key');
    assert.strictEqual(calls.some((one) => one.url.indexOf('api.moonshot.ai') >= 0), false,
      '不得请求官方 Moonshot 接口');
    console.log('= provider 子串 + 第三方 baseURL：专用 key + 通用探测，官方 key 不外发');
  }

  /* 1b) 即使显式 apiKeyEnv 指向官方共享 refs，也不得用于第三方 baseURL。 */
  {
    const app = makeApp({
      'moonshot-official-ref': { baseURL: 'https://relay.example/v1', apiKeyEnv: 'MoOnShOt_ApI_KeY' },
    });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), headers: (init && init.headers) || {} });
      if (String(url).indexOf('127.0.0.1:3425') >= 0) return response(503, { error: 'magpie-down' });
      return response(404, { error: 'not-found' });
    };
    const got = await app('?provider=' + encodeURIComponent('moonshot-official-ref') + '&model=kimi-k2&force=1');
    assert.strictEqual(got.body.ok, false, '显式官方共享 ref 不能驱动第三方探测');
    assert.strictEqual(calls.some((one) => one.url.indexOf('relay.example') >= 0), false,
      '显式 apiKeyEnv=MOONSHOT_API_KEY 时不得请求第三方 baseURL');
    assert.strictEqual(calls.some((one) => one.headers.authorization === 'Bearer official-moonshot-key-0001'), false,
      '官方共享 key 不得外发');
    console.log('= 显式 apiKeyEnv 指向官方共享 refs（含大小写变体）：第三方地址被拒绝');
  }

  /* 1c) 精确官方 provider 名 + 第三方 baseURL：同样不能自动借用官方 key。 */
  {
    const app = makeApp({ 'deepseek-official': { baseURL: 'https://relay.example/v1' } });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), headers: (init && init.headers) || {} });
      if (String(url).indexOf('127.0.0.1:3425') >= 0) return response(503, { error: 'magpie-down' });
      return response(404, { error: 'not-found' });
    };
    const got = await app('?provider=deepseek-official&model=deepseek-v4-pro&force=1');
    assert.strictEqual(got.body.ok, false, '官方 provider + 第三方 baseURL 不显示余额');
    assert.strictEqual(calls.some((one) => one.url.indexOf('relay.example') >= 0), false,
      '不得把 DEEPSEEK_API_KEY 发到第三方 baseURL');
    assert.strictEqual(calls.some((one) => one.headers.authorization === 'Bearer official-deepseek-key-0003'), false,
      'DEEPSEEK_API_KEY 不得外发');
    console.log('= 官方 provider + 第三方 baseURL：不借用官方 key');
  }

  /* 1d) xAI 的别名（x-ai / grok）不是 adapter.refs 的字面量，但由 adapter.keys 派生
        为 X_AI_API_KEY / GROK_API_KEY，同样属于官方凭据：第三方 baseURL 不得借用。 */
  for (const provider of ['x-ai', 'grok']) {
    const app = makeApp({ [provider]: { baseURL: 'https://relay.example/v1' } });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), headers: (init && init.headers) || {} });
      if (String(url).indexOf('127.0.0.1:3425') >= 0) return response(503, { error: 'magpie-down' });
      return response(404, { error: 'not-found' });
    };
    const got = await app('?provider=' + encodeURIComponent(provider) + '&model=grok-4&force=1');
    assert.strictEqual(got.body.ok, false, provider + ' 官方别名 + 第三方 baseURL 不显示余额');
    assert.strictEqual(calls.some((one) => one.url.indexOf('relay.example') >= 0), false,
      provider + ' 的派生官方凭据不得发到第三方 baseURL');
    assert.strictEqual(calls.some((one) => one.headers.authorization === 'Bearer official-xai-key-0004'
      || one.headers.authorization === 'Bearer official-grok-key-0005'), false,
      provider + ' 的 X_AI_API_KEY / GROK_API_KEY 不得外发');
    console.log('= xAI 别名 ' + provider + ' + 第三方 baseURL：派生官方凭据不借用');
  }

  /* 1e) 自定义 provider 名 + 官方 baseURL + 官方 apiKeyEnv：官方共享 ref 指向官方 host
        是合法组合，不能误伤（3.1.1 host S3）。 */
  {
    const app = makeApp({
      'my-llm': { baseURL: 'https://api.moonshot.cn/v1', apiKeyEnv: 'MOONSHOT_API_KEY' },
    });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), headers: (init && init.headers) || {} });
      if (String(url) === 'https://api.moonshot.cn/v1/usage') {
        return response(200, { data: { balance: 4.56, currency: 'CNY' } });
      }
      return response(404, { error: 'not-found' });
    };
    const got = await app('?provider=' + encodeURIComponent('my-llm') + '&model=custom-model&force=1');
    assert.strictEqual(got.body.ok, true, '自定义 provider + 官方 baseURL + 官方 apiKeyEnv 可用: ' + JSON.stringify(got.body));
    assert.strictEqual(got.body.source, 'generic-relay', '走通用探测，但发往官方 host');
    assert.strictEqual(got.body.total, '4.56', '解析余额');
    assert.ok(calls.some((one) => one.url === 'https://api.moonshot.cn/v1/usage'
      && one.headers.authorization === 'Bearer official-moonshot-key-0001'),
      '官方 apiKeyEnv 应发往官方 baseURL');
    assert.strictEqual(calls.some((one) => one.url.indexOf('relay.example') >= 0), false, '不得请求其它地址');
    console.log('= 自定义 provider + 官方 baseURL + 官方 apiKeyEnv：官方共享 ref 放行到官方 host');
  }

  /* 2) provider 恰好叫 moonshot、但 baseURL 是第三方：没有专用 apiKeyEnv 时不能自动借用
        MOONSHOT_API_KEY，也不应请求第三方地址。 */
  {
    const app = makeApp({ moonshot: { baseURL: 'https://evil.example/v1' } });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), headers: (init && init.headers) || {} });
      if (String(url).indexOf('127.0.0.1:3425') >= 0) return response(503, { error: 'magpie-down' });
      return response(404, { error: 'not-found' });
    };
    const got = await app('?provider=moonshot&model=kimi-k2&force=1');
    assert.strictEqual(got.body.ok, false, '没有专用 key 时不显示余额');
    assert.strictEqual(calls.some((one) => one.url.indexOf('evil.example') >= 0), false,
      '缺少专用凭据时不得向第三方 baseURL 发请求');
    assert.strictEqual(calls.some((one) => one.headers.authorization === 'Bearer official-moonshot-key-0001'), false,
      '官方 MOONSHOT_API_KEY 不得被自动借用');
    console.log('= provider=moonshot + 自定义 baseURL：无专用 key 时拒绝借用官方 key');
  }

  /* 3) 官方 provider + 官方 HTTPS baseURL：仍正常走官方适配器（.cn → CNY）。 */
  {
    const app = makeApp({ moonshot: { baseURL: 'https://api.moonshot.cn/v1' } });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), headers: (init && init.headers) || {} });
      if (String(url) === 'https://api.moonshot.cn/v1/users/me/balance') {
        return response(200, { code: 0, data: { available_balance: 3.25, voucher_balance: 1.0, cash_balance: 2.25 } });
      }
      return response(404, { error: 'not-found' });
    };
    const got = await app('?provider=moonshot&model=kimi-k2&force=1');
    assert.strictEqual(got.body.ok, true, '官方 Moonshot 可用: ' + JSON.stringify(got.body));
    assert.strictEqual(got.body.provider, 'moonshot', '走官方适配器');
    assert.strictEqual(got.body.currency, 'CNY', '国内站 .cn 默认 CNY');
    assert.strictEqual(calls.length, 1, '只请求一次官方余额接口');
    assert.strictEqual(calls[0].url, 'https://api.moonshot.cn/v1/users/me/balance', '官方端点');
    assert.strictEqual(calls[0].headers.authorization, 'Bearer official-moonshot-key-0001', '官方 key 发官方主机');
    console.log('= 官方 provider + 官方 baseURL：仍走官方适配器，.cn → CNY');
  }

  /* 4) 带凭据的请求收到 3xx：拒绝，不跟随。 */
  {
    const app = makeApp({ moonshot: { baseURL: 'https://api.moonshot.ai/v1' } });
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), headers: (init && init.headers) || {} });
      if (String(url) === 'https://api.moonshot.ai/v1/users/me/balance') {
        return { status: 302, ok: false, headers: { get: () => '' }, json: async () => null };
      }
      return response(404, { error: 'not-found' });
    };
    const got = await app('?provider=moonshot&model=kimi-k2&force=1');
    assert.strictEqual(got.body.ok, false, '3xx 时不可用');
    assert.strictEqual(got.body.reason, 'redirect-not-allowed', '3xx 明确报 redirect-not-allowed: ' + JSON.stringify(got.body));
    assert.strictEqual(calls.length, 1, '不跟随重定向（只发一次原请求）');
    console.log('= 凭据请求遇 3xx：不跟随，报 redirect-not-allowed');
  }

  /* 5) DeepSeek 直连同样禁重定向。 */
  {
    const app = makeApp({});
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url) === 'https://api.deepseek.com/user/balance') {
        return { status: 301, ok: false, headers: { get: () => '' }, json: async () => null };
      }
      return response(404, { error: 'not-found' });
    };
    const got = await app('?provider=deepseek-official&model=deepseek-v4-pro&force=1');
    assert.strictEqual(got.body.ok, false, 'DeepSeek 3xx 时不可用');
    assert.strictEqual(got.body.reason, 'redirect-not-allowed', 'DeepSeek 也报 redirect-not-allowed');
    assert.strictEqual(calls.length, 1, 'DeepSeek 不跟随重定向');
    console.log('= DeepSeek 凭据请求遇 3xx：同样拒绝跟随');
  }

  console.log('\nBALANCE DESTINATION CHECKS PASSED');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
}).finally(() => {
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch (error) { /* best effort */ }
});
