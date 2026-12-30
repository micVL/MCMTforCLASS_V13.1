/* ============================================================================
 * 09-cloud-sync.js
 * Google Apps Script + Google 試算表 多班級雲端同步（含歷史版本與備註）
 * 修正版：強化備份格式相容性、防禦雙重 JSON 編碼與特殊字元跳脫
 * ============================================================================ */
(function () {
  const LS_KEY = 'smart_classroom_cloud_sync_cfg_v1';
  const AUTH_KEY = 'smart_classroom_auth_v2';
  const AUTH_MIGRATION_KEY = 'smart_classroom_auth_migrated_v2';
  const ENCRYPT_ITERATIONS = 260000;
  const DEFAULT_URL = 'https://script.google.com/macros/s/AKfycbwOGU1Ixs3hT1eiFeXwV2J2IpwKQiKooCNYLYwVgHDA/exec';

  function escapeAttr(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function loadCfg() {
    try {
      const saved = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
      return {
        url: saved.url || DEFAULT_URL,
        token: '',
        backupPassword: '',
        className: saved.className || '預設班級'
      };
    } catch (e) {
      return { url: DEFAULT_URL, token: '', backupPassword: '', className: '預設班級' };
    }
  }

  function saveCfg(cfg) {
    localStorage.setItem(LS_KEY, JSON.stringify({
      url: (cfg.url || '').trim(),
      className: (cfg.className || '預設班級').trim()
    }));
  }

  function setStatus(msg, color) {
    const el = document.getElementById('cloud-sync-status');
    if (!el) return;
    el.textContent = msg;
    el.style.color = color || '#0f172a';
  }

  function clearSyncToken() {
    const input = document.getElementById('cloud-sync-token');
    const backupInput = document.getElementById('cloud-sync-backup-password');
    if (input) input.value = '';
    if (backupInput) backupInput.value = '';
  }

  function collectFullStorage() {
    const storage = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || key === LS_KEY || key === AUTH_KEY) continue;
      const raw = localStorage.getItem(key);
      if (key === 'classroom_points_data') {
        try {
          const clean = JSON.parse(raw);
          delete clean.adminPassword;
          delete clean.studentPassword;
          storage[key] = JSON.stringify(clean);
        } catch (_) { storage[key] = raw; }
      } else {
        storage[key] = raw;
      }
    }
    return JSON.stringify({
      format: 'smart-classroom-full-backup',
      formatVersion: 2,
      appVersion: 'V13.0.3',
      encrypted: true,
      exportedAt: new Date().toISOString(),
      itemCount: Object.keys(storage).length,
      storage
    });
  }

  function bytesToBase64(bytes) {
    let binary = '';
    bytes.forEach(value => { binary += String.fromCharCode(value); });
    return btoa(binary);
  }
  function base64ToBytes(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  async function deriveBackupKey(password, salt, iterations) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error('目前瀏覽器不支援安全加密。請以最新版 Chrome／Edge，並使用 HTTPS 或 localhost 開啟後再備份。');
    }
    const material = await window.crypto.subtle.importKey('raw', new TextEncoder().encode(String(password)), 'PBKDF2', false, ['deriveKey']);
    return window.crypto.subtle.deriveKey(
      { name:'PBKDF2', salt, iterations, hash:'SHA-256' },
      material,
      { name:'AES-GCM', length:256 },
      false,
      ['encrypt','decrypt']
    );
  }
  async function encryptBackupData(plainText, password) {
    const salt = window.crypto.getRandomValues(new Uint8Array(16));
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveBackupKey(password, salt, ENCRYPT_ITERATIONS);
    const cipher = await window.crypto.subtle.encrypt({ name:'AES-GCM', iv }, key, new TextEncoder().encode(plainText));
    return JSON.stringify({
      format:'smart-classroom-encrypted-backup', version:2, keyPurpose:'local-backup-encryption-password',
      kdf:'PBKDF2-SHA-256', iterations:ENCRYPT_ITERATIONS, cipher:'AES-256-GCM',
      salt:bytesToBase64(salt), iv:bytesToBase64(iv), ciphertext:bytesToBase64(new Uint8Array(cipher))
    });
  }
  async function decryptBackupData(raw, backupPassword, legacyApiToken) {
    let parsed = raw;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch (_) { return raw; }
    }
    if (!parsed || parsed.format !== 'smart-classroom-encrypted-backup') return raw; // 相容舊版明文備份
    const isLegacyV1 = parsed.version === 1;
    const isSeparateKeyV2 = parsed.version === 2 && parsed.keyPurpose === 'local-backup-encryption-password';
    if ((!isLegacyV1 && !isSeparateKeyV2) || parsed.cipher !== 'AES-256-GCM' || parsed.kdf !== 'PBKDF2-SHA-256' || !parsed.salt || !parsed.iv || !parsed.ciphertext) {
      throw new Error('雲端備份的加密格式不完整，無法還原。');
    }
    if (isSeparateKeyV2) {
      if (String(backupPassword || '').length < 16) throw new Error('此備份使用獨立加密密碼；請輸入建立備份時使用的至少 16 字元密碼。');
      if (String(backupPassword) === String(legacyApiToken || '')) throw new Error('備份加密密碼必須與 Apps Script 驗證 token 不同。');
    }
    const iterations = Number(parsed.iterations);
    if (!Number.isSafeInteger(iterations) || iterations < 100000 || iterations > 1000000) {
      throw new Error('雲端備份的密鑰衍生參數不合理，已中止還原。');
    }
    try {
      const salt = base64ToBytes(parsed.salt);
      const iv = base64ToBytes(parsed.iv);
      const ciphertext = base64ToBytes(parsed.ciphertext);
      if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 16) throw new Error('加密資料長度不符');
      // 舊版 V12.1 v1 使用 API token 加密；新版 v2 使用只在本機輸入的獨立備份密碼。
      const decryptionPassword = isLegacyV1 ? String(legacyApiToken || backupPassword || '') : String(backupPassword || '');
      if (!decryptionPassword) throw new Error('請輸入備份加密密碼。');
      const key = await deriveBackupKey(decryptionPassword, salt, iterations);
      const plain = await window.crypto.subtle.decrypt(
        { name:'AES-GCM', iv }, key, ciphertext
      );
      return new TextDecoder().decode(plain);
    } catch (_) {
      throw new Error('解密失敗：備份加密密碼（舊版備份則為 Apps Script 驗證 token）不正確，或雲端備份內容已損毀。');
    }
  }

  function parsePayloadSafely(raw) {
    let payload = raw;
    // 防禦 Google Apps Script 回傳字串或雙重 JSON.stringify 的情況
    for (let i = 0; i < 2; i++) {
      if (typeof payload === 'string') {
        const trimmed = payload.trim();
        if (!trimmed) break;
        payload = JSON.parse(trimmed);
      } else {
        break;
      }
    }
    return payload;
  }

  function applyFullStorage(jsonStr) {
    const payload = parsePayloadSafely(jsonStr);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('備份資料格式不符，無法還原');
    }

    const keepCfg = localStorage.getItem(LS_KEY);

    // 1. 新版完整備份格式（smart-classroom-full-backup）
    if (
      payload.format === 'smart-classroom-full-backup' &&
      payload.storage &&
      typeof payload.storage === 'object' &&
      !Array.isArray(payload.storage)
    ) {
      Object.keys(payload.storage).forEach(k => {
        if (k === LS_KEY || k === AUTH_KEY) return;
        let val = payload.storage[k];
        localStorage.setItem(k, typeof val === 'string' ? val : JSON.stringify(val));
      });
    }
    // 2. 相容舊版單一加分系統備份（classroom_points_data）
    else if (payload.classroom_points_data && typeof payload.classroom_points_data === 'object') {
      localStorage.setItem('classroom_points_data', JSON.stringify(payload.classroom_points_data));
    }
    // 3. 相容純 storage 鍵值物件（不含 format 包裝）
    else if (payload.storage && typeof payload.storage === 'object' && !Array.isArray(payload.storage)) {
      Object.keys(payload.storage).forEach(k => {
        if (k === LS_KEY || k === AUTH_KEY) return;
        let val = payload.storage[k];
        localStorage.setItem(k, typeof val === 'string' ? val : JSON.stringify(val));
      });
    } else {
      throw new Error('備份資料格式不符，無法還原');
    }

    // 舊版雲端備份可能仍帶明文密碼；保留到重新載入，由核心一次性轉成 PBKDF2 雜湊。
    // 新版備份沒有密碼欄位，需標記已遷移以免落回 1234／0000 固定預設值。
    try {
      const restored = JSON.parse(localStorage.getItem('classroom_points_data') || '{}');
      const carriesLegacyCredentials = typeof restored.adminPassword === 'string' || typeof restored.studentPassword === 'string';
      if (carriesLegacyCredentials) localStorage.removeItem(AUTH_MIGRATION_KEY);
      else localStorage.setItem(AUTH_MIGRATION_KEY, '1');
    } catch (_) { try { localStorage.setItem(AUTH_MIGRATION_KEY, '1'); } catch (__) {} }
    if (keepCfg !== null) localStorage.setItem(LS_KEY, keepCfg);
  }

  function getInputs() {
    const urlEl = document.getElementById('cloud-sync-url');
    const tokEl = document.getElementById('cloud-sync-token');
    const clsEl = document.getElementById('cloud-sync-class');
    const noteEl = document.getElementById('cloud-sync-note');
    const saved = loadCfg();
    const cfg = {
      url: urlEl ? urlEl.value.trim() : saved.url,
      token: tokEl ? tokEl.value.trim() : saved.token,
      backupPassword: document.getElementById('cloud-sync-backup-password')?.value.trim() || '',
      className: (clsEl ? clsEl.value.trim() : saved.className) || '預設班級',
      note: noteEl ? noteEl.value.trim() : ''
    };
    saveCfg(cfg);
    return cfg;
  }

  function ensureReady(cfg, needsBackupPassword) {
    if (!cfg.url) {
      alert('請先填入 Google Apps Script Web App 網址（結尾為 /exec）！');
      return false;
    }
    try {
      const endpoint = new URL(cfg.url);
      if (endpoint.protocol !== 'https:') {
        alert('為避免同步密碼在傳輸途中以明文暴露，雲端備份只允許使用 HTTPS 網址。');
        return false;
      }
    } catch (_) {
      alert('雲端同步網址格式不正確，請確認完整的 HTTPS /exec 網址。');
      return false;
    }
    if (!cfg.token) {
      alert('請先輸入您在 Apps Script 設定的同步密碼（SECRET_TOKEN）！');
      return false;
    }
    if (cfg.token.length < 16 && !confirm('目前 Apps Script 驗證 token 少於 16 個字元，安全強度偏低。建議將 SECRET_TOKEN 換成至少 24 個字元的隨機長密碼。仍要繼續本次操作嗎？')) return false;
    if (needsBackupPassword) {
      if (!cfg.backupPassword) { alert('請輸入獨立的「備份加密密碼」；它只在本機加解密，不會傳到 Apps Script。'); return false; }
      if (cfg.backupPassword.length < 16) { alert('備份加密密碼至少需要 16 個字元，建議使用長句或隨機密碼。'); return false; }
      if (cfg.backupPassword === cfg.token) { alert('請勿讓備份加密密碼與 Apps Script 驗證 token 相同，兩組密碼必須分開。'); return false; }
    }
    return true;
  }

  window.initCloudSyncUI = function () {
    const cfg = loadCfg();
    const urlEl = document.getElementById('cloud-sync-url');
    const tokEl = document.getElementById('cloud-sync-token');
    const clsEl = document.getElementById('cloud-sync-class');
    saveCfg(cfg); // 清除舊版曾保存在 localStorage 的同步密碼
    if (urlEl) urlEl.value = cfg.url;
    if (tokEl) tokEl.value = ''; // 僅本次操作輸入，不回填舊版曾保存的同步密碼
    const backupEl = document.getElementById('cloud-sync-backup-password');
    if (backupEl) backupEl.value = ''; // 獨立備份加密密碼絕不保存
    if (clsEl) clsEl.value = cfg.className;
  };

  window.cloudSyncUpload = async function () {
    const cfg = getInputs();
    if (!ensureReady(cfg, true)) return;
    setStatus('⏳ 正在上傳備份至 Google 試算表…', '#0369a1');
    try {
      const dataStr = collectFullStorage();
      const encryptedData = await encryptBackupData(dataStr, cfg.backupPassword);
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        body: JSON.stringify({
          token: cfg.token,
          className: cfg.className,
          note: cfg.note,
          data: encryptedData
        })
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '上傳失敗');
      const noteEl = document.getElementById('cloud-sync-note');
      if (noteEl) noteEl.value = '';
      setStatus(`✅ 備份成功！【${json.className}】${json.version}（${json.updatedAt}）`, '#15803d');
      await window.cloudSyncLoadHistory(true);
    } catch (err) {
      console.error('雲端備份失敗:', err);
      setStatus('❌ 上傳失敗：' + err.message, '#b91c1c');
      alert('雲端備份失敗：' + err.message + '\n\n請確認網址是否為 /exec 正式部署網址、權限是否為「任何人」，以及同步密碼是否正確。');
    } finally {
      clearSyncToken();
    }
  };

  window.cloudSyncLoadClasses = async function () {
    const cfg = getInputs();
    if (!ensureReady(cfg, false)) return;
    setStatus('⏳ 正在讀取雲端班級清單…', '#0369a1');
    try {
      const q = new URLSearchParams({ token: cfg.token, action: 'classes' });
      const res = await fetch(`${cfg.url}?${q.toString()}`, { cache:'no-store', referrerPolicy:'no-referrer' });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '讀取失敗');
      const dl = document.getElementById('cloud-sync-class-list');
      if (dl && Array.isArray(json.classes)) {
        dl.innerHTML = json.classes.map(c => `<option value="${escapeAttr(c)}"></option>`).join('');
      }
      setStatus(`✅ 已載入 ${Array.isArray(json.classes) ? json.classes.length : 0} 個雲端班級`, '#15803d');
    } catch (err) {
      setStatus('❌ 讀取班級失敗：' + err.message, '#b91c1c');
    } finally {
      clearSyncToken();
    }
  };

  window.cloudSyncLoadHistory = async function (silent) {
    const cfg = getInputs();
    if (!ensureReady(cfg, false)) return;
    if (!silent) setStatus('⏳ 正在讀取歷史版本清單…', '#0369a1');
    try {
      const q = new URLSearchParams({ token: cfg.token, className: cfg.className, action: 'list' });
      const res = await fetch(`${cfg.url}?${q.toString()}`, { cache:'no-store', referrerPolicy:'no-referrer' });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '讀取失敗');
      const sel = document.getElementById('cloud-sync-history-select');
      if (!sel) return;
      if (!json.history || json.history.length === 0) {
        sel.innerHTML = '<option value="">（此班級尚無雲端備份）</option>';
        if (!silent) setStatus(`ℹ️ 班級「${cfg.className}」尚無備份紀錄`, '#475569');
        return;
      }
      sel.innerHTML = json.history.map(h => {
        const noteTxt = h.note ? `｜${escapeAttr(h.note)}` : '';
        return `<option value="${escapeAttr(h.version)}">${escapeAttr(h.version)}｜${escapeAttr(h.updatedAt)}${noteTxt}</option>`;
      }).join('');
      if (!silent) setStatus(`✅ 已載入【${cfg.className}】共 ${json.history.length} 筆歷史紀錄`, '#15803d');
    } catch (err) {
      console.error('讀取歷史失敗:', err);
      setStatus('❌ 讀取歷史失敗：' + err.message, '#b91c1c');
    } finally {
      if (!silent) clearSyncToken();
    }
  };

  window.cloudSyncRestore = async function (useSelectedVersion) {
    const cfg = getInputs();
    if (!ensureReady(cfg, false)) return; // 舊版明文／v1 雲端備份不需要獨立加密密碼
    const sel = document.getElementById('cloud-sync-history-select');
    const ver = useSelectedVersion && sel ? sel.value : '';
    const action = ver ? 'get' : 'latest';
    const label = ver ? `版本 ${ver}` : '最新版本';
    if (!confirm(`確定要從雲端【${cfg.className}】還原「${label}」嗎？\n還原後將覆蓋目前瀏覽器的本機資料並重新整理頁面。`)) return;
    setStatus(`⏳ 正在下載【${cfg.className}】${label}…`, '#0369a1');
    try {
      const q = new URLSearchParams({ token: cfg.token, className: cfg.className, action });
      if (ver) q.set('version', ver);
      const res = await fetch(`${cfg.url}?${q.toString()}`, { cache:'no-store', referrerPolicy:'no-referrer' });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '還原失敗');
      if (json.empty) {
        setStatus(`ℹ️ 班級「${cfg.className}」目前沒有可還原的資料`, '#475569');
        return;
      }
      const decryptedData = await decryptBackupData(json.data, cfg.backupPassword, cfg.token);
      applyFullStorage(decryptedData);
      alert(`✅ 已成功還原【${json.className}】${json.version}（${json.updatedAt}）！\n頁面即將重新整理以套用資料。`);
      location.reload();
    } catch (err) {
      console.error('雲端還原失敗:', err);
      setStatus('❌ 還原失敗：' + err.message, '#b91c1c');
      alert('雲端還原失敗：' + err.message);
    } finally {
      clearSyncToken();
    }
  };

  document.addEventListener('DOMContentLoaded', window.initCloudSyncUI);
})();
