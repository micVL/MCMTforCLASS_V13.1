/* ============================================================================
 * 11-task-rewards.js
 * 任務招募、完成結算與額外星星獎勵
 * 任務紀錄以班級名稱分流儲存；星星異動直接進入學生星星餘額與個人存摺。
 * ============================================================================ */
(() => {
  'use strict';

  const STORAGE_KEY = 'classroom_task_rewards_v1';
  const CLOUD_CONFIG_KEY = 'smart_classroom_cloud_sync_cfg_v1';
  let selectedTemplateId = '';
  let modalMode = '';
  let editingTemplateId = '';

  const escapeHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
  }[ch]));
  const makeId = prefix => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
  const safeJson = (raw, fallback) => { try { return raw ? JSON.parse(raw) : fallback; } catch (_) { return fallback; } };
  // 必須先建立 safeJson，再讀取資料庫；原先初始化順序顛倒會觸發 TDZ ReferenceError，令整個任務模組停止載入。
  let db = loadDatabase();

  function loadDatabase() {
    const value = safeJson(localStorage.getItem(STORAGE_KEY), null);
    if (value && typeof value === 'object' && value.classes && typeof value.classes === 'object') return value;
    return { version: 1, classes: {}, updatedAt: new Date().toISOString() };
  }
  function activeClassName() {
    const cfg = safeJson(localStorage.getItem(CLOUD_CONFIG_KEY), {});
    return (cfg && typeof cfg.className === 'string' && cfg.className.trim()) || '預設班級';
  }
  function classData() {
    const name = activeClassName();
    if (!db.classes[name] || typeof db.classes[name] !== 'object') {
      db.classes[name] = { className:name, templates:[], batches:[], manualAwards:[] };
    }
    const data = db.classes[name];
    if (!Array.isArray(data.templates)) data.templates = [];
    if (!Array.isArray(data.batches)) data.batches = [];
    if (!Array.isArray(data.manualAwards)) data.manualAwards = [];
    return data;
  }
  function saveDatabase() {
    db.updatedAt = new Date().toISOString();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(db)); return true; }
    catch (error) { console.error('任務與星星獎勵儲存失敗：', error); alert('任務資料無法寫入瀏覽器儲存空間，請先匯出完整備份。'); return false; }
  }
  function roster() {
    if (typeof pointsData === 'undefined' || !pointsData || !Array.isArray(pointsData.students)) return [];
    return pointsData.students.slice().sort((a,b) => (Number(a.num)||0) - (Number(b.num)||0));
  }
  function isTeacher() { return typeof window.isTeacherAdminUnlocked === 'function' && window.isTeacherAdminUnlocked(); }
  function requireTeacher() {
    if (isTeacher()) return true;
    alert('此功能僅限教師操作，請先登入「教師後台」。');
    if (typeof toggleStarAdminMode === 'function') toggleStarAdminMode();
    return false;
  }
  function starsFor(studentId) {
    const student = roster().find(item => String(item.id) === String(studentId));
    return student ? Number(student.stars) || 0 : 0;
  }
  function grantStars(student, amount, category, description) {
    if (!student || !Number.isFinite(amount) || amount === 0) return false;
    student.stars = (Number(student.stars) || 0) + amount;
    if (typeof appendStudentPassbook === 'function') {
      appendStudentPassbook(student, category, description, amount);
    } else {
      if (!Array.isArray(student.passbook)) student.passbook = [];
      student.passbook.unshift({ id:makeId('pb'), time:new Date().toLocaleString('zh-TW'), category, title:description, delta:amount, balance:student.stars });
    }
    return true;
  }
  function signedTotal(value) { return `${value > 0 ? '+' : ''}${value}`; }
  function afterGrant(delta = 1) {
    if (typeof evaluateAutoTitlesForAllStudents === 'function') evaluateAutoTitlesForAllStudents();
    if (typeof savePointsData === 'function') savePointsData();
    if (typeof renderPointsSystem === 'function') renderPointsSystem();
    if (typeof playPointTone === 'function') playPointTone(Number(delta) >= 0);
  }
  function ensureUi() {
    let app = document.getElementById('task-rewards-app');
    if (!app) return;
    if (!document.getElementById('task-rewards-modal')) {
      const modal = document.createElement('div');
      modal.id = 'task-rewards-modal';
      modal.className = 'tr-modal-overlay';
      modal.innerHTML = '<div class="tr-modal" role="dialog" aria-modal="true" aria-labelledby="tr-modal-title"><div id="tr-modal-content"></div></div>';
      modal.addEventListener('click', event => { if (event.target === modal) closeModal(); });
      modal.addEventListener('click', handleClick);
      modal.addEventListener('submit', handleSubmit);
      document.body.appendChild(modal);
    }
    if (!app.dataset.bound) {
      app.dataset.bound = '1';
      app.addEventListener('click', handleClick);
      app.addEventListener('change', handleChange);
    }
  }
  function openModal(title, content, mode) {
    modalMode = mode;
    const modal = document.getElementById('task-rewards-modal');
    const body = document.getElementById('tr-modal-content');
    if (!modal || !body) return;
    body.innerHTML = `<div class="tr-modal-head"><h3 id="tr-modal-title">${escapeHtml(title)}</h3><button type="button" class="tr-icon-btn" data-action="close" aria-label="關閉">✕</button></div>${content}`;
    modal.classList.add('is-open');
  }
  function closeModal() {
    const modal = document.getElementById('task-rewards-modal');
    if (modal) modal.classList.remove('is-open');
    modalMode = '';
    editingTemplateId = '';
  }
  function openTemplateForm(templateId) {
    if (!requireTeacher()) return;
    const data = classData();
    const item = templateId ? data.templates.find(x => x.id === templateId) : null;
    editingTemplateId = item ? item.id : '';
    const t = item || { title:'', stars:2, peopleLimit:1, standard:'', repeat:false, active:true };
    openModal(item ? '編輯任務設定' : '新增招募任務', `
      <form id="tr-template-form" class="tr-form">
        <label>任務名稱<input name="title" maxlength="48" required value="${escapeHtml(t.title)}" placeholder="例如：整理圖書角、回收分類"></label>
        <div class="tr-form-grid">
          <label>完成獎勵（星）<input name="stars" type="number" min="1" max="10000" required value="${Number(t.stars)||1}"></label>
          <label>招募人數上限<input name="peopleLimit" type="number" min="1" max="100" required value="${Number(t.peopleLimit)||1}"></label>
        </div>
        <label>完成標準／備註<textarea name="standard" rows="3" maxlength="500" placeholder="例如：工具歸位、桌面擦拭完成，請老師檢查。">${escapeHtml(t.standard)}</textarea></label>
        <label class="tr-check"><input name="repeat" type="checkbox" ${t.repeat ? 'checked' : ''}> 週期性任務（每次結算後自動重置，進入下一輪）</label>
        <label class="tr-check"><input name="active" type="checkbox" ${t.active !== false ? 'checked' : ''}> 開放招募</label>
        <div class="tr-modal-actions"><button type="button" class="tr-btn" data-action="close">取消</button><button type="submit" class="tr-btn primary">儲存任務</button></div>
      </form>`, 'template');
  }
  function openDispatchForm(templateId) {
    if (!requireTeacher()) return;
    const template = classData().templates.find(x => x.id === templateId);
    if (!template || template.active === false) return;
    selectedTemplateId = templateId;
    const students = roster();
    if (!students.length) { alert('目前沒有學生名單，請先到加分區匯入學生。'); return; }
    const tiles = students.map(student => `<label class="tr-student-option"><input type="checkbox" name="studentIds" value="${escapeHtml(student.id)}"><span><b>${escapeHtml(student.num)}號 ${escapeHtml(student.name)}</b><small>目前 ⭐${Number(student.stars)||0}</small></span></label>`).join('');
    openModal(`派發任務｜${template.title}`, `
      <form id="tr-dispatch-form" class="tr-form">
        <div class="tr-dispatch-summary"><b>⭐ 每人完成獎勵：${Number(template.stars)||0} 顆</b><span>招募上限：${Number(template.peopleLimit)||1} 人</span></div>
        ${template.standard ? `<p class="tr-standard-preview">${escapeHtml(template.standard)}</p>` : ''}
        <div class="tr-select-tools"><button type="button" class="tr-link-btn" data-action="select-all">全選目前名單</button><span>請勾選受派學生（最多 ${Number(template.peopleLimit)||1} 人）</span></div>
        <div class="tr-student-grid">${tiles}</div>
        <div class="tr-modal-actions"><button type="button" class="tr-btn" data-action="close">取消</button><button type="submit" class="tr-btn primary">📣 確認派發</button></div>
      </form>`, 'dispatch');
  }
  function openExtraAwardForm() {
    if (!requireTeacher()) return;
    const students = roster();
    if (!students.length) { alert('目前沒有學生名單，請先匯入學生。'); return; }
    const tiles = students.map(student => `<label class="tr-student-option"><input type="checkbox" name="studentIds" value="${escapeHtml(student.id)}"><span><b>${escapeHtml(student.num)}號 ${escapeHtml(student.name)}</b><small>目前 ⭐${Number(student.stars)||0}</small></span></label>`).join('');
    openModal('額外派發星星', `
      <form id="tr-award-form" class="tr-form">
        <div class="tr-form-grid">
          <label>每人星星異動（可正可負）<input name="stars" type="number" min="-10000" max="10000" step="1" required value="1"><small>正數為加星，負數為扣星；可扣至負數，不設餘額下限。</small></label>
          <label>異動事由<input name="reason" maxlength="80" required placeholder="例如：協助導師整理教室／違反班級約定"></label>
        </div>
        <div class="tr-select-tools"><button type="button" class="tr-link-btn" data-action="select-all">全選目前名單</button><span>可同時選取多位學生</span></div>
        <div class="tr-student-grid">${tiles}</div>
        <div class="tr-modal-actions"><button type="button" class="tr-btn" data-action="close">取消</button><button type="submit" class="tr-btn reward">確認星星異動</button></div>
      </form>`, 'award');
  }
  function handleClick(event) {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    const id = button.dataset.id;
    if (action === 'close') closeModal();
    else if (action === 'login') { if (typeof toggleStarAdminMode === 'function') toggleStarAdminMode(); }
    else if (action === 'recover-password') { if (typeof window.resetTeacherPasswordLocally === 'function') window.resetTeacherPasswordLocally(); }
    else if (action === 'setup-recovery') { if (typeof window.setupTeacherRecoveryCode === 'function') window.setupTeacherRecoveryCode(); }
    else if (action === 'new') openTemplateForm('');
    else if (action === 'edit') openTemplateForm(id);
    else if (action === 'delete') deleteTemplate(id);
    else if (action === 'dispatch') openDispatchForm(id);
    else if (action === 'complete') setCompletion(button.dataset.batchId, button.dataset.studentId, true);
    else if (action === 'undo-complete') setCompletion(button.dataset.batchId, button.dataset.studentId, false);
    else if (action === 'settle') settleBatch(id);
    else if (action === 'extra-award') openExtraAwardForm();
    else if (action === 'select-all') {
      const form = button.closest('form');
      form?.querySelectorAll('input[name="studentIds"]').forEach(input => { input.checked = true; });
    }
  }
  function handleChange(event) {
    if (event.target.matches('[data-action="toggle-active"]')) {
      const item = classData().templates.find(x => x.id === event.target.dataset.id);
      if (item && requireTeacher()) { item.active = event.target.checked; item.updatedAt = new Date().toISOString(); saveDatabase(); render(); }
    }
  }
  function handleSubmit(event) {
    if (event.target.id === 'tr-template-form') { event.preventDefault(); saveTemplate(event.target); }
    if (event.target.id === 'tr-dispatch-form') { event.preventDefault(); saveDispatch(event.target); }
    if (event.target.id === 'tr-award-form') { event.preventDefault(); saveExtraAward(event.target); }
  }
  function saveTemplate(form) {
    if (!requireTeacher()) return;
    const data = classData();
    const fd = new FormData(form);
    const title = String(fd.get('title') || '').trim();
    const stars = Math.floor(Number(fd.get('stars')));
    const peopleLimit = Math.floor(Number(fd.get('peopleLimit')));
    if (!title || !Number.isFinite(stars) || stars < 1 || stars > 10000 || !Number.isFinite(peopleLimit) || peopleLimit < 1 || peopleLimit > 100) {
      alert('請確認任務名稱、星星數量（1～10000）及招募人數（1～100）設定正確。'); return;
    }
    const now = new Date().toISOString();
    const existing = editingTemplateId ? data.templates.find(x => x.id === editingTemplateId) : null;
    const item = {
      id: existing ? existing.id : makeId('task'), title, stars, peopleLimit,
      standard: String(fd.get('standard') || '').trim(), repeat: fd.get('repeat') === 'on',
      active: fd.get('active') === 'on', createdAt: existing?.createdAt || now, updatedAt: now
    };
    if (existing) Object.assign(existing, item); else data.templates.unshift(item);
    saveDatabase(); closeModal(); render();
  }
  function saveDispatch(form) {
    if (!requireTeacher()) return;
    const data = classData();
    const template = data.templates.find(x => x.id === selectedTemplateId && x.active !== false);
    if (!template) { alert('找不到可派發的任務，請重新整理頁面。'); return; }
    const ids = [...new Set([...form.querySelectorAll('input[name="studentIds"]:checked')].map(input => String(input.value)))];
    const limit = Math.max(1, Number(template.peopleLimit) || 1);
    if (!ids.length) { alert('請至少選擇一位受派學生。'); return; }
    if (ids.length > limit) { alert(`此任務招募上限為 ${limit} 人，目前勾選 ${ids.length} 人，請調整名單。`); return; }
    const studentMap = new Map(roster().map(student => [String(student.id), student]));
    const assigned = ids.map(id => studentMap.get(id)).filter(Boolean).map(student => ({
      studentId:String(student.id), number:student.num, name:student.name,
      status:'pending', completedAt:'', rewardedAt:''
    }));
    if (!assigned.length) { alert('所選學生已不在目前名單中，請重新選擇。'); return; }
    const now = new Date().toISOString();
    data.batches.unshift({
      id:makeId('batch'), templateId:template.id, title:template.title, stars:Number(template.stars)||1,
      peopleLimit:limit, standard:template.standard || '', repeat:!!template.repeat,
      round:1, assigned, settlements:[], dispatchedAt:now, updatedAt:now
    });
    saveDatabase(); closeModal(); render();
    alert(`已派發「${template.title}」給 ${assigned.length} 位學生。完成後請在任務清單標記，再按結算派發星星。`);
  }
  function setCompletion(batchId, studentId, complete) {
    if (!requireTeacher()) return;
    const batch = classData().batches.find(x => x.id === batchId);
    const row = batch?.assigned?.find(x => String(x.studentId) === String(studentId));
    if (!row || row.status === 'rewarded') return;
    row.status = complete ? 'completed' : 'pending';
    row.completedAt = complete ? new Date().toISOString() : '';
    batch.updatedAt = new Date().toISOString();
    saveDatabase(); render();
  }
  function settleBatch(batchId) {
    if (!requireTeacher()) return;
    const batch = classData().batches.find(x => x.id === batchId);
    if (!batch || !Array.isArray(batch.assigned)) return;
    const eligible = batch.assigned.filter(row => row.status === 'completed' && !row.rewardedAt);
    if (!eligible.length) { alert('目前沒有已完成且尚未領取獎勵的學生。'); return; }
    const byId = new Map(roster().map(student => [String(student.id), student]));
    const valid = eligible.map(row => ({ row, student:byId.get(String(row.studentId)) })).filter(x => x.student);
    if (!valid.length) { alert('完成名單中的學生已不在目前名單內，無法安全派星。'); return; }
    const total = valid.length * Math.max(1, Number(batch.stars) || 1);
    const prompt = `確定結算「${batch.title}」第 ${Number(batch.round)||1} 輪？\n符合人數：${valid.length} 人\n每人獲得：${batch.stars} 顆星\n合計發放：${total} 顆星${batch.repeat ? '\n\n本任務為週期任務，結算後所有受派學生會重置為待完成，並開始下一輪。' : ''}`;
    if (!confirm(prompt)) return;
    const now = new Date().toISOString();
    const ids = [];
    valid.forEach(({row,student}) => {
      grantStars(student, Math.max(1, Number(batch.stars)||1), '任務獎勵', `${batch.title}（第 ${Number(batch.round)||1} 輪）`);
      row.rewardedAt = now;
      ids.push(String(student.id));
      if (!batch.repeat) row.status = 'rewarded';
    });
    batch.settlements.push({ id:makeId('settle'), round:Number(batch.round)||1, at:now, stars:Number(batch.stars)||1, studentIds:ids, totalStars:total });
    if (batch.repeat) {
      batch.round = (Number(batch.round)||1) + 1;
      batch.assigned.forEach(row => { row.status='pending'; row.completedAt=''; row.rewardedAt=''; });
    }
    batch.updatedAt = now;
    afterGrant(); saveDatabase(); render();
    alert(`✅ 任務結算完成！${valid.length} 位學生各獲得 ${batch.stars} 顆星，共發放 ${total} 顆星。`);
  }
  function saveExtraAward(form) {
    if (!requireTeacher()) return;
    const fd = new FormData(form);
    const stars = Math.trunc(Number(fd.get('stars')));
    const reason = String(fd.get('reason') || '').trim();
    const ids = [...new Set([...form.querySelectorAll('input[name="studentIds"]:checked')].map(input => String(input.value)))];
    if (!Number.isFinite(stars) || stars === 0 || Math.abs(stars) > 10000 || !reason || !ids.length) {
      alert('星星異動請填寫非 0 的整數（-10000 至 10000），並填寫事由、至少選擇一位學生。'); return;
    }
    const byId = new Map(roster().map(student => [String(student.id), student]));
    const students = ids.map(id => byId.get(id)).filter(Boolean);
    if (!students.length) { alert('找不到有效的受獎學生。'); return; }
    const data = classData();
    const isDeduction = stars < 0;
    const verb = isDeduction ? '扣除' : '增加';
    const category = isDeduction ? '額外扣星' : '額外獎勵';
    const signed = `${stars > 0 ? '+' : ''}${stars}`;
    if (!confirm(`確定執行星星異動？\n類型：${verb}\n事由：${reason}\n人數：${students.length} 人\n每人：${signed} 顆星\n總異動：${signedTotal(stars * students.length)} 顆星\n\n注意：扣星可以讓學生星星餘額低於 0。`)) return;
    const now = new Date().toISOString();
    students.forEach(student => grantStars(student, stars, category, reason));
    data.manualAwards.unshift({ id:makeId('award'), at:now, reason, stars, type:isDeduction?'deduction':'award', studentIds:students.map(s=>String(s.id)), students:students.map(s=>({id:String(s.id),number:s.num,name:s.name})) });
    if (data.manualAwards.length > 200) data.manualAwards.length = 200;
    afterGrant(stars); saveDatabase(); closeModal(); render();
    alert(`✅ 已${verb} ${students.length} 位學生的星星，每人 ${signed}⭐。`);
  }
  function deleteTemplate(id) {
    if (!requireTeacher()) return;
    const data = classData();
    const item = data.templates.find(x=>x.id===id);
    if (!item || !confirm(`確定刪除任務範本「${item.title}」？\n已派發的任務批次與結算紀錄會保留。`)) return;
    data.templates = data.templates.filter(x=>x.id!==id);
    saveDatabase(); render();
  }
  function render() {
    const app = document.getElementById('task-rewards-app');
    if (!app) return;
    try {
      ensureUi();
    if (!isTeacher()) {
      // 鎖定時仍提供只讀展示：只列出尚未全部結案的派發批次，不提供任何操作按鈕。
      const publicData = classData();
      const activeBatches = publicData.batches.slice()
        .filter(batch => Array.isArray(batch.assigned) && batch.assigned.length && batch.assigned.some(row => row.status !== 'rewarded'))
        .sort((a,b)=>String(b.dispatchedAt||'').localeCompare(String(a.dispatchedAt||'')));
      const people = activeBatches.reduce((sum,b)=>sum+(b.assigned||[]).length,0);
      const waiting = activeBatches.reduce((sum,b)=>sum+(b.assigned||[]).filter(r=>r.status==='pending').length,0);
      const done = activeBatches.reduce((sum,b)=>sum+(b.assigned||[]).filter(r=>r.status==='completed').length,0);
      app.innerHTML = `
        <div class="tr-readonly-top"><div><span class="tr-readonly-pill">🔒 展示模式｜管理功能已鎖定</span><h2>🧰 目前派發中的任務</h2><p>班級：${escapeHtml(activeClassName())}　｜　以下內容僅供查看，不能修改任務或派發星星。</p></div><button type="button" class="tr-btn primary" data-action="login">🔓 教師解鎖管理</button></div>
        <div class="tr-stats tr-readonly-stats"><div><b>${activeBatches.length}</b><span>進行中任務</span></div><div><b>${people}</b><span>受派人次</span></div><div><b>${waiting}</b><span>待完成</span></div><div><b>${done}</b><span>完成待結算</span></div></div>
        ${activeBatches.length ? `<div class="tr-readonly-list">${activeBatches.map(batch=>{
          const assigned = Array.isArray(batch.assigned)?batch.assigned:[];
          const pendingCount = assigned.filter(row=>row.status==='pending').length;
          const completedCount = assigned.filter(row=>row.status==='completed').length;
          const rewardedCount = assigned.filter(row=>row.status==='rewarded').length;
          return `<article class="tr-readonly-card"><div class="tr-readonly-card-head"><div><h3>${escapeHtml(batch.title)}</h3><p>${batch.repeat?'🔁 週期任務':'📌 一次性任務'}　｜　第 ${Number(batch.round)||1} 輪　｜　派發 ${timeShort(batch.dispatchedAt)}</p></div><strong>⭐ ${Number(batch.stars)||0} 顆／人</strong></div>${batch.standard?`<div class="tr-readonly-standard">📌 ${escapeHtml(batch.standard)}</div>`:''}<div class="tr-readonly-counts"><span>⏳ 待完成 ${pendingCount}</span><span>🟡 待結算 ${completedCount}</span><span>✅ 已領取 ${rewardedCount}</span></div><div class="tr-readonly-assignees">${assigned.map(row=>`<div class="tr-readonly-assignee ${row.status}"><b>${escapeHtml(row.number)} 號　${escapeHtml(row.name)}</b><span>${row.status==='rewarded'?'✅ 已領取星星':row.status==='completed'?'🟡 已完成，等待教師結算':'⏳ 執行中'}</span></div>`).join('')}</div></article>`;
        }).join('')}</div>` : `<div class="tr-empty tr-readonly-empty"><div style="font-size:2rem">📭</div><b>目前沒有正在執行的任務</b><br>教師派發新任務後，這裡就會顯示任務內容、獎勵與承接人。</div>`}
        <div class="tr-readonly-footnote">🔐 任務設定、派發、完成認定、結算與額外星星獎勵，需先由教師解鎖。此頁目前為唯讀展示。</div>`;
      return;
    }
    const data = classData();
    const templates = data.templates;
    const batches = data.batches.slice().sort((a,b)=>String(b.dispatchedAt||'').localeCompare(String(a.dispatchedAt||'')));
    const pending = batches.reduce((sum,b)=>sum+(b.assigned||[]).filter(r=>r.status==='pending').length,0);
    const completed = batches.reduce((sum,b)=>sum+(b.assigned||[]).filter(r=>r.status==='completed').length,0);
    const log = data.manualAwards.slice(0,6);
    app.innerHTML = `
      <div class="tr-header"><div><h2>🧰 任務招募與星星獎勵</h2><p>班級：${escapeHtml(activeClassName())}　｜　學生名單來源：加分系統　｜　所有派星均寫入個人存摺</p></div><div class="tr-header-actions"><button type="button" class="tr-btn" data-action="setup-recovery">🔑 設定／更新復原碼</button><button type="button" class="tr-btn" data-action="extra-award">🌟 額外派發星星</button><button type="button" class="tr-btn primary" data-action="new">＋ 建立任務</button></div></div>${typeof window.hasTeacherRecoveryCode === 'function' && window.hasTeacherRecoveryCode() ? '<div class="tr-security-note">✅ 本機教師復原碼已設定。請保存在安全位置；換裝置後需重新設定。</div>' : '<div class="tr-security-note">⚠️ 尚未設定教師復原碼。請按「設定／更新復原碼」，再次輸入目前教師密碼並保存新碼；設定前若忘記密碼，將無法從鎖定畫面安全重設。</div>'}
      <div class="tr-stats"><div><b>${templates.length}</b><span>任務範本</span></div><div><b>${batches.length}</b><span>已派發批次</span></div><div><b>${pending}</b><span>待完成人次</span></div><div><b>${completed}</b><span>待結算人次</span></div></div>
      <div class="tr-layout">
        <section class="tr-panel"><div class="tr-panel-head"><h3>📋 任務招募清單</h3><span>${templates.filter(x=>x.active!==false).length} 項開放</span></div>
          ${templates.length ? `<div class="tr-template-list">${templates.map(item=>`<article class="tr-template-card"><div class="tr-template-main"><h4>${escapeHtml(item.title)}</h4><p>${escapeHtml(item.standard||'尚未填寫完成標準')}</p><div class="tr-meta"><span>⭐ 每人 ${Number(item.stars)||0}</span><span>👥 最多 ${Number(item.peopleLimit)||1} 人</span><span>${item.repeat?'🔁 週期任務':'📌 一次性任務'}</span></div></div><div class="tr-template-actions"><label class="tr-switch"><input type="checkbox" data-action="toggle-active" data-id="${escapeHtml(item.id)}" ${item.active!==false?'checked':''}> 開放</label><button type="button" class="tr-btn primary" data-action="dispatch" data-id="${escapeHtml(item.id)}" ${item.active===false?'disabled':''}>📣 派發</button><button type="button" class="tr-btn" data-action="edit" data-id="${escapeHtml(item.id)}">編輯</button><button type="button" class="tr-btn danger" data-action="delete" data-id="${escapeHtml(item.id)}">刪除</button></div></article>`).join('')}</div>` : `<div class="tr-empty">目前還沒有任務範本。<br>可先建立需要學生協助的工作，再指定人數與完成獎勵。</div>`}
        </section>
        <section class="tr-panel"><div class="tr-panel-head"><h3>🧑‍🔧 已派發任務／完成結算</h3><span>${batches.length} 個批次</span></div>
          ${batches.length ? `<div class="tr-batch-list">${batches.map(batch=>{
            const assigned = Array.isArray(batch.assigned)?batch.assigned:[];
            const done = assigned.filter(row=>row.status==='completed').length;
            const paid = assigned.filter(row=>row.status==='rewarded').length;
            const pendingCount = assigned.filter(row=>row.status==='pending').length;
            const unclaimed = done;
            return `<article class="tr-batch-card"><div class="tr-batch-head"><div><h4>${escapeHtml(batch.title)}</h4><p>${batch.repeat?'🔁 週期任務':'📌 一次性任務'}　｜　第 ${Number(batch.round)||1} 輪　｜　派發 ${timeShort(batch.dispatchedAt)}</p></div><div class="tr-batch-reward">⭐ ${Number(batch.stars)||0}／人</div></div>${batch.standard?`<p class="tr-batch-standard">${escapeHtml(batch.standard)}</p>`:''}
              <div class="tr-progress-line"><span>待完成 ${pendingCount}</span><span>已完成待結算 ${done}</span><span>已領取 ${paid}</span></div>
              <div class="tr-assignee-list">${assigned.map(row=>`<div class="tr-assignee ${row.status}"><span class="tr-assignee-name">${escapeHtml(row.number)}號 ${escapeHtml(row.name)}</span><span class="tr-status">${row.status==='rewarded'?'✅ 已領星':row.status==='completed'?'🟡 完成待結算':'⏳ 待完成'}</span>${row.status==='rewarded'?'':row.status==='completed'?`<button type="button" class="tr-mini-btn" data-action="undo-complete" data-batch-id="${escapeHtml(batch.id)}" data-student-id="${escapeHtml(row.studentId)}">取消完成</button>`:`<button type="button" class="tr-mini-btn done" data-action="complete" data-batch-id="${escapeHtml(batch.id)}" data-student-id="${escapeHtml(row.studentId)}">標記完成</button>`}</div>`).join('')}</div>
              <div class="tr-batch-footer"><span>本輪已結算 ${Array.isArray(batch.settlements)?batch.settlements.length:0} 次</span><button type="button" class="tr-btn reward" data-action="settle" data-id="${escapeHtml(batch.id)}" ${unclaimed?'':'disabled'}>⭐ 結算已完成（${unclaimed} 人）</button></div></article>`;
          }).join('')}</div>` : `<div class="tr-empty">目前沒有已派發的任務。<br>請從左側任務清單選擇工作並派發給學生。</div>`}
        </section>
      </div>
      <section class="tr-panel tr-log-panel"><div class="tr-panel-head"><h3>🌟 最近額外獎勵紀錄</h3><span>最近 ${log.length} 筆</span></div>${log.length?`<div class="tr-log-list">${log.map(item=>`<div class="tr-log-row"><div><b>${escapeHtml(item.reason)}</b><small>${timeShort(item.at)}　｜　${(item.students||[]).map(s=>`${escapeHtml(s.number)}號 ${escapeHtml(s.name)}`).join('、')}</small></div><strong>${Number(item.stars)>0?'+':''}${Number(item.stars)||0}⭐</strong></div>`).join('')}</div>`:'<div class="tr-empty compact">尚無額外獎勵紀錄。</div>'}</section>
      <div class="tr-footnote">提醒：任務完成由教師認定；週期任務結算後會重置本輪所有受派學生，不會自動重複發星。請在下一輪實際完成後再次結算。</div>`;
    } catch (error) {
      console.error('任務招募管理頁渲染錯誤：', error);
      app.innerHTML = `<div class="tr-load-error"><h3>⚠️ 任務招募頁面發生錯誤</h3><p>頁面已成功開啟，但資料或介面初始化時遇到問題。請先重新整理；資料不會因這個錯誤而自動刪除。</p><code>${escapeHtml(error && error.message ? error.message : error)}</code><button type="button" class="tr-btn" onclick="window.renderTaskRewardManager && window.renderTaskRewardManager()">重新載入任務頁</button></div>`;
    }
  }
  function timeShort(value) {
    if (!value) return '時間未記錄';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat('zh-TW', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(date);
  }
  function init() {
    const app = document.getElementById('task-rewards-app');
    if (app) {
      ensureUi();
      render();
    }
  }
  window.renderTaskRewardManager = render;
  window.TaskRewardManager = { render, openCreate:()=>openTemplateForm(''), openExtraAward:openExtraAwardForm };
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', init, { once:true });
  else init();
})();
