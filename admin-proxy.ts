type AdminProxyOptions = {
  apiBase: string;
  enabled?: boolean;
  isAllowedHost: (url: URL) => boolean;
  isAllowedOrigin: (origin: string | null, url: URL) => boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (error: string, status: number) => Response.json({ error }, { status, headers });
const stableErrors = new Set([
  'invalid_payload', 'unresolved_final_result', 'unauthorized', 'forbidden', 'not_found',
  'round_not_found', 'round_not_locked', 'revision_conflict', 'invalid_finality_transition',
  'invalid_frozen_definition', 'payload_too_large', 'database_unavailable',
  'deadline_unverified', 'prediction_closed', 'prediction_in_progress',
  'request_id_conflict', 'incomplete_definition', 'unscored_unavailable',
]);

// 流式限长，避免把不可信正文完整读入内存。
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

export function createAdminHandler(options: AdminProxyOptions) {
  const enabled = options.enabled === true;
  const fetchUpstream = options.fetch ?? fetch;
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const namespace = url.pathname === '/api/v1/admin' || url.pathname.startsWith('/api/v1/admin/');
    if (!namespace) return null;
    if (!options.isAllowedHost(url)) return json('forbidden', 403);
    if (request.headers.get('sec-fetch-site') === 'cross-site') return json('forbidden', 403);
    if (url.search) return json('invalid_payload', 400);
    if (!enabled) return json('auth_unavailable', 404);

    const isRoundsList = url.pathname === '/api/v1/admin/rounds';
    const isOfficialResults = /^\/api\/v1\/admin\/rounds\/[1-9][0-9]{0,18}\/official-results$/.test(url.pathname);
    const isPredictions = /^\/api\/v1\/admin\/rounds\/[1-9][0-9]{0,18}\/predictions$/.test(url.pathname);
    if (!isRoundsList && !isOfficialResults && !isPredictions) return json('not_found', 404);
    if (isRoundsList && request.method !== 'GET') return json('method_not_allowed', 405);
    if ((isOfficialResults || isPredictions) && request.method !== 'GET' && request.method !== 'POST') {
      return json('method_not_allowed', 405);
    }

    const origin = request.headers.get('origin');
    if ((request.method === 'POST' && !origin) || !options.isAllowedOrigin(origin, url)) {
      return json('forbidden', 403);
    }

    const authorization = request.headers.get('authorization');
    if (!authorization || !/^Bearer [A-Za-z0-9._~+\/-]+=*$/.test(authorization)) {
      return json('unauthorized', 401);
    }

    const upstreamHeaders = new Headers({ Authorization: authorization });
    let body: Uint8Array | undefined;
    let contentType = '';
    if (request.method === 'POST') {
      const length = request.headers.get('content-length');
      if (length && (!/^\d+$/.test(length) || Number(length) > 131072)) return json('payload_too_large', 413);
      contentType = request.headers.get('content-type') ?? '';
      if (!/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;.*)?$/i.test(contentType)) {
        return json('invalid_payload', 400);
      }
    }

    // 同一总期限覆盖读取、上游调用与响应读取，写请求结果未知时不自动重试。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25000);
    try {
      if (request.method === 'POST') {
        try { body = await boundedBody(request.body, 131072, controller.signal); }
        catch { return json('payload_too_large', 413); }
        upstreamHeaders.set('Content-Type', contentType);
      }
      controller.signal.throwIfAborted();
      const timeout = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('管理服务超时')), { once: true });
      });
      return await Promise.race([timeout, (async () => {
        const upstream = await fetchUpstream(`${options.apiBase.replace(/\/+$/, '')}${url.pathname}`, {
          method: request.method,
          headers: upstreamHeaders,
          body,
          signal: controller.signal,
          redirect: 'error',
        });
        if (upstream.status >= 300 && upstream.status < 400) throw new Error('不接受重定向');
        const payload = await boundedBody(upstream.body, 524288, controller.signal);
        let data: any;
        try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)); }
        catch { if (upstream.ok) throw new Error('响应结构不符'); }
        if (!upstream.ok) {
          return json(stableErrors.has(data?.error) ? data.error : 'admin_service_unavailable', upstream.status);
        }
        return new Response(payload, { status: upstream.status, headers });
      })()]);
    } catch {
      return json('admin_service_unavailable', 502);
    } finally {
      clearTimeout(timer);
    }
  };
}
