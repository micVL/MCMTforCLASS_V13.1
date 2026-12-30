/* ==========================================================================
 * 10-homework-management.js
 * 作業管理、繳交狀態追蹤、投影催收與加分系統整合
 * 資料獨立儲存於 classroom_homework_data，完整備份會由 09-cloud-sync.js 收集。
 * ========================================================================== */
(() => {
  'use strict';

  const STORAGE_KEY = 'classroom_homework_data';
  const CLOUD_CONFIG_KEY = 'smart_classroom_cloud_sync_cfg_v1';
  const STATUS = {
    missing: { label: '缺交', className: 'missing', next: 'submitted' },
    correction: { label: '待訂正', className: 'correction', next: 'missing' },
    submitted: { label: '已繳交', className: 'submitted', next: 'correction' }
  };

  let db = loadDatabase();
  let selectedAssignmentId = null;
  let listScope = 'active';
  let viewMode = localStorage.getItem('classroom_homework_view') === 'list' ? 'list' : 'grid';
  let statusFilter = 'all';
  let projectorFilter = 'all';
  let projectorShowNames = true;
  let projectorInterval = null;
  let currentFormId = null;
  let initialized = false;

  function safeJson(raw, fallback) {
    try { return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
  }
  function loadDatabase() {
    const parsed = safeJson(localStorage.getItem(STORAGE_KEY), null);
    if (parsed && typeof parsed === 'object' && parsed.classes && typeof parsed.classes === 'object') {
      if (typeof parsed.version !== 'number') parsed.version = 1;
      return parsed;
    }
    const migrated = { version: 1, classes: {}, updatedAt: new Date().toISOString() };
    // 相容早期可能採用的單一班級資料格式。
    if (parsed && Array.isArray(parsed.assignments)) {
      migrated.classes['預設班級'] = { className: '預設班級', assignments: parsed.assignments };
    }
    return migrated;
  }
  function activeClassName() {
    const cfg = safeJson(localStorage.getItem(CLOUD_CONFIG_KEY), {});
    const name = cfg && typeof cfg.className === 'string' ? cfg.className.trim() : '';
    return name || '預設班級';
  }
  function classData() {
    const name = activeClassName();
    if (!db.classes[name] || typeof db.classes[name] !== 'object') db.classes[name] = { className: name, assignments: [] };
    if (!Array.isArray(db.classes[name].assignments)) db.classes[name].assignments = [];
    db.classes[name].className = name;
    return db.classes[name];
  }
  function saveDatabase() {
    db.updatedAt = new Date().toISOString();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
      const status = document.getElementById('homework-save-status');
      if (status) status.textContent = '作業資料已儲存';
      return true;
    } catch (error) {
      console.error('作業資料儲存失敗：', error);
      alert('作業資料無法寫入本機儲存空間，請先匯出系統完整備份。');
      return false;
    }
  }
  function roster() {
    try {
      if (typeof pointsData === 'undefined' || !pointsData || !Array.isArray(pointsData.students)) return [];
      return pointsData.students.filter(s => s && s.id != null).map(s => ({
        id: String(s.id), number: s.num == null ? '' : String(s.num), name: String(s.name || '')
      }));
    } catch (e) { return []; }
  }
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }
  function makeId(prefix) {
    const random = window.crypto && typeof window.crypto.randomUUID === 'function'
      ? window.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now()}${Math.floor(Math.random() * 1000000)}`;
    return `${prefix}_${random}`;
  }
  function timeFormat(value, includeSeconds = false) {
    if (!value) return '尚未變更';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '時間不明';
    return new Intl.DateTimeFormat('zh-TW', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      ...(includeSeconds ? { second: '2-digit' } : {}), hour12: false, timeZone: 'Asia/Taipei'
    }).format(date);
  }
  function statusCounts(assignment) {
    const rows = Array.isArray(assignment.studentRecords) ? assignment.studentRecords : [];
    return rows.reduce((acc, row) => {
      const status = STATUS[row.status] ? row.status : 'missing';
      acc[status] += 1;
      acc.total += 1;
      return acc;
    }, { missing: 0, correction: 0, submitted: 0, total: 0 });
  }
  function sortRows(rows) {
    return [...rows].sort((a, b) => String(a.number).localeCompare(String(b.number), 'zh-Hant', { numeric: true }));
  }
  function assignments(includeArchived = false) {
    const all = classData().assignments;
    return all.filter(a => !!a.archived === includeArchived).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }
  function findAssignment(id) {
    return classData().assignments.find(a => a.id === id) || null;
  }
  function ensureAssignmentShape(assignment) {
    if (!Array.isArray(assignment.studentRecords)) assignment.studentRecords = [];
    if (!assignment.reward || typeof assignment.reward !== 'object') assignment.reward = { points: 0, rewardedStudentIds: [], log: [] };
    if (!Array.isArray(assignment.reward.rewardedStudentIds)) assignment.reward.rewardedStudentIds = [];
    if (!Array.isArray(assignment.reward.log)) assignment.reward.log = [];
    assignment.studentRecords.forEach(row => {
      if (!STATUS[row.status]) row.status = 'missing';
      if (!Array.isArray(row.history)) row.history = [];
      if (!row.updatedAt) row.updatedAt = assignment.createdAt || new Date().toISOString();
    });
    return assignment;
  }

  function ensureUi() {
    if (initialized) return;
    const modal = document.createElement('div');
    modal.id = 'homework-form-overlay';
    modal.className = 'hw-form-overlay';
    modal.innerHTML = `
      <div class="hw-form-dialog" role="dialog" aria-modal="true" aria-labelledby="hw-form-title">
        <h3 id="hw-form-title">新增作業</h3>
        <form id="homework-form">
          <div class="hw-form-grid">
            <div class="hw-field full"><label for="hw-title">作業名稱 *</label><input id="hw-title" maxlength="100" required placeholder="例如：數學習作第 42～45 頁"></div>
            <div class="hw-field"><label for="hw-subject">科目／類別</label><input id="hw-subject" maxlength="40" placeholder="例如：數學"></div>
            <div class="hw-field"><label for="hw-due-date">繳交期限</label><input id="hw-due-date" type="date"></div>
            <div class="hw-field"><label for="hw-reward-points">完成獎勵（課堂分數）</label><input id="hw-reward-points" type="number" min="0" max="100" step="1" value="0"><small style="color:#64748b">設為 0 即不啟用獎勵；只對已繳交者發放。</small></div>
            <div class="hw-field full"><label for="hw-notes">備註</label><textarea id="hw-notes" maxlength="500" placeholder="例如：需要家長簽名、完成後訂正錯題"></textarea></div>
          </div>
          <div class="hw-form-actions">
            <button class="hw-btn" type="button" data-hw-form-close>取消</button>
            <button class="hw-btn primary" type="submit">儲存作業</button>
          </div>
        </form>
      </div>`;
    document.body.appendChild(modal);

    const projector = document.createElement('div');
    projector.id = 'homework-projector';
    projector.setAttribute('role', 'dialog');
    projector.setAttribute('aria-modal', 'true');
    projector.innerHTML = `
      <div class="hw-projector-top">
        <div><div style="font-weight:900;letter-spacing:.12em;color:#94a3b8;font-size:.72rem">HOMEWORK COLLECTION BOARD</div><h1 class="hw-projector-title">📚 作業繳交催收</h1><div id="hw-projector-date" style="margin-top:6px;color:#cbd5e1"></div></div>
        <div class="hw-projector-clock"><strong id="hw-projector-clock">--:--:--</strong><span>目前時間</span></div>
      </div>
      <div class="hw-projector-controls">
        <label for="hw-projector-filter">顯示範圍</label>
        <select id="hw-projector-filter"><option value="all">全部未完成作業</option></select>
        <label><input id="hw-projector-names" type="checkbox" checked style="margin-right:6px">顯示學生姓名</label>
        <button type="button" class="hw-btn" data-hw-projector-close>✕ 結束投影</button>
      </div>
      <div id="hw-projector-content" aria-live="polite"></div>
      <div class="hw-projector-footer">學生完成後，請點擊自己的座號即可標記為「已繳交」並從清單移除；按右上方「結束投影」或鍵盤 Esc 可離開。</div>`;
    document.body.appendChild(projector);

    const app = document.getElementById('homework-app');
    app.addEventListener('click', handleAppClick);
    app.addEventListener('change', handleAppChange);
    app.addEventListener('input', handleAppInput);
    modal.addEventListener('click', event => {
      if (event.target === modal || event.target.closest('[data-hw-form-close]')) closeForm();
    });
    document.getElementById('homework-form').addEventListener('submit', saveForm);
    projector.addEventListener('click', event => {
      // 投影畫面的空白處不再負責關閉，避免老師或學生誤觸就退出投影。
      if (event.target.closest('[data-hw-projector-close]')) {
        closeProjector();
        return;
      }
      // 學生在投影畫面點擊自己的座號，即直接標記為「已繳交」。
      const submitButton = event.target.closest('[data-hw-projector-submit]');
      if (submitButton) {
        updateStatus(submitButton.dataset.assignmentId, submitButton.dataset.studentId, 'submitted');
      }
    });
    projector.addEventListener('change', event => {
      if (event.target.id === 'hw-projector-filter') { projectorFilter = event.target.value; renderProjector(); }
      if (event.target.id === 'hw-projector-names') { projectorShowNames = event.target.checked; renderProjector(); }
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && projector.classList.contains('is-open')) closeProjector();
    });
    initialized = true;
  }

  function openForm(id = null) {
    ensureUi();
    const form = document.getElementById('homework-form');
    form.reset();
    currentFormId = id;
    const assignment = id ? findAssignment(id) : null;
    if (id && !assignment) return;
    document.getElementById('hw-form-title').textContent = assignment ? '編輯作業' : '新增作業';
    document.getElementById('hw-title').value = assignment ? assignment.title || '' : '';
    document.getElementById('hw-subject').value = assignment ? assignment.subject || '' : '';
    document.getElementById('hw-due-date').value = assignment ? assignment.dueDate || '' : '';
    document.getElementById('hw-reward-points').value = assignment ? Number(assignment.reward?.points) || 0 : 0;
    document.getElementById('hw-notes').value = assignment ? assignment.notes || '' : '';
    document.getElementById('homework-form-overlay').style.display = 'flex';
    document.getElementById('hw-title').focus();
  }
  function closeForm() {
    const modal = document.getElementById('homework-form-overlay');
    if (modal) modal.style.display = 'none';
    currentFormId = null;
  }
  function saveForm(event) {
    event.preventDefault();
    const title = document.getElementById('hw-title').value.trim();
    if (!title) { alert('請輸入作業名稱。'); return; }
    const rewardPoints = Math.max(0, Math.min(100, Math.floor(Number(document.getElementById('hw-reward-points').value) || 0)));
    const now = new Date().toISOString();
    if (currentFormId) {
      const assignment = findAssignment(currentFormId);
      if (!assignment) return;
      assignment.title = title;
      assignment.subject = document.getElementById('hw-subject').value.trim();
      assignment.dueDate = document.getElementById('hw-due-date').value;
      assignment.notes = document.getElementById('hw-notes').value.trim();
      assignment.reward.points = rewardPoints;
      assignment.updatedAt = now;
    } else {
      const students = roster();
      if (!students.length) { alert('目前加分區尚無學生名單，請先建立學生名單後再新增作業。'); return; }
      const records = students.map(student => ({
        studentId: student.id, number: student.number, name: student.name,
        status: 'missing', createdAt: now, updatedAt: now, history: []
      }));
      const assignment = {
        id: makeId('hw'), title,
        subject: document.getElementById('hw-subject').value.trim(),
        dueDate: document.getElementById('hw-due-date').value,
        notes: document.getElementById('hw-notes').value.trim(),
        createdAt: now, updatedAt: now, archived: false,
        studentRecords: records,
        reward: { points: rewardPoints, rewardedStudentIds: [], log: [] }
      };
      classData().assignments.unshift(assignment);
      selectedAssignmentId = assignment.id;
      listScope = 'active';
      statusFilter = 'all';
    }
    saveDatabase();
    closeForm();
    render();
  }

  function handleAppClick(event) {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    const id = button.dataset.id || '';
    switch (action) {
      case 'new': openForm(); break;
      case 'edit': openForm(id); break;
      case 'select': selectedAssignmentId = id; statusFilter = 'all'; render(); break;
      case 'scope': listScope = button.dataset.scope === 'archived' ? 'archived' : 'active'; selectedAssignmentId = null; render(); break;
      case 'view': viewMode = button.dataset.view === 'list' ? 'list' : 'grid'; localStorage.setItem('classroom_homework_view', viewMode); render(); break;
      case 'filter': statusFilter = button.dataset.filter || 'all'; render(); break;
      case 'cycle': updateStatus(id, button.dataset.studentId, null); break;
      case 'archive': archiveAssignment(id, true); break;
      case 'restore': archiveAssignment(id, false); break;
      case 'delete': deleteAssignment(id); break;
      case 'sync-roster': syncRoster(id); break;
      case 'reward': grantRewards(id); break;
      case 'history': showHistory(id, button.dataset.studentId); break;
      case 'project': openProjector(id || 'all'); break;
    }
  }
  function handleAppChange(event) {
    const element = event.target;
    if (element.matches('[data-action="set-status"]')) {
      updateStatus(element.dataset.id, element.dataset.studentId, element.value);
    }
  }
  function handleAppInput(event) {
    if (event.target.id !== 'hw-assignment-search') return;
    const term = event.target.value.trim().toLocaleLowerCase();
    document.querySelectorAll('#hw-assignment-list .hw-assignment-card').forEach(card => {
      card.hidden = !!term && !(card.dataset.search || '').includes(term);
    });
  }

  function updateStatus(assignmentId, studentId, requestedStatus) {
    const assignment = findAssignment(assignmentId);
    if (!assignment) return;
    ensureAssignmentShape(assignment);
    const row = assignment.studentRecords.find(item => item.studentId === studentId);
    if (!row) return;
    const next = requestedStatus && STATUS[requestedStatus] ? requestedStatus : STATUS[row.status].next;
    if (next === row.status) return;
    const now = new Date().toISOString();
    row.history.push({ from: row.status, to: next, at: now });
    if (row.history.length > 100) row.history.splice(0, row.history.length - 100);
    row.status = next;
    row.updatedAt = now;
    assignment.updatedAt = now;
    saveDatabase();
    render();
  }
  function archiveAssignment(id, archived) {
    const assignment = findAssignment(id);
    if (!assignment) return;
    assignment.archived = !!archived;
    assignment.archivedAt = archived ? new Date().toISOString() : '';
    assignment.updatedAt = new Date().toISOString();
    if (selectedAssignmentId === id) selectedAssignmentId = null;
    saveDatabase();
    render();
  }
  function deleteAssignment(id) {
    const assignment = findAssignment(id);
    if (!assignment) return;
    if (!confirm(`確定永久刪除「${assignment.title}」及其全部學生繳交紀錄嗎？建議先封存，而非直接刪除。`)) return;
    classData().assignments = classData().assignments.filter(item => item.id !== id);
    if (selectedAssignmentId === id) selectedAssignmentId = null;
    saveDatabase();
    render();
  }
  function syncRoster(id) {
    const assignment = findAssignment(id);
    if (!assignment) return;
    ensureAssignmentShape(assignment);
    const known = new Set(assignment.studentRecords.map(row => row.studentId));
    const now = new Date().toISOString();
    const added = roster().filter(student => !known.has(student.id));
    if (!added.length) { alert('目前學生名單沒有需要補入的新學生。'); return; }
    added.forEach(student => assignment.studentRecords.push({
      studentId: student.id, number: student.number, name: student.name,
      status: 'missing', createdAt: now, updatedAt: now, history: []
    }));
    assignment.updatedAt = now;
    saveDatabase();
    render();
    alert(`已將 ${added.length} 位新學生加入此份作業，初始狀態設為「缺交」。原有紀錄未變動。`);
  }
  function showHistory(assignmentId, studentId) {
    const assignment = findAssignment(assignmentId);
    const row = assignment && assignment.studentRecords.find(item => item.studentId === studentId);
    if (!row) return;
    const lines = (row.history || []).slice().reverse().map(item => `${timeFormat(item.at, true)}　${STATUS[item.from]?.label || '未知'} → ${STATUS[item.to]?.label || '未知'}`);
    alert(`${row.number}號 ${row.name}｜${assignment.title}\n目前狀態：${STATUS[row.status].label}\n最近更新：${timeFormat(row.updatedAt, true)}\n\n${lines.length ? lines.join('\n') : '尚無狀態變更紀錄（新增作業時初始為缺交）。'}`);
  }

  function grantRewards(id) {
    const assignment = findAssignment(id);
    if (!assignment) return;
    ensureAssignmentShape(assignment);
    const points = Math.max(0, Math.floor(Number(assignment.reward.points) || 0));
    if (!points) { alert('這份作業尚未設定完成獎勵分數。請先編輯作業並設定獎勵。'); return; }
    if (typeof pointsData === 'undefined' || !pointsData || !Array.isArray(pointsData.students)) {
      alert('目前無法讀取加分系統學生資料，請先確認加分模組已載入。'); return;
    }
    const rewarded = new Set(assignment.reward.rewardedStudentIds);
    const eligibleRows = assignment.studentRecords.filter(row => row.status === 'submitted' && !rewarded.has(row.studentId));
    const currentById = new Map(pointsData.students.map(student => [String(student.id), student]));
    const eligible = eligibleRows.map(row => ({ row, student: currentById.get(row.studentId) })).filter(item => item.student);
    if (!eligible.length) { alert('目前沒有尚未領取獎勵的「已繳交」學生。'); return; }
    if (!confirm(`確定發放「${assignment.title}」完成獎勵嗎？\n符合資格：${eligible.length} 人\n每人加：${points} 分\n每位學生限領一次。`)) return;

    const entries = eligible.map(({ student }) => {
      const before = Number(student.score) || 0;
      const after = before + points;
      student.score = after;
      return { studentId: String(student.id), before, after };
    });
    if (typeof recordScoreAction === 'function') {
      recordScoreAction(`作業完成獎勵：${assignment.title}（每人 +${points}）`, entries);
      const scoreHistory = pointsData.scoreHistory;
      const lastAction = Array.isArray(scoreHistory) && scoreHistory.length ? scoreHistory[scoreHistory.length - 1] : null;
      if (lastAction) lastAction.homeworkReward = { assignmentId: assignment.id, studentIds: eligible.map(item => item.row.studentId) };
    }
    if (typeof savePointsData === 'function') savePointsData();
    if (typeof playPointTone === 'function') playPointTone(true);
    if (typeof renderPointsSystem === 'function') renderPointsSystem();

    const now = new Date().toISOString();
    eligible.forEach(({ row }) => assignment.reward.rewardedStudentIds.push(row.studentId));
    assignment.reward.log.push({ at: now, points, studentIds: eligible.map(item => item.row.studentId) });
    assignment.updatedAt = now;
    saveDatabase();
    render();
    alert(`已完成發放：${eligible.length} 位學生各獲得 ${points} 分。加分紀錄已寫入原本的加分操作歷史。`);
  }

  function render() {
    ensureUi();
    const app = document.getElementById('homework-app');
    const currentRoster = roster();
    const items = assignments(listScope === 'archived');
    let selected = selectedAssignmentId ? findAssignment(selectedAssignmentId) : null;
    if (!selected || !!selected.archived !== (listScope === 'archived')) {
      selected = items[0] || null;
      selectedAssignmentId = selected ? selected.id : null;
    }
    const activeItems = assignments(false);
    const totalCounts = activeItems.reduce((sum, item) => {
      const c = statusCounts(item);
      sum.missing += c.missing; sum.correction += c.correction; sum.submitted += c.submitted; sum.total += c.total;
      return sum;
    }, { missing: 0, correction: 0, submitted: 0, total: 0 });

    app.innerHTML = `
      <div class="hw-head">
        <div><h2>📚 作業管理與催收</h2><p>班級：${escapeHtml(activeClassName())}　｜　學生名單來源：加分區　｜　<span id="homework-save-status">${escapeHtml(currentRoster.length)} 位目前學生</span></p></div>
        <div class="hw-actions">
          <button type="button" class="hw-btn primary" data-action="new">＋ 新增作業</button>
          <button type="button" class="hw-btn project" data-action="project">🖥️ 投影催收</button>
        </div>
      </div>
      <div class="hw-stats">
        <div class="hw-stat"><strong>${activeItems.length}</strong><span>進行中作業項目</span></div>
        <div class="hw-stat missing"><strong>${totalCounts.missing}</strong><span>缺交人次</span></div>
        <div class="hw-stat correction"><strong>${totalCounts.correction}</strong><span>待訂正人次</span></div>
        <div class="hw-stat submitted"><strong>${totalCounts.submitted}</strong><span>已繳交人次</span></div>
      </div>
      <div class="hw-layout">
        <section class="hw-panel">
          <div class="hw-panel-head"><h3>作業項目</h3><button type="button" class="hw-toggle ${listScope === 'active' ? 'active' : ''}" data-action="scope" data-scope="${listScope === 'active' ? 'archived' : 'active'}">${listScope === 'active' ? '查看封存' : '回到進行中'}</button></div>
          <div style="padding:9px 10px 0"><input id="hw-assignment-search" type="search" placeholder="搜尋作業名稱／科目" style="width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px"></div>
          <div id="hw-assignment-list" class="hw-assignment-list">
            ${items.length ? items.map(item => {
              ensureAssignmentShape(item);
              const c = statusCounts(item);
              const search = `${item.title || ''} ${item.subject || ''}`.toLocaleLowerCase();
              return `<button type="button" class="hw-assignment-card ${selected && selected.id === item.id ? 'active' : ''}" data-action="select" data-id="${escapeHtml(item.id)}" data-search="${escapeHtml(search)}">
                <strong>${escapeHtml(item.title)}</strong>
                <span class="hw-assignment-meta"><span>${escapeHtml(item.subject || '未分類')}</span><span>${item.dueDate ? `期限 ${escapeHtml(item.dueDate)}` : '未設定期限'}</span><span>${c.total} 人</span></span>
                <span class="hw-assignment-counts"><span class="hw-count-submitted">完成 ${c.submitted}</span><span class="hw-count-correction">訂正 ${c.correction}</span><span class="hw-count-missing">缺交 ${c.missing}</span></span>
              </button>`;
            }).join('') : `<div class="hw-empty">${listScope === 'active' ? '目前還沒有作業。<br>按「新增作業」建立第一份作業，學生名單會自動從加分區帶入。' : '目前沒有封存的作業。'}</div>`}
          </div>
        </section>
        <section class="hw-panel">
          ${selected ? renderDetail(selected, currentRoster) : `<div class="hw-empty">請先新增作業，或從左側選擇一份作業。<br>作業建立後，就能逐一登記繳交狀態。</div>`}
        </section>
      </div>`;
    if (document.getElementById('homework-projector')?.classList.contains('is-open')) renderProjector();
  }

  function renderDetail(assignment, currentRoster) {
    ensureAssignmentShape(assignment);
    const counts = statusCounts(assignment);
    const rows = sortRows(assignment.studentRecords).filter(row => statusFilter === 'all' || row.status === statusFilter);
    const rewardPoints = Math.max(0, Number(assignment.reward.points) || 0);
    const rewarded = new Set(assignment.reward.rewardedStudentIds);
    const newRosterCount = currentRoster.filter(student => !assignment.studentRecords.some(row => row.studentId === student.id)).length;
    const detailActions = listScope === 'archived'
      ? `<button type="button" class="hw-btn" data-action="restore" data-id="${escapeHtml(assignment.id)}">↩️ 解除封存</button>`
      : `<button type="button" class="hw-btn" data-action="edit" data-id="${escapeHtml(assignment.id)}">✏️ 編輯</button>
         <button type="button" class="hw-btn" data-action="sync-roster" data-id="${escapeHtml(assignment.id)}" ${newRosterCount ? '' : 'disabled'}>＋ 補入新學生${newRosterCount ? ` (${newRosterCount})` : ''}</button>
         <button type="button" class="hw-btn" data-action="archive" data-id="${escapeHtml(assignment.id)}">📦 封存</button>`;
    const rosterById = new Map(currentRoster.map(student => [student.id, student]));
    const records = rows.map(row => {
      const status = STATUS[row.status] || STATUS.missing;
      const rewardTag = rewarded.has(row.studentId) ? '<span class="hw-tile-rewarded">已領獎</span>' : '';
      const liveStudent = rosterById.get(row.studentId) || null;
      const displayRow = liveStudent ? Object.assign({}, row, { number: liveStudent.number || row.number, name: liveStudent.name || row.name }) : row;
      return { row: displayRow, status, rewardTag, current: !!liveStudent };
    });
    const gridHtml = records.length ? `<div class="hw-student-grid">${records.map(({row,status,rewardTag,current}) => `
      <button type="button" class="hw-student-tile status-${status.className}" data-action="cycle" data-id="${escapeHtml(assignment.id)}" data-student-id="${escapeHtml(row.studentId)}" title="點擊切換狀態；最後更新：${escapeHtml(timeFormat(row.updatedAt, true))}">
        ${rewardTag}<span class="hw-tile-top"><span class="hw-tile-num">${escapeHtml(row.number)}號</span><span class="hw-tile-state">${status.label}</span></span>
        <span class="hw-tile-name">${escapeHtml(row.name || '未命名')}${current ? '' : '（已離班）'}</span>
        <span class="hw-tile-time">更新 ${escapeHtml(timeFormat(row.updatedAt, true))}</span>
      </button>`).join('')}</div>` : '<div class="hw-empty">目前篩選條件沒有符合的學生。</div>';
    const listHtml = records.length ? `<div class="hw-table-wrap"><table class="hw-table"><thead><tr><th>座號</th><th>姓名</th><th>目前狀態</th><th>最後更新時間</th><th>紀錄</th></tr></thead><tbody>${records.map(({row,status,rewardTag,current}) => `
      <tr><td><strong>${escapeHtml(row.number)}號</strong></td><td>${escapeHtml(row.name || '未命名')}${current ? '' : '（已離班）'} ${rewardTag}</td>
      <td><select class="hw-status-select status-${status.className}" data-action="set-status" data-id="${escapeHtml(assignment.id)}" data-student-id="${escapeHtml(row.studentId)}" aria-label="${escapeHtml(row.number)}號狀態">
        <option value="missing" ${row.status === 'missing' ? 'selected' : ''}>🔴 缺交</option>
        <option value="correction" ${row.status === 'correction' ? 'selected' : ''}>🟡 待訂正</option>
        <option value="submitted" ${row.status === 'submitted' ? 'selected' : ''}>🟢 已繳交</option>
      </select></td><td>${escapeHtml(timeFormat(row.updatedAt, true))}</td><td><button type="button" class="hw-history-btn" data-action="history" data-id="${escapeHtml(assignment.id)}" data-student-id="${escapeHtml(row.studentId)}">查看歷程</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="hw-empty">目前篩選條件沒有符合的學生。</div>';

    return `<div class="hw-detail">
      <div class="hw-detail-top"><div><h3>${escapeHtml(assignment.title)}</h3><div class="hw-detail-sub">${escapeHtml(assignment.subject || '未分類')}　${assignment.dueDate ? `｜繳交期限 ${escapeHtml(assignment.dueDate)}` : ''}</div></div><div class="hw-detail-actions">${detailActions}<button type="button" class="hw-btn danger" data-action="delete" data-id="${escapeHtml(assignment.id)}">刪除</button></div></div>
      ${assignment.notes ? `<p style="margin:9px 0 0;color:#64748b;font-size:.82rem">備註：${escapeHtml(assignment.notes)}</p>` : ''}
      <div class="hw-mini-stats"><span class="hw-chip submitted">已繳交 ${counts.submitted} 人</span><span class="hw-chip correction">待訂正 ${counts.correction} 人</span><span class="hw-chip missing">缺交 ${counts.missing} 人</span><span class="hw-chip">尚未完成 ${counts.missing + counts.correction} 人</span></div>
      <div class="hw-workbar">
        <div class="hw-view-switch"><button type="button" class="hw-toggle ${viewMode === 'grid' ? 'active' : ''}" data-action="view" data-view="grid">📇 座號方格</button><button type="button" class="hw-toggle ${viewMode === 'list' ? 'active' : ''}" data-action="view" data-view="list">☷ 學生清單</button></div>
        <div class="hw-filter-switch">${[['all','全部'],['missing','缺交'],['correction','待訂正'],['submitted','已繳交']].map(([key,label]) => `<button type="button" class="hw-toggle ${statusFilter === key ? 'active' : ''}" data-action="filter" data-filter="${key}">${label}</button>`).join('')}</div>
      </div>
      <div class="hw-roster-note">建立作業時已記錄 ${assignment.studentRecords.length} 位學生。座號方格：點擊學生格依序切換「缺交 → 已繳交 → 待訂正 → 缺交」；學生清單可直接選擇狀態。狀態每次變更均保存時間與歷程。</div>
      ${viewMode === 'grid' ? gridHtml : listHtml}
      <div class="hw-detail-actions" style="margin-top:13px;justify-content:flex-end">
        ${rewardPoints ? `<button type="button" class="hw-btn primary" data-action="reward" data-id="${escapeHtml(assignment.id)}">⭐ 發放完成獎勵（每人 +${rewardPoints} 分）</button>` : `<span style="font-size:.77rem;color:#64748b;align-self:center">此作業未設定加分獎勵</span>`}
        <button type="button" class="hw-btn project" data-action="project" data-id="${escapeHtml(assignment.id)}">🖥️ 投影這份作業</button>
      </div>
    </div>`;
  }

  function openProjector(assignmentId = 'all') {
    ensureUi();
    projectorFilter = assignmentId || 'all';
    const overlay = document.getElementById('homework-projector');
    overlay.classList.add('is-open');
    renderProjector();
    updateProjectorClock();
    if (projectorInterval) clearInterval(projectorInterval);
    projectorInterval = setInterval(updateProjectorClock, 1000);
    if (overlay.requestFullscreen) overlay.requestFullscreen().catch(() => {});
  }
  async function closeProjector() {
    const overlay = document.getElementById('homework-projector');
    if (projectorInterval) { clearInterval(projectorInterval); projectorInterval = null; }
    if (document.fullscreenElement && document.exitFullscreen) {
      try { await document.exitFullscreen(); } catch (e) {}
    }
    if (overlay) overlay.classList.remove('is-open');
  }
  function updateProjectorClock() {
    const now = new Date();
    const clock = document.getElementById('hw-projector-clock');
    const date = document.getElementById('hw-projector-date');
    if (clock) clock.textContent = new Intl.DateTimeFormat('zh-TW', { hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false, timeZone:'Asia/Taipei' }).format(now);
    if (date) date.textContent = new Intl.DateTimeFormat('zh-TW', { dateStyle:'full', timeZone:'Asia/Taipei' }).format(now);
  }
  function renderProjector() {
    const overlay = document.getElementById('homework-projector');
    if (!overlay || !overlay.classList.contains('is-open')) return;
    const filter = document.getElementById('hw-projector-filter');
    const names = document.getElementById('hw-projector-names');
    const openItems = assignments(false);
    const previousValue = projectorFilter;
    if (filter) {
      filter.innerHTML = `<option value="all">全部未完成作業</option>${openItems.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)}</option>`).join('')}`;
      filter.value = openItems.some(item => item.id === previousValue) || previousValue === 'all' ? previousValue : 'all';
      projectorFilter = filter.value;
    }
    if (names) names.checked = projectorShowNames;
    const selected = projectorFilter === 'all' ? openItems : openItems.filter(item => item.id === projectorFilter);
    const unfinished = selected.map(item => ({ item, counts: statusCounts(item) })).filter(x => x.counts.missing + x.counts.correction > 0);
    const content = document.getElementById('hw-projector-content');
    if (!content) return;
    const rosterById = new Map(roster().map(student => [student.id, student]));
    if (!unfinished.length) {
      content.innerHTML = `<div class="hw-projector-done"><h2>🎉 全部完成！</h2><p>${projectorFilter === 'all' ? '目前沒有尚未完成的作業。' : '這份作業已經全班完成繳交。'}</p></div>`;
      return;
    }
    content.innerHTML = `<div class="hw-projector-grid">${unfinished.map(({item,counts}) => {
      const missing = sortRows(item.studentRecords.filter(row => row.status === 'missing'));
      const correction = sortRows(item.studentRecords.filter(row => row.status === 'correction'));
      const show = (row, statusLabel) => {
        const live = rosterById.get(row.studentId);
        const number = live?.number || row.number;
        const name = live?.name || row.name;
        const visibleName = projectorShowNames && name ? ` ${escapeHtml(name)}` : '';
        const accessibleName = `${escapeHtml(number)}號${visibleName}，目前${statusLabel}；點擊標記為已繳交`;
        return `<button type="button" class="hw-projector-name" data-hw-projector-submit data-assignment-id="${escapeHtml(item.id)}" data-student-id="${escapeHtml(row.studentId)}" aria-label="${accessibleName}" title="點擊後標記為已繳交">${escapeHtml(number)}號${visibleName}<span class="hw-projector-check" aria-hidden="true">✓</span></button>`;
      };
      return `<article class="hw-projector-card"><h2>${escapeHtml(item.title)}</h2><div class="hw-projector-summary"><span>${escapeHtml(item.subject || '未分類')}</span>${item.dueDate ? `<span>期限：${escapeHtml(item.dueDate)}</span>` : ''}<span>已繳交 ${counts.submitted} / ${counts.total} 人</span><span>尚未完成 ${counts.missing + counts.correction} 人</span></div>
        ${missing.length ? `<section class="hw-projector-group missing"><h3>🔴 缺交（${missing.length} 人）</h3><div class="hw-projector-names">${missing.map(row => show(row, '缺交')).join('')}</div></section>` : ''}
        ${correction.length ? `<section class="hw-projector-group correction"><h3>🟡 待訂正（${correction.length} 人）</h3><div class="hw-projector-names">${correction.map(row => show(row, '待訂正')).join('')}</div></section>` : ''}
      </article>`;
    }).join('')}</div>`;
  }

  function undoRewardGrant(meta) {
    if (!meta || !meta.assignmentId || !Array.isArray(meta.studentIds)) return false;
    const assignment = findAssignment(meta.assignmentId);
    if (!assignment) return false;
    ensureAssignmentShape(assignment);
    const undoIds = new Set(meta.studentIds.map(String));
    const beforeCount = assignment.reward.rewardedStudentIds.length;
    assignment.reward.rewardedStudentIds = assignment.reward.rewardedStudentIds.filter(id => !undoIds.has(String(id)));
    if (assignment.reward.rewardedStudentIds.length === beforeCount) return false;
    const now = new Date().toISOString();
    assignment.reward.log.push({ at: now, action: 'undo', studentIds: [...undoIds] });
    assignment.updatedAt = now;
    saveDatabase();
    render();
    return true;
  }

  function clearCurrentClassDataForNewClass() {
    const name = activeClassName();
    if (db.classes && db.classes[name]) {
      db.classes[name].assignments = [];
      db.classes[name].updatedAt = new Date().toISOString();
      saveDatabase();
    }
    selectedAssignmentId = null;
    render();
  }

  function init() {
    ensureUi();
    // 修補可能在手動備份還原後才發現的資料形狀差異。
    classData().assignments.forEach(ensureAssignmentShape);
    saveDatabase();
    const app = document.getElementById('homework-app');
    if (app) render();
  }

  window.renderHomeworkManager = render;
  window.clearHomeworkClassDataForNewClass = clearCurrentClassDataForNewClass;
  window.undoHomeworkReward = undoRewardGrant;
  window.HomeworkManager = {
    openCreate: () => openForm(),
    openProjector: () => openProjector('all'),
    closeProjector,
    render,
    updateStatus
  };
  window.addEventListener('DOMContentLoaded', init);
})();
