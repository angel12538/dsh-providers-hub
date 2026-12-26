/**
 * 千问办公（qwenwork / qwenworkintl）接线守卫（Task 9B Step 6）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer, type RequestListener, type Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { descriptorOf, creditCapabilitiesOf } from '../../src/provider-registry.js'
import { providerOfAccountRef } from '../../src/jet-hub-store.js'
import { createProviderCredits } from '../../src/provider-credits.js'
import { createProviderOnboarding } from '../../src/provider-onboarding.js'
import { QWENWORK, QWENWORKINTL, type QwenworkProduct } from '../../src/qwenwork-product.js'
import { exchangeQwenworkPat, refreshQwenworkCredential } from '../../src/qwenwork-oauth.js'
import { QwenworkAuth } from '../../src/qwenwork-auth.js'
import { QwenworkMaasSessionBroker } from '../../src/qwenwork-maas.js'
import { QwenworkAdapter } from '../../src/qwenwork-adapter.js'
import { closeAllChannelTransports } from '../../src/channel-http-client.js'
import { isProxySupportedChannel, loadNetworkConfig, PROXY_SUPPORTED_CHANNELS, resolveEffectiveProxy, setActiveNetworkConfig } from '../../src/network-config.js'
import { jetHubAuthsCallKeys } from '../helpers/jet-hub-auths.js'

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
const indexSrc = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8')
const rpcSrc = readFileSync(join(SRC_DIR, 'jet-hub-rpc.ts'), 'utf8')
const aggSrc = readFileSync(join(SRC_DIR, 'aggregate-adapter.ts'), 'utf8')

describe('★ registry 声明', () => {
  for (const id of ['qwenwork', 'qwenworkintl']) {
    it(id + ' 在 PROVIDER_REGISTRY 且 channel:true', () => {
      const d = descriptorOf(id)
      expect(d).toBeDefined()
      expect(d?.channel).toBe(true)
      expect(d?.id).toMatch(/^[a-z]+$/)
    })
    it(id + ' 能力位：dailyCheckin=false、onboardingTasks=true、balance=true', () => {
      const d = descriptorOf(id)
      expect(d?.credits.dailyCheckin).toBe(false)
      expect(d?.credits.onboardingTasks).toBe(true)
      expect(d?.credits.balance).toBe(true)
      expect(creditCapabilitiesOf()[id]?.dailyCheckin).toBe(false)
    })
  }
})

describe('★ 账号 ref 前缀映射', () => {
  it('QWENWORK_ACCOUNT_X / QWENWORKINTL_ACCOUNT_X 映射回各自 provider', () => {
    expect(providerOfAccountRef('QWENWORK_ACCOUNT_ABCDEF')).toBe('qwenwork')
    expect(providerOfAccountRef('QWENWORKINTL_ACCOUNT_ABCDEF')).toBe('qwenworkintl')
  })
})

describe('★ 聚合通道与表项', () => {
  it('AGGREGATE_CHANNELS 含两个 id', () => {
    expect(aggSrc).toMatch(/'qwenwork'\s*,\s*'qwenworkintl'|"qwenwork"\s*,\s*"qwenworkintl"/)
  })
  it('createProviderCredits 表含两个 key', () => {
    const credits = createProviderCredits({} as never)
    expect(credits.qwenwork).toBeDefined()
    expect(credits.qwenworkintl).toBeDefined()
  })
  it('createProviderOnboarding 表含两个 key', () => {
    const onboarding = createProviderOnboarding()
    expect(onboarding.qwenwork).toBeDefined()
    expect(onboarding.qwenworkintl).toBeDefined()
  })
})

describe('★ index.ts / jet-hub-rpc.ts 接线', () => {
  it('index.ts 注册 QwenworkAuth 与 registerQwenworkLlm 两站', () => {
    expect(indexSrc).toMatch(/new QwenworkAuth\(ctx, \{ product: QWENWORK \}\)/)
    expect(indexSrc).toMatch(/new QwenworkAuth\(ctx, \{ product: QWENWORKINTL \}\)/)
    expect(indexSrc).toMatch(/registerQwenworkLlm\(/)
  })
  it('auths 命名对象含 qwenwork 与 qwenworkintl 键', () => {
    const keys = Object.keys(jetHubAuthsCallKeys(indexSrc))
    expect(keys).toContain('qwenwork')
    expect(keys).toContain('qwenworkintl')
  })
  it('account.create 有千问分支，SELF_HEAL_REFRESHABLE_PROVIDERS 含两 id', () => {
    expect(rpcSrc).toMatch(/provider === QWENWORK\.id \|\| provider === QWENWORKINTL\.id/)
    expect(rpcSrc).toMatch(/SELF_HEAL_REFRESHABLE_PROVIDERS[\s\S]{0,600}QWENWORK\.id/)
  })
})

describe('★ qwenworkintl 三级代理接入与全链路隔离连接池', () => {
  const servers: Server[] = []

  async function startProxy(handler: RequestListener): Promise<{ url: string }> {
    const server = createServer(handler)
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    if (typeof addr !== 'object' || addr === null) throw new Error('proxy server address unavailable')
    return { url: `http://127.0.0.1:${addr.port}` }
  }

  afterEach(async () => {
    await closeAllChannelTransports(50)
    setActiveNetworkConfig(undefined)
    while (servers.length > 0) {
      const s = servers.pop()!
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
  })

  it('白名单包含 qwenworkintl 且排除国内站 qwenwork；三级优先级（账号 > 渠道 > 全局）生效', () => {
    expect(PROXY_SUPPORTED_CHANNELS).toContain('qwenworkintl')
    expect(isProxySupportedChannel('qwenworkintl')).toBe(true)
    expect(isProxySupportedChannel('qwenwork')).toBe(false)

    const cfg = loadNetworkConfig({
      env: {
        C2A_PROXY_DEFAULT: 'http://10.0.0.1:8000',
        C2A_PROXY_QWENWORKINTL: 'http://10.0.0.2:8002',
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACC_1: 'http://10.0.0.3:8003',
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACC_DIRECT: 'direct',
      },
    })

    const rAcc = resolveEffectiveProxy(cfg, 'qwenworkintl', 'acc-1', { targetUrl: 'https://gateway.qwenwork.ai/api/desktop-sessions' })
    expect(rAcc.mode).toBe('proxy')
    expect(rAcc.source).toBe('account')
    if (rAcc.mode === 'proxy') expect(rAcc.proxy.url).toBe('http://10.0.0.3:8003')

    const rDirect = resolveEffectiveProxy(cfg, 'qwenworkintl', 'acc-direct', { targetUrl: 'https://gateway.qwenwork.ai/api/desktop-sessions' })
    expect(rDirect).toEqual({ mode: 'direct', source: 'account', forcedDirect: true })

    const rChannel = resolveEffectiveProxy(cfg, 'qwenworkintl', 'acc-other', { targetUrl: 'https://gateway.qwenwork.ai/api/desktop-sessions' })
    expect(rChannel.mode).toBe('proxy')
    expect(rChannel.source).toBe('channel')
    if (rChannel.mode === 'proxy') expect(rChannel.proxy.url).toBe('http://10.0.0.2:8002')

    const rCn = resolveEffectiveProxy(cfg, 'qwenwork', 'acc-1', { targetUrl: 'https://gateway.qwenwork.cn/api/desktop-sessions' })
    expect(rCn).toEqual({ mode: 'direct', source: 'none', forcedDirect: false })
  })

  it('PAT 兑换、凭据续期、MaaS Broker 与 Adapter 缺省 fetcher 均走 qwenworkintl 渠道代理', async () => {
    const proxiedUrls: string[] = []
    const proxy = await startProxy((req, res) => {
      const target = req.url ?? ''
      proxiedUrls.push(target)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (target.includes('/api/v1/jobToken/exchange') || target.includes('/api/v1/deviceToken/refresh')) {
        res.end(JSON.stringify({ data: { device_token: 't1-proxied', refresh_token: 'rt-2', expires_in: 3600 } }))
        return
      }
      if (target.includes('/api/desktop-sessions')) {
        res.end(JSON.stringify({ access_token: 't2-proxied', base_url: 'http://maas.qwenwork.invalid', ttl_ms: 3600_000 }))
        return
      }
      if (target.includes('/api/desktop/chat-modes')) {
        res.end(JSON.stringify({ catalog: [{ key: 'flash', display_name: 'Flash', format: 'openai/chat-completions', enable: true }] }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    })

    setActiveNetworkConfig(loadNetworkConfig({ env: { C2A_PROXY_QWENWORKINTL: proxy.url } }))
    const httpIntlProduct: QwenworkProduct = {
      ...QWENWORKINTL,
      origin: 'http://qwenwork.invalid',
      gatewayBaseUrl: 'http://gateway.qwenwork.invalid',
    }

    const patCred = await exchangeQwenworkPat(httpIntlProduct, 'pat-demo')
    expect(patCred.access_token).toBe('t1-proxied')

    const refreshed = await refreshQwenworkCredential(httpIntlProduct, patCred)
    expect(refreshed.access_token).toBe('t1-proxied')

    const broker = new QwenworkMaasSessionBroker({
      product: httpIntlProduct,
      getHostToken: async () => ({ token: 't1-proxied', accountKey: 'acct-1', endpoint: httpIntlProduct.gatewayBaseUrl }),
    })
    const session = await broker.resolve('sess-1')
    expect(session.accessToken).toBe('t2-proxied')

    const adapter = new QwenworkAdapter({
      product: httpIntlProduct,
      getAccessToken: async () => 't1-proxied',
    })
    const models = await adapter.listModels(httpIntlProduct.id)
    expect(models.some((m) => m.id === 'flash')).toBe(true)

    expect(proxiedUrls.some((u) => u.includes('/api/v1/jobToken/exchange'))).toBe(true)
    expect(proxiedUrls.some((u) => u.includes('/api/v1/deviceToken/refresh'))).toBe(true)
    expect(proxiedUrls.some((u) => u.includes('/api/desktop-sessions'))).toBe(true)
    expect(proxiedUrls.some((u) => u.includes('/api/desktop/chat-modes'))).toBe(true)
  })

  it('QwenworkAuth 与账号级代理覆盖（账号 > 渠道）在 PAT、续期、目录与 MaaS 路径全链路生效', async () => {
    const channelHits: string[] = []
    const accountHits: string[] = []
    const makeHandler = (log: string[]): RequestListener => (req, res) => {
      const target = req.url ?? ''
      log.push(target)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (target.includes('/api/v1/jobToken/exchange') || target.includes('/api/v1/deviceToken/refresh')) {
        res.end(JSON.stringify({ data: { device_token: 't1-auth-proxied', refresh_token: 'rt-auth', expires_in: 3600 } }))
        return
      }
      if (target.includes('/api/desktop-sessions')) {
        res.end(JSON.stringify({ access_token: 't2-auth-proxied', base_url: 'http://maas.qwenwork.invalid', ttl_ms: 3600_000 }))
        return
      }
      if (target.includes('/api/desktop/chat-modes')) {
        res.end(JSON.stringify({ catalog: [{ key: 'pro', display_name: 'Pro', format: 'openai/chat-completions', enable: true }] }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    }
    const channelProxy = await startProxy(makeHandler(channelHits))
    const accountProxy = await startProxy(makeHandler(accountHits))

    setActiveNetworkConfig(loadNetworkConfig({
      env: {
        C2A_PROXY_QWENWORKINTL: channelProxy.url,
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACCT_1: accountProxy.url,
      },
    }))

    const httpIntlProduct: QwenworkProduct = {
      ...QWENWORKINTL,
      origin: 'http://qwenwork.invalid',
      gatewayBaseUrl: 'http://gateway.qwenwork.invalid',
    }
    const kv = new Map<string, string>()
    const ctx = new Context()
    const auth = new QwenworkAuth(ctx, {
      product: httpIntlProduct,
      store: {
        resolve: async (ref) => {
          const v = kv.get(String(ref))
          return v === undefined ? undefined : { value: v }
        },
        set: async (ref, value) => { kv.set(String(ref), value) },
        unset: async (ref) => { kv.delete(String(ref)) },
      },
      warnImpl: () => {},
    })
    try {
      const fakePool = {
        listAccountsByProvider: () => [{ id: 'acct-1', credentialRef: 'QWENWORKINTL_ACCOUNT_ACCT1' }],
        updateAccount: async () => {},
        addAccount: async () => {},
      } as never

      const cred = await auth.loginWithPat('pat-auth', { accountId: 'acct-1', refName: 'QWENWORKINTL_ACCOUNT_ACCT1' })
      expect(cred.access_token).toBe('t1-auth-proxied')
      await auth.refreshAccount('QWENWORKINTL_ACCOUNT_ACCT1', fakePool, 'acct-1', true)
      const models = await auth.fetchModels(fakePool)
      expect(models.some((m) => m.id === 'pro')).toBe(true)
      const maas = await auth.resolveMaasSession('sess-auth', 'acct-1')
      expect(maas.accessToken).toBe('t2-auth-proxied')

      expect(accountHits.some((u) => u.includes('/api/v1/jobToken/exchange'))).toBe(true)
      expect(accountHits.some((u) => u.includes('/api/v1/deviceToken/refresh'))).toBe(true)
      expect(accountHits.some((u) => u.includes('/api/desktop/chat-modes'))).toBe(true)
      expect(accountHits.some((u) => u.includes('/api/desktop-sessions'))).toBe(true)
      expect(channelHits).toEqual([])
    } finally {
      auth.stop()
    }
  })
})
