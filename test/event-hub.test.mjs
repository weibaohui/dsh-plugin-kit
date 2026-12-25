/**
 * dsh-plugin-kit 离线测试：共享事件推送枢纽（ensureHostHub + 客户端总线）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const Kit = (await import('../src/index.js')).default ?? (await import('../src/index.js'))

function makeCtx(opts = {}) {
  const provided = {}
  const routes = []
  const upgrades = []
  return {
    provided,
    routes,
    upgrades,
    provide: (name, value) => { provided[name] = value },
    get: (name) => provided[name],
    webServer: {
      register: (route) => { routes.push(route); return () => {} },
      registerUpgrade: (route) => { upgrades.push(route); return () => {} },
    },
    connection: opts.connection || { requestRejection: () => ('rejectWith' in opts ? opts.rejectWith : undefined) },
    effect: (fn) => fn(),
  }
}

function sseReqRes() {
  const writes = []
  let code = null
  let headers = null
  let ended = null
  const res = {
    writeHead: (c, h) => { code = c; headers = h || null },
    write: (chunk) => { writes.push(chunk) },
    end: (chunk) => { ended = chunk ?? '' },
    on: () => {},
    status: () => code,
    headers: () => headers,
    ended: () => ended,
    json: () => {
      try { return JSON.parse(ended) } catch { return undefined }
    },
  }
  const req = {
    method: 'GET',
    url: '/dsh-event-hub/api/stream',
    on: (ev, cb) => { if (ev === 'close') setImmediate(cb) },
  }
  return { req, res, writes }
}

function fakeSocket() {
  const record = { writes: [], ended: null, destroyed: false }
  return {
    record,
    write: (chunk) => { record.writes.push(String(chunk)) },
    end: (chunk) => { record.ended = String(chunk ?? ''); record.writes.push(String(chunk ?? '')) },
    destroy: () => { record.destroyed = true },
  }
}

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

function parseUpgradeStatus(socket) {
  const raw = socket.record.ended ?? socket.record.writes.join('')
  const match = /^HTTP\/1\.1 (\d{3}) /.exec(raw)
  return { status: match ? Number(match[1]) : null, raw }
}

async function waitMicrotasks() {
  await new Promise((resolve) => setImmediate(resolve))
}

test('ensureHostHub：首个调用注册 SSE+ws 路由与服务，后续调用复用单例', () => {
  const ctx = makeCtx()
  const a = Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const b = Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  assert.equal(a, b, '同一 ctx 协调出单例')
  assert.equal(ctx.routes.length, 1, '一条 SSE 回退路由')
  assert.equal(ctx.upgrades.length, 1, '一条 ws 主通道路由')
  assert.equal(ctx.routes[0].auth, 'required', 'SSE 路由声明 auth: required')
  assert.equal(ctx.upgrades[0].auth, 'required', 'upgrade 路由声明 auth: required')
  assert.equal(ctx.upgrades[0].path, '/dsh-event-hub/ws')
  assert.equal(ctx.provided['dsh-event-hub'], a, '服务已 provide')
  assert.equal(Kit.EVENT_HUB_ROUTE, '/dsh-event-hub/api/stream')
  assert.equal(Kit.EVENT_HUB_WS_PATH, '/dsh-event-hub/ws')
})

test('publish → SSE 订阅者按序收到 {seq, plugin, data} 帧', () => {
  const ctx = makeCtx()
  const hub = Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const { req, res, writes } = sseReqRes()
  const handled = ctx.routes[0].handler(req, res)
  if (handled && typeof handled.catch === 'function') handled.catch(() => {})

  hub.publish('dsh-fireworks', { category: 'turn', magnitude: 0.5 })
  hub.publish('dsh-kite', { activity: 0.8 })

  const frames = writes.filter((w) => w.startsWith('data: ')).map((w) => JSON.parse(w.slice(6)))
  assert.equal(frames.length, 2)
  assert.equal(frames[0].plugin, 'dsh-fireworks')
  assert.deepEqual(frames[0].data, { category: 'turn', magnitude: 0.5 })
  assert.equal(frames[1].plugin, 'dsh-kite')
  assert.ok(frames[1].seq > frames[0].seq, 'seq 单调递增')
})

test('信任栅栏：requestRejection 有值时以该状态码拒绝且不写流', () => {
  const ctx = makeCtx({ rejectWith: 401 })
  const hub = Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const { req, res, writes } = sseReqRes()
  const handled = ctx.routes[0].handler(req, res)
  if (handled && typeof handled.catch === 'function') handled.catch(() => {})
  assert.equal(res.status(), 401)
  assert.equal(writes.length, 0, '拒绝时不写任何流数据')
})

test('无 webServer 时返回 null 而不抛错（独立降级）', () => {
  const ctx = makeCtx({ webServerFail: true })
  const hub = Kit.ensureHostHub(ctx, {})
  assert.equal(hub, null)
})

test('新宿主：owner peer 放行 SSE，绝不触碰 connection 鉴权 API', async () => {
  const authCalls = { requestRejection: 0, admit: 0 }
  const ctx = makeCtx({
    connection: {
      requestRejection: () => { authCalls.requestRejection += 1; return 401 },
      admit: () => { authCalls.admit += 1; return 403 },
    },
  })
  const hub = Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const { req, res, writes } = sseReqRes()
  await ctx.routes[0].handler(req, res, ownerPeer())
  assert.equal(res.status(), 200)
  assert.equal(authCalls.requestRejection, 0, '新宿主不调用 requestRejection')
  assert.equal(authCalls.admit, 0, '新宿主不调用 admit')
  hub.publish('dsh-kite', { activity: 0.4 })
  const frames = writes.filter((w) => w.startsWith('data: ')).map((w) => JSON.parse(w.slice(6)))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].plugin, 'dsh-kite')
})

test('新宿主：无 peer / null / 非对象 / 非 owner → 403 JSON，且不写 SSE 流', async () => {
  const ctx = makeCtx()
  Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const cases = [
    ['undefined', undefined],
    ['null', null],
    ['number', 42],
    ['no principal', {}],
    ['principal null', { principal: null }],
    ['user', { principal: { kind: 'user' } }],
    ['guest', { principal: { kind: 'guest' } }],
  ]
  for (const [label, peer] of cases) {
    const { req, res, writes } = sseReqRes()
    await ctx.routes[0].handler(req, res, peer)
    assert.equal(res.status(), 403, `${label}: 403`)
    assert.equal(writes.length, 0, `${label}: 不写流`)
    const body = res.json()
    assert.ok(body && typeof body.error === 'string' && body.error !== '', `${label}: 非空 JSON error`)
    assert.match(res.headers()['content-type'], /application\/json/i)
    assert.equal(res.headers()['cache-control'], 'no-store')
  }
})

test('新宿主：已中止 owner peer → 401 JSON', async () => {
  const ctx = makeCtx()
  Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const { req, res } = sseReqRes()
  await ctx.routes[0].handler(req, res, { principal: { kind: 'owner' }, signal: AbortSignal.abort() })
  assert.equal(res.status(), 401)
  assert.match(res.json().error, /unauthorized|no longer active/i)
  assert.equal(res.headers()['cache-control'], 'no-store')
})

test('新宿主：peer.principal / peer.signal getter 抛错 → fail-closed 403 JSON', async () => {
  const ctx = makeCtx()
  Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const peers = [
    { get principal() { throw new Error('principal getter exploded') } },
    { principal: { kind: 'owner' }, get signal() { throw new Error('signal getter exploded') } },
  ]
  for (const peer of peers) {
    const { req, res } = sseReqRes()
    await ctx.routes[0].handler(req, res, peer)
    assert.equal(res.status(), 403)
    assert.ok(res.json() && res.json().error, '非空 JSON error')
  }
})

test('新宿主：connection getter 抛错不影响 owner peer 通道', async () => {
  const ctx = makeCtx()
  let reads = 0
  const opts = {
    get webServer() { return ctx.webServer },
    get connection() { reads += 1; if (reads > 1) throw new Error('connection getter exploded'); return ctx.connection },
  }
  Kit.ensureHostHub(ctx, opts)
  const { req, res } = sseReqRes()
  await ctx.routes[0].handler(req, res, ownerPeer())
  assert.equal(res.status(), 200)
  assert.equal(reads, 1, '新宿主路径不再读取 connection')
})

test('旧宿主：401/403/503 回退 requestRejection 且返回非空 JSON', async () => {
  for (const status of [401, 403, 503]) {
    const ctx = makeCtx({ rejectWith: status })
    Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
    const { req, res } = sseReqRes()
    await ctx.routes[0].handler(req, res)
    assert.equal(res.status(), status)
    assert.ok(res.json() && typeof res.json().error === 'string' && res.json().error !== '')
    assert.equal(res.headers()['cache-control'], 'no-store')
  }
})

test('旧宿主：合法状态码边界 400/599 保留，null 属于非法值回落 403', async () => {
  for (const status of [400, 599]) {
    const ctx = makeCtx({ rejectWith: status })
    Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
    const { req, res } = sseReqRes()
    await ctx.routes[0].handler(req, res)
    assert.equal(res.status(), status)
    assert.ok(res.json().error)
  }
})

test('旧宿主：非法 rejection 值回落 403，放行时沿用 SSE', async () => {
  for (const bad of [null, true, '401', 200, 399, 600, NaN]) {
    const ctx = makeCtx({ rejectWith: bad })
    Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
    const { req, res } = sseReqRes()
    await ctx.routes[0].handler(req, res)
    assert.equal(res.status(), 403, `rejection=${String(bad)}`)
    assert.ok(res.json().error)
  }
  const ctx = makeCtx()
  Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const { req, res } = sseReqRes()
  await ctx.routes[0].handler(req, res)
  assert.equal(res.status(), 200)
})

test('旧宿主：只有 admit() 或鉴权调用/属性读取抛错 → fail-closed 403 JSON', async () => {
  const cases = [
    ['admit only', { admit: () => undefined }],
    ['requestRejection getter', { get requestRejection() { throw new Error('getter') } }],
    ['admit getter', { requestRejection: 'not-a-function', get admit() { throw new Error('getter') } }],
    ['requestRejection throws', { requestRejection: () => { throw new Error('boom') } }],
  ]
  for (const [label, connection] of cases) {
    const ctx = makeCtx({ connection })
    Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection })
    const { req, res } = sseReqRes()
    await ctx.routes[0].handler(req, res)
    assert.equal(res.status(), 403, label)
    assert.ok(res.json().error, `${label}: 非空 JSON error`)
  }
  // 已是有效 connection，后续读取抛错也 fail-closed
  const ctx = makeCtx()
  let reads = 0
  const opts = {
    get webServer() { return ctx.webServer },
    get connection() { reads += 1; if (reads > 1) throw new Error('late getter'); return ctx.connection },
  }
  Kit.ensureHostHub(ctx, opts)
  const { req, res } = sseReqRes()
  await ctx.routes[0].handler(req, res)
  assert.equal(res.status(), 403)
  assert.ok(res.json().error)
})

test('旧宿主：requestRejection 保留 this receiver，无鉴权 API 的更早宿主放行', async () => {
  const ctx = makeCtx({
    connection: {
      allow: false,
      admit() { return this.allow ? undefined : 401 },
      requestRejection() { return this.admit() },
    },
  })
  Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const { req, res } = sseReqRes()
  await ctx.routes[0].handler(req, res)
  assert.equal(res.status(), 401, '保留 receiver（解构裸调用会 TypeError → 403）')

  const earlyCtx = makeCtx({ connection: {} })
  Kit.ensureHostHub(earlyCtx, { webServer: earlyCtx.webServer, connection: earlyCtx.connection })
  const early = sseReqRes()
  await earlyCtx.routes[0].handler(early.req, early.res)
  assert.equal(early.res.status(), 200, '更早宿主（无鉴权 API）放行')
})

test('upgrade 新宿主：无 peer / 非 owner → 写 401/403 响应后 destroy，不握手', async () => {
  const cases = [
    [undefined, 403],
    [{ principal: { kind: 'user' } }, 403],
    [{ principal: { kind: 'owner' }, signal: AbortSignal.abort() }, 401],
  ]
  for (const [peer, expected] of cases) {
    const ctx = makeCtx()
    Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
    const socket = fakeSocket()
    await ctx.upgrades[0].handler({ method: 'GET', url: '/dsh-event-hub/ws' }, socket, Buffer.alloc(0), peer)
    const { status, raw } = parseUpgradeStatus(socket)
    assert.equal(status, expected)
    assert.equal(socket.record.destroyed, true)
    assert.match(raw, /Content-Type: application\/json/i)
    assert.match(raw, /Cache-Control: no-store/i)
    assert.ok(/\{"error":"[^"]+"\}/.test(raw), '非空 JSON body')
  }
})

test('upgrade 旧宿主：requestRejection 拒绝 → 写响应并 destroy；放行不销毁', async () => {
  const rejectedCtx = makeCtx({ rejectWith: 403 })
  Kit.ensureHostHub(rejectedCtx, { webServer: rejectedCtx.webServer, connection: rejectedCtx.connection })
  const rejected = fakeSocket()
  rejectedCtx.upgrades[0].handler({ method: 'GET', url: '/dsh-event-hub/ws' }, rejected, Buffer.alloc(0))
  assert.equal(parseUpgradeStatus(rejected).status, 403)
  assert.equal(rejected.record.destroyed, true)

  const ctx = makeCtx()
  Kit.ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
  const allowed = fakeSocket()
  ctx.upgrades[0].handler({ method: 'GET', url: '/dsh-event-hub/ws' }, allowed, Buffer.alloc(0))
  await waitMicrotasks()
  assert.equal(parseUpgradeStatus(allowed).status, null, '放行时不写 401/403 响应')
  assert.equal(allowed.record.writes.length, 0, '放行时无 HTTP 拒绝输出')
})

test('opts.connection 缺失/为 null/getter 抛错：返回 null 而不抛出', () => {
  const ctx = makeCtx()
  const throwingOpts = {
    get webServer() { return ctx.webServer },
    get connection() { throw new Error('connection getter exploded') },
  }
  const hub = Kit.ensureHostHub(ctx, throwingOpts)
  assert.equal(hub, null)
  const missing = Kit.ensureHostHub(makeCtx(), { webServer: ctx.webServer })
  assert.equal(missing, null)
  const nulled = Kit.ensureHostHub(makeCtx(), { webServer: ctx.webServer, connection: null })
  assert.equal(nulled, null)
})

test('client/source.js：ws 优先、单连接、按插件名分发、可取消', () => {
  const sockets = []
  globalThis.window = {}
  globalThis.location = { protocol: 'https:', host: 'localhost:19843' }
  globalThis.WebSocket = class {
    constructor(url) { this.url = url; this.readyState = 1; sockets.push(this) }
    close() { this.readyState = 3 }
    send() {}
  }
  globalThis.EventSource = class {
    constructor(url) { this.url = url; this.readyState = 1 }
    close() {}
  }

  const source = readFileSync(fileURLToPath(new URL('../client/source.js', import.meta.url)), 'utf8')
  const PluginKit = new Function(`${source}; return PluginKit;`)()

  const seen = []
  const off1 = PluginKit.connectEvents('dsh-fireworks', (d) => seen.push(['fw', d]))
  const off2 = PluginKit.connectEvents('dsh-kite', (d) => seen.push(['kite', d]))
  assert.equal(sockets.length, 1, '两个消费者只创建一条 WebSocket')
  assert.equal(sockets[0].url, 'wss://localhost:19843/dsh-event-hub/ws')

  const dispatch = (frame) => sockets[0].onmessage({ data: JSON.stringify(frame) })
  dispatch({ seq: 1, plugin: 'dsh-fireworks', data: { category: 'turn' } })
  dispatch({ seq: 2, plugin: 'dsh-kite', data: { activity: 0.9 } })
  dispatch({ seq: 3, plugin: 'dsh-other', data: { x: 1 } })
  assert.deepEqual(seen, [['fw', { category: 'turn' }], ['kite', { activity: 0.9 }]])

  off1()
  dispatch({ seq: 4, plugin: 'dsh-fireworks', data: { category: 'tool' } })
  assert.equal(seen.filter((s) => s[0] === 'fw').length, 1, '取消订阅后不再收到')
  off2()
  delete globalThis.window
  delete globalThis.location
  delete globalThis.WebSocket
  delete globalThis.EventSource
})
