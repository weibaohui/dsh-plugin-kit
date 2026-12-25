'use strict'

/**
 * @weibaohui/dsh-plugin-kit — host half.
 *
 * createShareRunJob：把一段提示词交给一个真实 agent 会话执行（分享/提交类
 * 动作的通用执行器）。优先使用同进程 agents 服务（输出流式可见）；服务缺失
 * 的组合降级为 headless spawn（`<binary> --profile headless <prompt>`，cwd
 * 为目标目录）。30 分钟超时 + 输出尾部截断，job 状态由调用方轮询。
 */

const { spawn } = require('node:child_process')

const SHARE_RUN_TIMEOUT_MS = 30 * 60 * 1000
const SHARE_RUN_OUTPUT_CAP = 256 * 1024

function createShareRunJob({ binary = 'dsh', prompt, dir, jobs, logger, services }) {
  const id = 'sr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  const job = { id, status: 'running', startedAt: new Date().toISOString(), dir, promptHead: String(prompt || '').slice(0, 80), output: '', code: null }
  jobs.set(id, job)
  if (services && services.agents && services.agentDefaultModel) {
    runShareInProcess(services, { prompt, dir, job, logger })
      .catch(e => { job.status = 'error'; job.output = (job.output + '\n' + String(e && e.message)).slice(-SHARE_RUN_OUTPUT_CAP) })
    return job
  }
  let child
  try {
    child = spawn(binary, ['--profile', 'headless', prompt], { cwd: dir })
  } catch (e) {
    job.status = 'error'
    job.output = String(e && e.message)
    return job
  }
  const append = (chunk) => {
    job.output = (job.output + String(chunk)).slice(-SHARE_RUN_OUTPUT_CAP)
  }
  child.stdout && child.stdout.on('data', append)
  child.stderr && child.stderr.on('data', append)
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL') } catch {}
    job.status = 'error'
    job.output += '\n[killed: timeout]'
  }, SHARE_RUN_TIMEOUT_MS)
  if (typeof timer.unref === 'function') timer.unref()
  child.on('error', (e) => { clearTimeout(timer); job.status = 'error'; append('\n' + String(e && e.message)) })
  child.on('close', (code) => {
    clearTimeout(timer)
    job.status = code === 0 ? 'done' : 'failed'
    job.code = code
    logger.info && logger.info(`dsh-plugin-kit: share run ${id} ${job.status} (code ${code})`)
  })
  return job
}

async function runShareInProcess(services, { prompt, dir, job, logger }) {
  const { randomUUID } = await import('node:crypto')
  const selection = services.agentDefaultModel.currentSelection()
  const sessionId = 'session-' + randomUUID()
  job.sessionId = sessionId
  const { agent } = await services.agents.create({
    sessionId,
    // 标准预设：不带显式选择会继承用户默认（如 Solo Thinking 只有 thinking/notify
    // 工具），读文件/调 API 都做不了
    meta: { cwd: dir, agentPreset: 'standard' },
    agentOptions: { provider: selection.provider, model: selection.model },
  })
  await agent.whenIdle()
  const firstSeq = agent.session.seq
  const seen = new Set()
  const liveLine = (text) => {
    job.output = (job.output + text).slice(-SHARE_RUN_OUTPUT_CAP)
  }
  // 事件数组防御性取用：spill/裁剪策略下形状可能变化，绝不让 pump 抛错拖垮任务。
  // dsh 0.1.2-rc.1 把会话事件数组从 session.events 改名为 session.log——log 优先、
  // events 兜底，兼容新旧宿主（缺失时 pump 与兜底提取都拿不到输出）。
  const eventList = () => {
    try {
      const s = agent.session
      if (Array.isArray(s.log)) return s.log
      if (Array.isArray(s.events)) return s.events
      return []
    } catch { return [] }
  }
  const pump = () => {
    for (const ev of eventList()) {
      if (ev.seq < firstSeq || seen.has(ev.seq)) continue
      seen.add(ev.seq)
      const d = ev.data || {}
      // 流式文本：text-delta 增量（block-assembler 形状）；'text' 整块为旧形状兜底。
      // reasoning-delta 刻意不进输出（输出=可见回答，不含思考流）。
      if (ev.type === 'assistant/chunk' && d.chunk && typeof d.chunk.text === 'string' && (d.chunk.type === 'text-delta' || d.chunk.type === 'text')) {
        liveLine(d.chunk.text)
      } else if (ev.type === 'tool/call') {
        liveLine('\n[tool] ' + String(d.name || '') + ' ')
      }
    }
  }
  const timer = setInterval(pump, 300)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    agent.followup({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })
    await agent.whenIdle()
  } finally {
    clearInterval(timer)
    pump()
  }
  // 兜底：流式全程未捕获到文本时（事件形状漂移、spill 裁剪等），从最终 assistant
  // 消息的 content 块提取可见文本全文——宁可慢一次拼接，也不交回空输出
  if (String(job.output).trim() === '') {
    try {
      const list = eventList()
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const ev = list[i]
        const msg = ev && ev.type === 'assistant/message' && ev.data ? ev.data.message : undefined
        if (msg && msg.role === 'assistant' && Array.isArray(msg.content)) {
          const text = msg.content
            .filter((b) => b && (b.type === 'text' || b.type === undefined) && typeof b.text === 'string')
            .map((b) => b.text)
            .join('')
          if (text.trim() !== '') { job.output = text.slice(-SHARE_RUN_OUTPUT_CAP); break }
        }
      }
    } catch { /* 兜底失败保持原样 */ }
  }
  try { await services.sessions.flush(agent.session) } catch {}
  job.status = 'done'
  logger.info && logger.info(`dsh-plugin-kit: share run ${job.id} done`)
}

// ── 共享事件推送枢纽（宿主侧）──────────────────────────────────────────
// 解决：dsh web 网关是 HTTP/1.1，同源并发只有 ~6 条连接，每个插件自建
// 永久 SSE 会把预算占满、首页全部排队。第一个调用 ensureHostHub 的插件
// 成为「宿主」：注册唯一的共享事件通道并 provide 服务；后续调用者经
// ctx.get 拿到现成服务直接用。客户端 counterpart 见 client/source.js
// 的 PluginKit.connectEvents / ensureClientHub。
//
// 双通道：ws（registerUpgrade 官方接口，握手后豁免于 h1.1 连接预算）
// 为主、SSE 为回退（老客户端 bundle）。publish 双写，帧形状一致。
const EVENT_HUB_ROUTE = '/dsh-event-hub/api/stream'
const EVENT_HUB_WS_PATH = '/dsh-event-hub/ws'
const EVENT_HUB_SERVICE = 'dsh-event-hub'

// ── 宿主鉴权契约（dsh 0.3.x）────────────────────────────────────────────
// 0.3.x 移除 connection.requestRejection：webServer 按路由 auth:'required'
// 在进入 handler 前完成 Host/Origin + 凭据准入，并把准入的 Peer 作为末尾
// 参数传入（HTTP: (req, res, peer?)，upgrade: (req, socket, head, peer?)）。
// 旧宿主（<= 0.2.2）不传 peer，继续用 connection.requestRejection 兜底。
// 任何 getter/调用异常一律 fail-closed 403；拒绝响应始终是非空 JSON。
function normalizeAuthStatus(status) {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 403
}

function authErrorMessage(status) {
  if (status === 401) return 'unauthorized: connection trust check rejected the request'
  if (status === 503) return 'authentication unavailable: connection trust check failed'
  return 'forbidden: connection trust check rejected the request'
}

function sendAuthError(res, status, error) {
  const safe = normalizeAuthStatus(status)
  const message = typeof error === 'string' && error !== '' ? error : authErrorMessage(safe)
  try {
    res.writeHead(safe, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: message }))
  } catch { /* 客户端早断：响应写不回去就算了 */ }
}

function rejectUpgrade(socket, status, error) {
  const safe = normalizeAuthStatus(status)
  const message = typeof error === 'string' && error !== '' ? error : authErrorMessage(safe)
  const body = JSON.stringify({ error: message })
  const reason = safe === 401 ? 'Unauthorized' : safe === 503 ? 'Service Unavailable' : 'Forbidden'
  const head = [
    `HTTP/1.1 ${safe} ${reason}`,
    'Connection: close',
    'Cache-Control: no-store',
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    '',
  ].join('\r\n')
  const response = head + body
  try {
    if (socket && typeof socket.end === 'function') socket.end(response)
    else if (socket && typeof socket.write === 'function') socket.write(response)
  } catch { /* 写不回去也照样销毁 */ }
  try { if (socket && typeof socket.destroy === 'function') socket.destroy() } catch {}
}

function resolveHubAuthRejection(o, req, hasPeerArg, peer) {
  try {
    if (hasPeerArg) {
      if (peer === null || typeof peer !== 'object') {
        return { status: 403, error: 'forbidden: authenticated peer required' }
      }
      const principal = peer.principal
      if (principal === null || typeof principal !== 'object' || principal.kind !== 'owner') {
        return { status: 403, error: 'forbidden: owner access required' }
      }
      const signal = peer.signal
      if (signal !== undefined && signal !== null && signal.aborted === true) {
        return { status: 401, error: 'unauthorized: peer is no longer active' }
      }
      return undefined
    }
    let connection
    try {
      connection = o.connection
    } catch {
      return { status: 403, error: 'forbidden: connection trust check failed' }
    }
    if (connection === undefined || connection === null) return undefined
    // 保留 connection 作为 receiver 直接调用：旧宿主 service 方法依赖 this。
    if (typeof connection.requestRejection === 'function') {
      const rejection = connection.requestRejection(req)
      if (rejection === undefined || rejection === null) return undefined
      const status = normalizeAuthStatus(rejection)
      return { status, error: authErrorMessage(status) }
    }
    // 只有 admit() 的过渡宿主本应经 webServer 传入 peer；没有 peer 就 fail-closed。
    if (typeof connection.admit === 'function') {
      return { status: 403, error: 'forbidden: authenticated peer required' }
    }
    return undefined
  } catch {
    return { status: 403, error: 'forbidden: connection trust check failed' }
  }
}

/**
 * 取得（或创建）进程内唯一的枢纽服务。
 * @param ctx cordis 插件上下文（用于 provide/get）
 * @param opts { webServer, connection } 消费插件自己 inject 的服务
 * @returns { publish(plugin, data), subscriberCount(), dispose() } 或 null
 */
function ensureHostHub(ctx, opts) {
  const o = opts || {}
  const existing = typeof ctx.get === 'function' ? ctx.get(EVENT_HUB_SERVICE) : null
  if (existing && typeof existing.publish === 'function') return existing
  let webServer
  let connection
  try { webServer = o.webServer } catch { webServer = undefined }
  try { connection = o.connection } catch { connection = undefined }
  if (!webServer || connection === undefined || connection === null) return null

  const subscribers = new Set() // SSE 订阅响应
  const wsClients = new Set() // WebSocket 客户端
  let seq = 0
  const service = {
    publish(plugin, data) {
      seq += 1
      const frame = { seq, plugin, data }
      const sseText = `data: ${JSON.stringify(frame)}\n\n`
      const wsText = JSON.stringify(frame)
      for (const res of subscribers) {
        try { res.write(sseText) } catch { subscribers.delete(res) }
      }
      for (const ws of wsClients) {
        try { if (ws.readyState === 1) ws.send(wsText) } catch { wsClients.delete(ws) }
      }
      return seq
    },
    subscriberCount: () => subscribers.size + wsClients.size,
  }
  try { ctx.provide(EVENT_HUB_SERVICE, service) } catch { /* 已被并发提供：沿用 get 结果 */ }

  try {
    const disposeRoute = webServer.register({
      kind: 'prefix',
      path: '/dsh-event-hub/api',
      auth: 'required',
      handler: async (req, res, ...hostArgs) => {
        const authError = resolveHubAuthRejection(
          o,
          req,
          hostArgs.length > 0,
          hostArgs[hostArgs.length - 1],
        )
        if (authError !== undefined) {
          sendAuthError(res, authError.status, authError.error)
          return
        }
        try {
          const url = new URL(req.url || '/', 'http://dsh.local')
          if (req.method === 'GET' && url.pathname.replace(/\/+$/, '').endsWith(EVENT_HUB_ROUTE)) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
            })
            res.write('retry: 3000\n\n')
            subscribers.add(res)
            const heartbeat = setInterval(() => {
              try { res.write(': ping\n\n') } catch { clearInterval(heartbeat) }
            }, 25000)
            req.on('close', () => {
              clearInterval(heartbeat)
              subscribers.delete(res)
            })
            return
          }
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: `no route for ${req.method} ${url.pathname}` }))
        } catch (e) {
          try {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ error: (e && e.message) || 'internal error' }))
          } catch { /* res 可能已部分写出 */ }
        }
      },
    })
    let disposeUpgrade = null
    try {
      // WebSocket 主通道：官方 registerUpgrade 接口（网关 19843 透传 upgrade）
      const { WebSocketServer } = require('ws')
      const wss = new WebSocketServer({ noServer: true })
      disposeUpgrade = webServer.registerUpgrade({
        path: EVENT_HUB_WS_PATH,
        auth: 'required',
        handler: (req, socket, head, ...hostArgs) => {
          const authError = resolveHubAuthRejection(
            o,
            req,
            hostArgs.length > 0,
            hostArgs[hostArgs.length - 1],
          )
          if (authError !== undefined) {
            rejectUpgrade(socket, authError.status, authError.error)
            return
          }
          try {
            wss.handleUpgrade(req, socket, head, (ws) => {
              wsClients.add(ws)
              ws.on('close', () => wsClients.delete(ws))
              ws.on('error', () => wsClients.delete(ws))
            })
          } catch {
            try { socket.destroy() } catch {}
          }
        },
      })
    } catch { /* registerUpgrade 接口不存在：降级为仅 SSE */ }
    // 路由注销与订阅清场由调用方在自身 effect 清理里触发
    service.dispose = () => {
      try { if (typeof disposeRoute === 'function') disposeRoute() } catch {}
      try { if (typeof disposeUpgrade === 'function') disposeUpgrade() } catch {}
      for (const res of subscribers) { try { res.end() } catch {} }
      for (const ws of wsClients) { try { ws.close() } catch {} }
      subscribers.clear()
      wsClients.clear()
    }
  } catch { /* webServer 不可用：服务仍可 provide，仅无 HTTP 通道 */ }
  return service
}

module.exports = { createShareRunJob, runShareInProcess, SHARE_RUN_TIMEOUT_MS, SHARE_RUN_OUTPUT_CAP, ensureHostHub, EVENT_HUB_ROUTE, EVENT_HUB_WS_PATH, EVENT_HUB_SERVICE }
