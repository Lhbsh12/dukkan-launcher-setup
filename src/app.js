(() => {
  const { core, event, dialog } = window.__TAURI__;
  const invoke = core.invoke;
  const listen = event.listen;

  const GUIDE_URL = 'https://dukkangames.com/launcher-guide.html';
  const WHATSAPP_BASE = 'https://wa.me/962776473265';

  const state = {
    step: 1,
    lang: 'en',
    locales: {},
    activated: false,
    preflightOk: false,
    dataReady: false,
    whiskeyRepo: 'Lhbsh12/dukkan-whiskey',
    whiskeyDir: '',
    gameDataDir: '',
    offlineBundleDir: ''
  };

  async function loadLocales() {
    const [enRes, arRes] = await Promise.all([fetch('locales/en.json'), fetch('locales/ar.json')]);
    state.locales.en = await enRes.json();
    state.locales.ar = await arRes.json();
  }

  function t(key, vars = {}) {
    const dict = state.locales[state.lang] || state.locales.en || {};
    let str = dict[key] || state.locales.en?.[key] || key;
    for (const [k, v] of Object.entries(vars)) {
      str = str.replaceAll(`{${k}}`, String(v));
    }
    return str;
  }

  function applyLanguage(lang) {
    state.lang = lang === 'ar' ? 'ar' : 'en';
    document.documentElement.lang = state.lang;
    document.documentElement.dir = state.lang === 'ar' ? 'rtl' : 'ltr';
    document.title = t('appTitle');
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll('.lang-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.lang === state.lang);
    });
    document.getElementById('welcome-lang-ar')?.classList.toggle('is-selected', state.lang === 'ar');
    document.getElementById('welcome-lang-en')?.classList.toggle('is-selected', state.lang === 'en');
    updateFinishSummary();
  }

  function renderStepPills() {
    const container = document.getElementById('step-pills');
    container.innerHTML = '';
    for (let i = 1; i <= 6; i++) {
      const span = document.createElement('span');
      span.className = 'step-pill' + (i === state.step ? ' is-active' : i < state.step ? ' is-done' : '');
      span.textContent = String(i);
      container.appendChild(span);
    }
  }

  function goToStep(step) {
    state.step = step;
    document.querySelectorAll('.screen-card').forEach((sec) => {
      sec.hidden = Number(sec.dataset.screen) !== step;
    });
    renderStepPills();
    if (step === 3) {
      runPreflight();
    }
    if (step === 6) {
      updateFinishSummary();
    }
  }

  function setStatus(boxId, textId, msg, kind = 'info') {
    const box = document.getElementById(boxId);
    const p = document.getElementById(textId);
    box.hidden = false;
    box.className = 'status-box' + (kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : '');
    p.textContent = msg;
  }

  function formatMaskedCode(raw) {
    let clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean && !clean.startsWith('DKN')) {
      clean = 'DKN' + clean.replace(/^DKN/, '');
    }
    if (!clean) return '';
    const head = clean.slice(0, 3);
    const body = clean.slice(3, 15);
    const parts = [head];
    for (let i = 0; i < body.length; i += 4) {
      parts.push(body.slice(i, i + 4));
    }
    return parts.join('-');
  }

  function updateFinishSummary() {
    const fl = document.getElementById('finish-lang');
    const fw = document.getElementById('finish-whiskey-dir');
    const fg = document.getElementById('finish-game-dir');
    if (fl) fl.textContent = t('langName');
    if (fw) fw.textContent = state.whiskeyDir || '—';
    if (fg) fg.textContent = state.gameDataDir || '—';
  }

  async function runPreflight() {
    const targetDir = document.getElementById('preflight-data-dir').value.trim();
    const manifestUrl = document.getElementById('manifest-url-input').value.trim();
    state.gameDataDir = targetDir;
    try {
      const rep = await invoke('run_preflight', {
        targetDir,
        manifestUrl: manifestUrl || null,
        fallbackTotalBytes: null
      });
      const list = document.getElementById('preflight-list');
      list.innerHTML = '';
      for (const check of rep.checks) {
        const row = document.createElement('div');
        row.className = 'check-item';
        const info = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = state.lang === 'ar' ? check.titleAr : check.titleEn;
        const detail = document.createElement('p');
        detail.textContent = state.lang === 'ar' ? check.detailAr : check.detailEn;
        info.appendChild(title);
        info.appendChild(detail);
        if (check.actionUrl) {
          const act = document.createElement('button');
          act.type = 'button';
          act.className = 'link-btn';
          act.textContent = check.actionUrl;
          act.addEventListener('click', () => invoke('open_external_url', { url: check.actionUrl }));
          info.appendChild(act);
        }
        const badge = document.createElement('span');
        badge.className = `badge badge-${check.level}`;
        badge.textContent = check.level === 'green' ? t('badgeOk') : check.level === 'yellow' ? t('badgeWarn') : t('badgeFail');
        row.appendChild(info);
        row.appendChild(badge);
        list.appendChild(row);
      }
      state.preflightOk = Boolean(rep.canProceed);
      document.getElementById('btn-s3-next').disabled = !state.preflightOk;
    } catch (err) {
      state.preflightOk = false;
      document.getElementById('btn-s3-next').disabled = true;
      const list = document.getElementById('preflight-list');
      list.textContent = String(err);
    }
  }

  async function browseDirectory(inputId, syncField = true) {
    const selected = await dialog.open({ directory: true, multiple: false });
    if (typeof selected === 'string' && selected) {
      document.getElementById(inputId).value = selected;
      if (syncField && (inputId === 'preflight-data-dir' || inputId === 'existing-folder-input')) {
        state.gameDataDir = selected;
      }
      return selected;
    }
    return null;
  }

  async function bootstrap() {
    await loadLocales();
    const init = await invoke('get_initial_state');
    state.whiskeyRepo = init.defaultWhiskeyRepo;
    state.whiskeyDir = init.defaultWhiskeyDir;
    state.gameDataDir = init.defaultGameDataDir;

    document.getElementById('setup-version-badge').textContent = `v${init.setupVersion}`;
    document.getElementById('preflight-data-dir').value = init.defaultGameDataDir;
    document.getElementById('existing-folder-input').value = init.defaultGameDataDir;
    document.getElementById('whiskey-install-dir').value = init.defaultWhiskeyDir;
    document.getElementById('manifest-url-input').value = init.defaultManifestUrl;

    if (init.cachedReleaseRepo) state.whiskeyRepo = init.cachedReleaseRepo;
    if (init.hasCachedActivation) {
      state.activated = true;
      document.getElementById('btn-s2-next').disabled = false;
      document.getElementById('cached-activation-banner').hidden = false;
      document.getElementById('cached-activation-title').textContent = t('cachedTitle');
      document.getElementById('cached-activation-detail').textContent = t('cachedDetail', {
        prefix: init.cachedCodePrefix || 'DKN'
      });
    }

    if (init.offlineBundle?.found) {
      state.offlineBundleDir = init.offlineBundle.bundleDir;
      document.getElementById('offline-bundle-banner').hidden = false;
      document.getElementById('offline-bundle-meta').textContent = `${init.offlineBundle.dataVersion || ''} (${init.offlineBundle.fileCount} files)`;
    }

    applyLanguage(init.detectedLocale);
    renderStepPills();
  }

  document.querySelectorAll('.lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => applyLanguage(btn.dataset.lang));
  });
  document.getElementById('welcome-lang-ar').addEventListener('click', () => applyLanguage('ar'));
  document.getElementById('welcome-lang-en').addEventListener('click', () => applyLanguage('en'));

  document.querySelectorAll('[data-next]').forEach((btn) => {
    btn.addEventListener('click', () => goToStep(Number(btn.dataset.next)));
  });
  document.querySelectorAll('[data-prev]').forEach((btn) => {
    btn.addEventListener('click', () => goToStep(Number(btn.dataset.prev)));
  });

  document.getElementById('btn-smartscreen-welcome').addEventListener('click', () =>
    invoke('open_external_url', { url: GUIDE_URL })
  );
  document.getElementById('btn-finish-guide').addEventListener('click', () =>
    invoke('open_external_url', { url: GUIDE_URL })
  );
  document.getElementById('btn-finish-whatsapp').addEventListener('click', () =>
    invoke('open_external_url', { url: WHATSAPP_BASE })
  );

  document.getElementById('activation-code-input').addEventListener('input', (e) => {
    e.target.value = formatMaskedCode(e.target.value);
  });

  document.getElementById('btn-use-cached').addEventListener('click', () => {
    state.activated = true;
    goToStep(3);
  });

  document.getElementById('activation-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-activate');
    const waBtn = document.getElementById('btn-activation-whatsapp');
    btn.disabled = true;
    waBtn.hidden = true;
    try {
      const res = await invoke('activate_code', {
        code: document.getElementById('activation-code-input').value,
        apiBase: null
      });
      const msg = state.lang === 'ar' ? res.messageAr : res.messageEn;
      setStatus('activation-status', 'activation-status-text', msg, res.ok ? 'ok' : 'error');
      if (res.ok) {
        state.activated = true;
        if (res.release?.repo) state.whiskeyRepo = res.release.repo;
        document.getElementById('btn-s2-next').disabled = false;
      } else if (res.whatsappUrl) {
        waBtn.hidden = false;
        waBtn.onclick = () => invoke('open_external_url', { url: res.whatsappUrl });
      }
    } catch (err) {
      setStatus('activation-status', 'activation-status-text', String(err), 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-browse-data-s3').addEventListener('click', async () => {
    if (await browseDirectory('preflight-data-dir')) {
      document.getElementById('existing-folder-input').value = state.gameDataDir;
      await runPreflight();
    }
  });
  document.getElementById('btn-recheck').addEventListener('click', runPreflight);
  document.getElementById('btn-browse-whiskey').addEventListener('click', async () => {
    const picked = await browseDirectory('whiskey-install-dir', false);
    if (picked) state.whiskeyDir = picked;
  });

  document.getElementById('btn-install-whiskey').addEventListener('click', async () => {
    const btn = document.getElementById('btn-install-whiskey');
    btn.disabled = true;
    const installDir = document.getElementById('whiskey-install-dir').value.trim();
    state.whiskeyDir = installDir;
    try {
      const res = await invoke('install_whiskey', {
        repo: state.whiskeyRepo,
        installDir,
        language: state.lang,
        gamePath: state.gameDataDir || null,
        createShortcuts: document.getElementById('chk-shortcuts').checked
      });
      setStatus(
        'whiskey-status',
        'whiskey-status-text',
        `${res.version} verified (SHA-256: ${res.zipSha256.slice(0, 16)}…) → ${res.installDir}`,
        'ok'
      );
      document.getElementById('whiskey-progress-bar').style.width = '100%';
      document.getElementById('whiskey-progress-pct').textContent = '100%';
    } catch (err) {
      setStatus('whiskey-status', 'whiskey-status-text', String(err), 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-check-manifest').addEventListener('click', async () => {
    const url = document.getElementById('manifest-url-input').value.trim();
    const out = document.getElementById('manifest-summary');
    try {
      const info = await invoke('fetch_manifest_info', { manifestUrl: url });
      const gb = (info.totalBytes / (1024 ** 3)).toFixed(2);
      out.textContent = t('manifestSummary', {
        version: info.dataVersion,
        files: info.fileCount,
        critical: info.criticalCount,
        gb
      });
    } catch (err) {
      out.textContent = String(err);
    }
  });

  async function runDownload(mode) {
    const url = document.getElementById('manifest-url-input').value.trim();
    const targetDir = document.getElementById('preflight-data-dir').value.trim();
    const btnFull = document.getElementById('btn-start-full');
    const btnCrit = document.getElementById('btn-start-critical');
    const btnPause = document.getElementById('btn-pause-download');
    btnFull.disabled = true;
    btnCrit.disabled = true;
    btnPause.disabled = false;
    try {
      const out = await invoke('start_game_download', {
        manifestUrl: url,
        targetDir,
        mode,
        apiBase: null
      });
      const msg = state.lang === 'ar' ? out.messageAr : out.messageEn;
      const ok = out.status === 'completed' || out.status === 'selective_completed';
      setStatus('data-status', 'data-status-text', msg, ok ? 'ok' : 'error');
      if (ok) {
        state.gameDataDir = targetDir;
        state.dataReady = true;
        document.getElementById('btn-s5-next').disabled = false;
      }
    } catch (err) {
      setStatus('data-status', 'data-status-text', String(err), 'error');
    } finally {
      btnFull.disabled = false;
      btnCrit.disabled = false;
      btnPause.disabled = true;
    }
  }

  document.getElementById('btn-start-full').addEventListener('click', () => runDownload('full'));
  document.getElementById('btn-start-critical').addEventListener('click', () => runDownload('critical'));
  document.getElementById('btn-pause-download').addEventListener('click', () => invoke('cancel_game_download'));

  document.getElementById('btn-repair-data').addEventListener('click', async () => {
    const url = document.getElementById('manifest-url-input').value.trim();
    const targetDir = document.getElementById('preflight-data-dir').value.trim();
    try {
      const rep = await invoke('verify_or_repair_data', {
        manifestUrl: url,
        targetDir,
        refetchMissing: true,
        apiBase: null
      });
      setStatus('data-status', 'data-status-text', state.lang === 'ar' ? rep.messageAr : rep.messageEn, rep.ok ? 'ok' : 'error');
      if (rep.ok) {
        state.gameDataDir = targetDir;
        state.dataReady = true;
        document.getElementById('btn-s5-next').disabled = false;
      }
    } catch (err) {
      setStatus('data-status', 'data-status-text', String(err), 'error');
    }
  });

  document.getElementById('btn-export-checklist').addEventListener('click', async () => {
    const destPath = await dialog.save({ defaultPath: 'dukkan-file-checklist.txt' });
    if (!destPath) return;
    try {
      const url = document.getElementById('manifest-url-input').value.trim();
      const saved = await invoke('export_checklist', { manifestUrl: url, destPath });
      setStatus('data-status', 'data-status-text', saved, 'ok');
    } catch (err) {
      setStatus('data-status', 'data-status-text', String(err), 'error');
    }
  });

  async function importOffline(bundleDir) {
    const targetDir = document.getElementById('preflight-data-dir').value.trim();
    try {
      const rep = await invoke('import_offline_package', { bundleDir, targetDir });
      setStatus('data-status', 'data-status-text', state.lang === 'ar' ? rep.messageAr : rep.messageEn, rep.ok ? 'ok' : 'error');
      if (rep.ok) {
        state.gameDataDir = targetDir;
        state.dataReady = true;
        document.getElementById('btn-s5-next').disabled = false;
      }
    } catch (err) {
      setStatus('data-status', 'data-status-text', String(err), 'error');
    }
  }

  document.getElementById('btn-import-offline-detected').addEventListener('click', () => {
    if (state.offlineBundleDir) importOffline(state.offlineBundleDir);
  });
  document.getElementById('btn-import-offline-browse').addEventListener('click', async () => {
    const picked = await dialog.open({ directory: true, multiple: false });
    if (typeof picked === 'string' && picked) importOffline(picked);
  });

  document.getElementById('btn-browse-existing').addEventListener('click', () =>
    browseDirectory('existing-folder-input')
  );

  document.getElementById('btn-use-existing').addEventListener('click', async () => {
    const targetDir = document.getElementById('existing-folder-input').value.trim();
    const manifestUrl = document.getElementById('manifest-url-input').value.trim();
    try {
      const res = await invoke('verify_existing_folder', {
        targetDir,
        manifestUrl: manifestUrl || null
      });
      setStatus('data-status', 'data-status-text', state.lang === 'ar' ? res.messageAr : res.messageEn, res.ok ? 'ok' : 'error');
      if (res.ok) {
        state.gameDataDir = res.path;
        state.dataReady = true;
        document.getElementById('btn-s5-next').disabled = false;
      }
    } catch (err) {
      setStatus('data-status', 'data-status-text', String(err), 'error');
    }
  });

  document.getElementById('btn-launch-whiskey').addEventListener('click', async () => {
    try {
      await invoke('finalize_whiskey_config', {
        language: state.lang,
        gamePath: state.gameDataDir,
        launchNow: true,
        whiskeyDir: state.whiskeyDir || null
      });
    } catch (err) {
      setStatus('finish-status', 'finish-status-text', String(err), 'error');
    }
  });

  listen('whiskey-install-progress', (evt) => {
    const p = evt.payload;
    if (!p) return;
    document.getElementById('whiskey-progress-stage').textContent = p.stage;
    const pct = p.totalBytes > 0 ? Math.min(100, Math.round((p.bytesDownloaded / p.totalBytes) * 100)) : 15;
    document.getElementById('whiskey-progress-bar').style.width = `${pct}%`;
    document.getElementById('whiskey-progress-pct').textContent = `${pct}%`;
  });

  listen('game-download-progress', (evt) => {
    const p = evt.payload;
    if (!p) return;
    const pct = p.totalBytes > 0 ? Math.min(100, Math.round((p.bytesDone / p.totalBytes) * 100)) : 0;
    document.getElementById('data-progress-bar').style.width = `${pct}%`;
    document.getElementById('data-progress-pct').textContent = `${pct}%`;
    document.getElementById('data-progress-label').textContent = `${p.currentFile || p.stage} (${p.activeHost})`;
  });

  bootstrap();
})();
