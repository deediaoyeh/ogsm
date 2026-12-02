/* ============================================================
   auth.js — 嚴格 Google 帳號驗證 + 地端離線資料庫鏡像 + Google Drive (appDataFolder) 雙向同步
   - 網頁版（GitHub Pages）：維持嚴格 Google OAuth 鎖屏、憑證不落地、60 分鐘自動上鎖
   - Mac 桌面版（OGSM Flow.app）：支援 100% 離線開啟與編輯、本機硬碟自動儲存與備份、連線後雙向無損合併同步
   ============================================================ */
(function (global) {
  'use strict';

  const OGSM = (global.OGSM = global.OGSM || {});

  // 嚴格安全設定（不含明碼 Email，僅保留 SHA-256 雜湊）
  // drive.appdata：專屬隱藏資料庫；drive.file：僅可存取本系統新建的 Docs/Sheets/Slides，不碰其他私人檔案
  const CONFIG = {
    GOOGLE_CLIENT_ID: '698887704970-b729g85hp93etn1vdd3mcknefs4l4gt7.apps.googleusercontent.com',
    ALLOWED_EMAIL_SHA256: '5dc1dc34a7562fd7703c9db4a9080d06f49c4ced24e6e26c23be7a19fd645072',
    SCOPES: 'openid email profile https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/drive.file',
    DRIVE_FILENAME: 'ogsm-flow-db.json',
    IDLE_TIMEOUT_MS: 60 * 60 * 1000, // 網頁版 60 分鐘閒置自動鎖定
  };

  const WORKSPACE_MIME = {
    doc: {
      mime: 'application/vnd.google-apps.document',
      label: 'Google Docs',
      defaultName: '未命名文件',
      driveType: 'doc',
    },
    sheet: {
      mime: 'application/vnd.google-apps.spreadsheet',
      label: 'Google Sheets',
      defaultName: '未命名試算表',
      driveType: 'sheet',
    },
    slide: {
      mime: 'application/vnd.google-apps.presentation',
      label: 'Google Slides',
      defaultName: '未命名簡報',
      driveType: 'slide',
    },
  };

  const DELETED_IDS_KEY = 'ogsm_pending_deleted_ids';

  // 執行期連線狀態（OAuth Access Token 僅存記憶體，絕不寫入 localStorage 或硬碟）
  const session = {
    isDesktop: false,
    desktopInitialized: false,
    authenticated: false,
    accessToken: null,
    grantedScopes: '',
    expiresAt: 0,
    user: null, // { email, name, picture }
    savedDesktopUser: null, // { email, name } 僅供桌面離線模式顯示上次同步身分
    driveFileId: null,
    lastKnownDriveModifiedTime: null,
    hadRemoteProjects: false,
    syncStatus: 'idle', // 'idle' | 'offline' | 'syncing' | 'synced' | 'error'
    lastSyncedAt: null,
    syncError: '',
  };

  let tokenClient = null;
  let syncTimer = null;
  let idleTimer = null;
  let expiryTimer = null;
  let desktopAuthPollTimer = null;
  let isPulling = false;
  let pendingDeletedIds = loadPersistedDeletedIds();

  function isDesktopMode() {
    return Boolean(session.isDesktop);
  }

  function loadPersistedDeletedIds() {
    try {
      const raw = localStorage.getItem(DELETED_IDS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function savePersistedDeletedIds() {
    try {
      localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(pendingDeletedIds || {}));
    } catch (_) {}
  }

  function markLocalDirty() {
    try {
      localStorage.setItem('ogsm_dirty_local', '1');
    } catch (_) {}
    if (session.isDesktop && OGSM.db && typeof OGSM.db.scheduleDesktopMirror === 'function') {
      OGSM.db.scheduleDesktopMirror();
    }
    if (session.isDesktop && !session.authenticated) {
      updateSyncUI();
    }
  }

  function clearLocalDirty() {
    try {
      localStorage.removeItem('ogsm_dirty_local');
      localStorage.removeItem(DELETED_IDS_KEY);
    } catch (_) {}
    pendingDeletedIds = {};
    if (session.isDesktop && OGSM.db && typeof OGSM.db.scheduleDesktopMirror === 'function') {
      OGSM.db.scheduleDesktopMirror();
    }
  }

  function hasPendingLocalChanges() {
    try {
      return localStorage.getItem('ogsm_dirty_local') === '1' || Object.keys(pendingDeletedIds || {}).length > 0;
    } catch (_) {
      return Object.keys(pendingDeletedIds || {}).length > 0;
    }
  }

  function markDeletedId(id) {
    if (!id) return;
    pendingDeletedIds[id] = Date.now();
    savePersistedDeletedIds();
    markLocalDirty();
  }

  async function sha256Hex(str) {
    const buf = new TextEncoder().encode(str);
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function setLockMessage(msg, isError) {
    const el = document.getElementById('authMessage');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'auth-message' + (isError ? ' error' : '');
    el.hidden = !msg;
  }

  function setSignInLoading(loading, customLabel) {
    const btn = document.getElementById('btnGoogleSignIn');
    if (!btn) return;
    btn.disabled = loading;
    if (loading) {
      btn.textContent = customLabel || '正在驗證 Google 身分與雲端資料...';
    } else {
      btn.textContent = session.isDesktop
        ? '☁ 連結 Google 帳號並同步線上資料'
        : '使用 Google 帳號驗證登入';
    }
  }

  function updateSyncUI() {
    const statusEls = document.querySelectorAll('[data-sync-status]');
    const timeStr = session.lastSyncedAt
      ? new Date(session.lastSyncedAt).toLocaleTimeString('zh-Hant', { hour: '2-digit', minute: '2-digit' })
      : '';
    const dirty = hasPendingLocalChanges();
    const isOnline = navigator.onLine !== false;

    let label = '☁ 尚未同步';
    let cls = '';
    let tooltip = session.syncError || '點擊立即與 Google Drive 同步';

    if (session.syncStatus === 'syncing') {
      label = '↻ 正在雙向同步雲端...';
      cls = 'blue';
    } else if (session.isDesktop && !session.authenticated) {
      if (!isOnline) {
        label = dirty ? '⚡ 離線編輯中（有變更待同步）' : '⚡ 離線模式（已存本機硬碟）';
        cls = dirty ? 'amber' : '';
        tooltip = '目前無網路連線，所有編輯皆已安全寫入 Mac 本機硬碟；恢復連線後點擊即可同步至線上';
      } else if (dirty) {
        label = '⚡ 本機有變更 · 點此同步雲端';
        cls = 'amber';
        tooltip = '本機資料已儲存，點擊連結 Google Drive 將變更雙向同步至線上';
      } else if (timeStr) {
        label = `⚡ 地端模式（上次同步 ${timeStr}）`;
        cls = '';
        tooltip = '點擊連結 Google Drive 檢查並同步線上最新變更';
      } else {
        label = '⚡ 地端離線模式（點此連結雲端）';
        cls = '';
        tooltip = '點擊驗證 Google 帳號並與線上 Google Drive 同步';
      }
    } else if (session.syncStatus === 'synced') {
      label = dirty ? '↻ 待推送最新變更...' : `☁ 已同步 ${timeStr}`;
      cls = dirty ? 'amber' : 'green';
    } else if (session.syncStatus === 'error') {
      label = session.isDesktop ? '⚠ 雲端未連線（已存本機 · 點擊重試）' : '⚠ 同步失敗（點擊重試）';
      cls = session.isDesktop ? 'amber' : 'red';
    }

    statusEls.forEach((el) => {
      el.textContent = label;
      el.className = `sync-pill ${cls}`.trim();
      el.title = tooltip;
    });

    const userEl = document.getElementById('authUserBadge');
    const signOutBtn = document.getElementById('btnLockSignOut');

    if (session.isDesktop) {
      if (userEl) {
        if (session.authenticated && session.user) {
          userEl.textContent = session.user.name || session.user.email;
          userEl.title = `雲端連線中：${session.user.email}`;
        } else if (session.savedDesktopUser && session.savedDesktopUser.name) {
          userEl.textContent = `地端 · ${session.savedDesktopUser.name}`;
          userEl.title = `地端離線模式（上次連結帳號：${session.savedDesktopUser.email || ''}）`;
        } else {
          userEl.textContent = 'Mac 地端離線模式';
          userEl.title = '所有變更皆即時儲存於本機硬碟';
        }
      }
      if (signOutBtn) {
        if (session.authenticated) {
          signOutBtn.textContent = '切換離線';
          signOutBtn.title = '中斷雲端連線並切換為純地端離線模式（保留所有本機資料）';
        } else {
          signOutBtn.textContent = '連結雲端';
          signOutBtn.title = '連結 Google 帳號並與線上資料雙向同步';
        }
      }
    } else {
      if (userEl && session.user) {
        userEl.textContent = session.user.name || session.user.email;
        userEl.title = `已驗證：${session.user.email}`;
      }
      if (signOutBtn) {
        signOutBtn.textContent = '登出鎖定';
        signOutBtn.title = '同步並安全登出、清除本機暫存';
      }
    }
  }

  function configureDesktopWelcomeUI() {
    const descEl = document.getElementById('authDesc');
    const secListEl = document.getElementById('authSecurityList');
    const offlineBtn = document.getElementById('btnOfflineEnter');
    const signInBtn = document.getElementById('btnGoogleSignIn');

    if (descEl) {
      descEl.textContent =
        '歡迎使用 OGSM Flow Mac 桌面版！您可以連結 Google 帳號載入既有線上資料，或直接以地端離線模式開始編輯，日後隨時雙向同步。';
    }
    if (secListEl) {
      secListEl.innerHTML = `
        <div class="auth-sec-item"><span>●</span>資料即時寫入 Mac 本機硬碟並自動保留 7 天滾動備份</div>
        <div class="auth-sec-item"><span>●</span>完全斷網亦可離線新增、編輯專案與加入本機附檔</div>
        <div class="auth-sec-item"><span>●</span>連線後與線上版（<code>drive.appdata</code>）雙向無損合併同步</div>
      `;
    }
    if (signInBtn) {
      signInBtn.textContent = '☁ 連結 Google 帳號並同步線上資料';
    }
    if (offlineBtn) {
      offlineBtn.hidden = false;
    }
  }

  function showLockScreen(message, isError) {
    const gate = document.getElementById('authGate');
    const shell = document.getElementById('appShell');
    const bottomNav = document.getElementById('mobileBottomNav');
    if (shell) shell.hidden = true;
    if (bottomNav) bottomNav.style.display = 'none';
    if (gate) gate.hidden = false;
    setSignInLoading(false);
    setLockMessage(message || '', Boolean(isError));
  }

  function showAppShell() {
    const gate = document.getElementById('authGate');
    const shell = document.getElementById('appShell');
    const bottomNav = document.getElementById('mobileBottomNav');
    if (gate) gate.hidden = true;
    if (shell) shell.hidden = false;
    if (bottomNav) bottomNav.style.display = '';
    updateSyncUI();
  }

  function resetIdleTimer() {
    if (session.isDesktop || !session.authenticated) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      lockSession('已閒置超過 60 分鐘，系統已自動上鎖以保護資料，請重新驗證 Google 帳號。', false);
    }, CONFIG.IDLE_TIMEOUT_MS);
  }

  function bindActivityWatchers() {
    const events = ['pointerdown', 'keydown', 'scroll', 'touchstart'];
    events.forEach((ev) => {
      window.addEventListener(ev, resetIdleTimer, { passive: true });
    });

    window.addEventListener('online', () => {
      updateSyncUI();
      if (session.authenticated && hasPendingLocalChanges()) {
        scheduleSync();
      }
    });

    window.addEventListener('offline', () => {
      updateSyncUI();
    });

    // 切回視窗時若處於已驗證連線狀態，自動檢查雲端是否有手機或網頁版的新變更
    window.addEventListener('focus', () => {
      if (session.authenticated && session.accessToken && Date.now() < session.expiresAt && !isPulling) {
        checkAndPullIfRemoteUpdated();
      }
    });
  }

  async function verifyAccessTokenStrict(accessToken) {
    const infoRes = await fetch(
      `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(accessToken)}`
    );
    if (!infoRes.ok) {
      throw new Error('Google 權杖驗證失敗，請重試。');
    }
    const tokenInfo = await infoRes.json();
    const audience = tokenInfo.aud || tokenInfo.azp || '';
    if (audience !== CONFIG.GOOGLE_CLIENT_ID) {
      throw new Error('憑證來源（Client ID）不符，已拒絕存取。');
    }
    if (!String(tokenInfo.scope || '').includes('drive.appdata')) {
      throw new Error('缺少 Google Drive 專屬資料夾同步權限，請勾選授權後再試。');
    }

    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!userRes.ok) {
      throw new Error('無法取得 Google 帳號身分資訊。');
    }
    const profile = await userRes.json();
    if (!profile.email || !profile.email_verified) {
      throw new Error('此 Google 帳號的電子郵件尚未通過驗證。');
    }
    const emailHash = await sha256Hex(String(profile.email).trim().toLowerCase());
    if (emailHash !== CONFIG.ALLOWED_EMAIL_SHA256) {
      throw new Error('存取遭拒：此 Google 帳號不在允許存取名單中。');
    }

    return {
      email: profile.email,
      name: profile.name || profile.email,
      picture: profile.picture || '',
      grantedScopes: String(tokenInfo.scope || ''),
    };
  }

  /* ------------------------------------------------------------
     Google Drive appDataFolder 同步讀寫 + 地端離線附檔自動佇列上傳
     ------------------------------------------------------------ */
  function downgradeDesktopToOffline(reason) {
    clearTimeout(expiryTimer);
    clearTimeout(syncTimer);
    session.authenticated = false;
    session.accessToken = null;
    session.expiresAt = 0;
    session.syncStatus = 'offline';
    session.syncError = reason || '';
    updateSyncUI();
  }

  async function driveFetch(url, options) {
    if (!session.accessToken || Date.now() >= session.expiresAt) {
      if (session.isDesktop) {
        downgradeDesktopToOffline('Google 雲端憑證已逾時，目前為地端離線模式');
      }
      throw new Error('Google 登入憑證已過期，請重新驗證同步。');
    }
    const headers = Object.assign(
      { Authorization: `Bearer ${session.accessToken}` },
      (options && options.headers) || {}
    );
    const res = await fetch(url, Object.assign({}, options, { headers }));
    if (res.status === 401) {
      if (session.isDesktop) {
        downgradeDesktopToOffline('Google 憑證已失效，請點擊重新連結雲端');
      } else {
        lockSession('Google 憑證已過期或失效，請重新驗證登入。', true);
      }
      throw new Error('憑證已過期');
    }
    return res;
  }

  async function findDriveFile() {
    const q = encodeURIComponent(`name='${CONFIG.DRIVE_FILENAME}' and trashed=false`);
    const url = `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc&pageSize=5`;
    const res = await driveFetch(url);
    if (!res.ok) throw new Error('無法查詢 Google Drive 同步檔案');
    const json = await res.json();
    return json.files && json.files.length > 0 ? json.files[0] : null;
  }

  async function createDriveFile(payloadStr) {
    const boundary = 'ogsm_flow_boundary_' + Date.now().toString(36);
    const metadata = JSON.stringify({
      name: CONFIG.DRIVE_FILENAME,
      parents: ['appDataFolder'],
      mimeType: 'application/json',
    });
    const body =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${metadata}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${payloadStr}\r\n` +
      `--${boundary}--`;

    const res = await driveFetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime',
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      }
    );
    if (!res.ok) throw new Error('建立 Google Drive 雲端同步檔失敗');
    const created = await res.json();
    session.driveFileId = created.id;
    return created;
  }

  async function updateDriveFile(fileId, payloadStr) {
    const res = await driveFetch(
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,modifiedTime`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: payloadStr,
      }
    );
    if (!res.ok) throw new Error('更新 Google Drive 雲端資料失敗');
    const updated = await res.json();
    if (updated && updated.modifiedTime) {
      session.lastKnownDriveModifiedTime = updated.modifiedTime;
    }
    return updated;
  }

  async function fetchRemoteMeta(fileId) {
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,modifiedTime`
    );
    if (!res.ok) return null;
    return res.json();
  }

  async function downloadRemotePayload(fileId) {
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
    );
    if (!res.ok) throw new Error('下載雲端資料失敗');
    return res.json();
  }

  async function uploadBlobToGoogleDriveDirect(fileOrBlob, fileName, mimeType, fileSize, onProgress) {
    const cleanMime = mimeType || fileOrBlob.type || 'application/octet-stream';
    const cleanName = fileName || fileOrBlob.name || 'unnamed-file';
    const cleanSize = Number(fileSize != null ? fileSize : fileOrBlob.size) || 0;
    const metadata = {
      name: cleanName,
      parents: ['appDataFolder'],
      mimeType: cleanMime,
    };

    const initRes = await driveFetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,mimeType',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': cleanMime,
          'X-Upload-Content-Length': String(cleanSize),
        },
        body: JSON.stringify(metadata),
      }
    );

    if (!initRes.ok) {
      throw new Error(`初始化 Google Drive 上傳失敗 (${initRes.status})`);
    }
    const uploadUrl = initRes.headers.get('Location');
    if (!uploadUrl) {
      throw new Error('無法取得 Google Drive 上傳通道位址');
    }

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', uploadUrl, true);
      xhr.setRequestHeader('Content-Type', cleanMime);

      xhr.upload.onprogress = (ev) => {
        if (typeof onProgress === 'function' && ev.lengthComputable && ev.total > 0) {
          onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          if (typeof onProgress === 'function') onProgress(100);
          try {
            const created = JSON.parse(xhr.responseText);
            resolve({
              driveFileId: created.id,
              name: created.name || cleanName,
              size: Number(created.size || cleanSize) || 0,
              mimeType: created.mimeType || cleanMime,
            });
          } catch (_) {
            reject(new Error('解析上傳回應失敗'));
          }
        } else {
          reject(new Error(`Google Drive 檔案上傳失敗 (${xhr.status})`));
        }
      };

      xhr.onerror = () => reject(new Error('網路連線中斷，檔案上傳失敗'));
      xhr.send(fileOrBlob);
    });
  }

  // 將離線期間暫存於本機硬碟的附檔（local_blob:...）自動補上傳至 Google Drive appDataFolder
  async function flushPendingLocalBlobsToDrive() {
    if (!session.isDesktop || !session.authenticated) return false;
    const allStores = await OGSM.db.loadAllStores();
    const uploadedMap = new Map();
    let mutatedAny = false;

    async function resolveLocalBlobId(rawId, name, mimeType, size) {
      if (!rawId || !String(rawId).startsWith('local_blob:')) return rawId;
      if (uploadedMap.has(rawId)) return uploadedMap.get(rawId);
      const localId = String(rawId).slice('local_blob:'.length);
      const res = await fetch(`/api/desktop/blob/${encodeURIComponent(localId)}`);
      if (!res.ok) return rawId;
      const blob = await res.blob();
      const uploaded = await uploadBlobToGoogleDriveDirect(blob, name, mimeType || blob.type, size || blob.size);
      // 同步保留一份以正式 driveFileId 命名的離線快取，方便日後斷網仍可直接預覽
      try {
        await fetch(
          `/api/desktop/blob?id=${encodeURIComponent(uploaded.driveFileId)}&name=${encodeURIComponent(uploaded.name)}&mime=${encodeURIComponent(uploaded.mimeType)}`,
          { method: 'POST', body: blob }
        );
        await fetch(`/api/desktop/blob/${encodeURIComponent(localId)}`, { method: 'DELETE' });
      } catch (_) {}
      uploadedMap.set(rawId, uploaded.driveFileId);
      return uploaded.driveFileId;
    }

    for (const f of allStores.files || []) {
      if (f && f.driveFileId && String(f.driveFileId).startsWith('local_blob:')) {
        const nextId = await resolveLocalBlobId(f.driveFileId, f.name, f.mimeType, f.size);
        if (nextId !== f.driveFileId) {
          f.driveFileId = nextId;
          f.updatedAt = new Date().toISOString();
          await OGSM.db.put('files', f);
          mutatedAny = true;
        }
      }
    }

    const attStores = ['projects', 'goals', 'strategies', 'measures'];
    for (const sName of attStores) {
      for (const rec of allStores[sName] || []) {
        if (!rec || !Array.isArray(rec.attachments) || !rec.attachments.length) continue;
        let recChanged = false;
        for (const att of rec.attachments) {
          if (att && att.driveFileId && String(att.driveFileId).startsWith('local_blob:')) {
            const nextId = await resolveLocalBlobId(att.driveFileId, att.name, att.mimeType, att.size);
            if (nextId !== att.driveFileId) {
              att.driveFileId = nextId;
              recChanged = true;
            }
          }
        }
        if (recChanged) {
          rec.updatedAt = new Date().toISOString();
          await OGSM.db.put(sName, rec);
          mutatedAny = true;
        }
      }
    }

    if (mutatedAny && OGSM.store && typeof OGSM.store.hydrate === 'function') {
      await OGSM.store.hydrate();
    }
    return mutatedAny;
  }

  async function checkAndPullIfRemoteUpdated() {
    if (!session.authenticated || isPulling || !session.driveFileId) return false;
    try {
      const meta = await fetchRemoteMeta(session.driveFileId);
      if (
        meta &&
        meta.modifiedTime &&
        session.lastKnownDriveModifiedTime &&
        meta.modifiedTime !== session.lastKnownDriveModifiedTime
      ) {
        await pullFromDrive();
        await OGSM.store.hydrate();
        OGSM.store.toast('已自動合併來自線上的最新變更');
        return true;
      }
    } catch (_) {}
    return false;
  }

  async function pullFromDrive() {
    isPulling = true;
    session.syncStatus = 'syncing';
    session.syncError = '';
    updateSyncUI();
    try {
      await flushPendingLocalBlobsToDrive();
      const file = await findDriveFile();
      if (file) {
        session.driveFileId = file.id;
        session.lastKnownDriveModifiedTime = file.modifiedTime || null;
        const payload = await downloadRemotePayload(file.id);
        const remoteSource = payload && payload.data ? payload.data : payload;
        session.hadRemoteProjects = Boolean(
          remoteSource && Array.isArray(remoteSource.projects) && remoteSource.projects.length > 0
        );

        const localBefore = await OGSM.db.loadAllStores();
        const localHasAny = OGSM.db.STORES.some((s) => (localBefore[s] || []).length > 0);
        if ((hasPendingLocalChanges() || session.isDesktop) && localHasAny) {
          // 雙向非破壞性合併：同時保留地端離線新增/修改與雲端線上資料，並套用離線期間的明確刪除紀錄
          const mergedData = OGSM.db.mergeDatasets(localBefore, remoteSource, pendingDeletedIds);
          await OGSM.db.importAll({ data: mergedData }, { merge: false });
          if (hasPendingLocalChanges()) {
            const mergedExport = await OGSM.db.exportAll();
            await updateDriveFile(file.id, JSON.stringify(mergedExport));
          }
          clearLocalDirty();
        } else {
          await OGSM.db.importAll(payload, { merge: false });
          clearLocalDirty();
        }
        session.lastSyncedAt = Date.now();
        session.syncStatus = 'synced';
      } else {
        const localBefore = await OGSM.db.loadAllStores();
        const localHasProjects = (localBefore.projects || []).length > 0;
        if (!localHasProjects && !session.isDesktop) {
          await OGSM.db.ensureSeeded();
        }
        const exported = await OGSM.db.exportAll();
        const created = await createDriveFile(JSON.stringify(exported));
        session.lastKnownDriveModifiedTime = (created && created.modifiedTime) || null;
        session.hadRemoteProjects = exported.data.projects.length > 0;
        clearLocalDirty();
        session.lastSyncedAt = Date.now();
        session.syncStatus = 'synced';
      }
      if (session.isDesktop && OGSM.db && typeof OGSM.db.flushDesktopMirrorNow === 'function') {
        await OGSM.db.flushDesktopMirrorNow();
      }
    } catch (err) {
      session.syncStatus = 'error';
      session.syncError = err.message || '雲端同步錯誤';
      throw err;
    } finally {
      isPulling = false;
      updateSyncUI();
    }
  }

  async function pushToDriveNow(options) {
    if (!session.authenticated || isPulling) return false;
    const opts = options || {};
    clearTimeout(syncTimer);
    session.syncStatus = 'syncing';
    session.syncError = '';
    updateSyncUI();
    try {
      await flushPendingLocalBlobsToDrive();
      let exported = await OGSM.db.exportAll();

      // 安全防呆 1：禁止在未明確確認刪除專案的情況下，用空白專案意外覆蓋既有雲端資料
      if (exported.data.projects.length === 0 && !opts.allowEmptyPush && session.hadRemoteProjects) {
        session.syncStatus = 'error';
        session.syncError = '已攔截空白覆蓋寫入以保護雲端既有資料';
        updateSyncUI();
        return false;
      }

      if (session.driveFileId) {
        // 安全防呆 2：寫入前先檢查雲端是否有其他裝置的新更新；若有，先非破壞性合併再上傳
        const remoteMeta = await fetchRemoteMeta(session.driveFileId);
        if (
          remoteMeta &&
          remoteMeta.modifiedTime &&
          (!session.lastKnownDriveModifiedTime || remoteMeta.modifiedTime !== session.lastKnownDriveModifiedTime)
        ) {
          const remotePayload = await downloadRemotePayload(session.driveFileId);
          const remoteSource = remotePayload && remotePayload.data ? remotePayload.data : remotePayload;
          const mergedData = OGSM.db.mergeDatasets(exported.data, remoteSource, pendingDeletedIds);
          await OGSM.db.importAll({ data: mergedData }, { merge: false });
          exported = await OGSM.db.exportAll();
          await OGSM.store.hydrate();
        }
        await updateDriveFile(session.driveFileId, JSON.stringify(exported));
      } else {
        const existing = await findDriveFile();
        if (existing) {
          session.driveFileId = existing.id;
          const remotePayload = await downloadRemotePayload(existing.id);
          const remoteSource = remotePayload && remotePayload.data ? remotePayload.data : remotePayload;
          const mergedData = OGSM.db.mergeDatasets(exported.data, remoteSource, pendingDeletedIds);
          await OGSM.db.importAll({ data: mergedData }, { merge: false });
          exported = await OGSM.db.exportAll();
          await OGSM.store.hydrate();
          await updateDriveFile(existing.id, JSON.stringify(exported));
        } else {
          const created = await createDriveFile(JSON.stringify(exported));
          session.lastKnownDriveModifiedTime = (created && created.modifiedTime) || null;
        }
      }

      session.hadRemoteProjects = exported.data.projects.length > 0;
      clearLocalDirty();
      session.lastSyncedAt = Date.now();
      session.syncStatus = 'synced';
      if (session.isDesktop && OGSM.db && typeof OGSM.db.flushDesktopMirrorNow === 'function') {
        await OGSM.db.flushDesktopMirrorNow();
      }
      updateSyncUI();
      return true;
    } catch (err) {
      session.syncStatus = 'error';
      session.syncError = err.message || '同步失敗';
      updateSyncUI();
      return false;
    }
  }

  async function syncNowInteractive() {
    if (navigator.onLine === false) {
      OGSM.store.toast('目前處於離線狀態，變更已安全存入本機硬碟，恢復網路後即可同步');
      updateSyncUI();
      return false;
    }
    if (!session.authenticated || !session.accessToken || Date.now() >= session.expiresAt) {
      startSignIn();
      return false;
    }
    const ok = await pushToDriveNow();
    if (ok) {
      OGSM.store.toast('已與 Google Drive 完成雙向同步');
    } else if (session.syncError) {
      OGSM.store.toast(`同步未完成：${session.syncError}`);
    }
    return ok;
  }

  async function deleteDriveSyncFile() {
    if (!session.authenticated) return false;
    clearTimeout(syncTimer);
    let targetId = session.driveFileId;
    if (!targetId) {
      const existing = await findDriveFile();
      if (existing) targetId = existing.id;
    }
    if (!targetId) return false;
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(targetId)}`,
      { method: 'DELETE' }
    );
    if (!res.ok && res.status !== 404) {
      throw new Error('刪除 Google Drive 雲端同步檔失敗');
    }
    session.driveFileId = null;
    session.syncStatus = 'idle';
    session.lastSyncedAt = null;
    updateSyncUI();
    return true;
  }

  async function deleteDriveBlob(fileId) {
    if (!fileId) return false;
    if (String(fileId).startsWith('local_blob:')) {
      const localId = String(fileId).slice('local_blob:'.length);
      try {
        const res = await fetch(`/api/desktop/blob/${encodeURIComponent(localId)}`, { method: 'DELETE' });
        return res.ok;
      } catch (_) {
        return false;
      }
    }
    if (session.isDesktop) {
      try {
        await fetch(`/api/desktop/blob/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
      } catch (_) {}
    }
    if (!session.authenticated) return false;
    try {
      const res = await driveFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
        { method: 'DELETE' }
      );
      return res.ok || res.status === 404;
    } catch (_) {
      return false;
    }
  }

  // 支援線上串流上傳至 Google Drive，亦支援 Mac 桌面版離線存入本機硬碟（連線後自動補上傳雲端）
  async function uploadDriveBlob(file, onProgress) {
    const canUploadCloud =
      navigator.onLine !== false &&
      session.authenticated &&
      session.accessToken &&
      Date.now() < session.expiresAt;

    if (canUploadCloud) {
      const uploaded = await uploadBlobToGoogleDriveDirect(file, file.name, file.type, file.size, onProgress);
      if (session.isDesktop) {
        try {
          await fetch(
            `/api/desktop/blob?id=${encodeURIComponent(uploaded.driveFileId)}&name=${encodeURIComponent(uploaded.name)}&mime=${encodeURIComponent(uploaded.mimeType)}`,
            { method: 'POST', body: file }
          );
        } catch (_) {}
      }
      return uploaded;
    }

    if (session.isDesktop) {
      const mimeType = file.type || 'application/octet-stream';
      const fileName = file.name || 'unnamed-file';
      if (typeof onProgress === 'function') onProgress(25);
      const res = await fetch(
        `/api/desktop/blob?name=${encodeURIComponent(fileName)}&mime=${encodeURIComponent(mimeType)}`,
        {
          method: 'POST',
          body: file,
        }
      );
      if (!res.ok) {
        throw new Error('儲存本機離線附檔失敗');
      }
      const saved = await res.json();
      if (typeof onProgress === 'function') onProgress(100);
      markLocalDirty();
      return {
        driveFileId: `local_blob:${saved.localBlobId}`,
        name: saved.name || fileName,
        size: Number(saved.size || file.size) || 0,
        mimeType: saved.mimeType || mimeType,
      };
    }

    throw new Error('請先完成 Google 帳號驗證後再上傳檔案。');
  }

  async function presentDownloadedBlob(rawBlob, fileName, mimeType, forceDownload) {
    if (session.isDesktop) {
      try {
        const res = await fetch(
          `/api/desktop/save-file?name=${encodeURIComponent(fileName || 'download')}`,
          { method: 'POST', body: rawBlob }
        );
        if (res.ok) {
          const out = await res.json();
          if (out && out.saved) {
            OGSM.store.toast(`已儲存檔案：${fileName || 'download'}`);
          }
          return;
        }
      } catch (_) {}
    }

    const typedBlob = mimeType ? new Blob([rawBlob], { type: mimeType }) : rawBlob;
    const blobUrl = URL.createObjectURL(typedBlob);

    const canPreview =
      !forceDownload &&
      !session.isDesktop &&
      Boolean(mimeType) &&
      (/^(image\/|text\/|application\/pdf|audio\/|video\/)/i.test(mimeType));

    if (canPreview) {
      const win = window.open(blobUrl, '_blank', 'noopener,noreferrer');
      if (!win) {
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = fileName || 'download';
        a.click();
      }
    } else {
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = fileName || 'download';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  }

  // 從本機離線快取或 Google Drive appDataFolder 載入附檔
  async function openOrDownloadDriveBlob(driveFileId, fileName, mimeType, forceDownload) {
    if (!driveFileId) return;

    // 1. 若為桌面版離線附檔或本機已有快取，直接秒開（完全不需網路）
    if (session.isDesktop) {
      const lookupId = String(driveFileId).startsWith('local_blob:')
        ? String(driveFileId).slice('local_blob:'.length)
        : String(driveFileId);
      try {
        const localRes = await fetch(`/api/desktop/blob/${encodeURIComponent(lookupId)}`);
        if (localRes.ok) {
          if (!forceDownload) {
            // 桌面版可請系統以 macOS 原生預設程式（例如 Preview 預覽程式）直接開啟本機快取檔
            const openNativeRes = await fetch(`/api/desktop/blob-open/${encodeURIComponent(lookupId)}`, {
              method: 'POST',
            });
            if (openNativeRes.ok) {
              OGSM.store.toast(`已開啟「${fileName || '附檔'}」`);
              return;
            }
          }
          const localBlob = await localRes.blob();
          presentDownloadedBlob(localBlob, fileName, mimeType || localBlob.type, true);
          return;
        }
      } catch (_) {}

      if (String(driveFileId).startsWith('local_blob:')) {
        throw new Error('找不到此本機附檔，可能已被移除。');
      }
    }

    if (!session.authenticated || !session.accessToken || Date.now() >= session.expiresAt) {
      if (session.isDesktop) {
        OGSM.store.toast('此雲端附檔尚未快取至本機，請先點擊「連結雲端」同步後開啟');
      }
      throw new Error('請先連結 Google Drive 雲端後再下載此雲端附檔。');
    }

    OGSM.store.toast(`正在從 Google Drive 載入「${fileName || '檔案'}」...`);
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`
    );
    if (!res.ok) {
      throw new Error(`無法下載檔案 (${res.status})`);
    }
    const rawBlob = await res.blob();

    // 桌面版下載後自動寫入本機離線快取，下次斷網亦可直接秒開
    if (session.isDesktop) {
      try {
        await fetch(
          `/api/desktop/blob?id=${encodeURIComponent(driveFileId)}&name=${encodeURIComponent(fileName || 'download')}&mime=${encodeURIComponent(mimeType || rawBlob.type || '')}`,
          { method: 'POST', body: rawBlob }
        );
        if (!forceDownload) {
          const openNativeRes = await fetch(`/api/desktop/blob-open/${encodeURIComponent(driveFileId)}`, {
            method: 'POST',
          });
          if (openNativeRes.ok) return;
        }
      } catch (_) {}
    }

    presentDownloadedBlob(rawBlob, fileName, mimeType, forceDownload);
  }

  /* ------------------------------------------------------------
     Google Workspace 原生建檔（Google Docs / Sheets / Slides + 專案資料夾）
     使用最小權限 drive.file：只操作本系統建立之資料夾與檔案
     ------------------------------------------------------------ */
  function hasWorkspaceScope() {
    return String(session.grantedScopes || '').includes('drive.file');
  }

  function requestWorkspaceScopeIncremental() {
    return new Promise((resolve, reject) => {
      if (!global.google || !google.accounts || !google.accounts.oauth2) {
        reject(new Error('Google 登入元件尚未載入，請重新整理後再試。'));
        return;
      }
      const incClient = google.accounts.oauth2.initTokenClient({
        client_id: CONFIG.GOOGLE_CLIENT_ID,
        scope: CONFIG.SCOPES,
        include_granted_scopes: true,
        callback: async (resp) => {
          if (!resp || resp.error || !resp.access_token) {
            reject(new Error('未授予建立 Google Workspace 檔案的權限（drive.file）。'));
            return;
          }
          try {
            const verified = await verifyAccessTokenStrict(resp.access_token);
            if (!String(verified.grantedScopes || '').includes('drive.file')) {
              reject(new Error('請在 Google 授權畫面勾選允許建立與管理本應用程式檔案（drive.file）。'));
              return;
            }
            const expiresInSec = Number(resp.expires_in) || 3600;
            session.accessToken = resp.access_token;
            session.grantedScopes = verified.grantedScopes;
            session.expiresAt = Date.now() + Math.max(60, expiresInSec - 30) * 1000;
            resolve(true);
          } catch (err) {
            reject(err);
          }
        },
        error_callback: () => reject(new Error('授權視窗已關閉或被瀏覽器封鎖。')),
      });
      incClient.requestAccessToken({ prompt: 'consent' });
    });
  }

  async function ensureWorkspaceScope() {
    if (!session.authenticated) {
      throw new Error('請先登入 Google 帳號。');
    }
    if (!hasWorkspaceScope()) {
      await requestWorkspaceScopeIncremental();
    }
  }

  async function findOrCreateFolder(folderName, parentId) {
    const safeName = String(folderName || 'OGSM Flow').replace(/'/g, "\\'");
    const parentClause = parentId ? ` and '${parentId}' in parents` : '';
    const q = encodeURIComponent(
      `mimeType='application/vnd.google-apps.folder' and name='${safeName}' and trashed=false${parentClause}`
    );
    const listRes = await driveFetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,webViewLink)&pageSize=5`
    );
    if (!listRes.ok) {
      throw new Error(`無法查詢 Google Drive 資料夾 (${listRes.status})`);
    }
    const listJson = await listRes.json();
    if (listJson.files && listJson.files.length > 0) {
      return listJson.files[0];
    }

    const body = {
      name: folderName || 'OGSM Flow',
      mimeType: 'application/vnd.google-apps.folder',
    };
    if (parentId) body.parents = [parentId];

    const createRes = await driveFetch(
      'https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(body),
      }
    );
    if (!createRes.ok) {
      throw new Error(`建立 Google Drive 資料夾失敗 (${createRes.status})`);
    }
    return createRes.json();
  }

  async function ensureProjectDriveFolder(project) {
    await ensureWorkspaceScope();
    if (project && project.driveFolderId) {
      // 驗證既有專案資料夾是否仍存在且未被移入垃圾桶
      try {
        const checkRes = await driveFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(project.driveFolderId)}?fields=id,name,webViewLink,trashed`
        );
        if (checkRes.ok) {
          const info = await checkRes.json();
          if (info && !info.trashed) {
            return info;
          }
        }
      } catch (_) {}
    }
    const rootFolder = await findOrCreateFolder('OGSM Flow', null);
    const projFolderName = (project && project.name) || '專案檔案';
    const projFolder = await findOrCreateFolder(projFolderName, rootFolder.id);
    if (project) {
      await OGSM.store.saveRecord(
        'projects',
        {
          ...project,
          driveFolderId: projFolder.id,
          driveFolderUrl: projFolder.webViewLink || `https://drive.google.com/drive/folders/${projFolder.id}`,
        },
        { silentActivity: true }
      );
    }
    return projFolder;
  }

  async function createGoogleWorkspaceFile(docType, title, project) {
    const spec = WORKSPACE_MIME[docType] || WORKSPACE_MIME.doc;
    await ensureWorkspaceScope();
    const folder = await ensureProjectDriveFolder(project);
    const finalName = String(title || '').trim() || `${spec.defaultName} ${OGSM.store.todayStr()}`;

    const res = await driveFetch(
      'https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType,webViewLink',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({
          name: finalName,
          mimeType: spec.mime,
          parents: folder && folder.id ? [folder.id] : undefined,
        }),
      }
    );
    if (!res.ok) {
      throw new Error(`建立 ${spec.label} 失敗 (${res.status})`);
    }
    const created = await res.json();
    const fallbackUrl =
      docType === 'sheet'
        ? `https://docs.google.com/spreadsheets/d/${created.id}/edit`
        : docType === 'slide'
        ? `https://docs.google.com/presentation/d/${created.id}/edit`
        : `https://docs.google.com/document/d/${created.id}/edit`;

    return {
      driveFileId: created.id,
      name: created.name || finalName,
      url: created.webViewLink || fallbackUrl,
      driveType: spec.driveType,
      folderId: folder ? folder.id : '',
      folderUrl: folder ? folder.webViewLink : '',
    };
  }

  async function syncWorkspaceFileName(driveFileId) {
    if (!driveFileId) return null;
    await ensureWorkspaceScope();
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?fields=id,name,webViewLink,trashed`
    );
    if (!res.ok) {
      throw new Error(`無法同步檔案標題 (${res.status})`);
    }
    return res.json();
  }

  function scheduleSync() {
    if (!session.authenticated || isPulling) {
      updateSyncUI();
      return;
    }
    clearTimeout(syncTimer);
    session.syncStatus = 'syncing';
    updateSyncUI();
    syncTimer = setTimeout(() => {
      pushToDriveNow();
    }, 1000);
  }

  async function clearAllLocalCache() {
    try {
      for (const s of OGSM.db.STORES) {
        await OGSM.db.clearStore(s);
      }
      localStorage.removeItem('ogsm_current_project');
    } catch (_) {}
  }

  async function disconnectDesktopCloud() {
    clearTimeout(expiryTimer);
    clearTimeout(syncTimer);
    if (session.authenticated && session.accessToken && Date.now() < session.expiresAt && hasPendingLocalChanges()) {
      try {
        await pushToDriveNow();
      } catch (_) {}
    }
    const tokenToRevoke = session.accessToken;
    session.authenticated = false;
    session.accessToken = null;
    session.expiresAt = 0;
    session.user = null;
    session.syncStatus = 'offline';
    session.syncError = '';

    if (tokenToRevoke && global.google && google.accounts && google.accounts.oauth2) {
      try {
        google.accounts.oauth2.revoke(tokenToRevoke, () => {});
      } catch (_) {}
    }

    if (OGSM.db && typeof OGSM.db.flushDesktopMirrorNow === 'function') {
      await OGSM.db.flushDesktopMirrorNow();
    }
    updateSyncUI();
    OGSM.store.toast('已切換為純地端離線模式（本機資料完整保留）');
  }

  async function lockSession(message, isError, flushAndClearCache) {
    if (session.isDesktop && !flushAndClearCache) {
      downgradeDesktopToOffline(message);
      return;
    }

    clearTimeout(idleTimer);
    clearTimeout(expiryTimer);
    clearTimeout(syncTimer);

    let syncedSafely = !hasPendingLocalChanges();
    if (flushAndClearCache && session.authenticated && session.accessToken && Date.now() < session.expiresAt) {
      try {
        syncedSafely = await pushToDriveNow();
      } catch (_) {
        syncedSafely = false;
      }
    }

    const tokenToRevoke = session.accessToken;
    session.authenticated = false;
    session.accessToken = null;
    session.expiresAt = 0;
    session.user = null;
    session.driveFileId = null;
    session.lastKnownDriveModifiedTime = null;
    session.syncStatus = 'idle';

    if (tokenToRevoke && global.google && google.accounts && google.accounts.oauth2) {
      try {
        google.accounts.oauth2.revoke(tokenToRevoke, () => {});
      } catch (_) {}
    }

    let finalMsg = message || '';
    if (flushAndClearCache) {
      if (syncedSafely) {
        await clearAllLocalCache();
      } else {
        finalMsg = '已登出鎖定，但因部分異動尚未同步完成，系統已保留本機資料避免遺失，下次登入會自動合併。';
      }
    }

    OGSM.db.STORES.forEach((s) => {
      OGSM.store.state.data[s] = [];
    });
    OGSM.store.state.currentProjectId = null;
    OGSM.drawer.close();
    OGSM.modals.closeModal();

    showLockScreen(finalMsg, isError);
  }

  async function handleTokenResponse(resp) {
    if (!resp || resp.error) {
      setSignInLoading(false);
      const errText =
        resp && resp.error === 'access_denied'
          ? '已取消登入，或此帳號未獲 Google 核准授權。'
          : `Google 驗證失敗：${(resp && resp.error) || '未知錯誤'}`;
      if (session.isDesktop && session.desktopInitialized) {
        OGSM.store.toast(errText);
        updateSyncUI();
      } else {
        setLockMessage(errText, true);
      }
      return;
    }

    const token = resp.access_token;
    const expiresInSec = Number(resp.expires_in) || 3600;

    try {
      setSignInLoading(true);
      if (!session.desktopInitialized) {
        setLockMessage('正在核驗 Google 帳號身分與白名單...', false);
      } else {
        session.syncStatus = 'syncing';
        updateSyncUI();
      }

      const user = await verifyAccessTokenStrict(token);

      session.authenticated = true;
      session.accessToken = token;
      session.grantedScopes = user.grantedScopes || '';
      session.expiresAt = Date.now() + Math.max(60, expiresInSec - 30) * 1000;
      session.user = user;
      session.savedDesktopUser = { email: user.email, name: user.name };

      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(() => {
        if (session.isDesktop) {
          downgradeDesktopToOffline('');
        } else {
          lockSession('Google 登入憑證已屆滿 60 分鐘，請重新驗證以繼續使用。', false);
        }
      }, Math.max(60, expiresInSec - 30) * 1000);

      if (!session.desktopInitialized) {
        setLockMessage('身分驗證通過，正在從 Google Drive 同步您的 OGSM 資料...', false);
      }

      await pullFromDrive();
      session.desktopInitialized = true;
      await OGSM.store.hydrate();

      if (session.isDesktop && OGSM.db && typeof OGSM.db.flushDesktopMirrorNow === 'function') {
        await OGSM.db.flushDesktopMirrorNow();
      }

      resetIdleTimer();
      showAppShell();
      setSignInLoading(false);
      OGSM.store.toast(`已連接 Google Drive 並完成雙向同步（${user.name}）`);
    } catch (err) {
      if (token && global.google && google.accounts && google.accounts.oauth2) {
        try {
          google.accounts.oauth2.revoke(token, () => {});
        } catch (_) {}
      }
      session.authenticated = false;
      session.accessToken = null;
      setSignInLoading(false);
      const msg = err.message || '驗證失敗，已拒絕存取。';
      if (session.isDesktop && session.desktopInitialized) {
        session.syncStatus = 'error';
        session.syncError = msg;
        updateSyncUI();
        alert(msg);
      } else {
        setLockMessage(msg, true);
      }
    }
  }

  async function startDesktopBrowserAuth() {
    if (navigator.onLine === false) {
      const offlineMsg = '目前無網路連線。您的資料已安全儲存於本機，恢復連線後即可同步雲端。';
      if (session.desktopInitialized) {
        OGSM.store.toast(offlineMsg);
      } else {
        setLockMessage(offlineMsg, true);
      }
      return;
    }

    clearInterval(desktopAuthPollTimer);
    setSignInLoading(true, '請在剛開啟的瀏覽器分頁完成 Google 授權...');
    if (!session.desktopInitialized) {
      setLockMessage('已開啟系統預設瀏覽器進行 Google 安全驗證，完成後將自動返回桌面應用程式...', false);
    } else {
      session.syncStatus = 'syncing';
      updateSyncUI();
      OGSM.store.toast('已開啟瀏覽器進行 Google 驗證，授權後將自動同步...');
    }

    try {
      const startRes = await fetch('/api/desktop/auth/start', { method: 'POST' });
      if (!startRes.ok) throw new Error('無法啟動本機瀏覽器驗證通道');
      const { nonce } = await startRes.json();
      const startedAt = Date.now();

      desktopAuthPollTimer = setInterval(async () => {
        if (Date.now() - startedAt > 180 * 1000) {
          clearInterval(desktopAuthPollTimer);
          setSignInLoading(false);
          session.syncStatus = 'offline';
          updateSyncUI();
          if (!session.desktopInitialized) {
            setLockMessage('等待瀏覽器授權逾時，請點擊按鈕重試，或先以地端離線模式開始。', true);
          }
          return;
        }
        try {
          const pollRes = await fetch(`/api/desktop/auth/poll?nonce=${encodeURIComponent(nonce)}`);
          if (!pollRes.ok) return;
          const data = await pollRes.json();
          if (data && data.status === 'completed' && data.access_token) {
            clearInterval(desktopAuthPollTimer);
            await handleTokenResponse({
              access_token: data.access_token,
              expires_in: data.expires_in || 3600,
            });
          } else if (data && data.status === 'error') {
            clearInterval(desktopAuthPollTimer);
            await handleTokenResponse({ error: data.error || 'access_denied' });
          }
        } catch (_) {}
      }, 800);
    } catch (err) {
      setSignInLoading(false);
      session.syncStatus = 'offline';
      updateSyncUI();
      if (!session.desktopInitialized) {
        setLockMessage(err.message || '啟動驗證失敗', true);
      } else {
        OGSM.store.toast(err.message || '啟動驗證失敗');
      }
    }
  }

  function startSignIn() {
    if (!CONFIG.GOOGLE_CLIENT_ID || CONFIG.GOOGLE_CLIENT_ID === '__GOOGLE_CLIENT_ID__') {
      setLockMessage('尚未設定 Google OAuth Client ID。', true);
      return;
    }
    if (session.isDesktop) {
      startDesktopBrowserAuth();
      return;
    }
    if (!global.google || !google.accounts || !google.accounts.oauth2) {
      setLockMessage('Google 登入元件尚未載入完成，請確認網路連線後再試。', true);
      return;
    }
    setSignInLoading(true);
    setLockMessage('請在彈出視窗中選擇並驗證您的 Google 帳號...', false);
    if (!tokenClient) {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CONFIG.GOOGLE_CLIENT_ID,
        scope: CONFIG.SCOPES,
        callback: handleTokenResponse,
        error_callback: () => {
          setSignInLoading(false);
          setLockMessage('登入視窗已關閉或被封鎖，請允許彈出視窗後重試。', true);
        },
      });
    }
    tokenClient.requestAccessToken({ prompt: 'select_account' });
  }

  async function enterDesktopOfflineFirstRun() {
    clearInterval(desktopAuthPollTimer);
    // 首次純離線進入時不自動灌入範例專案，避免未來連結 Google Drive 時將範例混入真實專案
    try {
      localStorage.setItem('ogsm_user_deleted_all', '1');
    } catch (_) {}
    session.desktopInitialized = true;
    session.syncStatus = 'offline';
    await OGSM.store.hydrate();
    if (OGSM.db && typeof OGSM.db.flushDesktopMirrorNow === 'function') {
      await OGSM.db.flushDesktopMirrorNow();
    }
    showAppShell();
    OGSM.store.toast('已進入地端離線模式，所有資料將自動儲存於 Mac 硬碟');
  }

  async function detectAndInitDesktop() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1200);
      const res = await fetch('/api/desktop/state', { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timer);
      if (!res.ok) return false;
      const state = await res.json();
      if (!state || !state.isDesktop) return false;

      session.isDesktop = true;
      session.desktopInitialized = Boolean(state.initialized);
      session.lastSyncedAt = state.lastSyncedAt || null;
      session.savedDesktopUser = state.user || null;
      session.syncStatus = 'offline';

      if (state.deletedIds && typeof state.deletedIds === 'object') {
        pendingDeletedIds = Object.assign({}, state.deletedIds, pendingDeletedIds);
        savePersistedDeletedIds();
      }
      if (state.dirty) {
        try {
          localStorage.setItem('ogsm_dirty_local', '1');
        } catch (_) {}
      }

      OGSM.db.setDesktopMirror(true, () => ({
        dirty: hasPendingLocalChanges(),
        deletedIds: pendingDeletedIds,
        lastSyncedAt: session.lastSyncedAt,
        user: session.user
          ? { email: session.user.email, name: session.user.name }
          : session.savedDesktopUser || null,
      }));

      // 若硬碟已有地端資料庫檔案，確保與 WebView IndexedDB 完整同步還原
      if (state.data && typeof state.data === 'object' && Array.isArray(state.data.projects)) {
        const currentIdb = await OGSM.db.loadAllStores();
        const mergedLocal = OGSM.db.mergeDatasets(currentIdb, state.data, pendingDeletedIds);
        if (mergedLocal.projects.length === 0 && state.initialized) {
          try {
            localStorage.setItem('ogsm_user_deleted_all', '1');
          } catch (_) {}
        }
        await OGSM.db.importAll({ data: mergedLocal }, { merge: false, skipDesktopMirror: true });
      }

      const offlineBtn = document.getElementById('btnOfflineEnter');
      if (offlineBtn) {
        offlineBtn.addEventListener('click', enterDesktopOfflineFirstRun);
      }

      if (session.desktopInitialized) {
        await OGSM.store.hydrate();
        showAppShell();
      } else {
        configureDesktopWelcomeUI();
        showLockScreen('', false);
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function init() {
    bindActivityWatchers();
    const btnSignIn = document.getElementById('btnGoogleSignIn');
    if (btnSignIn) {
      btnSignIn.addEventListener('click', startSignIn);
    }

    const handledByDesktop = await detectAndInitDesktop();
    if (!handledByDesktop) {
      showLockScreen('', false);
    }
  }

  OGSM.auth = {
    CONFIG,
    session,
    isDesktopMode,
    init,
    startSignIn,
    pullFromDrive,
    pushToDriveNow,
    syncNowInteractive,
    disconnectDesktopCloud,
    deleteDriveSyncFile,
    uploadDriveBlob,
    openOrDownloadDriveBlob,
    deleteDriveBlob,
    hasWorkspaceScope,
    ensureProjectDriveFolder,
    createGoogleWorkspaceFile,
    syncWorkspaceFileName,
    scheduleSync,
    markLocalDirty,
    markDeletedId,
    lockSession,
    updateSyncUI,
  };
})(window);
