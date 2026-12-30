/* ============================================================================
 * 12-noise-quiet-quest.js — V13 教室音量監測／寶箱任務
 * 保留單一麥克風分析引擎；只在本機處理音量指數，不錄音、不上傳音訊。
 * 相容 V12.2.1 歷史資料及進行中舊任務。
 * ============================================================================ */
(() => {
  'use strict';

  const STORAGE_KEY = 'classroom_noise_quiet_quest_v1';
  const CLOUD_CONFIG_KEY = 'smart_classroom_cloud_sync_cfg_v1';
  const app = () => document.getElementById('nq-quest-app');
  const escapeHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const makeId = prefix => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const nowIso = () => new Date().toISOString();
  const pad = n => String(n).padStart(2, '0');
  const timeOf = iso => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? '--:--:--' : `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  };
  const fmtDuration = ms => {
    const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    return `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`;
  };
  const safeJson = (raw, fallback) => {
    try { return raw ? JSON.parse(raw) : fallback; } catch (_) { return fallback; }
  };
  const clamp = (value, min, max, fallback = min) => {
    const n = Number(value);
    return Math.max(min, Math.min(max, Number.isFinite(n) ? n : fallback));
  };
  const isTeacher = () => typeof window.isTeacherAdminUnlocked === 'function' && window.isTeacherAdminUnlocked();

  // V13 預設：黃燈倒退 60 秒；紅燈重置當前星星進度，不直接扣已累積星星。
  const defaultConfig = () => ({
    durationMin: 30,
    starIntervalMin: 2,
    yellowMode: 'reverse',
    yellowTriggerSec: 2,
    yellowReverseSec: 60,
    redTriggerSec: 3,
    redMode: 'reset',
    redPenalty: 1,
    redCooldownSec: 30,
    redPenaltyCap: 5
  });

  let db = safeJson(localStorage.getItem(STORAGE_KEY), null);
  if (!db || typeof db !== 'object' || !db.classes || typeof db.classes !== 'object') {
    db = { version: 2, classes: {}, updatedAt: nowIso() };
  }
  db.version = 2;
  let task = null;
  let lastSamplePerf = 0;
  let lastUiAt = 0;
  let watchdog = null;
  // 僅供一般監測畫面使用的平滑狀態；不參與綠黃紅判定或寶箱任務運算。
  let visualVolume = null;
  let visualUpdatedAt = 0;
  let visualLitCount = 0;
  let visualLevel = 'green';
  let visualLevelCandidate = 'green';
  let visualLevelCandidateSince = 0;

  function className() {
    const config = safeJson(localStorage.getItem(CLOUD_CONFIG_KEY), {});
    return config && typeof config.className === 'string' && config.className.trim() ? config.className.trim() : '預設班級';
  }

  function classData() {
    const name = className();
    if (!db.classes[name]) db.classes[name] = { config: defaultConfig(), activeTask: null, history: [] };
    const data = db.classes[name];
    data.config = { ...defaultConfig(), ...(data.config && typeof data.config === 'object' ? data.config : {}) };
    if (!data.activeTask) data.activeTask = null;
    if (!Array.isArray(data.history)) data.history = [];
    return data;
  }

  function save() {
    db.version = 2;
    db.updatedAt = nowIso();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
      return true;
    } catch (error) {
      console.error('寶箱任務資料儲存失敗', error);
      alert('寶箱任務資料無法儲存，請先匯出完整備份並確認瀏覽器儲存空間。');
      return false;
    }
  }

  function roster() {
    try {
      return (typeof pointsData !== 'undefined' && Array.isArray(pointsData.students) ? pointsData.students : [])
        .slice().sort((a, b) => (Number(a.num) || 0) - (Number(b.num) || 0));
    } catch (_) { return []; }
  }

  function requireTeacher() {
    if (isTeacher()) return true;
    alert('寶箱任務設定、開始及結算僅限教師操作，請先解鎖教師後台。');
    if (typeof toggleStarAdminMode === 'function') toggleStarAdminMode();
    return false;
  }

  function showView(which) {
    const quest = which === 'quest';
    document.querySelectorAll('.nq-view-tab').forEach(button => {
      const active = button.dataset.nqView === (quest ? 'quest' : 'monitor');
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const monitorView = document.getElementById('nq-monitor-view');
    const questView = document.getElementById('nq-quest-view');
    if (monitorView) { monitorView.classList.toggle('is-active', !quest); monitorView.hidden = quest; }
    if (questView) { questView.classList.toggle('is-active', quest); questView.hidden = !quest; }
    if (quest) render();
  }

  function chestSvg() {
    return `<svg class="nq-chest-svg" viewBox="0 0 220 190" role="img" aria-label="寶箱">
      <defs>
        <linearGradient id="nqwood" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#b87932"/><stop offset="1" stop-color="#70401e"/></linearGradient>
        <linearGradient id="nqgold" x1="0" x2="1"><stop stop-color="#ffe49a"/><stop offset=".5" stop-color="#d99526"/><stop offset="1" stop-color="#fff0b2"/></linearGradient>
      </defs>
      <ellipse class="nq-chest-glow" cx="110" cy="145" rx="96" ry="33"/>
      <g class="nq-chest-lid"><path d="M35 85V65Q35 27 73 27H147Q185 27 185 65V85Z" fill="url(#nqwood)" stroke="#e6b85e" stroke-width="5"/><path d="M55 80V63Q55 46 73 46H147Q165 46 165 63V80" fill="none" stroke="#e8bd69" stroke-width="5"/><path d="M107 31V82" stroke="#6c3b1c" stroke-width="8" opacity=".7"/></g>
      <path d="M25 82H195V151Q195 165 181 165H39Q25 165 25 151Z" fill="url(#nqwood)" stroke="#e6b85e" stroke-width="5"/>
      <path d="M25 105H195M25 143H195" stroke="#6e401e" stroke-width="5"/><path d="M48 83V164M172 83V164" stroke="url(#nqgold)" stroke-width="10"/>
      <rect x="96" y="92" width="28" height="40" rx="7" fill="url(#nqgold)" stroke="#fff0b2" stroke-width="3"/><circle cx="110" cy="108" r="5" fill="#70401e"/><path d="M106 110L103 122H117L114 110" fill="#70401e"/>
      <path d="M31 91H189" stroke="#f8d989" stroke-width="3" opacity=".6"/>
    </svg>`;
  }

  function activeTask() { return classData().activeTask; }

  function syncNoiseControls() {
    const current = activeTask();
    const locked = Boolean(current && ['running', 'paused', 'interrupted'].includes(current.status));
    ['noise-sensitivity', 'noise-threshold'].forEach(id => {
      const element = document.getElementById(id);
      if (element) element.disabled = locked;
    });
    const note = document.querySelector('.nq-calibration-note');
    if (note) {
      note.textContent = locked
        ? `本次任務固定靈敏度 ${current.sensitivity}／紅色門檻 ${current.threshold}；結束任務後可再調整。`
        : '※ 數值為相對音量指數，非校正 dB SPL';
    }
  }

  function rosterRows(selectedIds = [], presentIds = []) {
    const students = roster();
    if (!students.length) return '<div class="nq-empty">目前沒有學生名單，請先到加分區匯入學生資料。</div>';
    return students.map(student => {
      const studentId = String(student.id);
      const isPresent = presentIds.includes(studentId);
      const isParticipating = selectedIds.includes(studentId) && isPresent;
      return `<div class="nq-roster-row" data-student-id="${escapeHtml(studentId)}">
        <span class="nq-roster-name">${escapeHtml(student.num)}號 ${escapeHtml(student.name)}</span>
        <label class="nq-roster-check"><input type="checkbox" name="nq-attendance" value="${escapeHtml(studentId)}" ${isPresent ? 'checked' : ''}>出席</label>
        <label class="nq-roster-check"><input type="checkbox" name="nq-student" value="${escapeHtml(studentId)}" ${isParticipating ? 'checked' : ''} ${isPresent ? '' : 'disabled'}>參與</label>
      </div>`;
    }).join('');
  }

  function stateLabel(level) {
    return level === 'red' ? '紅色警戒' : level === 'yellow' ? '黃色提醒' : '環境舒適';
  }

  function eventRows(events) {
    if (!events || !events.length) return '<div class="nq-empty">目前尚無黃色或紅色警戒事件。保持安靜，讓寶箱繼續累積能量！</div>';
    return events.slice().reverse().map(event => {
      const label = event.level === 'red' ? '🔴 紅色' : '🟡 黃色';
      const duration = event.durationMs == null ? '事件持續中' : `持續 ${Math.max(0, (event.durationMs / 1000).toFixed(1))} 秒`;
      const threshold = Number(event.triggerThresholdSec) > 0
        ? `｜連續達 ${Number(event.triggerThresholdSec).toFixed(1)} 秒後觸發`
        : '';
      const detail = event.actionNote ? `｜${escapeHtml(event.actionNote)}` :
        event.penaltyApplied ? `｜扣除 ${Number(event.penaltyAmount) || 1} 星` :
          event.penaltySkipped ? `｜未扣星（${escapeHtml(event.penaltyReason || '冷卻中')}）` : '';
      return `<div class="nq-event ${event.level === 'red' ? 'red' : ''}"><time>${timeOf(event.at)}</time><b>${label}</b><span>${duration}${threshold}${detail}</span></div>`;
    }).join('');
  }

  function pendingRuleMessage(current) {
    if (current.currentLevel === 'red' && current.currentEvent && current.currentEvent.level === 'red' && !current.currentEvent.redActionEvaluated) {
      const required = Math.max(1, Number(current.redTriggerSec) || 3) * 1000;
      const elapsed = Math.max(0, Number(current.currentEvent.redDurationMs) || 0);
      return `🔴 紅燈確認中 ${(Math.min(elapsed, required) / 1000).toFixed(1)} / ${(required / 1000).toFixed(1)} 秒；尚未執行紅燈處理。`;
    }
    const pending = Math.max(0, Number(current.pendingYellowMs) || 0);
    if (pending > 0 && current.currentLevel === 'green') {
      const required = current.yellowTriggerSec == null ? 0 : Math.max(0, Number(current.yellowTriggerSec) || 0) * 1000;
      if (required > 0) return `🟡 黃燈確認中 ${(pending / 1000).toFixed(1)} / ${(required / 1000).toFixed(1)} 秒；達到門檻前不會逆流或暫停。`;
    }
    if (current.currentLevel === 'yellow') {
      return current.yellowMode === 'reverse'
        ? '🟡 黃燈已連續達到設定門檻，逆流已執行；恢復綠燈後重新累積。'
        : '🟡 黃燈已連續達到設定門檻，目前暫停累積；恢復綠燈後繼續。';
    }
    if (current.currentLevel === 'red' && current.currentEvent && current.currentEvent.redActionEvaluated) {
      return `🔴 紅燈已達處理門檻：${current.currentEvent.actionNote || '已依教師設定處理'}。`;
    }
    return '🟢 綠燈環境，正在累積寶箱星星。';
  }

  function ruleSummary(current) {
    const yellowModeText = current.yellowMode === 'reverse'
      ? `倒退 ${Number(current.yellowReverseSec) || 60} 秒`
      : '暫停累積';
    const yellow = `黃燈連續 ${(Number(current.yellowTriggerSec) || 0).toFixed(1)} 秒後${yellowModeText}`;
    const redMap = { reset: '紅燈重置進度', deduct: `紅燈扣 ${Number(current.redPenalty) || 0} 星`, both: '紅燈重置並扣星', log: '紅燈只記錄' };
    return `${yellow}｜${redMap[current.redMode || 'deduct'] || redMap.deduct}`;
  }

  function render() {
    const host = app();
    if (!host) return;
    const data = classData();
    task = data.activeTask;
    const history = data.history.slice(-8).reverse();
    const current = task;
    try {
      let body = '';
      if (current && ['running', 'paused', 'interrupted'].includes(current.status)) body = renderActive(current);
      else if (current && current.status === 'completed' && !current.settled) body = renderCompleted(current);
      else body = renderSetup(data.config);

      const historyHtml = history.length
        ? history.map(item => {
          const participantCount = Array.isArray(item.participants) ? item.participants.length : 0;
          const absentCount = Array.isArray(item.rosterSnapshot) ? item.rosterSnapshot.filter(s => !s.present).length : 0;
          return `<details class="nq-history-item"><summary>${escapeHtml(item.title)}｜${new Date(item.startedAt).toLocaleString('zh-TW')}｜⭐ ${Number(item.netStars) || 0} ${item.settled ? '（已結算）' : '（未結算）'}</summary>
            <p class="nq-hint">參與 ${participantCount} 人｜缺席 ${absentCount} 人｜綠色 ${fmtDuration(item.greenMs)}｜取得 ${Number(item.earnedStars) || 0} 星｜黃色 ${Number(item.yellowCount) || 0} 次｜紅色 ${Number(item.redCount) || 0} 次｜扣星 ${Number(item.penalties) || 0}</p>
            ${eventRows(item.events || [])}</details>`;
        }).join('')
        : '<div class="nq-empty">尚無寶箱任務歷史紀錄。</div>';

      host.innerHTML = `<div class="nq-quest-header"><div><h2>🎁 寶箱任務</h2><p>全班共同累積安靜能量；每位參與學生獲得相同星數，最後由教師確認結算。</p></div><span class="nq-pill">班級：${escapeHtml(className())}</span></div>
        ${body}
        <section class="nq-panel nq-history-panel"><h3>📜 最近寶箱任務紀錄</h3>${historyHtml}</section>
        <p class="nq-hint">麥克風只在本機即時分析，不保存或上傳聲音。任務期間若切換背景分頁、重新整理或麥克風中斷，系統會暫停計時，避免把未監測時間算成安靜。</p>`;
      syncNoiseControls();
    } catch (error) {
      console.error('寶箱任務渲染錯誤', error);
      host.innerHTML = `<div class="nq-load-warning">寶箱任務頁面發生錯誤：${escapeHtml(error.message || error)}<button class="nq-secondary-btn" data-nq-action="rerender">重新載入畫面</button></div>`;
    }
  }

  function renderSetup(config) {
    if (!isTeacher()) {
      return `<section class="nq-panel nq-locked-panel"><div class="nq-lock-icon">🔒</div><h3>寶箱任務尚未開始</h3><p>目前沒有進行中的任務。教師登入後可以設定安靜時間、星星累積規則，並確認本次出席及參與名單。</p><button type="button" class="nq-primary-btn" data-nq-action="unlock">🔐 教師登入後設定任務</button></section>`;
    }
    const students = roster();
    return `<section class="nq-panel"><h3>⚙️ 建立寶箱任務</h3>
      <form id="nq-setup-form">
        <div class="nq-form-grid">
          <label class="nq-field">任務名稱<input name="title" maxlength="48" value="午休安靜寶箱挑戰" required></label>
          <label class="nq-field">任務時間（分鐘）<input name="durationMin" type="number" min="1" max="240" value="${config.durationMin}" required></label>
          <label class="nq-field">每累積幾分鐘綠色 +1 星<input name="starIntervalMin" type="number" min="1" max="60" value="${config.starIntervalMin}" required></label>
          <label class="nq-field">黃燈持續幾秒才觸發<input name="yellowTriggerSec" type="number" min="0" max="30" value="${config.yellowTriggerSec}" required><small>建議 2 秒，避免短暫音量波動誤觸。</small></label>
          <label class="nq-field">黃燈處理方式<select name="yellowMode"><option value="reverse" ${config.yellowMode === 'reverse' ? 'selected' : ''}>倒退目前星星進度</option><option value="pause" ${config.yellowMode === 'pause' ? 'selected' : ''}>暫停累積、不倒退</option></select></label>
          <label class="nq-field">黃燈倒退秒數<input name="yellowReverseSec" type="number" min="1" max="600" value="${config.yellowReverseSec}" required><small>只有選擇「倒退」時會使用。</small></label>
          <label class="nq-field">紅燈持續幾秒才觸發<input name="redTriggerSec" type="number" min="1" max="30" value="${config.redTriggerSec}" required></label>
          <label class="nq-field">紅燈處理方式<select name="redMode"><option value="reset" ${config.redMode === 'reset' ? 'selected' : ''}>A. 重置目前星星進度</option><option value="deduct" ${config.redMode === 'deduct' ? 'selected' : ''}>B. 扣除寶箱待領星星</option><option value="both" ${config.redMode === 'both' ? 'selected' : ''}>C. 重置進度並扣星</option><option value="log" ${config.redMode === 'log' ? 'selected' : ''}>D. 只記錄事件、不處罰</option></select></label>
          <label class="nq-field">每次紅燈最多扣除星數<input name="redPenalty" type="number" min="0" max="100" value="${config.redPenalty}" required></label>
          <label class="nq-field">紅燈處理冷卻（秒）<input name="redCooldownSec" type="number" min="5" max="600" value="${config.redCooldownSec}" required></label>
          <label class="nq-field">本次任務紅燈扣星上限<input name="redPenaltyCap" type="number" min="0" max="1000" value="${config.redPenaltyCap}" required><small>只限制本次任務由紅燈扣除的總星數。</small></label>
        </div>
        <p class="nq-hint">🟢 綠燈：累積目前星星進度；🟡 黃燈：可選擇倒退或暫停；🔴 紅燈：可重置進度、扣除寶箱待領星星、兩者並行或只記錄。所有扣星只影響本次尚未結算的寶箱星數，不會扣除學生已入帳星星。</p>
        <h3 class="nq-roster-title">👥 本次出席與任務參與名單</h3>
        <div class="nq-participant-tools">
          <button type="button" class="nq-small-btn" data-nq-action="present-all">全班設為出席</button>
          <button type="button" class="nq-small-btn" data-nq-action="absent-all">全班設為缺席</button>
          <button type="button" class="nq-small-btn" data-nq-action="select-all">全選參與</button>
          <button type="button" class="nq-small-btn" data-nq-action="select-none">清空參與</button>
          <span class="nq-hint">缺席學生會自動取消參與，且不會列入獎勵結算。</span>
        </div>
        <div class="nq-roster-head"><span>學生</span><span>出席狀態</span><span>參與本次任務</span></div>
        <div class="nq-participant-grid">${rosterRows(students.map(s => String(s.id)), students.map(s => String(s.id)))}</div>
        <div class="nq-action-row"><button class="nq-primary-btn" type="submit" ${students.length ? '' : 'disabled'}>🎙️ 確認名單並開始任務</button><button class="nq-secondary-btn" type="button" data-nq-action="test-monitor">先測試音量</button></div>
      </form></section>`;
  }

  function renderActive(current) {
    const remaining = Math.max(0, current.durationMs - current.elapsedMs);
    const progress = current.durationMs ? Math.min(100, current.elapsedMs / current.durationMs * 100) : 0;
    const intervalMs = Math.max(1, Number(current.starIntervalMin) || 1) * 60000;
    const starProgress = clamp(current.greenCarryMs, 0, intervalMs, 0);
    const next = intervalMs - starProgress;
    const level = current.currentLevel || 'green';
    const label = current.status === 'running' ? '監測中' : current.status === 'interrupted' ? '監測中斷' : '已暫停';
    const participantHtml = (current.participants || []).map(person => `<span>${escapeHtml(person.number)}號 ${escapeHtml(person.name)}</span>`).join('');
    const actionButtons = isTeacher()
      ? `<div class="nq-action-row">${current.status === 'running' ? '<button class="nq-secondary-btn" data-nq-action="pause">⏸ 暫停任務</button>' : '<button class="nq-primary-btn" data-nq-action="resume">▶️ 繼續任務</button>'}<button class="nq-danger-btn" data-nq-action="finish">結束任務並進入結算</button></div>`
      : '<p class="nq-hint nq-admin-only-note">🔒 任務正在進行。教師登入後才能暫停、繼續或結束任務；目前畫面僅供查看。</p>';
    return `<div class="nq-active-grid">
      <section class="nq-panel">
        <div class="nq-quest-header"><div><h3>${escapeHtml(current.title)}</h3><span class="nq-pill">${label}</span></div><div class="nq-live-tools"><span class="nq-pill">參與 ${current.participants.length} 人</span><span class="nq-pill">${escapeHtml(ruleSummary(current))}</span></div></div>
        <div class="nq-live-participants"><b>👥 本次參與名單</b><div>${participantHtml}</div></div>
        <div class="nq-chest-stage is-${level}">${chestSvg()}<div class="nq-chest-title">${level === 'red' ? '寶箱正在搖晃！' : level === 'yellow' ? '寶箱暫停充能…' : '寶箱正在累積能量！'}</div></div>
        <div class="nq-timer" id="nq-timer">${fmtDuration(remaining)}</div>
        <div class="nq-progress-track"><i id="nq-task-progress" style="width:${progress}%"></i></div>
        <div class="nq-hint">任務進度 ${Math.floor(progress)}%｜剩餘 ${fmtDuration(remaining)}</div>
        <div class="nq-star-count">⭐ <span id="nq-star-bank">${Number(current.starBank) || 0}</span> 顆待領星星（每位參與學生）</div>
        <div class="nq-progress-track"><i id="nq-star-progress" style="width:${starProgress / intervalMs * 100}%"></i></div>
        <div class="nq-next-star" id="nq-next-star">距離下一顆星星：${fmtDuration(next)}（需綠色環境）</div>
        <div class="nq-rule-pending" id="nq-rule-pending" aria-live="polite">${escapeHtml(pendingRuleMessage(current))}</div>
        <div class="nq-quest-stats">
          <div class="nq-stat"><b id="nq-green-time">${fmtDuration(current.greenMs)}</b><span>綠燈累積</span></div>
          <div class="nq-stat"><b id="nq-yellow-count">${Number(current.yellowCount) || 0}</b><span>黃燈事件</span></div>
          <div class="nq-stat"><b id="nq-red-count">${Number(current.redCount) || 0}</b><span>紅燈事件</span></div>
          <div class="nq-stat"><b id="nq-penalties">${Number(current.penalties) || 0}</b><span>紅燈扣星</span></div>
        </div>
        ${actionButtons}
      </section>
      <section class="nq-panel"><h3>📜 即時音量事件</h3><div id="nq-event-list" class="nq-event-list">${eventRows(current.currentEvent ? [...current.events, current.currentEvent] : current.events)}</div><p class="nq-hint">紅燈重置只清除目前尚未完成的一顆星進度；扣星只會從本次寶箱待領星數扣除，不會扣除任何學生已入帳星星。</p></section>
    </div>`;
  }

  function renderCompleted(current) {
    const net = Math.max(0, Number(current.starBank) || 0);
    const earned = Number.isFinite(Number(current.grossStarsEarned)) ? Number(current.grossStarsEarned) : (Number(current.earnedStars) || 0);
    const participants = (current.participants || []).map(person => `${escapeHtml(person.number)}號 ${escapeHtml(person.name)}`).join('、');
    const snapshot = Array.isArray(current.rosterSnapshot) ? current.rosterSnapshot : [];
    const absentCount = snapshot.filter(person => person.present === false).length;
    const notParticipatingCount = snapshot.filter(person => person.present !== false && !person.participating).length;
    return `<section class="nq-panel">
      <div class="nq-chest-stage is-complete">${chestSvg()}<div class="nq-chest-title">🎉 寶箱開啟！冒出本次安靜獎勵</div></div>
      <div class="nq-result-card"><h3>🎉 寶箱任務結束！</h3><div class="nq-final-stars">🎁 ⭐ ${net}</div>
        <p>本次待領獎勵：${net} 顆星星（每位參與學生相同）｜累積取得 ${earned} 顆｜紅燈扣除 ${Number(current.penalties) || 0} 顆</p>
        <div class="nq-quest-stats"><div class="nq-stat"><b>${fmtDuration(current.greenMs)}</b><span>綠燈累積</span></div><div class="nq-stat"><b>${Number(current.yellowCount) || 0}</b><span>黃燈事件</span></div><div class="nq-stat"><b>${Number(current.redCount) || 0}</b><span>紅燈事件</span></div><div class="nq-stat"><b>${Number(current.resetCount) || 0}</b><span>紅燈重置</span></div></div>
        <p class="nq-hint">參與 ${current.participants.length} 人｜缺席 ${absentCount} 人｜出席但未參與 ${notParticipatingCount} 人</p><p class="nq-hint">參與名單：${participants || '無'}</p>
      </div>
      ${isTeacher() ? `<form id="nq-settle-form" style="margin-top:14px"><h3>⭐ 教師確認獎勵</h3><div class="nq-settle-grid">
        <label class="nq-field">每位參與學生獲得星星<input name="starsEach" type="number" min="0" max="10000" value="${net}" required><small>預設為寶箱待領星星，可由教師調整。</small></label>
        <label class="nq-field">每位參與學生積分加／扣分<input name="scoreDelta" type="number" min="-1000" max="1000" value="0" required><small>正數加分、負數扣分，0 代表不調整。</small></label>
      </div><label class="nq-field" style="margin-top:10px">結算備註<input name="note" maxlength="120" value="${escapeHtml(current.title)}" placeholder="獎勵原因"></label>
      <div class="nq-action-row"><button type="submit" class="nq-primary-btn">📦 確認開箱並派發</button><button type="button" class="nq-secondary-btn" data-nq-action="discard">保留紀錄、不派發</button></div></form>`
        : '<div class="nq-panel nq-locked-panel"><p>獎勵已計算完成，請由教師登入後確認星星與積分，尚未自動發放。</p><button type="button" class="nq-primary-btn" data-nq-action="unlock">🔐 教師登入後確認開箱</button></div>'}
    </section>`;
  }

  function updateMeterMarkers(threshold) {
    const yellowMark = document.getElementById('nq-meter-yellow-mark');
    const redMark = document.getElementById('nq-meter-red-mark');
    const track = document.querySelector('.nq-meter-track');
    const yellow = clamp(Number(threshold) * 0.7, 0, 100, 24.5);
    const red = clamp(Number(threshold), yellow, 100, 35);
    if (yellowMark) yellowMark.style.left = `${yellow}%`;
    if (redMark) redMark.style.left = `${red}%`;
    if (track) track.style.background = `linear-gradient(90deg,#16a34a 0 ${yellow}%,#eab308 ${yellow}% ${red}%,#ef4444 ${red}% 100%)`;
  }

  function updateMonitorUI(volume, level, threshold, status) {
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const raw = clamp(volume, 0, 100, 0);

    // 視覺專用 EMA：使用約 550ms 時間常數，讓格數平順移動；不回寫音訊核心，也不改變任務觸發時序。
    if (visualVolume === null) visualVolume = raw;
    const elapsed = visualUpdatedAt ? Math.max(0, Math.min(250, now - visualUpdatedAt)) : 32;
    const alpha = 1 - Math.exp(-elapsed / 550);
    visualVolume += (raw - visualVolume) * alpha;
    visualUpdatedAt = now;

    // 顯示燈號使用輕微穩定時間，避免門檻附近閃爍；任務事件仍使用原始 level 即時判定。
    if (level !== visualLevelCandidate) {
      visualLevelCandidate = level;
      visualLevelCandidateSince = now;
    } else if (level !== visualLevel && now - visualLevelCandidateSince >= 320) {
      visualLevel = level;
    }
    if (visualLevel === 'green' && level === 'green') visualLevelCandidateSince = Math.min(visualLevelCandidateSince || now, now);

    updateMeterMarkers(threshold);
    const bars = document.querySelectorAll('.nq-signal-bars i');
    const targetLit = Math.round(visualVolume / 100 * bars.length);

    // 格數加入 0.7 格遲滯，避免音量在單一格邊界附近來回跳動。
    while (visualLitCount < targetLit && visualVolume >= ((visualLitCount + 0.72) / bars.length) * 100) visualLitCount++;
    while (visualLitCount > targetLit && visualVolume <= ((visualLitCount - 0.72) / bars.length) * 100) visualLitCount--;
    visualLitCount = clamp(visualLitCount, 0, bars.length, 0);

    const yellowStart = clamp(Number(threshold) * 0.7, 0, 100, 24.5);
    const redStart = clamp(Number(threshold), yellowStart, 100, 35);
    const zoneColor = value => value >= redStart ? '#fb7185' : value >= yellowStart ? '#facc15' : '#4ade80';
    bars.forEach((bar, index) => {
      const lit = index < visualLitCount;
      const segmentColor = zoneColor(((index + 1) / bars.length) * 100);
      bar.classList.toggle('is-lit', lit);
      bar.style.setProperty('--segment-color', segmentColor);
      bar.setAttribute('aria-hidden', 'true');
    });

    const activeLevel = visualLevel;
    const levelColor = activeLevel === 'red' ? '#fb7185' : activeLevel === 'yellow' ? '#facc15' : '#4ade80';
    const statusText = document.getElementById('noise-status-text');
    const guidance = document.getElementById('nq-monitor-guidance');
    const captions = {
      green: ['音量良好', '環境舒適，維持目前音量即可。'],
      yellow: ['注意音量', '稍微降低音量，讓環境回到舒適狀態。'],
      red: ['音量過大', '請降低音量，等候環境恢復穩定。']
    };
    if (statusText) {
      statusText.textContent = captions[activeLevel][0];
      statusText.style.color = levelColor;
    }
    if (guidance) guidance.textContent = captions[activeLevel][1];

    ['green', 'yellow', 'red'].forEach(key => {
      const light = document.getElementById(`nq-light-${key}`);
      if (light) light.classList.toggle('is-active', key === activeLevel);
    });
    const state = document.getElementById('nq-state-card');
    if (state) state.style.borderColor = activeLevel === 'red' ? '#ef4444' : activeLevel === 'yellow' ? '#eab308' : '#22c55e';
    const emoji = document.getElementById('nq-state-emoji');
    const title = document.getElementById('nq-state-title');
    const caption = document.getElementById('nq-state-caption');
    if (emoji) emoji.textContent = activeLevel === 'red' ? '🔴' : activeLevel === 'yellow' ? '🟡' : '🌿';
    if (title) title.textContent = stateLabel(activeLevel);
    if (caption) caption.textContent = captions[activeLevel][1];

    const sensitivity = document.getElementById('noise-sensitivity');
    const thresholdInput = document.getElementById('noise-threshold');
    const sensitivityValue = document.getElementById('noise-sensitivity-value');
    const thresholdValue = document.getElementById('noise-threshold-value');
    if (sensitivityValue && sensitivity) sensitivityValue.textContent = sensitivity.value;
    if (thresholdValue && thresholdInput) thresholdValue.textContent = thresholdInput.value;
  }

  function closeEvent(current, at) {
    if (!current.currentEvent) return;
    const event = current.currentEvent;
    event.durationMs = Math.max(0, Date.now() - new Date(event.at).getTime());
    current.events.push(event);
    current.currentEvent = null;
  }

  function applyYellowAction(current, event) {
    if ((current.yellowMode || 'pause') === 'reverse') {
      const requested = Math.max(1, Number(current.yellowReverseSec) || 60) * 1000;
      const before = Math.max(0, Number(current.greenCarryMs) || 0);
      const reversed = Math.min(before, requested);
      current.greenCarryMs = Math.max(0, before - reversed);
      current.yellowReversedMs = (Number(current.yellowReversedMs) || 0) + reversed;
      const confirmedFor = Number(event.qualifyingDurationMs) || 0;
      const triggerNote = confirmedFor > 0 ? `連續黃燈 ${(confirmedFor / 1000).toFixed(1)} 秒達門檻；` : '';
      event.actionNote = triggerNote + (reversed > 0
        ? `目前星星進度倒退 ${fmtDuration(reversed)}`
        : '目前進度為 0，沒有可倒退的時間');
      event.reversedMs = reversed;
    } else {
      const confirmedFor = Number(event.qualifyingDurationMs) || 0;
      event.actionNote = (confirmedFor > 0 ? `連續黃燈 ${(confirmedFor / 1000).toFixed(1)} 秒達門檻；` : '') + '暫停星星累積，不倒退既有進度';
    }
  }

  function enterLevel(current, level, volume, triggerInfo = null) {
    if (current.currentLevel === level) return;
    closeEvent(current, nowIso());
    current.currentLevel = level;
    if (level === 'yellow' || level === 'red') {
      const event = {
        id: makeId('nqe'),
        // 黃燈事件時間回溯到首次偵測，不再只從 2 秒門檻通過後才開始計時。
        at: level === 'yellow' && triggerInfo && triggerInfo.eventAt ? triggerInfo.eventAt : nowIso(),
        level,
        confirmedAt: nowIso(),
        triggerThresholdSec: triggerInfo && Number.isFinite(Number(triggerInfo.triggerThresholdSec)) ? Number(triggerInfo.triggerThresholdSec) : (level === 'red' ? Math.max(1, Number(current.redTriggerSec) || 3) : null),
        qualifyingDurationMs: triggerInfo && Number.isFinite(Number(triggerInfo.qualifyingDurationMs)) ? Number(triggerInfo.qualifyingDurationMs) : null,
        volume: Math.round((Number(volume) || 0) * 10) / 10,
        durationMs: null, penaltyApplied: false, penaltySkipped: false
      };
      current.currentEvent = event;
      if (level === 'yellow') {
        current.yellowCount = (Number(current.yellowCount) || 0) + 1;
        applyYellowAction(current, event);
      } else {
        current.redCount = (Number(current.redCount) || 0) + 1;
      }
    }
    save();
    if (app()) render();
  }

  function addGreenTime(current, milliseconds) {
    const amount = Math.max(0, Number(milliseconds) || 0);
    if (!amount) return;
    current.greenMs = (Number(current.greenMs) || 0) + amount;
    current.greenCarryMs = (Number(current.greenCarryMs) || 0) + amount;
    const interval = Math.max(1, Number(current.starIntervalMin) || 1) * 60000;
    while (current.greenCarryMs >= interval) {
      current.greenCarryMs -= interval;
      current.starBank = (Number(current.starBank) || 0) + 1;
      current.grossStarsEarned = (Number(current.grossStarsEarned) || 0) + 1;
    }
  }

  function processRedAction(current, event, nowMs) {
    if (!event || event.redActionEvaluated) return;
    event.redActionEvaluated = true;
    const mode = current.redMode || 'deduct'; // 舊任務沿用 V12.2.1 的紅燈扣星規則。
    if (mode === 'log') {
      event.actionNote = '只記錄事件，未執行處罰';
      return;
    }
    const cooldownMs = Math.max(0, Number(current.redCooldownSec) || 0) * 1000;
    const lastActionAt = Number(current.lastRedActionAt || current.lastPenaltyAt) || 0;
    if (lastActionAt && nowMs - lastActionAt < cooldownMs) {
      event.penaltySkipped = true;
      event.penaltyReason = '紅燈處理冷卻中';
      event.actionNote = '冷卻中，本次只記錄事件';
      return;
    }

    const notes = [];
    if (mode === 'reset' || mode === 'both') {
      const beforeProgress = Math.max(0, Number(current.greenCarryMs) || 0);
      current.greenCarryMs = 0;
      if (beforeProgress > 0) current.resetCount = (Number(current.resetCount) || 0) + 1;
      event.resetProgressMs = beforeProgress;
      notes.push(beforeProgress > 0 ? `重置 ${fmtDuration(beforeProgress)} 進度` : '目前進度為 0');
    }

    if (mode === 'deduct' || mode === 'both') {
      const bank = Math.max(0, Number(current.starBank) || 0);
      const perEvent = Math.max(0, Number(current.redPenalty) || 0);
      const alreadyDeducted = Math.max(0, Number(current.redDeductedStars != null ? current.redDeductedStars : current.penalties) || 0);
      const cap = current.redPenaltyCap == null ? Infinity : Math.max(0, Number(current.redPenaltyCap) || 0);
      const remainingCap = Math.max(0, cap - alreadyDeducted);
      const amount = Math.min(bank, perEvent, remainingCap);
      if (amount > 0) {
        current.starBank = Math.max(0, bank - amount);
        current.penalties = (Number(current.penalties) || 0) + amount;
        current.redDeductedStars = alreadyDeducted + amount;
        event.penaltyApplied = true;
        event.penaltyAmount = amount;
        notes.push(`扣除 ${amount} 顆待領星星`);
      } else {
        event.penaltySkipped = true;
        event.penaltyReason = bank <= 0 ? '寶箱目前沒有待領星星' : remainingCap <= 0 ? '已達本次任務扣星上限' : '教師設定扣星數為 0';
        notes.push(event.penaltyReason);
      }
    }

    current.lastRedActionAt = nowMs;
    current.lastPenaltyAt = nowMs; // 相容舊版欄位。
    event.actionNote = notes.join('；') || '已記錄紅燈事件';
  }

  function onReading(volume, level, threshold) {
    const current = activeTask();
    if (!current || current.status !== 'running') return;
    const now = performance.now();
    let delta = 0;
    if (lastSamplePerf) {
      const rawDelta = now - lastSamplePerf;
      if (rawDelta > 1800 || rawDelta <= 0) {
        pauseTask('音量資料中斷或瀏覽器未能及時取樣，避免把未監測時間計入安靜累積。');
        lastSamplePerf = 0;
        return;
      }
      delta = Math.min(rawDelta, 1800);
    }
    lastSamplePerf = now;
    if (!delta) return;

    current.elapsedMs = (Number(current.elapsedMs) || 0) + delta;
    let effectiveLevel = level;
    let greenHandled = false;
    let yellowTriggerInfo = null;
    // 黃燈防抖：第一筆黃燈讀值只建立計時起點，不把前一筆（可能仍是綠燈）的取樣間隔算進去。
    if (level === 'yellow' && current.currentLevel !== 'yellow') {
      let firstYellowSample = false;
      if (!(Number(current.pendingYellowMs) > 0) && !current.pendingYellowStartedAt) {
        current.pendingYellowStartedAt = nowIso();
        current.pendingYellowBaseLevel = current.currentLevel || 'green';
        current.pendingYellowMs = 0;
        current.pendingYellowCarryMs = delta;
        firstYellowSample = true;
      } else {
        current.pendingYellowMs = (Number(current.pendingYellowMs) || 0) + delta;
        current.pendingYellowCarryMs = (Number(current.pendingYellowCarryMs) || 0) + delta;
      }
      const debounceMs = current.yellowTriggerSec == null ? 0 : Math.max(0, Number(current.yellowTriggerSec) || 0) * 1000;
      if (debounceMs > 0 && current.pendingYellowMs + 1 < debounceMs) {
        effectiveLevel = 'green';
      } else {
        effectiveLevel = 'yellow';
        yellowTriggerInfo = {
          eventAt: current.pendingYellowStartedAt || new Date(Date.now() - current.pendingYellowMs).toISOString(),
          qualifyingDurationMs: current.pendingYellowMs,
          triggerThresholdSec: debounceMs / 1000
        };
        current.pendingYellowMs = 0;
        current.pendingYellowCarryMs = 0;
        current.pendingYellowStartedAt = null;
        current.pendingYellowBaseLevel = null;
      }
    } else if (level === 'green' && current.currentLevel === 'green' && (Number(current.pendingYellowMs) > 0 || current.pendingYellowStartedAt)) {
      // 未達門檻的短暫黃色波動視為雜訊，不觸發處罰，補回正常綠色累積。
      const restore = current.pendingYellowBaseLevel === 'red'
        ? 0
        : Math.max(Number(current.pendingYellowMs) || 0, Number(current.pendingYellowCarryMs) || 0);
      current.pendingYellowMs = 0;
      current.pendingYellowCarryMs = 0;
      current.pendingYellowStartedAt = null;
      current.pendingYellowBaseLevel = null;
      addGreenTime(current, delta + restore);
      greenHandled = true;
      effectiveLevel = 'green';
    } else {
      if (level !== 'yellow' && (Number(current.pendingYellowMs) > 0 || current.pendingYellowStartedAt) && current.currentLevel !== 'yellow') {
        // 黃色尚未達門檻便轉成其他狀態，捨棄候選事件；這段短暫候選時間不執行任何黃色處罰。
        // 若回到紅色，候選期間仍不計星，但也不倒退星星進度。
        current.pendingYellowMs = 0;
        current.pendingYellowCarryMs = 0;
        current.pendingYellowStartedAt = null;
        current.pendingYellowBaseLevel = null;
      }
      effectiveLevel = level;
    }

    if (!greenHandled && effectiveLevel === 'green' && level === 'green') addGreenTime(current, delta);
    const enteredLevel = current.currentLevel !== effectiveLevel;
    if (enteredLevel) enterLevel(current, effectiveLevel, volume, yellowTriggerInfo);

    // 紅燈計時從「首次觀察到紅燈」後的下一個 sample 才開始，避免把前一個狀態的 delta 算進紅燈持續時間。
    if (effectiveLevel === 'red' && current.currentEvent && current.currentEvent.level === 'red') {
      if (!enteredLevel) current.currentEvent.redDurationMs = (Number(current.currentEvent.redDurationMs) || 0) + delta;
      else current.currentEvent.redDurationMs = Number(current.currentEvent.redDurationMs) || 0;
      const triggerMs = Math.max(1, Number(current.redTriggerSec) || 3) * 1000;
      if (current.currentEvent.redDurationMs >= triggerMs) processRedAction(current, current.currentEvent, Date.now());
    }

    if (current.elapsedMs >= current.durationMs) {
      finishTask(true);
      return;
    }
    if (Date.now() - lastUiAt > 120) {
      lastUiAt = Date.now();
      updateActiveDisplay(current);
      if (current.currentEvent && app()) {
        const eventList = document.getElementById('nq-event-list');
        if (eventList) eventList.innerHTML = eventRows(current.currentEvent ? [...current.events, current.currentEvent] : current.events);
      }
    }
    if (Math.floor(current.elapsedMs / 5000) !== Math.floor((current._savedElapsed || 0) / 5000)) {
      current._savedElapsed = current.elapsedMs;
      save();
    }
  }

  function updateActiveDisplay(current) {
    const remaining = Math.max(0, current.durationMs - current.elapsedMs);
    const interval = Math.max(1, Number(current.starIntervalMin) || 1) * 60000;
    const starProgress = clamp(current.greenCarryMs, 0, interval, 0);
    const next = interval - starProgress;
    const setText = (id, value) => { const element = document.getElementById(id); if (element) element.textContent = value; };
    setText('nq-timer', fmtDuration(remaining));
    setText('nq-star-bank', Number(current.starBank) || 0);
    setText('nq-green-time', fmtDuration(current.greenMs));
    setText('nq-yellow-count', Number(current.yellowCount) || 0);
    setText('nq-red-count', Number(current.redCount) || 0);
    setText('nq-penalties', Number(current.penalties) || 0);
    setText('nq-next-star', `距離下一顆星星：${fmtDuration(next)}（需綠色環境）`);
    setText('nq-rule-pending', pendingRuleMessage(current));
    const taskProgress = document.getElementById('nq-task-progress');
    if (taskProgress) taskProgress.style.width = `${Math.min(100, current.elapsedMs / current.durationMs * 100)}%`;
    const starProgressBar = document.getElementById('nq-star-progress');
    if (starProgressBar) starProgressBar.style.width = `${starProgress / interval * 100}%`;
    const stage = document.querySelector('.nq-chest-stage');
    if (stage) {
      stage.classList.remove('is-green', 'is-yellow', 'is-red');
      stage.classList.add(`is-${current.currentLevel || 'green'}`);
      const title = stage.querySelector('.nq-chest-title');
      if (title) title.textContent = current.currentLevel === 'red' ? '寶箱正在搖晃！' : current.currentLevel === 'yellow' ? '寶箱暫停充能…' : '寶箱正在累積能量！';
    }
  }

  function startWatchdog() {
    if (watchdog) clearInterval(watchdog);
    watchdog = setInterval(() => {
      const current = activeTask();
      if (current && current.status === 'running' && lastSamplePerf && performance.now() - lastSamplePerf > 2200) {
        pauseTask('麥克風取樣中斷，任務已自動暫停。');
      }
    }, 1000);
  }

  function startTask(values, selectedIds, presentIds) {
    if (!requireTeacher()) return;
    if (activeTask()) { alert('目前已有一項寶箱任務尚未結束或結算，請先完成該任務。'); return; }
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert('目前瀏覽器環境無法使用麥克風。請用 localhost 或 HTTPS，並使用最新版 Chrome／Edge。');
      return;
    }
    if (!window.NoiseQuietQuestMonitorRunning || window.NoiseQuietQuestMicMuted) {
      alert('請先在「一般音量監測」按下「開啟音量偵測」，確認麥克風正常後再開始寶箱任務。');
      showView('monitor');
      return;
    }
    const allStudents = roster();
    const presentSet = new Set((presentIds || []).map(String));
    const selectedSet = new Set((selectedIds || []).map(String));
    const rosterSnapshot = allStudents.map(student => {
      const studentId = String(student.id);
      const present = presentSet.has(studentId);
      return {
        studentId,
        number: String(student.num),
        name: String(student.name),
        present,
        participating: present && selectedSet.has(studentId)
      };
    });
    const participants = rosterSnapshot.filter(person => person.participating).map(person => ({
      studentId: person.studentId,
      number: person.number,
      name: person.name,
      attendance: 'present',
      participation: true
    }));
    if (!participants.length) { alert('請至少選擇一位「出席且參與」的學生。'); return; }

    const data = classData();
    const config = {
      durationMin: clamp(values.durationMin, 1, 240, 30),
      starIntervalMin: clamp(values.starIntervalMin, 1, 60, 2),
      yellowMode: values.yellowMode === 'pause' ? 'pause' : 'reverse',
      yellowTriggerSec: clamp(values.yellowTriggerSec, 0, 30, 2),
      yellowReverseSec: clamp(values.yellowReverseSec, 1, 600, 60),
      redTriggerSec: clamp(values.redTriggerSec, 1, 30, 3),
      redMode: ['reset', 'deduct', 'both', 'log'].includes(values.redMode) ? values.redMode : 'reset',
      redPenalty: clamp(values.redPenalty, 0, 100, 1),
      redCooldownSec: clamp(values.redCooldownSec, 5, 600, 30),
      redPenaltyCap: clamp(values.redPenaltyCap, 0, 1000, 5)
    };
    const sensitivity = clamp(document.getElementById('noise-sensitivity')?.value, 1, 15, 5);
    const threshold = clamp(document.getElementById('noise-threshold')?.value, 10, 100, 35);
    data.config = { ...data.config, ...config };
    window.NoiseQuietQuestThresholdSnapshot = { sensitivity, threshold };

    task = {
      id: makeId('chest'),
      title: String(values.title || '午休安靜寶箱任務').trim() || '午休安靜寶箱任務',
      status: 'running', startedAt: nowIso(), durationMs: config.durationMin * 60000, elapsedMs: 0,
      greenMs: 0, greenCarryMs: 0, grossStarsEarned: 0, starIntervalMin: config.starIntervalMin,
      yellowMode: config.yellowMode, yellowTriggerSec: config.yellowTriggerSec, yellowReverseSec: config.yellowReverseSec,
      redTriggerSec: config.redTriggerSec, redMode: config.redMode, redPenalty: config.redPenalty,
      redCooldownSec: config.redCooldownSec, redPenaltyCap: config.redPenaltyCap,
      sensitivity, threshold, starBank: 0, penalties: 0, redDeductedStars: 0, lastPenaltyAt: 0, lastRedActionAt: 0,
      resetCount: 0, yellowReversedMs: 0, pendingYellowMs: 0, pendingYellowCarryMs: 0, pendingYellowStartedAt: null, pendingYellowBaseLevel: null,
      currentLevel: 'green', currentEvent: null, events: [], yellowCount: 0, redCount: 0,
      participants, rosterSnapshot, settled: false
    };
    data.activeTask = task;
    lastSamplePerf = 0;
    if (!save()) {
      data.activeTask = null;
      task = null;
      window.NoiseQuietQuestThresholdSnapshot = null;
      alert('任務資料無法保存，因此尚未開始。請檢查瀏覽器儲存空間後重新操作。');
      return;
    }
    render();
    startWatchdog();
  }

  function pauseTask(reason) {
    const current = activeTask();
    if (!current || current.status !== 'running') return;
    closeEvent(current, nowIso());
    current.status = 'paused';
    current.pauseReason = reason || '教師暫停';
    current.pausedAt = nowIso();
    current.currentLevel = 'green';
    current.pendingYellowMs = 0;
    current.pendingYellowCarryMs = 0;
    current.pendingYellowStartedAt = null;
    current.pendingYellowBaseLevel = null;
    lastSamplePerf = 0;
    save();
    render();
  }

  function resumeTask() {
    if (!requireTeacher()) return;
    const current = activeTask();
    if (!current || !['paused', 'interrupted'].includes(current.status)) return;
    if (window.NoiseQuietQuestMicMuted) { alert('麥克風目前沒有音訊，請確認輸入裝置後再繼續。'); return; }
    const startButton = document.getElementById('noise-start-btn');
    if (!startButton || startButton.textContent.includes('開啟')) {
      alert('請先重新開啟一般音量監測，再繼續任務。');
      showView('monitor');
      return;
    }
    current.status = 'running';
    current.resumedAt = nowIso();
    current.pauseReason = '';
    current.currentLevel = 'green';
    current.pendingYellowMs = 0;
    current.pendingYellowCarryMs = 0;
    current.pendingYellowStartedAt = null;
    current.pendingYellowBaseLevel = null;
    lastSamplePerf = 0;
    save();
    render();
    startWatchdog();
  }

  function finishTask(automatic) {
    const current = activeTask();
    if (!current || !['running', 'paused', 'interrupted'].includes(current.status)) return;
    if (current.status === 'running') closeEvent(current, nowIso());
    current.status = 'completed';
    current.completedAt = nowIso();
    current.earnedStars = Number.isFinite(Number(current.grossStarsEarned))
      ? Number(current.grossStarsEarned)
      : Math.floor((Number(current.greenMs) || 0) / (Math.max(1, Number(current.starIntervalMin) || 1) * 60000));
    current.netStars = Math.max(0, Number(current.starBank) || 0);
    current.wasAutomatic = Boolean(automatic);
    current.currentLevel = 'green';
    window.NoiseQuietQuestThresholdSnapshot = null;
    lastSamplePerf = 0;
    const data = classData();
    data.history.push(JSON.parse(JSON.stringify(current)));
    if (data.history.length > 50) data.history.splice(0, data.history.length - 50);
    save();
    render();
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
    if (automatic) showView('quest');
  }

  function discardTask() {
    if (!requireTeacher()) return;
    const current = activeTask();
    if (!current) return;
    if (!confirm('確定保留本次任務紀錄，但不發放任何獎勵？')) return;
    current.status = 'discarded';
    current.completedAt = nowIso();
    current.netStars = Math.max(0, Number(current.starBank) || 0);
    const data = classData();
    const historyItem = data.history.find(item => item.id === current.id);
    if (historyItem) Object.assign(historyItem, JSON.parse(JSON.stringify(current)));
    else data.history.push(JSON.parse(JSON.stringify(current)));
    data.activeTask = null;
    window.NoiseQuietQuestThresholdSnapshot = null;
    save();
    render();
  }

  function settle(form) {
    if (!requireTeacher()) return;
    const current = activeTask();
    if (!current || current.status !== 'completed' || current.settled) return;
    const stars = clamp(form.starsEach, 0, 10000, 0);
    const score = clamp(form.scoreDelta, -1000, 1000, 0);
    const note = String(form.note || current.title).trim() || current.title;
    const ids = current.participants.map(person => person.studentId);
    const currentIds = new Set(roster().map(student => String(student.id)));
    const missing = current.participants.filter(person => !currentIds.has(String(person.studentId)));
    if (missing.length) {
      alert(`本次任務有 ${missing.length} 位參與學生已不在目前名單中，為避免只發給部分學生，請先還原／確認原名單後再結算。`);
      return;
    }
    if (typeof window.applyQuietQuestSettlement !== 'function') {
      alert('目前版本未載入學生獎勵整合函式，尚未派發任何獎勵。');
      return;
    }
    const success = window.applyQuietQuestSettlement(ids, score, stars, `寶箱任務｜${note}`, current.id);
    if (!success) { alert('獎勵未成功套用，任務仍保留在待結算狀態。'); return; }
    current.settled = true;
    current.settledAt = nowIso();
    current.settlement = { starsEach: stars, scoreEach: score, note, studentCount: ids.length };
    const data = classData();
    const historyItem = data.history.find(item => item.id === current.id);
    if (historyItem) {
      historyItem.settled = true;
      historyItem.settledAt = current.settledAt;
      historyItem.settlement = current.settlement;
    }
    data.activeTask = null;
    window.NoiseQuietQuestThresholdSnapshot = null;
    save();
    alert(`寶箱已開啟！${ids.length} 位參與學生每人獲得 ${stars} 顆星星，積分 ${score > 0 ? '+' : ''}${score} 分。`);
    render();
  }

  function onMonitorStopped(reason) {
    const current = activeTask();
    if (current && current.status === 'running') pauseTask(reason || '麥克風已停止，任務自動暫停。');
  }

  function onPageHidden() {
    const current = activeTask();
    if (current && current.status === 'running') pauseTask('瀏覽器分頁進入背景，任務自動暫停。');
  }

  function refreshDisplayMode() {
    const root = document.getElementById('noise-system');
    if (!root) return;
    const isFullscreen = document.fullscreenElement === root || root.classList.contains('nq-fullscreen-fallback');
    root.classList.toggle('nq-is-fullscreen', isFullscreen);
    root.querySelectorAll('[data-nq-action="fullscreen"]').forEach(button => {
      button.textContent = isFullscreen ? '⤢ 離開全螢幕' : '⛶ 全螢幕';
    });
    root.querySelectorAll('[data-nq-action="dark-mode"]').forEach(button => {
      button.textContent = root.classList.contains('nq-dark-mode') ? '☀️ 離開午休暗色' : '🌙 午休暗色';
    });
  }

  async function toggleFullscreen() {
    const root = document.getElementById('noise-system');
    if (!root) return;
    if (document.fullscreenElement === root) {
      try { await document.exitFullscreen(); } catch (error) { console.warn('離開全螢幕失敗', error); }
      return;
    }
    if (root.classList.contains('nq-fullscreen-fallback')) {
      root.classList.remove('nq-fullscreen-fallback');
      refreshDisplayMode();
      return;
    }
    if (root.requestFullscreen) {
      try {
        await root.requestFullscreen();
        root.classList.remove('nq-fullscreen-fallback');
      } catch (error) {
        console.warn('瀏覽器全螢幕 API 無法啟用，改用頁面全畫面模式。', error);
        root.classList.add('nq-fullscreen-fallback');
      }
    } else {
      root.classList.add('nq-fullscreen-fallback');
    }
    refreshDisplayMode();
  }

  function toggleDarkMode() {
    const root = document.getElementById('noise-system');
    if (!root) return;
    root.classList.toggle('nq-dark-mode');
    refreshDisplayMode();
  }

  document.addEventListener('fullscreenchange', () => {
    const root = document.getElementById('noise-system');
    if (root && document.fullscreenElement !== root) root.classList.remove('nq-fullscreen-fallback');
    refreshDisplayMode();
  });

  function handleRosterChange(event) {
    const target = event.target;
    if (!target || !target.matches('input[name="nq-attendance"]')) return;
    const row = target.closest('.nq-roster-row');
    const participation = row && row.querySelector('input[name="nq-student"]');
    if (!participation) return;
    participation.disabled = !target.checked;
    if (!target.checked) participation.checked = false;
  }

  function handleSubmit(event) {
    if (event.target.id === 'nq-setup-form') {
      event.preventDefault();
      if (!requireTeacher()) return;
      const form = new FormData(event.target);
      const values = Object.fromEntries(form.entries());
      const selected = [...event.target.querySelectorAll('input[name="nq-student"]:checked')].map(input => input.value);
      const present = [...event.target.querySelectorAll('input[name="nq-attendance"]:checked')].map(input => input.value);
      startTask(values, selected, present);
    } else if (event.target.id === 'nq-settle-form') {
      event.preventDefault();
      const form = new FormData(event.target);
      settle(Object.fromEntries(form.entries()));
    }
  }

  function handleClick(event) {
    const button = event.target.closest('[data-nq-action]');
    if (!button) return;
    const action = button.dataset.nqAction;
    if (action === 'unlock') {
      if (!isTeacher() && typeof toggleStarAdminMode === 'function') toggleStarAdminMode();
      return;
    }
    if (action === 'select-all' || action === 'select-none') {
      if (!requireTeacher()) return;
      document.querySelectorAll('#nq-quest-app .nq-roster-row').forEach(row => {
        const attendance = row.querySelector('input[name="nq-attendance"]');
        const participation = row.querySelector('input[name="nq-student"]');
        if (attendance && participation && attendance.checked) participation.checked = action === 'select-all';
      });
    } else if (action === 'present-all' || action === 'absent-all') {
      if (!requireTeacher()) return;
      document.querySelectorAll('#nq-quest-app .nq-roster-row').forEach(row => {
        const attendance = row.querySelector('input[name="nq-attendance"]');
        const participation = row.querySelector('input[name="nq-student"]');
        if (!attendance || !participation) return;
        attendance.checked = action === 'present-all';
        participation.disabled = !attendance.checked;
        if (!attendance.checked) participation.checked = false;
      });
    } else if (action === 'pause') {
      if (requireTeacher()) pauseTask('教師手動暫停');
    } else if (action === 'resume') {
      resumeTask();
    } else if (action === 'finish') {
      if (requireTeacher() && confirm('確定結束本次寶箱任務並進入教師獎勵結算？')) finishTask(false);
    } else if (action === 'discard') {
      discardTask();
    } else if (action === 'rerender') {
      render();
    } else if (action === 'test-monitor') {
      showView('monitor');
    } else if (action === 'fullscreen') {
      toggleFullscreen();
    } else if (action === 'dark-mode') {
      toggleDarkMode();
    }
  }

  function init() {
    document.querySelectorAll('.nq-view-tab').forEach(button => button.addEventListener('click', () => showView(button.dataset.nqView)));
    document.addEventListener('click', handleClick);
    document.addEventListener('change', handleRosterChange);
    document.addEventListener('submit', handleSubmit);
    window.addEventListener('classroom:teacher-auth-changed', () => render());

    const sensitivity = document.getElementById('noise-sensitivity');
    const threshold = document.getElementById('noise-threshold');
    [sensitivity, threshold].forEach(element => element && element.addEventListener('input', () => {
      const sensitivityValue = document.getElementById('noise-sensitivity-value');
      const thresholdValue = document.getElementById('noise-threshold-value');
      if (sensitivityValue && sensitivity) sensitivityValue.textContent = sensitivity.value;
      if (thresholdValue && threshold) thresholdValue.textContent = threshold.value;
      updateMeterMarkers(Number(threshold && threshold.value) || 35);
    }));
    updateMeterMarkers(Number(threshold && threshold.value) || 35);

    const data = classData();
    if (data.activeTask && data.activeTask.status === 'running') {
      data.activeTask.status = 'interrupted';
      data.activeTask.pauseReason = '頁面重新載入或瀏覽器關閉，未監測區段不計入任務。';
      data.activeTask.interruptedAt = nowIso();
      closeEvent(data.activeTask, nowIso());
      save();
    }
    if (data.activeTask && ['paused', 'interrupted'].includes(data.activeTask.status)) {
      window.NoiseQuietQuestThresholdSnapshot = { sensitivity: data.activeTask.sensitivity, threshold: data.activeTask.threshold };
    }
    showView('monitor');
    render();
    refreshDisplayMode();
  }

  window.NoiseQuietQuest = {
    init, render, showView, onReading, updateMonitorUI, updateMeterMarkers,
    onMonitorStopped, onPageHidden, getTask: () => activeTask()
  };
  window.addEventListener('pagehide', onPageHidden);
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
