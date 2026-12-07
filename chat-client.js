/* F1 AI 对话 · 协议、状态与安全渲染
 * 不依赖 DOM：Markdown 通过传入的容器与文档构造节点，绝不使用 innerHTML。
 * 聊天内容只保留在当前标签页内存，不写入 localStorage / sessionStorage / IndexedDB，
 * 不进入 URL、日志或 DOM 属性。错误与进度文案全部由本地固定映射生成，不透传服务端原文。 */

export const LIMITS = Object.freeze({
  maxMessages: 40,        // 协议允许的最大消息条数
  maxMessageBytes: 8192,  // 单条 content 的 UTF-8 字节上限
  maxTotalBytes: 65536,   // 全部 content 的 UTF-8 字节上限
  maxBodyBytes: 98304,    // 整个请求体上限
  maxAnswerBytes: 32768,  // 单次回答累计文本上限
  maxFrameChars: 262144,  // 单个 SSE 帧的字符上限，防止异常流无限占用内存
  streamTimeoutMs: 150000 // 客户端总时限，略长于服务端 120 秒执行上限
});

const encoder = new TextEncoder();
export const utf8Bytes = text => encoder.encode(text).byteLength;

export const STATUS_TEXT = Object.freeze({
  THINKING: '正在思考',
  LOOKING_UP_SESSION: '正在查找比赛',
  QUERYING_DATA: '正在查询比赛数据',
});
export const FALLBACK_STATUS = '正在处理';

export const ERROR_TEXT = Object.freeze({
  CHAT_INVALID_REQUEST: '请求内容不符合要求，请调整后重新发送。',
  CHAT_BUSY: '已有一条回答正在生成，请等待完成或先停止。',
  CHAT_UNAVAILABLE: '对话功能暂未开放。',
  CHAT_UPSTREAM_ERROR: '对话服务出现异常，请稍后再试。',
  CHAT_TIMEOUT: '回答超时，请重新提问。',
  CHAT_CANCELLED: '本次回答已取消。',
  CHAT_LIMIT_REACHED: '本次回答已达到长度或轮数上限。',
  CHAT_NOT_FOUND: '找不到这次对话请求。',
  unauthorized: '登录已失效，请重新登录。',
  forbidden: '请求被拒绝，请刷新页面后重试。',
  method_not_allowed: '请求方式不被支持。',
});

const LOCAL_TEXT = Object.freeze({
  LOCAL_EMPTY: '请输入要发送的内容。',
  LOCAL_TOO_LONG: '这条消息过长，请缩短后再发送。',
  LOCAL_INVALID_TEXT: '内容包含无法识别的字符，请重新输入。',
  LOCAL_NETWORK: '网络请求未完成，请检查网络后手动重试。',
  LOCAL_PROTOCOL: '对话服务返回的数据无法识别，回答未完成。',
  LOCAL_UNFINISHED: '连接已结束',
  LOCAL_STOPPED: '已停止生成',
  LOCAL_ANSWER_LIMIT: '已达到长度上限',
  LOCAL_TIMEOUT: '连接超时',
});

export const TRUNCATED_NOTICE = '较早的对话内容没有包含在这次提问里，模型可能不记得之前提到的内容。';

export class ChatRequestError extends Error {
  constructor(code) {
    super(describeCode(code));
    this.name = 'ChatRequestError';
    this.code = code;
  }
}

class ChatProtocolError extends Error {
  constructor() { super('协议不符'); this.name = 'ChatProtocolError'; }
}

/** 只接受本地固定文案；未知代码一律落到通用安全说明，不回显服务端原文。 */
export function describeCode(code) {
  if (typeof code === 'string' && Object.hasOwn(ERROR_TEXT, code)) return ERROR_TEXT[code];
  if (typeof code === 'string' && Object.hasOwn(LOCAL_TEXT, code)) return LOCAL_TEXT[code];
  return ERROR_TEXT.CHAT_UPSTREAM_ERROR;
}

/** 进度文案只取本地映射，绝不展示服务端 message、工具原始 JSON 或模型推理。 */
export function statusText(code) {
  return typeof code === 'string' && Object.hasOwn(STATUS_TEXT, code) ? STATUS_TEXT[code] : FALLBACK_STATUS;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isCanonicalUuid = value => typeof value === 'string' && UUID.test(value);

// 孤立代理项无法编码为合法 UTF-8，按后端同样的口径在本地拒绝。
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const isWellFormed = text => (typeof text.isWellFormed === 'function' ? text.isWellFormed() : !LONE_SURROGATE.test(text));

export function createRequestId(randomUUID = () => globalThis.crypto.randomUUID()) {
  const id = randomUUID();
  if (!isCanonicalUuid(id)) throw new ChatRequestError('LOCAL_PROTOCOL');
  return id;
}

/**
 * 组装请求体：只回传已完整的问答对，再追加本次用户消息。
 * 超出协议上限时从最旧处删除完整问答对，并标记 truncated 供界面提示；
 * 仍超出（单条过长）则本地拒绝，不发请求。
 */
export function buildPayload({ pairs, text, requestId }) {
  if (!isCanonicalUuid(requestId)) throw new ChatRequestError('LOCAL_PROTOCOL');
  const content = typeof text === 'string' ? text.replace(/^[\s\uFEFF]+|[\s\uFEFF]+$/g, '') : '';
  if (!content) throw new ChatRequestError('LOCAL_EMPTY');
  if (utf8Bytes(content) > LIMITS.maxMessageBytes) throw new ChatRequestError('LOCAL_TOO_LONG');
  if (!isWellFormed(content)) throw new ChatRequestError('LOCAL_INVALID_TEXT');

  // 单条超限或编码不合法的旧回答无法回放，整对剔除，避免一条长回答让以后所有请求失败。
  let kept = [];
  let truncated = false;
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    const user = pair?.user, assistant = pair?.assistant;
    if (typeof user !== 'string' || typeof assistant !== 'string' || !user || !assistant
        || utf8Bytes(user) > LIMITS.maxMessageBytes || utf8Bytes(assistant) > LIMITS.maxMessageBytes
        || !isWellFormed(user) || !isWellFormed(assistant)) {
      truncated = true;
      continue;
    }
    kept.push({ user, assistant });
  }

  const assemble = list => {
    const messages = [];
    for (const pair of list) {
      messages.push({ role: 'user', content: pair.user });
      messages.push({ role: 'assistant', content: pair.assistant });
    }
    messages.push({ role: 'user', content });
    return messages;
  };

  for (;;) {
    const messages = assemble(kept);
    const total = messages.reduce((sum, message) => sum + utf8Bytes(message.content), 0);
    const body = JSON.stringify({ request_id: requestId, messages });
    const fits = messages.length <= LIMITS.maxMessages && total <= LIMITS.maxTotalBytes
      && utf8Bytes(body) <= LIMITS.maxBodyBytes;
    if (fits) return { payload: { request_id: requestId, messages }, body, truncated, content };
    if (!kept.length) throw new ChatRequestError('LOCAL_TOO_LONG');
    kept = kept.slice(1);
    truncated = true;
  }
}

/* ---------- SSE 解析 ---------- */

function parseFrame(frame) {
  let name = null, data = null, dataLines = 0;
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue; // 空行与注释帧（含 keepalive）不作为业务事件
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') name = value;
    else if (field === 'data') { dataLines += 1; if (dataLines === 1) data = value; }
  }
  if (dataLines === 0) return null;
  // 协议固定为 event + 单行 data；多行 data 或缺事件名都按协议不符处理。
  if (dataLines > 1 || name === null) throw new ChatProtocolError();
  let parsed;
  try { parsed = JSON.parse(data); } catch { throw new ChatProtocolError(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ChatProtocolError();
  return { event: name, data: parsed };
}

/** 增量解析：处理 UTF-8 多字节被分片切断、CRLF 换行与注释帧。 */
export function createSseParser() {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let pendingCR = '';
  return {
    push(chunk) {
      let text = decoder.decode(chunk, { stream: true });
      if (pendingCR) { text = pendingCR + text; pendingCR = ''; }
      if (text.endsWith('\r')) { pendingCR = '\r'; text = text.slice(0, -1); }
      buffer += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const events = [];
      for (;;) {
        const index = buffer.indexOf('\n\n');
        if (index === -1) {
          if (buffer.length > LIMITS.maxFrameChars) throw new ChatProtocolError();
          break;
        }
        if (index > LIMITS.maxFrameChars) throw new ChatProtocolError();
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const parsed = parseFrame(frame);
        if (parsed) events.push(parsed);
      }
      return events;
    },
    /** 流结束时的残留内容只用于诊断，不产生事件。 */
    finish() {
      const tail = pendingCR + decoder.decode();
      pendingCR = '';
      buffer += tail.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const leftover = buffer.trim();
      buffer = '';
      return leftover.length;
    },
  };
}

async function readBoundedText(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let size = 0, text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { void reader.cancel().catch(() => {}); break; }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch { /* 错误正文读不到时不影响安全文案 */ }
  return text;
}

function codeFromResponse(status, data) {
  if (status === 401) return 'unauthorized';
  if (typeof data?.error === 'string' && Object.hasOwn(ERROR_TEXT, data.error)) return data.error;
  if (status === 409) return 'CHAT_BUSY';
  if (status === 400 || status === 413) return 'CHAT_INVALID_REQUEST';
  if (status === 404) return 'CHAT_UNAVAILABLE';
  if (status === 403) return 'forbidden';
  if (status === 405) return 'method_not_allowed';
  return 'CHAT_UPSTREAM_ERROR';
}

/**
 * 消费一次流式回答。onEvent 只收到已校验的 meta / status / delta；
 * 终止结果通过返回值给出，异常不自动重试。
 */
export async function consumeChatStream({ fetchImpl = globalThis.fetch, token, requestId, body, signal, onEvent }) {
  let response;
  try {
    response = await fetchImpl('/api/v1/chat/stream', {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body,
    });
  } catch {
    return { outcome: signal?.aborted ? 'aborted' : 'rejected', code: 'LOCAL_NETWORK' };
  }
  if (signal?.aborted) return { outcome: 'aborted', code: 'LOCAL_UNFINISHED' };

  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!response.ok || !/text\/event-stream/i.test(contentType)) {
    if (response.ok) return { outcome: 'rejected', code: 'LOCAL_PROTOCOL' };
    let data = null;
    try { data = JSON.parse(await readBoundedText(response, 16384)); } catch { data = null; }
    return { outcome: 'rejected', code: codeFromResponse(response.status, data), status: response.status };
  }
  if (!response.body) return { outcome: 'incomplete', code: 'LOCAL_UNFINISHED' };

  const parser = createSseParser();
  const reader = response.body.getReader();
  let sawMeta = false, terminated = false, answerBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let events;
      try { events = parser.push(value); } catch { return { outcome: 'rejected', code: 'LOCAL_PROTOCOL' }; }
      for (const { event, data } of events) {
        if (terminated) break;
        if (event === 'meta') {
          if (sawMeta || data.request_id !== requestId || typeof data.context_truncated !== 'boolean') {
            return { outcome: 'rejected', code: 'LOCAL_PROTOCOL' };
          }
          sawMeta = true;
          onEvent({ type: 'meta', contextTruncated: data.context_truncated });
          continue;
        }
        if (!sawMeta) return { outcome: 'rejected', code: 'LOCAL_PROTOCOL' };
        if (event === 'status') {
          if (typeof data.code !== 'string') return { outcome: 'rejected', code: 'LOCAL_PROTOCOL' };
          onEvent({ type: 'status', code: data.code });
        } else if (event === 'delta') {
          if (typeof data.text !== 'string') return { outcome: 'rejected', code: 'LOCAL_PROTOCOL' };
          answerBytes += utf8Bytes(data.text);
          // 先判上限再投递：超限的那一段不进入界面。
          if (answerBytes > LIMITS.maxAnswerBytes) return { outcome: 'incomplete', code: 'LOCAL_ANSWER_LIMIT' };
          onEvent({ type: 'delta', text: data.text });
        } else if (event === 'done') {
          if (data.request_id !== requestId) return { outcome: 'rejected', code: 'LOCAL_PROTOCOL' };
          terminated = true;
          return { outcome: 'done' };
        } else if (event === 'error') {
          if (data.request_id !== requestId || typeof data.code !== 'string') {
            return { outcome: 'rejected', code: 'LOCAL_PROTOCOL' };
          }
          terminated = true;
          return { outcome: 'error', code: data.code };
        }
        // 未知事件名忽略，不透传也不展示。
      }
    }
  } catch {
    return { outcome: signal?.aborted ? 'aborted' : 'incomplete', code: 'LOCAL_UNFINISHED' };
  } finally {
    try { parser.finish(); } catch { /* 残留帧不影响结论 */ }
    void reader.cancel().catch(() => {});
  }
  return { outcome: 'incomplete', code: 'LOCAL_UNFINISHED' };
}

/** 独立取消请求：使用发起生成时闭包保留的用户 JWT，不带正文，结果不重试。 */
export function cancelChatRequest({ fetchImpl = globalThis.fetch, token, requestId }) {
  if (!isCanonicalUuid(requestId) || typeof token !== 'string' || !token) return Promise.resolve(null);
  return fetchImpl(`/api/v1/chat/${requestId}/cancel`, {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    keepalive: true,
    headers: { Authorization: `Bearer ${token}` },
  }).then(response => response.status, () => null);
}

/* ---------- 会话状态 ---------- */

export function createChatSession({ fetchImpl = globalThis.fetch.bind(globalThis), getToken,
  randomUUID, setTimeout: later = globalThis.setTimeout.bind(globalThis),
  clearTimeout: cancel = globalThis.clearTimeout.bind(globalThis), onUnauthorized } = {}) {
  let epoch = 0;      // 清空或新对话时自增，作废在途回调
  let seq = 0;
  let pairs = [];    // 仅已完整结束的问答对，用于回传上下文
  let messages = []; // 界面展示列表，含未完成与提示
  let status = null;
  let run = null;    // 单标签同时只允许一条生成
  let destroyed = false;
  const listeners = new Set();

  const snapshot = () => ({
    messages: messages.map(message => ({ ...message })),
    status,
    busy: Boolean(run),
  });
  function emit() {
    const state = snapshot();
    for (const listener of [...listeners]) listener(state);
  }
  const active = current => !destroyed && epoch === current.epoch && run === current && !current.stopped;

  function insertBefore(id, message) {
    const index = messages.findIndex(item => item.id === id);
    if (index === -1) messages.push(message);
    else messages.splice(index, 0, message);
  }

  function note(state, text) {
    return { id: ++seq, role: 'notice', text, state, note: '' };
  }

  function abort(current) {
    try { current.controller.abort(); } catch { /* 已中止 */ }
  }

  function finish(current) {
    if (run === current) { run = null; status = null; }
    if (current.timer) { cancel(current.timer); current.timer = null; }
  }

  function validate(text) {
    if (destroyed || run) return 'LOCAL_BUSY';
    const content = typeof text === 'string' ? text.replace(/^[\s\uFEFF]+|[\s\uFEFF]+$/g, '') : '';
    if (!content) return 'LOCAL_EMPTY';
    if (utf8Bytes(content) > LIMITS.maxMessageBytes) return 'LOCAL_TOO_LONG';
    if (!isWellFormed(content)) return 'LOCAL_INVALID_TEXT';
    return null;
  }

  async function send(text) {
    if (destroyed || run) return false;
    const token = getToken?.();
    if (!token) {
      messages = [...messages, note('error', describeCode('unauthorized'))];
      emit();
      return false;
    }
    let prepared;
    let requestId;
    try {
      requestId = createRequestId(randomUUID);
      prepared = buildPayload({ pairs, text, requestId });
    } catch (error) {
      const code = error instanceof ChatRequestError ? error.code : 'LOCAL_PROTOCOL';
      messages = [...messages, note('error', describeCode(code))];
      emit();
      return false;
    }

    if (prepared.truncated) {
      messages = [...messages, note('warn', TRUNCATED_NOTICE)];
    }
    const user = { id: ++seq, role: 'user', text: prepared.content, state: 'complete', note: '' };
    const assistant = { id: ++seq, role: 'assistant', text: '', state: 'streaming', note: '' };
    messages = [...messages, user, assistant];
    status = null;

    const controller = new AbortController();
    const current = { epoch, requestId, token, controller, userText: prepared.content,
      assistantId: assistant.id, stopped: false, timer: null };
    run = current;
    current.timer = later(() => {
      if (!active(current)) return;
      current.stopped = true;
      run = null;
      status = null;
      const target = messages.find(item => item.id === current.assistantId);
      if (target) { target.state = 'incomplete'; target.note = describeCode('LOCAL_TIMEOUT'); }
      abort(current);
      void cancelChatRequest({ fetchImpl, token: current.token, requestId: current.requestId });
      emit();
    }, LIMITS.streamTimeoutMs);
    emit();

    let result;
    try {
      result = await consumeChatStream({
        fetchImpl, token, requestId, body: prepared.body, signal: controller.signal,
        onEvent: event => {
          if (!active(current)) return;
          if (event.type === 'meta') {
            if (event.contextTruncated) insertBefore(current.assistantId, note('warn', TRUNCATED_NOTICE));
          } else if (event.type === 'status') {
            status = statusText(event.code);
          } else {
            const target = messages.find(item => item.id === current.assistantId);
            if (target) target.text += event.text;
          }
          emit();
        },
      });
    } catch {
      result = { outcome: 'rejected', code: 'LOCAL_PROTOCOL' };
    }

    if (active(current)) {
      const target = messages.find(item => item.id === current.assistantId);
      if (target) {
        if (result.outcome === 'done') {
          target.state = 'complete';
          pairs = [...pairs, { user: current.userText, assistant: target.text }];
        } else {
          target.state = result.outcome === 'incomplete' || result.outcome === 'aborted' ? 'incomplete' : 'error';
          target.note = describeCode(result.code);
          if (result.code === 'LOCAL_ANSWER_LIMIT') {
            abort(current);
            void cancelChatRequest({ fetchImpl, token: current.token, requestId: current.requestId });
          }
          if (result.code === 'unauthorized') onUnauthorized?.();
        }
      }
      finish(current);
      emit();
    }
    return true;
  }

  function stop() {
    const current = run;
    if (!current || destroyed) return false;
    current.stopped = true;
    run = null;
    status = null;
    const target = messages.find(item => item.id === current.assistantId);
    if (target) { target.state = 'incomplete'; target.note = describeCode('LOCAL_STOPPED'); }
    // 先本地中止读取，再用旧请求闭包里的 JWT 独立发起取消。
    abort(current);
    void cancelChatRequest({ fetchImpl, token: current.token, requestId: current.requestId });
    finish(current);
    emit();
    return true;
  }

  function clear() {
    const current = run;
    epoch += 1;
    run = null;
    status = null;
    pairs = [];
    messages = [];
    if (current) {
      current.stopped = true;
      abort(current);
      void cancelChatRequest({ fetchImpl, token: current.token, requestId: current.requestId });
      finish(current);
    }
    emit();
  }

  return {
    send,
    stop,
    clear,
    validate,
    getState: snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    destroy() { clear(); destroyed = true; listeners.clear(); },
  };
}

/* ---------- 安全 Markdown ---------- */

const SAFE_URL = /^https?:\/\//i;

function safeLink(doc, label, raw) {
  const url = raw.trim();
  if (!SAFE_URL.test(url)) return null; // 拒绝 javascript:、data:、vbscript: 与相对地址
  let href = url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    href = parsed.href;
  } catch { return null; }
  const anchor = doc.createElement('a');
  anchor.setAttribute('href', href);
  anchor.setAttribute('target', '_blank');
  anchor.setAttribute('rel', 'noopener noreferrer nofollow');
  appendInline(doc, anchor, label);
  return anchor;
}

function appendInline(doc, parent, text) {
  let plain = '';
  const flush = () => { if (plain) { parent.appendChild(doc.createTextNode(plain)); plain = ''; } };
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '`') {
      const end = text.indexOf('`', index + 1);
      if (end > index + 1) {
        flush();
        const code = doc.createElement('code');
        code.textContent = text.slice(index + 1, end);
        parent.appendChild(code);
        index = end + 1;
        continue;
      }
    } else if (char === '[' && text[index - 1] !== '!') {
      // 图片语法不生成 img，避免自动加载外部资源。
      const close = text.indexOf(']', index);
      if (close > index && text[close + 1] === '(') {
        const paren = text.indexOf(')', close + 2);
        if (paren > close) {
          const label = text.slice(index + 1, close);
          const node = safeLink(doc, label, text.slice(close + 2, paren));
          flush();
          parent.appendChild(node || doc.createTextNode(label));
          index = paren + 1;
          continue;
        }
      }
    } else if (char === '*' && text[index + 1] === '*') {
      const end = text.indexOf('**', index + 2);
      if (end > index + 1) {
        flush();
        const strong = doc.createElement('strong');
        appendInline(doc, strong, text.slice(index + 2, end));
        parent.appendChild(strong);
        index = end + 2;
        continue;
      }
    } else if (char === '*') {
      const end = text.indexOf('*', index + 1);
      if (end > index) {
        flush();
        const em = doc.createElement('em');
        appendInline(doc, em, text.slice(index + 1, end));
        parent.appendChild(em);
        index = end + 1;
        continue;
      }
    }
    plain += char;
    index += 1;
  }
  flush();
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const RULE = /^(?:-{3,}|\*{3,}|_{3,})\s*$/;
const UNORDERED = /^[-*+]\s+(.*)$/;
const ORDERED = /^\d{1,9}[.)]\s+(.*)$/;
const QUOTE = /^>\s?(.*)$/;

function isBlockStart(line) {
  return line.startsWith('```') || HEADING.test(line) || RULE.test(line)
    || UNORDERED.test(line) || ORDERED.test(line) || QUOTE.test(line);
}

/** 只构造元素与文本节点：不解析原始 HTML，不生成 img，不自动加载任何外部资源。 */
export function renderMarkdown(container, text) {
  const doc = container.ownerDocument;
  container.textContent = '';
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let index = 0;
  // 段落节点按需新建：每次 flush 后置空，避免多个段落共用同一节点导致顺序错乱。
  let paragraph = null;
  let paragraphEmpty = true;
  const flushParagraph = () => {
    if (!paragraph) return;
    blocks.push(paragraph);
    paragraph = null;
    paragraphEmpty = true;
  };

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { flushParagraph(); index += 1; continue; }

    if (line.startsWith('```')) {
      flushParagraph();
      const code = [];
      index += 1;
      while (index < lines.length && !lines[index].startsWith('```')) { code.push(lines[index]); index += 1; }
      index += 1;
      const pre = doc.createElement('pre');
      const inner = doc.createElement('code');
      inner.textContent = code.join('\n');
      pre.appendChild(inner);
      blocks.push(pre);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flushParagraph();
      const node = doc.createElement(heading[1].length <= 2 ? 'h3' : 'h4');
      appendInline(doc, node, heading[2]);
      blocks.push(node);
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      flushParagraph();
      blocks.push(doc.createElement('hr'));
      index += 1;
      continue;
    }

    const quote = QUOTE.exec(line);
    if (quote) {
      flushParagraph();
      const block = doc.createElement('blockquote');
      const inner = doc.createElement('p');
      appendInline(doc, inner, quote[1]);
      block.appendChild(inner);
      blocks.push(block);
      index += 1;
      continue;
    }

    const unordered = UNORDERED.exec(line);
    const ordered = !unordered && ORDERED.exec(line);
    if (unordered || ordered) {
      flushParagraph();
      const list = doc.createElement(unordered ? 'ul' : 'ol');
      while (index < lines.length) {
        const item = (unordered ? UNORDERED : ORDERED).exec(lines[index]);
        if (!item) break;
        const node = doc.createElement('li');
        appendInline(doc, node, item[1]);
        list.appendChild(node);
        index += 1;
      }
      blocks.push(list);
      continue;
    }

    if (!paragraph) {
      paragraph = doc.createElement('p');
      paragraphEmpty = true;
    }
    if (paragraphEmpty) {
      appendInline(doc, paragraph, line);
      paragraphEmpty = false;
    } else {
      paragraph.appendChild(doc.createElement('br'));
      appendInline(doc, paragraph, line);
    }
    index += 1;
  }
  flushParagraph();

  for (const block of blocks) container.appendChild(block);
  return container;
}
