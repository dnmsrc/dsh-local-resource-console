/** 极简 OpenAI 兼容 mock LLM：首轮要求调用 lrc_status 工具，收到工具结果后给出最终文本。
 * 用于在不占 GPU、不启动真实模型的前提下，验证 dsh 插件工具注册与端到端调用链路。
 * 用法：node test/mock-llm.mjs [port]   （默认 18791）
 */
import http from 'node:http'
import { fileURLToPath } from 'node:url'

function sse(res, chunks) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function chunk(model, delta, finishReason = null) {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

export function createMockLlm() {
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && (req.url || '').includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen', object: 'model' }] }))
        return
      }
      if (req.method !== 'POST' || !(req.url || '').includes('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
        return
      }
      let raw = ''
      for await (const part of req) raw += part
      let body = {}
      try { body = JSON.parse(raw) } catch {}
      const model = body.model || 'qwen'
      const msgs = Array.isArray(body.messages) ? body.messages : []
      const toolMsgs = msgs.filter((m) => m.role === 'tool')
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0
      const toolNames = hasTools ? body.tools.map((t) => t.function?.name).filter(Boolean) : []
      const wantTool = hasTools && toolMsgs.length === 0
      const picked = toolNames.includes('lrc_status') ? 'lrc_status' : toolNames[0]

      const finalText = toolMsgs.length > 0
        ? `MOCK_FINAL: 已调用 ${toolNames.includes('lrc_status') ? 'lrc_status' : '工具'} 并收到结果（${String(toolMsgs[toolMsgs.length - 1].content || '').slice(0, 60).replace(/\s+/g, ' ')}…）`
        : 'MOCK_FINAL: 无需工具'

      if (body.stream) {
        if (wantTool) {
          sse(res, [
            chunk(model, { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_lrc_1', type: 'function', function: { name: picked, arguments: '' } }] }),
            chunk(model, { tool_calls: [{ index: 0, function: { arguments: '{}' } }] }),
            chunk(model, {}, 'tool_calls'),
          ])
        } else {
          sse(res, [
            chunk(model, { role: 'assistant', content: finalText }),
            chunk(model, {}, 'stop'),
          ])
        }
        return
      }

      const message = wantTool
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_lrc_1', type: 'function', function: { name: picked, arguments: '{}' } }] }
        : { role: 'assistant', content: finalText }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message, finish_reason: wantTool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error?.message ?? error) }))
    }
  })
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const port = Number(process.argv[2] || process.env.MOCK_LLM_PORT || 18791)
  createMockLlm().listen(port, '127.0.0.1', () => console.log(`mock-llm listening http://127.0.0.1:${port}/v1`))
}
