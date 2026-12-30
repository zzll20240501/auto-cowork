// mock-server.mjs -- 本地假服务，用于零成本测试引擎的网络分支。
// 路由：/429 限流、/slow 慢响应（触发客户端超时）、/partial 流式发两段后挂住。
import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 8733);

const okBody = JSON.stringify({
  model: 'mock-model',
  choices: [{ message: { content: 'ok', reasoning_content: '' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 2 },
});

const server = http.createServer((req, res) => {
  const path = req.url || '/';
  if (path.startsWith('/429')) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'rate limited' } }));
    return;
  }
  if (path.startsWith('/slow')) {
    setTimeout(() => {
      if (res.writableEnded) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(okBody);
    }, 8000);
    return;
  }
  if (path.startsWith('/nousage')) {
    // 完全不返回 usage：验证"花费未知"不会被打成 0 元
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    send({ model: 'kimi-k3.2-flash', choices: [{ delta: { content: '没有用量的回答' }, index: 0 }] });
    send({ model: 'kimi-k3.2-flash', choices: [{ delta: {}, finish_reason: 'stop' }] });
    res.end();
    return;
  }
  if (path.startsWith('/altusage')) {
    // 模拟"字段名不同"的服务商：返回 input_tokens/output_tokens 而不是 prompt/completion_tokens
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    send({ model: 'alt-model', choices: [{ delta: { content: '另一种字段名的回答' }, index: 0 }] });
    send({ model: 'alt-model', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { input_tokens: 900, output_tokens: 300 } });
    res.end();
    return;
  }
  if (path.startsWith('/split')) {
    // 一行 SSE 被拆成两次 TCP 写：验证按行累积能拼回
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('data: {"model":"mock","choices":[{"delta":{"cont');
    setTimeout(() => {
      res.write('ent":"拼回成功"},"index":0}]}\n\n');
      setTimeout(() => {
        res.write('data: {"model":"mock","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n');
        res.end();
      }, 100);
    }, 100);
    return;
  }
  if (path.startsWith('/error')) {
    // HTTP 200，但流内返回错误事件：用于验证"服务端错误"不被误判成额度不足
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('data: ' + JSON.stringify({ error: { type: 'server_error', message: 'mock upstream failed' } }) + '\n\n');
    setTimeout(() => { try { res.end(); } catch { /* 忽略 */ } }, 100);
    return;
  }
  if (path.startsWith('/partial')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    send({ model: 'mock-model', choices: [{ delta: { content: '部分正文一' }, index: 0 }] });
    setTimeout(() => {
      if (res.writableEnded) return;
      send({ model: 'mock-model', choices: [{ delta: { content: '，部分正文二' }, index: 0 }] });
      // 故意不发送 finish_reason，也不结束响应
    }, 150);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(okBody);
});

server.listen(PORT, '127.0.0.1', () => console.log('mock listening on ' + PORT));
