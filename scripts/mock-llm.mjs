#!/usr/bin/env node
/**
 * 本地确定性伪模型 Provider（OpenAI Chat Completions 兼容），只用于浏览器轻栈/CI 验收。
 *
 * 不消耗外部模型、不发真实网络请求；根据脚本里固定的中文提示词返回确定性回答或工具调用：
 * - 「帮我查一下我有哪些待办事项」→ 调用 business.query_todo → 工具结果回灌后给出文本（流式多分片）
 * - 「帮我提交一张报销单，费用事由必须原样填写为“xxx”，金额 100 元」→ 调用 business.write.submit_expense
 * - 其它（技能目录/年假问题等）→ 返回含技能名的确定性文本
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_LLM_PORT ?? 8095);
const HOST = process.env.MOCK_LLM_HOST ?? '127.0.0.1';

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  }
  return '';
}

function toolNames(tools) {
  return new Set((Array.isArray(tools) ? tools : []).map((tool) => tool?.function?.name ?? tool?.name).filter(Boolean));
}

/** 根据请求决定「工具调用」还是「最终文本」。 */
function decide(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const names = toolNames(body.tools);
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') { lastUserIndex = i; break; }
  }
  const userText = lastUserIndex >= 0 ? textOf(messages[lastUserIndex]?.content) : '';
  const hasToolResult = messages.slice(lastUserIndex + 1).some((message) => message?.role === 'tool');

  if (!hasToolResult) {
    if (/待办事项/.test(userText) && names.has('business.query_todo')) {
      return {
        toolCall: { name: 'business.query_todo', arguments: {} },
      };
    }
    const expense = /报销单/.test(userText) && /费用事由必须原样填写为[“"]([^”"]+)[”"]/.test(userText);
    if (expense && names.has('business.write.submit_expense')) {
      const marker = /费用事由必须原样填写为[“"]([^”"]+)[”"]/.exec(userText)?.[1] ?? '本地验收报销';
      const amountMatch = /金额\s*(\d+)\s*元/.exec(userText);
      return {
        toolCall: {
          name: 'business.write.submit_expense',
          arguments: { title: marker, amount: Number(amountMatch?.[1] ?? 100) },
        },
      };
    }
  }
  if (hasToolResult && /待办事项/.test(userText)) {
    return { content: '您当前的待办事项包括：差旅报销 3,280 元（待审批），另有 2 项 OA 待处理事项。' };
  }
  if (hasToolResult && /报销单/.test(userText)) {
    return { content: '报销单已提交，正在等待人工审批确认；审批通过后会正式写入业务系统。' };
  }
  return {
    content: '这是本地模拟模型的确定性回答：技能目录包含 hr-leave-calculator 等技能，已结合目录与知识库检索结果整理出处理建议，请以制度原文为准。',
  };
}

function sseChunk(id, model, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

async function streamResponse(res, model, decision) {
  const id = `chatcmpl-mock-${Date.now().toString(36)}`;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  if (decision.toolCall) {
    const callId = `call_mock_${Date.now().toString(36)}`;
    res.write(sseChunk(id, model, {
      role: 'assistant',
      tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: decision.toolCall.name, arguments: '' } }],
    }));
    await delay(20);
    res.write(sseChunk(id, model, {
      tool_calls: [{ index: 0, function: { arguments: JSON.stringify(decision.toolCall.arguments) } }],
    }));
    await delay(20);
    res.write(sseChunk(id, model, {}, 'tool_calls'));
  } else {
    const content = decision.content;
    const size = Math.max(4, Math.ceil(content.length / 4));
    const pieces = [];
    for (let i = 0; i < content.length; i += size) pieces.push(content.slice(i, i + size));
    res.write(sseChunk(id, model, { role: 'assistant', content: pieces[0] ?? '' }));
    for (const piece of pieces.slice(1)) {
      await delay(120);
      res.write(sseChunk(id, model, { content: piece }));
    }
    await delay(40);
    res.write(sseChunk(id, model, {}, 'stop'));
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function jsonResponse(decision, model, stream) {
  const content = decision.content ?? '';
  const toolCalls = decision.toolCall
    ? [{
      id: `call_mock_${Date.now().toString(36)}`,
      type: 'function',
      function: { name: decision.toolCall.name, arguments: JSON.stringify(decision.toolCall.arguments) },
    }]
    : undefined;
  return {
    id: `chatcmpl-mock-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: toolCalls ? null : content,
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: toolCalls ? 'tool_calls' : 'stop',
    }],
    usage: { prompt_tokens: 32, completion_tokens: 24, total_tokens: 56 },
    ...(stream ? {} : {}),
  };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      const body = await readBody(req);
      const model = String(body.model ?? 'mock-model');
      const decision = decide(body);
      if (body.stream === true) {
        await streamResponse(res, model, decision);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(jsonResponse(decision, model, false)));
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(err?.message ?? err) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-llm] listening on http://${HOST}:${PORT}/v1`);
});
