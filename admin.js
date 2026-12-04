/* 官方答案管理子页面交互逻辑；复用 auth-client 会话，不写日志不缓存令牌。 */
import { createAuthClient, AuthClientError, normalizeEmail } from './auth-client.js';
import { createCaptcha } from './hcaptcha.js';

const authClient = createAuthClient();
const byId = id => document.getElementById(id);

const FINALITY_LABELS = {
  PARTIAL: 'PARTIAL · 部分公布',
  PROVISIONAL: 'PROVISIONAL · 暂定结果',
  FINAL: 'FINAL · 最终确认',
  CORRECTED: 'CORRECTED · 更正修订',
};

const ANSWER_STATUS_LABELS = {
  ANSWERED: 'ANSWERED · 已公布',
  PENDING: 'PENDING · 待定',
  UNRESOLVED: 'UNRESOLVED · 未决',
  VOID: 'VOID · 作废',
  NO_AWARD: 'NO_AWARD · 无获奖',
};

const ERROR_MESSAGES = {
  invalid_payload: '提交数据格式或选项不符合题目规则，请检查后重试。',
  unresolved_final_result: '最终确认（FINAL）或更正修订（CORRECTED）不允许存在待定或未决题目。',
  unauthorized: '登录状态已失效，请重新登录。',
  forbidden: '当前账号不在管理员白名单中，无权操作。',
  round_not_found: '未找到指定分站轮次。',
  round_not_locked: '该轮次尚未锁定，无法提交官方答案。',
  revision_conflict: '官方答案已被其他操作更新，请先刷新获取最新修订后再提交。',
  invalid_finality_transition: '所选终态不允许从当前修订转换。',
  invalid_frozen_definition: '该轮次锁定题目定义不完整，无法提交。',
  payload_too_large: '提交内容超过大小限制。',
  database_unavailable: '数据库服务暂不可用，请稍后手动重试。',
  auth_unavailable: '账号认证服务未启用。',
  admin_service_unavailable: '管理服务暂不可用，结果未知请刷新确认后再决定是否重试。',
  deadline_unverified: '该轮次截止时间尚未核验，无法触发预测。',
  prediction_closed: '该轮次已锁定或已超过截止时间，无法触发预测。',
  prediction_in_progress: '该轮次已有正在进行中的预测任务，请等待其完成或过期后再试。',
  request_id_conflict: '请求标识冲突，请刷新后重试。',
  incomplete_definition: '该轮次题目定义不完整，无法触发预测。',
  unscored_unavailable: '当前后端未启用无积分预测服务。',
};

const PREDICTION_STATUS_META = {
  QUEUED: { label: 'QUEUED · 进行中', cls: 'is-pending' },
  UNSCORED: { label: 'UNSCORED · 已完成', cls: 'is-ok' },
  DATA_INSUFFICIENT: { label: 'DATA_INSUFFICIENT · 失败/不足', cls: 'is-fail' },
  FAILED: { label: 'FAILED · 投递失败', cls: 'is-fail' },
  EXPIRED: { label: 'EXPIRED · 已过期', cls: 'is-muted' },
};

const PREDICTION_BLOCKED_TEXT = {
  deadline_unverified: '当前不可预测：该轮次截止时间尚未核验。',
  prediction_closed: '当前不可预测：该轮次已锁定或已超过截止时间。',
  prediction_in_progress: '当前不可重复触发：该轮次已有进行中的预测任务，请等待完成或过期。',
  incomplete_definition: '当前不可预测：该轮次十题定义不完整。',
  unscored_unavailable: '当前不可预测：后端未启用无积分预测功能。',
};

const SUGGESTION_SOURCE_LABELS = {
  ROUND_HISTORY: '已自动回填本轮最近一次预测使用的会话编号，可按需修改。',
  GLOBAL_HISTORY: '本轮暂无记录，已回填最近一次全局预测会话编号，请核对后修改或使用。',
  NONE: '暂无历史会话记录，请手动输入本次参考会话编号。',
};

const state = {
  authConfig: null,
  rounds: [],
  selectedRoundId: '',
  detail: null,
  predictions: null,
  predictionBusy: false,
  predictionPollTimer: null,
  busy: false,
  captchaToken: '',
  captchaWidget: null,
  captchaAbort: null,
};

const dom = {
  banner: byId('admin-banner'),
  userBar: byId('admin-user-bar'),
  userEmail: byId('admin-user-email'),
  logoutBtn: byId('admin-logout'),
  gate: byId('admin-gate'),
  gateLoading: byId('gate-loading'),
  gateUnavailable: byId('gate-unavailable'),
  gateUnavailableMsg: byId('gate-unavailable-msg'),
  gateForbidden: byId('gate-forbidden'),
  forbiddenEmail: byId('forbidden-email'),
  forbiddenLogout: byId('forbidden-logout'),
  gateLogin: byId('gate-login'),
  loginForm: byId('admin-login-form'),
  loginEmail: byId('admin-login-email'),
  loginPassword: byId('admin-login-password'),
  loginError: byId('admin-login-error'),
  loginSubmit: byId('admin-login-submit'),
  captchaState: byId('admin-captcha-state'),
  captchaMount: byId('admin-captcha-mount'),
  captchaStart: byId('admin-captcha-start'),
  workspace: byId('admin-workspace'),
  roundSelect: byId('admin-round-select'),
  refreshBtn: byId('admin-refresh'),
  metaStatus: byId('meta-status'),
  metaLockedAt: byId('meta-locked-at'),
  metaRevision: byId('meta-revision'),
  metaFinality: byId('meta-finality'),
  lockWarning: byId('lock-warning'),
  form: byId('official-form'),
  finalitySelect: byId('finality-select'),
  defaultBasis: byId('default-basis'),
  fillEmptyBasis: byId('fill-empty-basis'),
  fillAllBasis: byId('fill-all-basis'),
  submitBtn: byId('submit-official-btn'),
  questionsList: byId('questions-list'),
  revisionsCount: byId('revisions-count'),
  revisionsList: byId('revisions-list'),
  predictionPollHint: byId('prediction-poll-hint'),
  predictionRefreshBtn: byId('prediction-refresh-btn'),
  predictionBlockedNote: byId('prediction-blocked-note'),
  predictionTriggerForm: byId('prediction-trigger-form'),
  predictionSessionInput: byId('prediction-session-input'),
  predictionSessionHint: byId('prediction-session-hint'),
  predictionTriggerBtn: byId('prediction-trigger-btn'),
  predictionRunsList: byId('prediction-runs-list'),
};

function showBanner(text, kind = 'info') {
  if (!text) {
    dom.banner.hidden = true;
    dom.banner.textContent = '';
    return;
  }
  dom.banner.textContent = text;
  dom.banner.className = `admin-banner is-${kind}`;
  dom.banner.hidden = false;
}

function showGate(which) {
  dom.workspace.hidden = true;
  dom.gate.hidden = false;
  dom.gateLoading.hidden = which !== 'loading';
  dom.gateUnavailable.hidden = which !== 'unavailable';
  dom.gateForbidden.hidden = which !== 'forbidden';
  dom.gateLogin.hidden = which !== 'login';
}

function showWorkspace() {
  dom.gate.hidden = true;
  dom.workspace.hidden = false;
}

function destroyCaptcha() {
  state.captchaToken = '';
  state.captchaAbort?.abort();
  state.captchaAbort = null;
  state.captchaWidget?.destroy();
  state.captchaWidget = null;
  dom.captchaMount.textContent = '';
  dom.captchaState.textContent = '未完成';
  dom.captchaState.classList.remove('is-ready');
  dom.captchaStart.disabled = false;
}

function updateUserBar(user) {
  if (user) {
    dom.userEmail.textContent = user.email;
    dom.userBar.hidden = false;
  } else {
    dom.userEmail.textContent = '';
    dom.userBar.hidden = true;
  }
}

async function adminRequest(path, { method = 'GET', body } = {}) {
  const token = authClient.getToken();
  if (!token) throw { code: 'unauthorized', status: 401 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(path, {
      method,
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw { code: data?.error || 'admin_service_unavailable', status: response.status };
    }
    return data;
  } catch (error) {
    if (error && typeof error.code === 'string') throw error;
    throw { code: 'admin_service_unavailable', status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

function errorText(error) {
  if (error instanceof AuthClientError) return error.message;
  return ERROR_MESSAGES[error?.code] || ERROR_MESSAGES.admin_service_unavailable;
}

function renderRoundOptions() {
  dom.roundSelect.textContent = '';
  if (!state.rounds.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无轮次数据';
    dom.roundSelect.appendChild(opt);
    return;
  }
  for (const round of state.rounds) {
    const opt = document.createElement('option');
    opt.value = round.round_id;
    const rev = round.current_revision_no ? `v${round.current_revision_no} ${round.current_finality}` : '未录入';
    const lockTag = round.submittable ? '可提交' : '未锁定';
    opt.textContent = `#${round.round_id} · ${round.season_year} ${round.display_name} [${round.status}/${lockTag}] · ${rev}`;
    dom.roundSelect.appendChild(opt);
  }
  dom.roundSelect.value = state.selectedRoundId;
}

function ruleText(q) {
  if (q.answer_format === 'NUMERIC') {
    return `数值 (${q.minimum ?? '?'} ~ ${q.maximum ?? '?'}，步长 ${q.step ?? '?'})`;
  }
  if (q.min_selections === 1 && q.max_selections === 1) return '单选';
  const count = q.min_selections === q.max_selections
    ? `选 ${q.min_selections} 项`
    : `选 ${q.min_selections}~${q.max_selections} 项`;
  return q.ordered ? `${count} · 按顺序` : `${count} · 不限顺序`;
}

function buildQuestionCard(q, existingAnswer, submittable) {
  const card = document.createElement('div');
  card.className = 'question-card';
  card.dataset.sourceQuestionId = q.source_question_id;

  const head = document.createElement('div');
  head.className = 'question-head';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'question-title-wrap';
  const noEl = document.createElement('span');
  noEl.className = 'q-no';
  noEl.textContent = `Q${q.question_no}`;
  const titleEl = document.createElement('h3');
  titleEl.className = 'q-title';
  titleEl.textContent = q.title;
  titleWrap.append(noEl, titleEl);

  const ruleTag = document.createElement('span');
  ruleTag.className = 'q-rule-tag';
  ruleTag.textContent = ruleText(q);
  head.append(titleWrap, ruleTag);

  const controls = document.createElement('div');
  controls.className = 'question-controls';

  const statusSelect = document.createElement('select');
  statusSelect.className = 'admin-select q-status';
  statusSelect.disabled = !submittable;
  const statuses = ['ANSWERED', 'PENDING', 'UNRESOLVED', 'VOID'];
  if (q.no_award_allowed) statuses.push('NO_AWARD');
  for (const s of statuses) {
    const opt = document.createElement('option');
    opt.value = s;
    opt.textContent = ANSWER_STATUS_LABELS[s] || s;
    statusSelect.appendChild(opt);
  }
  statusSelect.value = existingAnswer?.status && statuses.includes(existingAnswer.status)
    ? existingAnswer.status : 'ANSWERED';

  const pickWrap = document.createElement('div');
  pickWrap.className = 'q-picks';

  const existingPicks = existingAnswer?.picks || [];
  if (q.answer_format === 'NUMERIC') {
    const slots = document.createElement('div');
    slots.className = 'ordered-slots';
    const count = Math.max(1, q.max_selections || 1);
    for (let i = 0; i < count; i++) {
      const item = document.createElement('label');
      item.className = 'slot-item';
      const label = document.createElement('span');
      label.textContent = q.ordered ? `第 ${i + 1} 位数值` : (count > 1 ? `数值 ${i + 1}` : '官方数值');
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'q-numeric-input';
      input.disabled = !submittable;
      input.placeholder = `${q.minimum ?? ''} ~ ${q.maximum ?? ''}`;
      input.value = existingPicks[i]?.numeric_value ?? '';
      item.append(label, input);
      slots.appendChild(item);
    }
    pickWrap.appendChild(slots);
  } else if (q.ordered || (q.max_selections === 1 && q.min_selections === 1)) {
    const slots = document.createElement('div');
    slots.className = 'ordered-slots';
    const count = Math.max(1, q.max_selections || 1);
    for (let i = 0; i < count; i++) {
      const item = document.createElement('label');
      item.className = 'slot-item';
      const label = document.createElement('span');
      label.textContent = q.ordered ? `第 ${i + 1} 位${i < q.min_selections ? ' *' : '（可选）'}` : '官方选项';
      const select = document.createElement('select');
      select.className = 'admin-select q-option-select';
      select.disabled = !submittable;
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = '— 请选择 —';
      select.appendChild(blank);
      for (const opt of q.options || []) {
        const el = document.createElement('option');
        el.value = opt.option_key;
        el.textContent = opt.label;
        select.appendChild(el);
      }
      select.value = existingPicks[i]?.option_key || '';
      item.append(label, select);
      slots.appendChild(item);
    }
    pickWrap.appendChild(slots);
  } else {
    const selectedSet = new Set(existingPicks.map(p => p.option_key).filter(Boolean));
    const chips = document.createElement('div');
    chips.className = 'multi-options';
    for (const opt of q.options || []) {
      const chip = document.createElement('label');
      chip.className = 'option-chip';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = opt.option_key;
      box.checked = selectedSet.has(opt.option_key);
      box.disabled = !submittable;
      if (box.checked) chip.classList.add('is-checked');
      box.addEventListener('change', () => chip.classList.toggle('is-checked', box.checked));
      const text = document.createElement('span');
      text.textContent = opt.label;
      chip.append(box, text);
      chips.appendChild(chip);
    }
    pickWrap.appendChild(chips);
  }

  const syncPickVisibility = () => {
    pickWrap.hidden = statusSelect.value !== 'ANSWERED';
  };
  statusSelect.addEventListener('change', syncPickVisibility);
  syncPickVisibility();

  controls.append(statusSelect, pickWrap);

  const footer = document.createElement('div');
  footer.className = 'q-footer';
  const basisInput = document.createElement('input');
  basisInput.type = 'text';
  basisInput.className = 'q-basis-input';
  basisInput.disabled = !submittable;
  basisInput.placeholder = '依据说明（必填，如 FIA 官方赛果）';
  basisInput.value = existingAnswer?.basis || dom.defaultBasis.value || '';
  const errEl = document.createElement('p');
  errEl.className = 'q-error';
  errEl.hidden = true;
  footer.append(basisInput, errEl);

  card.append(head, controls, footer);
  return card;
}

function renderQuestions(answersSource) {
  const detail = state.detail;
  dom.questionsList.textContent = '';
  if (!detail || !detail.questions?.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = '当前轮次暂无题目定义。';
    dom.questionsList.appendChild(p);
    return;
  }
  const bySource = new Map((answersSource || []).map(a => [a.source_question_id, a]));
  const submittable = Boolean(detail.round.submittable);
  for (const q of detail.questions) {
    dom.questionsList.appendChild(buildQuestionCard(q, bySource.get(q.source_question_id), submittable));
  }
}

function formatPickSummary(answer, questionMap) {
  if (answer.status !== 'ANSWERED') return ANSWER_STATUS_LABELS[answer.status] || answer.status;
  const q = questionMap.get(answer.source_question_id);
  const optMap = new Map((q?.options || []).map(o => [o.option_key, o.label]));
  return (answer.picks || []).map(p => {
    const val = p.value_kind === 'NUMERIC' ? p.numeric_value : (optMap.get(p.option_key) || p.option_key);
    return p.position ? `${p.position}. ${val}` : val;
  }).join(' / ');
}

function renderRevisions() {
  const detail = state.detail;
  const revisions = detail?.revisions || [];
  dom.revisionsCount.textContent = `共 ${revisions.length} 条`;
  dom.revisionsList.textContent = '';
  if (!revisions.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = '暂无官方答案修订记录。';
    dom.revisionsList.appendChild(p);
    return;
  }
  const questionMap = new Map((detail.questions || []).map(q => [q.source_question_id, q]));
  for (const rev of revisions) {
    const card = document.createElement('div');
    card.className = 'revision-card';

    const head = document.createElement('div');
    head.className = 'revision-head';

    const meta = document.createElement('div');
    meta.className = 'revision-meta';
    const badge = document.createElement('span');
    badge.className = 'badge badge-outline';
    badge.textContent = `v${rev.revision_no} · ${rev.finality}`;
    const info = document.createElement('span');
    info.className = 'muted';
    info.textContent = `ID #${rev.official_result_id} · ${rev.verified_at || rev.created_at || '—'} · ${rev.source_mode || '—'} (${rev.permission_ref || '—'})`;
    meta.append(badge, info);

    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'btn-secondary';
    loadBtn.textContent = '回填到表单';
    loadBtn.disabled = !detail.round.submittable;
    loadBtn.addEventListener('click', () => {
      renderQuestions(rev.answers);
      showBanner(`已将修订 v${rev.revision_no} 回填到表单，可修改后提交新修订。`, 'info');
    });

    head.append(meta, loadBtn);

    const grid = document.createElement('div');
    grid.className = 'rev-answers';
    const sorted = [...(rev.answers || [])].sort((a, b) => {
      const qa = questionMap.get(a.source_question_id)?.question_no ?? 99;
      const qb = questionMap.get(b.source_question_id)?.question_no ?? 99;
      return qa - qb;
    });
    for (const ans of sorted) {
      const q = questionMap.get(ans.source_question_id);
      const line = document.createElement('div');
      line.className = 'rev-answer-line';
      const strong = document.createElement('strong');
      strong.textContent = `Q${q?.question_no ?? '?'}：`;
      const span = document.createElement('span');
      span.textContent = formatPickSummary(ans, questionMap);
      line.append(strong, span);
      grid.appendChild(line);
    }

    card.append(head, grid);
    dom.revisionsList.appendChild(card);
  }
}

function renderDetail() {
  const detail = state.detail;
  if (!detail) return;
  const r = detail.round;
  dom.metaStatus.textContent = `${r.status}${r.submittable ? '（可提交）' : '（未锁定）'}`;
  dom.metaLockedAt.textContent = r.locked_at || '未锁定';
  dom.metaRevision.textContent = r.current_revision_no ? `v${r.current_revision_no} (#${r.current_official_result_id})` : '尚未录入';
  dom.metaFinality.textContent = r.current_finality || '—';
  dom.lockWarning.hidden = Boolean(r.submittable);

  dom.finalitySelect.textContent = '';
  for (const fin of detail.allowed_finalities || []) {
    const opt = document.createElement('option');
    opt.value = fin;
    opt.textContent = FINALITY_LABELS[fin] || fin;
    dom.finalitySelect.appendChild(opt);
  }
  if (detail.allowed_finalities?.includes('FINAL')) {
    dom.finalitySelect.value = 'FINAL';
  }
  const canSubmit = Boolean(r.submittable) && (detail.allowed_finalities?.length > 0) && (detail.questions?.length === 10);
  dom.finalitySelect.disabled = !canSubmit;
  dom.submitBtn.disabled = !canSubmit;
  const nextRev = (r.current_revision_no || 0) + 1;
  dom.submitBtn.textContent = canSubmit ? `提交新修订 (v${nextRev})` : '当前不可提交';

  renderQuestions(detail.current?.answers || null);
  renderRevisions();
}

function stopPredictionPolling() {
  if (state.predictionPollTimer) {
    clearTimeout(state.predictionPollTimer);
    state.predictionPollTimer = null;
  }
  if (dom.predictionPollHint) dom.predictionPollHint.textContent = '';
}

function schedulePredictionPolling(roundId) {
  stopPredictionPolling();
  if (!state.predictions?.in_progress || state.selectedRoundId !== roundId) return;
  dom.predictionPollHint.textContent = '存在进行中任务，每 5 秒自动刷新…';
  state.predictionPollTimer = setTimeout(() => {
    state.predictionPollTimer = null;
    if (state.selectedRoundId === roundId) {
      void loadRoundPredictions(roundId, { fillInput: false, silent: true });
    }
  }, 5000);
}

function renderPredictions({ fillInput = false } = {}) {
  const data = state.predictions;
  dom.predictionRunsList.textContent = '';
  if (!data) {
    dom.predictionBlockedNote.hidden = true;
    dom.predictionSessionHint.textContent = '';
    dom.predictionSessionInput.disabled = true;
    dom.predictionTriggerBtn.disabled = true;
    stopPredictionPolling();
    return;
  }

  if (fillInput) {
    dom.predictionSessionInput.value = data.suggested_reference_session_key != null
      ? String(data.suggested_reference_session_key)
      : '';
  }
  dom.predictionSessionHint.textContent = SUGGESTION_SOURCE_LABELS[data.suggestion_source]
    || SUGGESTION_SOURCE_LABELS.NONE;

  if (data.blocked_reason) {
    dom.predictionBlockedNote.textContent = PREDICTION_BLOCKED_TEXT[data.blocked_reason]
      || `当前不可触发预测（${data.blocked_reason}）。`;
    dom.predictionBlockedNote.hidden = false;
  } else {
    dom.predictionBlockedNote.hidden = true;
    dom.predictionBlockedNote.textContent = '';
  }

  const canTrigger = Boolean(data.predictable) && !state.predictionBusy;
  dom.predictionSessionInput.disabled = !data.predictable || state.predictionBusy;
  dom.predictionTriggerBtn.disabled = !canTrigger;
  dom.predictionTriggerBtn.textContent = state.predictionBusy ? '触发中…' : '手动触发一次预测';

  const items = data.items || [];
  if (!items.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = '该轮次暂无预测任务记录。';
    dom.predictionRunsList.appendChild(p);
  } else {
    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'prediction-run-card';

      const head = document.createElement('div');
      head.className = 'prediction-run-head';

      const meta = document.createElement('div');
      meta.className = 'prediction-run-meta';
      const statusMeta = PREDICTION_STATUS_META[item.status] || { label: item.status || 'UNKNOWN', cls: 'is-muted' };
      const badge = document.createElement('span');
      badge.className = `pred-badge ${statusMeta.cls}`;
      badge.textContent = statusMeta.label;
      const runInfo = document.createElement('strong');
      runInfo.textContent = `Run #${item.run_id}`;
      const sessionInfo = document.createElement('span');
      sessionInfo.className = 'muted';
      sessionInfo.textContent = `session_key: ${item.reference_session_key ?? '—'}`;
      meta.append(badge, runInfo, sessionInfo);

      const timeEl = document.createElement('span');
      timeEl.className = 'muted';
      const ts = item.generated_at || item.created_at || item.data_cutoff_at || '—';
      timeEl.textContent = item.generated_at ? `完成于 ${ts}` : `创建于 ${ts}`;

      head.append(meta, timeEl);
      card.appendChild(head);

      if (item.limitations?.length) {
        const lim = document.createElement('div');
        lim.className = 'prediction-run-limitations';
        lim.textContent = `说明 / 失败原因：${item.limitations.join('；')}`;
        card.appendChild(lim);
      }

      dom.predictionRunsList.appendChild(card);
    }
  }

  schedulePredictionPolling(data.round_id);
}

async function loadRoundPredictions(roundId, { fillInput = false, silent = false } = {}) {
  if (!roundId) return;
  try {
    const data = await adminRequest(`/api/v1/admin/rounds/${roundId}/predictions`);
    if (state.selectedRoundId !== roundId) return;
    state.predictions = data;
    renderPredictions({ fillInput });
  } catch (error) {
    if (error.status === 401) { handleUnauthorized(); return; }
    if (error.status === 403) { handleForbidden(); return; }
    if (!silent) showBanner(errorText(error), 'error');
    stopPredictionPolling();
  }
}

async function loadRoundDetail(roundId) {
  if (!roundId) return;
  stopPredictionPolling();
  state.selectedRoundId = roundId;
  dom.roundSelect.value = roundId;
  try {
    const [detail] = await Promise.all([
      adminRequest(`/api/v1/admin/rounds/${roundId}/official-results`),
      loadRoundPredictions(roundId, { fillInput: true }),
    ]);
    if (state.selectedRoundId !== roundId) return;
    state.detail = detail;
    renderDetail();
  } catch (error) {
    if (error.status === 401) { handleUnauthorized(); return; }
    if (error.status === 403) { handleForbidden(); return; }
    showBanner(errorText(error), 'error');
  }
}

async function loadRounds(preferredRoundId, { keepBanner = false } = {}) {
  if (!keepBanner) showBanner('');
  try {
    const data = await adminRequest('/api/v1/admin/rounds');
    state.rounds = data?.items || [];
    const target = (preferredRoundId && state.rounds.some(r => r.round_id === preferredRoundId))
      ? preferredRoundId
      : (state.rounds.find(r => r.submittable)?.round_id || state.rounds[0]?.round_id || '');
    state.selectedRoundId = target;
    renderRoundOptions();
    showWorkspace();
    if (target) {
      await loadRoundDetail(target);
    } else {
      state.detail = null;
      state.predictions = null;
      renderPredictions();
      dom.questionsList.textContent = '';
      dom.revisionsList.textContent = '';
    }
  } catch (error) {
    if (error.status === 401) { handleUnauthorized(); return; }
    if (error.status === 403) { handleForbidden(); return; }
    showBanner(errorText(error), 'error');
  }
}

function handleUnauthorized() {
  stopPredictionPolling();
  updateUserBar(null);
  destroyCaptcha();
  showGate('login');
  showBanner('登录已失效，请重新登录。', 'error');
}

function handleForbidden() {
  const user = authClient.getState().user;
  updateUserBar(user);
  dom.forbiddenEmail.textContent = user?.email || '';
  showGate('forbidden');
}

function collectSubmission() {
  const detail = state.detail;
  const finality = dom.finalitySelect.value;
  const requiresResolved = finality === 'FINAL' || finality === 'CORRECTED';
  const answers = [];
  let hasError = false;

  const cards = [...dom.questionsList.querySelectorAll('.question-card')];
  const qMap = new Map(detail.questions.map(q => [q.source_question_id, q]));

  for (const card of cards) {
    const sourceId = card.dataset.sourceQuestionId;
    const q = qMap.get(sourceId);
    const status = card.querySelector('.q-status').value;
    const basis = card.querySelector('.q-basis-input').value.trim();
    const errEl = card.querySelector('.q-error');
    const setErr = msg => {
      errEl.textContent = msg;
      errEl.hidden = !msg;
      card.classList.toggle('has-error', Boolean(msg));
      if (msg) hasError = true;
    };
    setErr('');

    if (!basis) {
      setErr('请填写依据说明。');
      continue;
    }
    if (requiresResolved && (status === 'PENDING' || status === 'UNRESOLVED')) {
      setErr(`${finality} 终态下不能选择 ${status}。`);
      continue;
    }

    const picks = [];
    if (status === 'ANSWERED') {
      if (q.answer_format === 'NUMERIC') {
        const inputs = [...card.querySelectorAll('.q-numeric-input')];
        for (let i = 0; i < inputs.length; i++) {
          const val = inputs[i].value.trim();
          if (!val) continue;
          if (!/^-?(0|[1-9][0-9]{0,13})(\.[0-9]{0,5}[1-9])?$/.test(val)) {
            setErr('数值格式无效，请输入规范十进制数字（无多余尾零）。');
            break;
          }
          picks.push({
            value_kind: 'NUMERIC',
            option_key: null,
            numeric_value: val,
            position: q.ordered ? picks.length + 1 : null,
          });
        }
      } else if (q.ordered || (q.max_selections === 1 && q.min_selections === 1)) {
        const selects = [...card.querySelectorAll('.q-option-select')];
        let sawEmpty = false;
        for (let i = 0; i < selects.length; i++) {
          const key = selects[i].value;
          if (!key) { sawEmpty = true; continue; }
          if (q.ordered && sawEmpty) {
            setErr('有序题目不能跳位留空。');
            break;
          }
          picks.push({
            value_kind: 'OPTION',
            option_key: key,
            numeric_value: null,
            position: q.ordered ? picks.length + 1 : null,
          });
        }
      } else {
        const checked = [...card.querySelectorAll('.multi-options input[type="checkbox"]:checked')];
        for (const box of checked) {
          picks.push({ value_kind: 'OPTION', option_key: box.value, numeric_value: null, position: null });
        }
      }

      if (!errEl.hidden) continue;
      const uniqueKeys = new Set(picks.map(p => `${p.value_kind}:${p.option_key}:${p.numeric_value}`));
      if (uniqueKeys.size !== picks.length) {
        setErr('同一题目不能选择重复选项。');
        continue;
      }
      if (picks.length < q.min_selections || picks.length > q.max_selections) {
        setErr(`需选择 ${q.min_selections === q.max_selections ? q.min_selections : `${q.min_selections}~${q.max_selections}`} 项。`);
        continue;
      }
    }

    answers.push({ source_question_id: sourceId, status, picks, basis });
  }

  if (hasError || answers.length !== 10) return null;
  return {
    finality,
    expected_supersedes_id: detail.round.current_official_result_id ?? null,
    answers,
  };
}

dom.form.addEventListener('submit', async event => {
  event.preventDefault();
  if (state.busy || !state.detail?.round?.submittable) return;
  showBanner('');
  const payload = collectSubmission();
  if (!payload) {
    showBanner('请先修正标红题目的填写错误。', 'error');
    return;
  }
  state.busy = true;
  dom.submitBtn.disabled = true;
  dom.submitBtn.textContent = '提交中…';
  try {
    const res = await adminRequest(`/api/v1/admin/rounds/${state.selectedRoundId}/official-results`, {
      method: 'POST',
      body: payload,
    });
    showBanner(`提交成功：已写入修订 v${res.revision.revision_no} (${res.revision.finality})。`, 'success');
    await loadRounds(state.selectedRoundId, { keepBanner: true });
  } catch (error) {
    if (error.status === 401) { handleUnauthorized(); return; }
    if (error.status === 403) { handleForbidden(); return; }
    showBanner(errorText(error), 'error');
    renderDetail();
  } finally {
    state.busy = false;
  }
});

dom.roundSelect.addEventListener('change', () => {
  if (dom.roundSelect.value) void loadRoundDetail(dom.roundSelect.value);
});

dom.refreshBtn.addEventListener('click', () => {
  if (!state.busy) void loadRounds(state.selectedRoundId);
});

dom.predictionRefreshBtn.addEventListener('click', () => {
  if (state.selectedRoundId && !state.predictionBusy) {
    void loadRoundPredictions(state.selectedRoundId, { fillInput: false });
  }
});

dom.predictionTriggerForm.addEventListener('submit', async event => {
  event.preventDefault();
  const roundId = state.selectedRoundId;
  if (!roundId || state.predictionBusy || !state.predictions?.predictable) return;
  showBanner('');

  const rawSession = dom.predictionSessionInput.value.trim();
  if (!/^[1-9][0-9]{0,8}$/.test(rawSession)) {
    showBanner('请输入有效的正整数 reference_session_key。', 'error');
    return;
  }
  const sessionKey = Number(rawSession);
  const roundMeta = state.rounds.find(r => r.round_id === roundId);
  const roundLabel = roundMeta ? `#${roundMeta.round_id} ${roundMeta.season_year} ${roundMeta.display_name}` : `#${roundId}`;
  const confirmed = window.confirm(
    `确认立即触发一次预测？\n\n分站：${roundLabel}\n参考会话（reference_session_key）：${sessionKey}\n\n注意：本次操作将向 Agent 投递任务并产生真实付费模型调用。`
  );
  if (!confirmed) return;

  state.predictionBusy = true;
  renderPredictions({ fillInput: false });
  try {
    const requestId = crypto.randomUUID();
    const res = await adminRequest(`/api/v1/admin/rounds/${roundId}/predictions`, {
      method: 'POST',
      body: { reference_session_key: sessionKey, request_id: requestId },
    });
    showBanner(
      `已触发预测任务：Run #${res.run_id}（session_key=${res.reference_session_key}，状态 ${res.status}），正在跟踪执行结果。`,
      'success'
    );
    await loadRoundPredictions(roundId, { fillInput: false });
  } catch (error) {
    if (error.status === 401) { handleUnauthorized(); return; }
    if (error.status === 403) { handleForbidden(); return; }
    showBanner(errorText(error), 'error');
    await loadRoundPredictions(roundId, { fillInput: false, silent: true });
  } finally {
    state.predictionBusy = false;
    renderPredictions({ fillInput: false });
  }
});

window.addEventListener('beforeunload', stopPredictionPolling);

dom.fillEmptyBasis.addEventListener('click', () => {
  const val = dom.defaultBasis.value.trim();
  if (!val) return;
  for (const input of dom.questionsList.querySelectorAll('.q-basis-input')) {
    if (!input.disabled && !input.value.trim()) input.value = val;
  }
});

dom.fillAllBasis.addEventListener('click', () => {
  const val = dom.defaultBasis.value.trim();
  if (!val) return;
  for (const input of dom.questionsList.querySelectorAll('.q-basis-input')) {
    if (!input.disabled) input.value = val;
  }
});

dom.captchaStart.addEventListener('click', async () => {
  const sitekey = state.authConfig?.sitekeys?.login;
  if (!sitekey) return;
  destroyCaptcha();
  dom.captchaStart.disabled = true;
  dom.captchaState.textContent = '加载中…';
  const abort = new AbortController();
  state.captchaAbort = abort;
  try {
    state.captchaWidget = await createCaptcha({
      container: dom.captchaMount,
      sitekey,
      signal: abort.signal,
      onToken: token => {
        state.captchaToken = token;
        dom.captchaState.textContent = '已通过';
        dom.captchaState.classList.add('is-ready');
      },
      onExpired: () => {
        state.captchaToken = '';
        dom.captchaState.textContent = '已过期，请重验';
        dom.captchaState.classList.remove('is-ready');
      },
      onError: () => {
        state.captchaToken = '';
        dom.captchaState.textContent = '验证失败，请重试';
        dom.captchaState.classList.remove('is-ready');
      },
    });
    dom.captchaState.textContent = '请完成挑战';
  } catch (error) {
    dom.captchaState.textContent = error.message || '加载失败';
    dom.captchaStart.disabled = false;
  }
});

dom.loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  dom.loginError.hidden = true;
  let email;
  try { email = normalizeEmail(dom.loginEmail.value); }
  catch { dom.loginError.textContent = '请输入有效的邮箱地址。'; dom.loginError.hidden = false; return; }
  const password = dom.loginPassword.value;
  if (!password) { dom.loginError.textContent = '请输入密码。'; dom.loginError.hidden = false; return; }
  if (!state.captchaToken) { dom.loginError.textContent = '请先完成人机验证。'; dom.loginError.hidden = false; return; }

  const token = state.captchaToken;
  state.captchaToken = '';
  dom.loginSubmit.disabled = true;
  dom.loginSubmit.textContent = '登录中…';
  try {
    const user = await authClient.login({ email, password, hcaptchaResponse: token });
    dom.loginPassword.value = '';
    destroyCaptcha();
    updateUserBar(user);
    await loadRounds();
  } catch (error) {
    state.captchaWidget?.reset();
    dom.captchaState.textContent = '请重新验证';
    dom.captchaState.classList.remove('is-ready');
    dom.loginError.textContent = errorText(error);
    dom.loginError.hidden = false;
  } finally {
    dom.loginSubmit.disabled = false;
    dom.loginSubmit.textContent = '登录并进入管理页';
  }
});

async function handleLogout() {
  try {
    stopPredictionPolling();
    await authClient.logoutAll();
    updateUserBar(null);
    destroyCaptcha();
    showGate('login');
    showBanner('已退出全部设备。', 'info');
  } catch (error) {
    showBanner(errorText(error), 'error');
  }
}

dom.logoutBtn.addEventListener('click', handleLogout);
dom.forbiddenLogout.addEventListener('click', handleLogout);

async function init() {
  showGate('loading');
  try {
    state.authConfig = await authClient.getConfig();
  } catch {
    dom.gateUnavailableMsg.textContent = '无法读取认证配置，请稍后刷新重试。';
    showGate('unavailable');
    return;
  }
  if (!state.authConfig.enabled) {
    dom.gateUnavailableMsg.textContent = state.authConfig.reason === 'configuration_unavailable'
      ? '账号认证配置不完整，管理员页面暂不可用。'
      : '当前部署未启用账号认证，管理员页面暂不可用。';
    showGate('unavailable');
    return;
  }
  try {
    const user = await authClient.restore();
    if (!user) {
      updateUserBar(null);
      showGate('login');
      return;
    }
    updateUserBar(user);
    await loadRounds();
  } catch (error) {
    showBanner(errorText(error), 'error');
    showGate('login');
  }
}

void init();
