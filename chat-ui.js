/* F1 AI 对话面板 · 前端交互
 * 独立原生 ES module；复用 auth-ui.js 导出的同一个认证客户端，不新建第二实例。
 * 令牌只在模块闭包内读取用于 Authorization 头，不写入 DOM、window、URL 或日志。
 * 对话内容只保留在当前标签页内存，不写入任何浏览器持久存储。 */

import { createChatSession, renderMarkdown, utf8Bytes, LIMITS } from './chat-client.js';
import { getChatAuthAccess } from './auth-ui.js';

const byId = id => document.getElementById(id);
const auth = getChatAuthAccess();

const dom = {
  open: byId('chat-open'),
  panel: byId('chat-panel'),
  body: byId('chat-body'),
  close: byId('chat-close'),
  fresh: byId('chat-new'),
  log: byId('chat-log'),
  empty: byId('chat-empty'),
  status: byId('chat-status'),
  form: byId('chat-form'),
  input: byId('chat-input'),
  send: byId('chat-send'),
  stop: byId('chat-stop'),
  counter: byId('chat-counter'),
};

const ROLE_LABEL = { user: 'YOU', assistant: 'AI', notice: '提示' };
const MAX_INPUT_HEIGHT = 168;

let isOpen = false;
let pendingOpen = false; // 未登录时先开登录框，登录成功后继续打开面板
let stickToBottom = true;
const rendered = new Map(); // 消息 id -> { item, bubble, tag, key }

const session = createChatSession({
  getToken: () => auth.getToken(),
  onUnauthorized: () => { void auth.revalidate(); },
});

/* ---------- 渲染 ---------- */

function createNode(message) {
  const item = document.createElement('div');
  item.className = `chat-msg chat-msg-${message.role}`;
  item.dataset.state = message.state;
  const role = document.createElement('span');
  role.className = 'chat-role';
  role.textContent = ROLE_LABEL[message.role] || '';
  const bubble = document.createElement('div');
  bubble.className = 'chat-bubble';
  const tag = document.createElement('span');
  tag.className = 'chat-tag';
  tag.hidden = true;
  item.append(role, bubble, tag);
  return { item, bubble, tag, key: '' };
}

function updateNode(entry, message) {
  const key = `${message.state}|${message.note}|${message.text}`;
  if (entry.key === key) return;
  entry.key = key;
  entry.item.dataset.state = message.state;
  const flagged = message.role === 'assistant' && (message.state === 'incomplete' || message.state === 'error');
  if (message.role === 'assistant') {
    // 助手内容走安全 Markdown：只构造节点，不解析原始 HTML。
    if (message.text) renderMarkdown(entry.bubble, message.text);
    else entry.bubble.textContent = message.note || '';
  } else {
    entry.bubble.textContent = message.text;
  }
  entry.tag.hidden = !flagged;
  entry.tag.textContent = flagged ? (message.text ? `未完成 · ${message.note || ''}` : '未完成') : '';
}

function render(state) {
  const seen = new Set();
  let previous = null;
  for (const message of state.messages) {
    let entry = rendered.get(message.id);
    if (!entry) {
      entry = createNode(message);
      rendered.set(message.id, entry);
    }
    updateNode(entry, message);
    seen.add(message.id);
    const expected = previous ? previous.nextSibling : dom.log.firstChild;
    if (entry.item !== expected) dom.log.insertBefore(entry.item, expected);
    previous = entry.item;
  }
  for (const [id, entry] of [...rendered]) {
    if (!seen.has(id)) {
      entry.item.remove();
      rendered.delete(id);
    }
  }

  const empty = state.messages.length === 0;
  dom.body.dataset.empty = String(empty);
  dom.empty.hidden = !empty;
  dom.status.textContent = state.status || '';
  dom.status.hidden = !state.status;
  dom.send.disabled = state.busy;
  dom.stop.hidden = !state.busy;
  dom.fresh.disabled = empty && !state.busy;
  dom.open.dataset.busy = String(state.busy);
  if (stickToBottom) dom.log.scrollTop = dom.log.scrollHeight;
}

function scrollToBottom() {
  stickToBottom = true;
  dom.log.scrollTop = dom.log.scrollHeight;
}

/* ---------- 面板开关 ---------- */

// 桌面停靠在顶部导航下方，入口与账号按钮保持可见可点；手机由样式全屏覆盖。
function syncTop() {
  const topbar = document.querySelector('.topbar');
  const height = topbar ? Math.round(topbar.getBoundingClientRect().height) : 0;
  dom.panel.style.setProperty('--chat-top', `${height}px`);
}

function openPanel() {
  if (!dom.panel || isOpen) return;
  isOpen = true;
  syncTop();
  dom.panel.hidden = false;
  dom.open.setAttribute('aria-expanded', 'true');
  dom.input.focus();
  scrollToBottom();
}

function closePanel() {
  if (!dom.panel || !isOpen) return;
  isOpen = false;
  dom.panel.hidden = true;
  dom.open.setAttribute('aria-expanded', 'false');
  dom.open.focus();
}

/** 新对话、退出登录与离开页面共用：清空会话并同步清掉未发送草稿。关闭面板不清草稿。 */
function clearChat() {
  session.clear();
  dom.input.value = '';
  autoGrow();
  updateCounter();
}

/* ---------- 输入 ---------- */

function autoGrow() {
  dom.input.style.height = 'auto';
  dom.input.style.height = `${Math.min(dom.input.scrollHeight, MAX_INPUT_HEIGHT)}px`;
}

function updateCounter() {
  const content = dom.input.value.replace(/^[\s\uFEFF]+|[\s\uFEFF]+$/g, '');
  const bytes = utf8Bytes(content);
  const over = bytes > LIMITS.maxMessageBytes;
  dom.counter.dataset.state = over ? 'over' : 'normal';
  dom.counter.textContent = over
    ? `超出单条上限 ${bytes - LIMITS.maxMessageBytes} 字节`
    : `${bytes} / ${LIMITS.maxMessageBytes} 字节`;
}

function submit() {
  if (session.getState().busy) return;
  const text = dom.input.value;
  if (session.validate(text)) {
    dom.input.focus();
    return;
  }
  if (!auth.getToken()) {
    // 登录失效时保留已输入内容，先打开既有登录框。
    pendingOpen = true;
    auth.openLogin();
    return;
  }
  dom.input.value = '';
  autoGrow();
  updateCounter();
  void session.send(text);
  dom.input.focus();
}

/* ---------- 事件 ---------- */

function bindEvents() {
  dom.open.addEventListener('click', () => {
    if (auth.getState().status === 'authenticated' && auth.getToken()) {
      openPanel();
      return;
    }
    pendingOpen = true;
    auth.openLogin();
  });

  dom.close.addEventListener('click', closePanel);
  dom.fresh.addEventListener('click', () => {
    clearChat();
    dom.input.focus();
  });
  dom.stop.addEventListener('click', () => session.stop());

  dom.form.addEventListener('submit', event => {
    event.preventDefault();
    submit();
  });

  dom.input.addEventListener('keydown', event => {
    // 回车发送，Shift+回车换行；输入法组字期间不拦截。
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (typeof dom.form.requestSubmit === 'function') dom.form.requestSubmit();
    else submit();
  });

  dom.input.addEventListener('input', () => {
    autoGrow();
    updateCounter();
  });

  dom.log.addEventListener('scroll', () => {
    stickToBottom = dom.log.scrollHeight - dom.log.scrollTop - dom.log.clientHeight < 48;
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !isOpen) return;
    if (document.querySelector('dialog[open]')) return; // 登录框打开时不抢按键
    if (!dom.panel.contains(document.activeElement)) return;
    event.preventDefault();
    closePanel();
  });

  // 关闭面板只隐藏视图，生成继续；刷新或离开页面时尽力取消并清空。
  window.addEventListener('pagehide', clearChat);
  window.addEventListener('resize', () => { if (isOpen) syncTop(); });

  // 登录框关闭时：未登录说明用户放弃了这次入口；已登录则把焦点交还聊天输入框。
  byId('auth-dialog')?.addEventListener('close', () => {
    if (auth.getState().status !== 'authenticated') {
      pendingOpen = false;
      return;
    }
    if (isOpen) dom.input.focus();
  });
}

/* ---------- 启动 ---------- */

function start() {
  if (!dom.panel || !dom.open || !dom.form || !dom.log) return;
  session.subscribe(render);
  bindEvents();
  render(session.getState());
  updateCounter();

  auth.onBeforeLogout(() => {
    // 退出前先取消并清空，避免令牌失效后取消请求失去凭据；草稿也一并清掉。
    clearChat();
    closePanel();
  });

  auth.subscribe(state => {
    if (state.status === 'authenticated') {
      if (pendingOpen) {
        pendingOpen = false;
        // 由聊天入口发起的登录：先关掉模态登录框，再打开面板并聚焦输入。
        auth.close();
        openPanel();
      }
      return;
    }
    // 'unavailable' 是登录过程中的中间态（已拿到令牌、正在校验账户），不能丢掉待打开意图。
    if (state.status !== 'anonymous') return;
    pendingOpen = false;
    clearChat();
    closePanel();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', start, { once: true });
} else {
  start();
}
