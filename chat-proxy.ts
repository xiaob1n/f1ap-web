type ChatProxyOptions = {
  apiBase: string;
  enabled?: boolean;
  isAllowedHost: (url: URL) => boolean;
  isAllowedOrigin: (origin: string | null, url: URL) => boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
  maxResponseBytes?: number;
};

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (error: string, status: number) => Response.json({ error }, { status, headers });
const stableErrors = new Set([
  'CHAT_INVALID_REQUEST', 'CHAT_BUSY', 'CHAT_UNAVAILABLE', 'CHAT_UPSTREAM_ERROR', 'CHAT_TIMEOUT',
  'CHAT_CANCELLED', 'CHAT_LIMIT_REACHED', 'CHAT_NOT_FOUND', 'unauthorized',
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CANCEL_PATH = /^\/api\/v1\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/cancel$/;
const encoder = new TextEncoder();
const utf8 = (text: string) => encoder.encode(text).byteLength;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const isWellFormed = (text: string) => (typeof (text as any).isWellFormed === 'function'
  ? (text as any).isWellFormed() : !LONE_SURROGATE.test(text));
// 逐条独立校验，与浏览器端和后端保持同一套约束，不依赖前端校验。
const MAX_MESSAGES = 40;
const MAX_MESSAGE_BYTES = 8192;
const MAX_TOTAL_BYTES = 65536;
const SAFE_STATUS = new Set([400, 401, 403, 404, 409, 413, 429, 503]);

// 流式限长，不先把不可信正文完整读入内存。
async function boundedBody(body: ReadableStream<Uint8Array> | null, limit: number, signal?: AbortSignal) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw new Error('正文超限');
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function validPayload(raw: string): boolean {
  let data: any;
  try { data = JSON.parse(raw); } catch { return false; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const keys = Object.keys(data);
  if (keys.length !== 2 || !keys.includes('request_id') || !keys.includes('messages')) return false;
  if (typeof data.request_id !== 'string' || !UUID.test(data.request_id)) return false;
  const messages = data.messages;
  // 严格以 user 开始、交替、以 user 结束，因此条数必须是奇数。
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > MAX_MESSAGES || messages.length % 2 === 0) return false;
  let total = 0;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
    const fields = Object.keys(message);
    if (fields.length !== 2 || !fields.includes('role') || !fields.includes('content')) return false;
    if (message.role !== (index % 2 === 0 ? 'user' : 'assistant')) return false;
    if (typeof message.content !== 'string' || message.content.trim().length === 0) return false;
    if (!isWellFormed(message.content)) return false;
    const bytes = utf8(message.content);
    if (bytes > MAX_MESSAGE_BYTES) return false;
    total += bytes;
    if (total > MAX_TOTAL_BYTES) return false;
  }
  return true;
}

/** 逐块透传，不缓冲、不解析；客户端取消读取或上游中断时把取消传播回上游。 */
function passthroughStream(body: ReadableStream<Uint8Array>, controller: AbortController, limit: number, done: () => void) {
  const reader = body.getReader();
  let size = 0;
  return new ReadableStream<Uint8Array>({
    async pull(out) {
      try {
        const { done: finished, value } = await reader.read();
        if (finished) { done(); out.close(); return; }
        size += value.byteLength;
        if (size > limit) {
          done();
          out.error(new Error('响应超限'));
          controller.abort();
          void reader.cancel().catch(() => {});
          return;
        }
        out.enqueue(value);
      } catch (error) {
        done();
        out.error(error);
        controller.abort();
      }
    },
    cancel(reason) {
      done();
      controller.abort();
      void reader.cancel(reason).catch(() => {});
    },
  });
}

export function createChatHandler(options: ChatProxyOptions) {
  const enabled = options.enabled === true;
  const fetchUpstream = options.fetch ?? fetch;
  const maxBodyBytes = options.maxBodyBytes ?? 98304;
  const maxResponseBytes = options.maxResponseBytes ?? 1048576;
  // 总时限略长于聊天服务 120 秒执行上限，覆盖请求读取、上游调用与流式转发。
  const timeoutMs = options.timeoutMs ?? 140000;
  const base = options.apiBase.replace(/\/+$/, '');
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const isStream = url.pathname === '/api/v1/chat/stream';
    const isCancel = CANCEL_PATH.test(url.pathname);
    if (!isStream && !isCancel) return null;
    if (!options.isAllowedHost(url)) return json('forbidden', 403);
    if (request.headers.get('sec-fetch-site') === 'cross-site') return json('forbidden', 403);
    if (url.search) return json('CHAT_INVALID_REQUEST', 400);
    if (!enabled) return json('CHAT_UNAVAILABLE', 404);
    if (request.method !== 'POST') return json('method_not_allowed', 405);

    const origin = request.headers.get('origin');
    if (!origin || !options.isAllowedOrigin(origin, url)) return json('forbidden', 403);

    // 只转用户自己的 Authorization；不附加内部令牌，也不透传任何身份头。
    const authorization = request.headers.get('authorization');
    if (!authorization || !/^Bearer [A-Za-z0-9._~+\/-]+=*$/.test(authorization)) return json('unauthorized', 401);

    const upstreamHeaders = new Headers({ Authorization: authorization });
    let body: Uint8Array | undefined;
    if (isStream) {
      const length = request.headers.get('content-length');
      if (length && (!/^\d+$/.test(length) || Number(length) > maxBodyBytes)) return json('CHAT_INVALID_REQUEST', 400);
      const contentType = request.headers.get('content-type') ?? '';
      if (!/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;.*)?$/i.test(contentType)) {
        return json('CHAT_INVALID_REQUEST', 400);
      }
    } else if (request.body || (request.headers.get('content-length') ?? '0') !== '0') {
      // 取消接口固定无请求体。
      return json('CHAT_INVALID_REQUEST', 400);
    }

    const controller = new AbortController();
    const onClientAbort = () => controller.abort();
    request.signal?.addEventListener('abort', onClientAbort, { once: true });
    // 注册监听前就已中止的信号不会再触发事件，必须立即同步中止。
    if (request.signal?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let streaming = false;
    const done = () => {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onClientAbort);
    };

    try {
      if (isStream) {
        try { body = await boundedBody(request.body, maxBodyBytes, controller.signal); }
        catch { return json('CHAT_INVALID_REQUEST', 400); }
        let raw: string;
        // 非法 UTF-8 直接拒绝，不做替换后重编码，避免绕过上游校验。
        try { raw = new TextDecoder('utf-8', { fatal: true }).decode(body); }
        catch { return json('CHAT_INVALID_REQUEST', 400); }
        if (!validPayload(raw)) return json('CHAT_INVALID_REQUEST', 400);
        upstreamHeaders.set('Content-Type', 'application/json');
        upstreamHeaders.set('Accept', 'text/event-stream');
      }
      controller.signal.throwIfAborted();
      // 连接阶段与同一总时限竞速：上游不响应取消时也不会挂住请求。
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('聊天服务中断')), { once: true });
      });
      const pending = fetchUpstream(`${base}${url.pathname}`, {
        method: 'POST',
        headers: upstreamHeaders,
        body,
        signal: controller.signal,
        redirect: 'error',
      });
      pending.catch(() => { /* 竞速失败后不再关心结果，也不重试 */ });
      const upstream = await Promise.race([aborted, pending]);
      if (upstream.status >= 300 && upstream.status < 400) throw new Error('不接受重定向');

      const upstreamType = upstream.headers.get('content-type') ?? '';
      if (isStream && upstream.status === 200 && /text\/event-stream/i.test(upstreamType)) {
        if (!upstream.body) return json('CHAT_UNAVAILABLE', 502);
        streaming = true;
        return new Response(passthroughStream(upstream.body, controller, maxResponseBytes, done), {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store, no-transform',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      // 204 只对取消接口是成功语义；流式接口出现 204 一律按异常处理。
      if (upstream.status === 204) {
        if (isStream) return json('CHAT_UNAVAILABLE', 502);
        return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
      }
      // 非流式响应一律按错误处理，只保留稳定错误码，不回上游原文。
      const payload = await boundedBody(upstream.body, 16384, controller.signal);
      let data: any;
      try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)); } catch { data = null; }
      const status = SAFE_STATUS.has(upstream.status) ? upstream.status : 502;
      const code = stableErrors.has(data?.error) ? data.error
        : upstream.status === 401 ? 'unauthorized'
        : upstream.status === 404 ? 'CHAT_NOT_FOUND'
        : upstream.status === 409 ? 'CHAT_BUSY'
        : upstream.status === 400 ? 'CHAT_INVALID_REQUEST'
        : 'CHAT_UNAVAILABLE';
      return json(code, status);
    } catch {
      return json('CHAT_UNAVAILABLE', 502);
    } finally {
      if (!streaming) done();
    }
  };
}
