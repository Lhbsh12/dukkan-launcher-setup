(() => {
  const { core, event, dialog } = window.__TAURI__;
  const invoke = core.invoke;
  const listen = event.listen;

  const SITE_URL = 'https://dukkangames.com';
  const GUIDE_URL = 'https://dukkangames.com/launcher-guide';
  const WHATSAPP_BASE = 'https://wa.me/962776473265';
  const SETUP_LATEST_DOWNLOAD_URL =
    'https://github.com/Lhbsh12/dukkangames-launcher/releases/latest/download/DukkanGamesLauncher.exe';

  const state = {
    step: 1,
    lang: 'en',
    setupVersion: '2.0.0',
    locales: {},
    activated: false,
    cachedCodePrefix: null,
    preflightOk: false,
    lastPreflightReport: null,
    portInstalled: false,
    portCheckSeq: 0,
    dataReady: false,
    downloadPaused: false,
    lastDownloadMode: 'full',
    lastDownloadPct: 0,
    busy: false,
    preflightBusy: false,
    preflightSeq: 0,
    dialogOpen: false,
    portStageKey: 'readyLabel',
    portStageRaw: null,
    dataStageKey: 'readyLabel',
    dataStageVars: {},
    statuses: {},
    manifestInfo: null,
    manifestErrorKey: null,
    portRepo: 'Lhbsh12/dukkangames-port',
    portDir: '',
    gameDataDir: '',
    offlineBundle: null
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

  function setProgress(id, value) {
    const bar = document.getElementById(id);
    if (!bar) return;
    if (value === null || value === undefined) {
      bar.removeAttribute('value');
    } else {
      const clamped = Math.max(0, Math.min(100, Number(value) || 0));
      bar.value = clamped;
      if (id === 'data-progress-bar') {
        state.lastDownloadPct = Math.round(clamped);
      }
    }
  }

  function renderCachedBanner() {
    if (!state.cachedCodePrefix) return;
    document.getElementById('cached-activation-banner').hidden = false;
    document.getElementById('cached-activation-title').textContent = t('cachedTitle');
    document.getElementById('cached-activation-detail').textContent = t('cachedDetail', {
      prefix: state.cachedCodePrefix
    });
  }

  function renderOfflineBanner() {
    if (!state.offlineBundle?.found) return;
    document.getElementById('offline-bundle-banner').hidden = false;
    document.getElementById('offline-bundle-meta').textContent = t('offlineBundleMeta', {
      version: state.offlineBundle.dataVersion || '—',
      count: state.offlineBundle.fileCount || 0
    });
  }

  function renderPortInstalledUi() {
    const banner = document.getElementById('port-already-banner');
    const installBtn = document.getElementById('btn-install-port');
    const nextBtn = document.getElementById('btn-s4-next');
    if (banner) banner.hidden = !state.portInstalled;
    if (installBtn) {
      installBtn.textContent = state.portInstalled ? t('btnReinstallPort') : t('btnInstallPort');
    }
    if (nextBtn) nextBtn.disabled = state.busy || !state.portInstalled;
  }

  function setPortProgressStage(stageKey, rawFallback = null) {
    state.portStageKey = stageKey;
    state.portStageRaw = rawFallback;
    const el = document.getElementById('port-progress-stage');
    if (el) el.textContent = stageKey ? t(stageKey) : String(rawFallback || '');
  }

  function setDataProgressLabel(stageKey, vars = {}) {
    state.dataStageKey = stageKey;
    state.dataStageVars = vars;
    const el = document.getElementById('data-progress-label');
    if (el) el.textContent = t(stageKey, vars);
  }

  function renderProgressLabels() {
    setPortProgressStage(state.portStageKey, state.portStageRaw);
    setDataProgressLabel(state.dataStageKey, state.dataStageVars);
  }

  function renderPreflightItems(rep) {
    const list = document.getElementById('preflight-list');
    if (!list || !rep) return;
    list.replaceChildren();
    for (const check of rep.checks) {
      const row = document.createElement('div');
      row.className = 'check-item';
      const info = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = state.lang === 'ar' ? check.titleAr : check.titleEn;
      const detail = document.createElement('p');
      detail.textContent = state.lang === 'ar' ? check.detailAr : check.detailEn;
      info.append(title, detail);
      if (check.actionKind === 'install_vcpp') {
        const actions = document.createElement('div');
        actions.className = 'button-wrap check-item-actions';

        const installBtn = document.createElement('button');
        installBtn.type = 'button';
        installBtn.id = 'btn-install-vcpp';
        installBtn.className = 'btn btn-primary btn-sm';
        installBtn.textContent = t('btnInstallVcpp');
        installBtn.disabled = state.busy || state.preflightBusy;
        installBtn.addEventListener('click', installVcppRuntime);
        actions.append(installBtn);

        if (check.actionUrl) {
          const fallbackLink = document.createElement('button');
          fallbackLink.type = 'button';
          fallbackLink.className = 'link-btn';
          fallbackLink.textContent =
            (state.lang === 'ar' ? check.actionLabelAr : check.actionLabelEn) || t('btnOpenVcppBrowser');
          fallbackLink.addEventListener('click', () => openExternalUrl(check.actionUrl));
          actions.append(fallbackLink);
        }
        info.append(actions);
      } else if (check.actionUrl) {
        const act = document.createElement('button');
        act.type = 'button';
        act.className = 'link-btn';
        const friendlyLabel =
          state.lang === 'ar'
            ? check.actionLabelAr || check.actionUrl
            : check.actionLabelEn || check.actionUrl;
        act.textContent = friendlyLabel;
        act.addEventListener('click', () => openExternalUrl(check.actionUrl));
        info.append(act);
      }
      const badge = document.createElement('span');
      badge.className = `badge badge-${check.level}`;
      badge.textContent =
        check.level === 'green' ? t('badgeOk') : check.level === 'yellow' ? t('badgeWarn') : t('badgeFail');
      row.append(info, badge);
      list.append(row);
    }
  }

  function renderManifestSummary() {
    const out = document.getElementById('manifest-summary');
    if (!out) return;
    if (state.manifestInfo) {
      const info = state.manifestInfo;
      const gb = (info.totalBytes / 1024 ** 3).toFixed(2);
      out.textContent = t('manifestSummary', {
        version: info.dataVersion,
        files: info.fileCount,
        critical: info.criticalCount,
        gb
      });
    } else if (state.manifestErrorKey) {
      out.textContent = t(state.manifestErrorKey);
    }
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
      const active = btn.dataset.lang === state.lang;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const welcomeAr = document.getElementById('welcome-lang-ar');
    const welcomeEn = document.getElementById('welcome-lang-en');
    welcomeAr?.classList.toggle('is-selected', state.lang === 'ar');
    welcomeEn?.classList.toggle('is-selected', state.lang === 'en');
    welcomeAr?.setAttribute('aria-pressed', String(state.lang === 'ar'));
    welcomeEn?.setAttribute('aria-pressed', String(state.lang === 'en'));

    document.getElementById('step-pills')?.setAttribute('aria-label', t('stepsAriaLabel'));
    document.getElementById('lang-switch-group')?.setAttribute('aria-label', t('langSwitchAriaLabel'));

    // Re-translate dynamic sections cleanly without breaking active busy locks or progress labels
    renderStepPills();
    renderCachedBanner();
    renderOfflineBanner();
    renderPortInstalledUi();
    renderProgressLabels();
    renderManifestSummary();
    reRenderStatuses();
    if (state.lastPreflightReport) renderPreflightItems(state.lastPreflightReport);
    if (state.downloadPaused) {
      const btnFull = document.getElementById('btn-start-full');
      if (btnFull) btnFull.textContent = t('btnResumeDownload');
    }
    const codeInp = document.getElementById('activation-code-input');
    if (codeInp) updateCodeInputHint(codeInp.value);
    updateFinishSummary();
  }

  function renderStepPills() {
    const container = document.getElementById('step-pills');
    if (!container) return;
    container.replaceChildren();
    for (let i = 1; i <= 6; i++) {
      const li = document.createElement('li');
      const isActive = i === state.step;
      const isDone = i < state.step;
      li.className = 'step-pill' + (isActive ? ' is-active' : isDone ? ' is-done' : '');
      if (isActive) li.setAttribute('aria-current', 'step');
      const num = document.createElement('span');
      num.setAttribute('aria-hidden', 'true');
      num.textContent = String(i);
      const sr = document.createElement('span');
      sr.className = 'sr-only';
      const stateLabel = isActive ? t('stepCurrentSr') : isDone ? t('stepDoneSr') : t('stepPendingSr');
      sr.textContent = t('stepItemSr', { step: i, state: stateLabel });
      li.append(num, sr);
      container.append(li);
    }
  }

  const BUSY_LOCKED_CONTROLS = [
    '#activation-code-input',
    '#btn-paste-code',
    '#btn-activate',
    '#btn-use-cached',
    '#btn-activation-continue-inline',
    '#btn-install-vcpp',
    '#btn-browse-data-s3',
    '#btn-recheck',
    '#btn-install-port',
    '#btn-browse-port',
    '#port-install-dir',
    '#chk-shortcuts',
    '#btn-start-full',
    '#btn-start-critical',
    '#btn-repair-data',
    '#btn-import-offline-detected',
    '#btn-import-offline-browse',
    '#btn-use-existing',
    '#btn-browse-existing',
    '#btn-check-manifest',
    '#btn-export-checklist',
    '#btn-data-continue-inline',
    '#existing-folder-input',
    '#manifest-url-input'
  ].join(', ');

  function setBusy(isBusy, { cancellable = false } = {}) {
    state.busy = Boolean(isBusy);
    document.querySelectorAll('[data-prev], [data-next]').forEach((btn) => {
      if (state.busy) {
        btn.dataset.wasDisabled = btn.disabled ? '1' : '0';
        btn.disabled = true;
      } else {
        const restoreDisabled = btn.dataset.wasDisabled === '1';
        delete btn.dataset.wasDisabled;
        if (btn.id === 'btn-s2-next') btn.disabled = !state.activated;
        else if (btn.id === 'btn-s3-next') btn.disabled = state.preflightBusy || !state.preflightOk;
        else if (btn.id === 'btn-s4-next') btn.disabled = !state.portInstalled;
        else if (btn.id === 'btn-s5-next') btn.disabled = !state.dataReady;
        else if (state.preflightBusy && btn.closest('[data-screen="3"]')) btn.disabled = true;
        else btn.disabled = restoreDisabled;
      }
    });
    document.querySelectorAll(BUSY_LOCKED_CONTROLS).forEach((el) => {
      el.disabled = state.busy;
    });
    if (!state.busy && state.preflightBusy) {
      const b3 = document.getElementById('btn-browse-data-s3');
      const r3 = document.getElementById('btn-recheck');
      if (b3) b3.disabled = true;
      if (r3) r3.disabled = true;
    }
    const btnPause = document.getElementById('btn-pause-download');
    if (btnPause) {
      btnPause.disabled = !(state.busy && cancellable);
    }
  }

  function startDataProgress(labelKey) {
    setProgress('data-progress-bar', null);
    setDataProgressLabel(labelKey);
    const pctEl = document.getElementById('data-progress-pct');
    if (pctEl) pctEl.textContent = '…';
  }

  function finalizeDataProgress(outcome) {
    const pctEl = document.getElementById('data-progress-pct');
    if (outcome === true || outcome === 'completed') {
      setProgress('data-progress-bar', 100);
      if (pctEl) pctEl.textContent = '100%';
      setDataProgressLabel('downloadDone');
    } else if (outcome === 'paused') {
      const pct = Math.max(0, Math.min(99, state.lastDownloadPct || 0));
      setProgress('data-progress-bar', pct);
      if (pctEl) pctEl.textContent = `${pct}%`;
      setDataProgressLabel(pct > 0 ? 'pausedWithPct' : 'pausedLabel', { pct });
    } else {
      state.lastDownloadPct = 0;
      setProgress('data-progress-bar', 0);
      if (pctEl) pctEl.textContent = '0%';
      setDataProgressLabel('readyLabel');
    }
  }

  async function refreshPortInstalled(dirOverride = null) {
    const seq = ++state.portCheckSeq;
    const dir = (dirOverride !== null ? dirOverride : state.portDir || '').trim();
    if (!dir) {
      state.portInstalled = false;
      renderPortInstalledUi();
      return false;
    }
    try {
      const installed = await invoke('check_port_installed', { installDir: dir });
      if (seq !== state.portCheckSeq) return state.portInstalled;
      state.portInstalled = Boolean(installed);
      renderPortInstalledUi();
      return state.portInstalled;
    } catch {
      if (seq !== state.portCheckSeq) return state.portInstalled;
      state.portInstalled = false;
      renderPortInstalledUi();
      return false;
    }
  }

  async function goToStep(step) {
    if (state.busy || state.preflightBusy) return;
    state.step = step;
    let activeSec = null;
    document.querySelectorAll('.screen-card').forEach((sec) => {
      const active = Number(sec.dataset.screen) === step;
      sec.hidden = !active;
      if (active) activeSec = sec;
    });
    renderStepPills();
    window.scrollTo(0, 0);
    if (step === 2 && !state.activated) {
      document.getElementById('activation-code-input')?.focus();
    } else {
      activeSec?.querySelector('h1')?.focus({ preventScroll: true });
    }
    if (step === 3) {
      runPreflight();
    }
    if (step === 4) {
      await refreshPortInstalled();
    }
    if (step === 6) {
      updateFinishSummary();
      // Auto-persist language + gamePath immediately so closing setup never loses config!
      try {
        await invoke('finalize_port_config', {
          language: state.lang,
          gamePath: state.gameDataDir || '',
          launchNow: false,
          portDir: state.portDir || null
        });
      } catch {
        // Launch button still reports any config error clearly
      }
    }
  }

  const STATUS_TEXT_ID = {
    'welcome-status': 'welcome-status-text',
    'activation-status': 'activation-status-text',
    'preflight-status': 'preflight-status-text',
    'port-status': 'port-status-text',
    'data-status': 'data-status-text',
    'finish-status': 'finish-status-text'
  };

  function activeStatusPair() {
    switch (state.step) {
      case 1:
        return ['welcome-status', 'welcome-status-text'];
      case 2:
        return ['activation-status', 'activation-status-text'];
      case 3:
        return ['preflight-status', 'preflight-status-text'];
      case 4:
        return ['port-status', 'port-status-text'];
      case 5:
        return ['data-status', 'data-status-text'];
      case 6:
        return ['finish-status', 'finish-status-text'];
      default:
        return ['welcome-status', 'welcome-status-text'];
    }
  }

  function applyStatusToDom(boxId, textId, msg, kind = 'info') {
    const box = document.getElementById(boxId);
    const p = document.getElementById(textId);
    if (!box || !p) return;
    box.hidden = false;
    box.className = 'status-box' + (kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : '');
    box.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    box.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
    p.textContent = msg;
  }

  function setStatus(boxId, textId, msg, kind = 'info') {
    state.statuses[boxId] = { mode: 'raw', textId, msg, kind };
    applyStatusToDom(boxId, textId, msg, kind);
  }

  function setStatusKey(boxId, textId, key, vars = {}, kind = 'info') {
    state.statuses[boxId] = { mode: 'key', textId, key, vars, kind };
    applyStatusToDom(boxId, textId, t(key, vars), kind);
  }

  function setStatusLocalized(boxId, textId, msgEn, msgAr, kind = 'info') {
    state.statuses[boxId] = { mode: 'localized', textId, msgEn, msgAr, kind };
    applyStatusToDom(boxId, textId, state.lang === 'ar' ? msgAr : msgEn, kind);
  }

  function clearStatus(boxId) {
    delete state.statuses[boxId];
    const box = document.getElementById(boxId);
    if (box) box.hidden = true;
  }

  function reRenderStatuses() {
    for (const [boxId, entry] of Object.entries(state.statuses)) {
      const box = document.getElementById(boxId);
      if (!box || box.hidden) continue;
      const textId = entry.textId || STATUS_TEXT_ID[boxId];
      if (!textId) continue;
      if (entry.mode === 'key') {
        applyStatusToDom(boxId, textId, t(entry.key, entry.vars), entry.kind);
      } else if (entry.mode === 'localized') {
        applyStatusToDom(boxId, textId, state.lang === 'ar' ? entry.msgAr : entry.msgEn, entry.kind);
      } else {
        applyStatusToDom(boxId, textId, entry.msg, entry.kind);
      }
    }
  }

  function friendlyErrorKey(err, fallbackKey = 'errFriendlyGeneric') {
    const raw = String(err || '');
    console.error('[dukkangames-launcher error]', raw);
    if (/path cannot be empty/i.test(raw)) return 'errEmptyPath';
    if (/launcher was not found|لم يتم العثور على مشغّل دكّان (?:الألعاب )?بورت/i.test(raw)) return 'portStatusMissing';
    if (/update required|min_client_version/i.test(raw)) return 'errFriendlyUpdate';
    if (/signature|ed25519|tamper|roots_hash/i.test(raw)) return 'errFriendlyManifestSig';
    if (/currently open|being used by another process|access is denied|os error 32|os error 5/i.test(raw)) {
      return 'errFriendlyFileLocked';
    }
    if (/not enough space|insufficient disk|os error 112|storage full/i.test(raw)) return 'errFriendlyDiskFull';
    if (
      /timed out|timeout|dns|connect|network|error sending request|hyper|http error|status 403|status 404|status 502|status 503|rate limit/i.test(
        raw
      )
    ) {
      return 'errFriendlyNetwork';
    }
    return fallbackKey;
  }

  async function openExternalUrl(url) {
    try {
      await invoke('open_external_url', { url });
    } catch (err) {
      console.warn('[open_external_url]', err);
      const [boxId, textId] = activeStatusPair();
      setStatusKey(boxId, textId, 'errOpenLink', {}, 'error');
    }
  }

  function normalizeArabicDigits(str) {
    return String(str || '')
      .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[\u2010-\u2015\u2212]/g, '-')
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
  }

  const STRICT_CODE_RE = /DKN[\s-]*([ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4})[\s-]*([ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4})[\s-]*([ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4})/;
  const LOOSE_CODE_RE = /DKN[\s-]*([A-Z0-9]{4})[\s-]*([A-Z0-9]{4})[\s-]*([A-Z0-9]{4})/;

  function isPlaceholderMatch(match) {
    return match && match[1] === 'XXXX' && match[2] === 'XXXX' && match[3] === 'XXXX';
  }

  function findFirstRealDknMatch(cleaned, baseRe) {
    const globalRe = new RegExp(baseRe.source, 'g');
    for (const match of cleaned.matchAll(globalRe)) {
      if (!isPlaceholderMatch(match)) return match;
    }
    return null;
  }

  function extractPastedCode(raw) {
    const cleaned = normalizeArabicDigits(raw).toUpperCase();
    const strict = findFirstRealDknMatch(cleaned, STRICT_CODE_RE);
    if (strict) return `DKN-${strict[1]}-${strict[2]}-${strict[3]}`;
    const loose = findFirstRealDknMatch(cleaned, LOOSE_CODE_RE);
    if (loose) return `DKN-${loose[1]}-${loose[2]}-${loose[3]}`;
    if (/https?:\/\//i.test(cleaned)) return null;
    const trimmed = cleaned.trim();
    if (trimmed.length <= 24 && /^[A-Z0-9\s-]+$/.test(trimmed)) {
      const alnum = trimmed.replace(/[^A-Z0-9]/g, '');
      if (alnum.length === 12 && alnum !== 'XXXXXXXXXXXX') {
        return `DKN-${alnum.slice(0, 4)}-${alnum.slice(4, 8)}-${alnum.slice(8, 12)}`;
      }
      if (alnum.length === 15 && alnum.startsWith('DKN') && alnum.slice(3) !== 'XXXXXXXXXXXX') {
        return `DKN-${alnum.slice(3, 7)}-${alnum.slice(7, 11)}-${alnum.slice(11, 15)}`;
      }
    }
    return null;
  }

  /**
   * Smart masked formatter that:
   * - Never traps backspace on D / DK / DKN
   * - Extracts DKN-XXXX-XXXX-XXXX cleanly if pasted inside a full WhatsApp message
   * - Converts Arabic-Indic numerals and Unicode dashes automatically
   */
  function formatCodeInput(raw, { isPaste = false } = {}) {
    const cleaned = normalizeArabicDigits(raw).toUpperCase();
    if (isPaste || cleaned.length > 22) {
      const match = findFirstRealDknMatch(cleaned, STRICT_CODE_RE) || findFirstRealDknMatch(cleaned, LOOSE_CODE_RE);
      if (match) {
        return `DKN-${match[1]}-${match[2]}-${match[3]}`;
      }
    }

    const alnum = cleaned.replace(/[^A-Z0-9]/g, '');
    if (!alnum) return '';

    // Allow partial typing/backspacing of "D", "DK", "DKN" freely without prepending extra DKN!
    if (alnum === 'D' || alnum === 'DK' || alnum === 'DKN') {
      return alnum;
    }

    let full = alnum;
    if (!full.startsWith('DKN')) {
      // Only auto-prefix DKN if the user pasted/typed a 12-char body or non-D start
      if (full.length >= 4 && !'DKN'.startsWith(full)) {
        full = 'DKN' + full;
      } else {
        return full.slice(0, 15);
      }
    }

    const body = full.slice(3, 15);
    const parts = ['DKN'];
    for (let i = 0; i < body.length; i += 4) {
      parts.push(body.slice(i, i + 4));
    }
    return parts.join('-');
  }

  function updateCodeInputHint(formatted) {
    const hint = document.getElementById('activation-code-hint');
    const inp = document.getElementById('activation-code-input');
    if (!hint || !inp) return;
    const body = formatted.replace(/^DKN-?/i, '').replace(/-/g, '');
    const hasAmbiguous = /[0O1IL]/.test(body);
    hint.textContent = hasAmbiguous ? t('codeAmbiguousWarn') : t('codeHint');
    hint.classList.toggle('is-warn', hasAmbiguous);
    inp.setAttribute('aria-invalid', hasAmbiguous ? 'true' : 'false');
  }

  function updateFinishSummary() {
    const fl = document.getElementById('finish-lang');
    const fp = document.getElementById('finish-port-dir');
    const fg = document.getElementById('finish-game-dir');
    if (fl) fl.textContent = t('langName');
    if (fp) fp.textContent = state.portDir || '—';
    if (fg) fg.textContent = state.gameDataDir || '—';
  }

  function syncGameDirInputs(dir) {
    state.gameDataDir = dir;
    const preInput = document.getElementById('preflight-data-dir');
    const preDisp = document.getElementById('preflight-dir-display');
    const existInput = document.getElementById('existing-folder-input');
    if (preInput) preInput.value = dir;
    if (preDisp) preDisp.textContent = dir;
    if (existInput) existInput.value = dir;
  }

  async function installVcppRuntime() {
    if (state.busy || state.preflightBusy) return;
    setBusy(true);
    setStatusKey('preflight-status', 'preflight-status-text', 'vcppInstalling', {}, 'info');
    try {
      const res = await invoke('install_vcpp_runtime');
      const kind = res.ok ? 'ok' : res.cancelled ? 'info' : 'error';
      setStatusLocalized('preflight-status', 'preflight-status-text', res.messageEn, res.messageAr, kind);
      setBusy(false);
      if (res.ok) {
        await runPreflight({ preserveStatus: true });
      }
    } catch (err) {
      setStatusKey('preflight-status', 'preflight-status-text', friendlyErrorKey(err), {}, 'error');
      setBusy(false);
    }
  }

  async function runPreflight({ preserveStatus = false } = {}) {
    const seq = ++state.preflightSeq;
    const targetDir = document.getElementById('preflight-data-dir').value.trim();
    if (!targetDir) {
      setStatusKey('preflight-status', 'preflight-status-text', 'errEmptyPath', {}, 'error');
      return;
    }
    const manifestUrl = document.getElementById('manifest-url-input').value.trim();
    const loading = document.getElementById('preflight-loading');
    const list = document.getElementById('preflight-list');
    const nextBtn = document.getElementById('btn-s3-next');
    const prevBtn = document.querySelector('[data-screen="3"] [data-prev]');
    const browseBtn = document.getElementById('btn-browse-data-s3');
    const recheckBtn = document.getElementById('btn-recheck');
    const statusBox = document.getElementById('preflight-status');

    state.preflightBusy = true;
    syncGameDirInputs(targetDir);
    if (!preserveStatus) clearStatus('preflight-status');
    else if (statusBox) statusBox.hidden = false;
    if (nextBtn) nextBtn.disabled = true;
    if (prevBtn) prevBtn.disabled = true;
    if (browseBtn) browseBtn.disabled = true;
    if (recheckBtn) recheckBtn.disabled = true;
    if (loading) loading.hidden = false;
    if (list) list.replaceChildren();
    try {
      const rep = await invoke('run_preflight', {
        targetDir,
        manifestUrl: manifestUrl || null,
        fallbackTotalBytes: null
      });
      if (seq !== state.preflightSeq) return;
      state.lastPreflightReport = rep;
      renderPreflightItems(rep);
      state.preflightOk = Boolean(rep.canProceed);
    } catch (err) {
      if (seq !== state.preflightSeq) return;
      state.preflightOk = false;
      setStatusKey('preflight-status', 'preflight-status-text', friendlyErrorKey(err), {}, 'error');
    } finally {
      if (seq === state.preflightSeq) {
        state.preflightBusy = false;
        if (loading) loading.hidden = true;
        if (browseBtn) browseBtn.disabled = state.busy;
        if (recheckBtn) recheckBtn.disabled = state.busy;
        if (prevBtn) prevBtn.disabled = state.busy;
        if (nextBtn) nextBtn.disabled = state.busy || !state.preflightOk;
      }
    }
  }

  async function pickDirectory() {
    if (state.dialogOpen) return null;
    state.dialogOpen = true;
    try {
      const selected = await dialog.open({ directory: true, multiple: false });
      return typeof selected === 'string' && selected ? selected : null;
    } finally {
      state.dialogOpen = false;
    }
  }

  function portStageKeyFor(stage) {
    const map = {
      fetching_release: 'stageFetchingRelease',
      verifying_signature: 'stageVerifyingSig',
      downloading_port: 'stageDownloadingPort',
      verifying_archive: 'stageVerifyingArchive',
      extracting: 'stageExtracting',
      done: 'stageDone'
    };
    return map[stage] || null;
  }

  async function bootstrap() {
    await loadLocales();
    const init = await invoke('get_initial_state');
    state.setupVersion = init.setupVersion || state.setupVersion;
    state.portRepo = init.defaultPortRepo;
    state.portDir = init.defaultPortDir;
    state.portInstalled = Boolean(init.isPortInstalled);
    state.offlineBundle = init.offlineBundle || null;

    document.getElementById('setup-version-badge').textContent = `v${init.setupVersion}`;
    syncGameDirInputs(init.defaultGameDataDir);
    document.getElementById('port-install-dir').value = init.defaultPortDir;
    document.getElementById('manifest-url-input').value = init.defaultManifestUrl;

    if (init.cachedReleaseRepo) state.portRepo = init.cachedReleaseRepo;
    if (init.cachedReleaseMinVersion) state.minPortVersion = init.cachedReleaseMinVersion;
    if (init.hasCachedActivation) {
      state.activated = true;
      state.cachedCodePrefix = init.cachedCodePrefix || 'DKN';
      document.getElementById('btn-s2-next').disabled = false;
    }

    // Apply detected language FIRST so every dynamic banner translates cleanly!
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

  document.getElementById('btn-header-site').addEventListener('click', () => openExternalUrl(SITE_URL));
  document.getElementById('btn-footer-site').addEventListener('click', () => openExternalUrl(SITE_URL));
  document.getElementById('btn-footer-guide').addEventListener('click', () => openExternalUrl(GUIDE_URL));
  document.getElementById('btn-footer-whatsapp').addEventListener('click', () => openExternalUrl(WHATSAPP_BASE));
  document.getElementById('btn-header-whatsapp').addEventListener('click', () => openExternalUrl(WHATSAPP_BASE));
  document.getElementById('btn-smartscreen-welcome').addEventListener('click', () => openExternalUrl(GUIDE_URL));
  document.getElementById('btn-finish-guide').addEventListener('click', () => openExternalUrl(GUIDE_URL));
  document.getElementById('btn-finish-whatsapp').addEventListener('click', () => openExternalUrl(WHATSAPP_BASE));
  document.getElementById('btn-data-whatsapp').addEventListener('click', () => openExternalUrl(WHATSAPP_BASE));
  document.getElementById('btn-data-update-setup').addEventListener('click', () =>
    openExternalUrl(SETUP_LATEST_DOWNLOAD_URL)
  );

  const codeInput = document.getElementById('activation-code-input');
  codeInput.addEventListener('input', (e) => {
    const formatted = formatCodeInput(e.target.value, { isPaste: false });
    e.target.value = formatted;
    updateCodeInputHint(formatted);
  });
  codeInput.addEventListener('paste', (e) => {
    const pasted = e.clipboardData?.getData('text');
    if (!pasted) return;
    e.preventDefault();
    const extracted = extractPastedCode(pasted);
    if (extracted) {
      codeInput.value = extracted;
      updateCodeInputHint(extracted);
      clearStatus('activation-status');
      return;
    }
    const trimmed = normalizeArabicDigits(pasted).trim();
    if (trimmed.length <= 20 && /^[A-Za-z0-9\s-]+$/.test(trimmed) && !/\s/.test(trimmed)) {
      const formatted = formatCodeInput(trimmed, { isPaste: false });
      codeInput.value = formatted;
      updateCodeInputHint(formatted);
      clearStatus('activation-status');
    } else {
      setStatusKey('activation-status', 'activation-status-text', 'pasteNoCode', {}, 'info');
    }
  });

  document.getElementById('btn-paste-code').addEventListener('click', async () => {
    if (state.busy) return;
    try {
      // Native Win32 clipboard read first — zero WebView2 permission popup when empty or image-only!
      const clipRes = await invoke('read_clipboard_text');
      let clip = clipRes?.text ?? null;
      if ((!clipRes || clipRes.ok === false) && navigator.clipboard?.readText) {
        clip = await navigator.clipboard.readText();
      }
      if (clip) {
        const extracted = extractPastedCode(clip);
        if (extracted) {
          codeInput.value = extracted;
          updateCodeInputHint(extracted);
          clearStatus('activation-status');
          codeInput.focus();
        } else {
          setStatusKey('activation-status', 'activation-status-text', 'pasteNoCode', {}, 'info');
          codeInput.focus();
        }
      } else {
        setStatusKey('activation-status', 'activation-status-text', 'pasteEmpty', {}, 'info');
        codeInput.focus();
      }
    } catch {
      setStatusKey('activation-status', 'activation-status-text', 'pasteFailed', {}, 'info');
      codeInput.focus();
    }
  });

  document.getElementById('btn-use-cached').addEventListener('click', () => {
    if (state.busy) return;
    state.activated = true;
    goToStep(3);
  });
  document.getElementById('btn-activation-continue-inline').addEventListener('click', () => {
    if (!state.busy && state.activated) goToStep(3);
  });

  document.getElementById('activation-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.busy) return;
    const waBtn = document.getElementById('btn-activation-whatsapp');
    const inlineNext = document.getElementById('btn-activation-continue-inline');
    setBusy(true);
    waBtn.hidden = true;
    inlineNext.hidden = true;
    try {
      const res = await invoke('activate_code', {
        code: codeInput.value
      });
      setStatusLocalized('activation-status', 'activation-status-text', res.messageEn, res.messageAr, res.ok ? 'ok' : 'error');
      if (res.ok) {
        state.activated = true;
        codeInput.setAttribute('aria-invalid', 'false');
        if (res.release?.repo) state.portRepo = res.release.repo;
        if (res.release?.minVersion) state.minPortVersion = res.release.minVersion;
        inlineNext.hidden = false;
      } else {
        codeInput.setAttribute('aria-invalid', 'true');
        if (res.whatsappUrl) {
          waBtn.hidden = false;
          waBtn.onclick = () => openExternalUrl(res.whatsappUrl);
        }
      }
    } catch (err) {
      setStatusKey('activation-status', 'activation-status-text', friendlyErrorKey(err), {}, 'error');
    } finally {
      setBusy(false);
      if (state.activated && !inlineNext.hidden) {
        inlineNext.focus();
      }
    }
  });

  document.getElementById('btn-browse-data-s3').addEventListener('click', async () => {
    if (state.preflightBusy || state.busy) return;
    const picked = await pickDirectory();
    if (picked) {
      syncGameDirInputs(picked);
      await runPreflight();
    }
  });
  document.getElementById('btn-recheck').addEventListener('click', () => {
    if (!state.preflightBusy && !state.busy) runPreflight();
  });

  document.getElementById('btn-browse-port').addEventListener('click', async () => {
    if (state.busy) return;
    const picked = await pickDirectory();
    if (picked) {
      document.getElementById('port-install-dir').value = picked;
      state.portDir = picked;
      state.portInstalled = false;
      renderPortInstalledUi();
      await refreshPortInstalled(picked);
    }
  });
  document.getElementById('port-install-dir').addEventListener('input', (e) => {
    const dir = e.target.value.trim();
    state.portDir = dir;
    state.portInstalled = false;
    renderPortInstalledUi();
    refreshPortInstalled(dir);
  });

  document.getElementById('btn-install-port').addEventListener('click', async () => {
    if (state.busy) return;
    const installDir = document.getElementById('port-install-dir').value.trim();
    if (!installDir) {
      setStatusKey('port-status', 'port-status-text', 'errEmptyPath', {}, 'error');
      document.getElementById('port-install-dir')?.focus();
      return;
    }
    setBusy(true);
    state.portDir = installDir;
    setProgress('port-progress-bar', null);
    setPortProgressStage('stageFetchingRelease');
    document.getElementById('port-progress-pct').textContent = '…';
    try {
      const res = await invoke('install_port', {
        repo: state.portRepo,
        minPortVersion: state.minPortVersion || null,
        installDir,
        language: state.lang,
        gamePath: state.gameDataDir || null,
        createShortcuts: document.getElementById('chk-shortcuts').checked
      });
      state.portInstalled = true;
      renderPortInstalledUi();
      setStatusKey('port-status', 'port-status-text', 'portInstalledOk', { version: res.version }, 'ok');
      setProgress('port-progress-bar', 100);
      setPortProgressStage('stageDone');
      document.getElementById('port-progress-pct').textContent = '100%';
    } catch (err) {
      setProgress('port-progress-bar', 0);
      setPortProgressStage('readyLabel');
      document.getElementById('port-progress-pct').textContent = '0%';
      setStatusKey('port-status', 'port-status-text', friendlyErrorKey(err), {}, 'error');
    } finally {
      setBusy(false);
      if (state.portInstalled) {
        document.getElementById('btn-s4-next').focus();
      }
    }
  });

  document.getElementById('btn-check-manifest').addEventListener('click', async () => {
    if (state.busy) return;
    const url = document.getElementById('manifest-url-input').value.trim();
    if (!url) {
      state.manifestInfo = null;
      state.manifestErrorKey = 'errEmptyPath';
      renderManifestSummary();
      return;
    }
    setBusy(true);
    try {
      const info = await invoke('fetch_manifest_info', { manifestUrl: url });
      state.manifestInfo = info;
      state.manifestErrorKey = null;
      renderManifestSummary();
      if (info.updateRequired) {
        showDataOutcomeKey(
          false,
          'setupUpdateRequired',
          { current: state.setupVersion, required: info.minClientVersion },
          { offerUpdate: true, resetReady: false }
        );
      }
    } catch (err) {
      state.manifestInfo = null;
      state.manifestErrorKey = friendlyErrorKey(err);
      renderManifestSummary();
    } finally {
      setBusy(false);
    }
  });

  document.getElementById('btn-data-continue-inline').addEventListener('click', () => {
    if (state.dataReady) goToStep(6);
  });

  function applyDataOutcomeChrome(
    ok,
    { offerHelp = false, offerUpdate = false, resetReady = true } = {}
  ) {
    const inlineNext = document.getElementById('btn-data-continue-inline');
    const updateBtn = document.getElementById('btn-data-update-setup');
    const waBtn = document.getElementById('btn-data-whatsapp');
    if (inlineNext) {
      inlineNext.hidden = !ok;
      if (ok) inlineNext.disabled = false;
    }
    if (updateBtn) {
      updateBtn.hidden = ok || !offerUpdate;
    }
    if (waBtn) waBtn.hidden = ok || !offerHelp;
    if (ok) {
      state.dataReady = true;
      state.downloadPaused = false;
      const btnFull = document.getElementById('btn-start-full');
      if (btnFull) btnFull.textContent = t('btnDownloadFull');
      document.getElementById('btn-s5-next').disabled = false;
      inlineNext?.focus();
    } else {
      if (resetReady) {
        state.dataReady = false;
        document.getElementById('btn-s5-next').disabled = true;
      }
      if (offerUpdate) {
        updateBtn?.focus();
      }
    }
  }

  function showDataOutcomeLocalized(ok, msgEn, msgAr, opts = {}) {
    const kind = ok ? 'ok' : opts.infoOnly ? 'info' : 'error';
    setStatusLocalized('data-status', 'data-status-text', msgEn, msgAr, kind);
    applyDataOutcomeChrome(ok, opts);
  }

  function showDataOutcomeKey(ok, key, vars = {}, opts = {}) {
    const kind = ok ? 'ok' : opts.infoOnly ? 'info' : 'error';
    setStatusKey('data-status', 'data-status-text', key, vars, kind);
    applyDataOutcomeChrome(ok, opts);
  }

  async function runDownload(mode) {
    if (state.busy) return;
    const url = document.getElementById('manifest-url-input').value.trim();
    const targetDir = document.getElementById('preflight-data-dir').value.trim();
    if (!url || !targetDir) {
      showDataOutcomeKey(false, 'errEmptyPath', {}, { resetReady: false });
      return;
    }
    state.lastDownloadMode = mode;
    const btnFull = document.getElementById('btn-start-full');
    setBusy(true, { cancellable: true });
    startDataProgress('startingDownload');
    try {
      const out = await invoke('start_game_download', {
        manifestUrl: url,
        targetDir,
        mode
      });
      const ok = out.status === 'completed' || out.status === 'selective_completed';
      const paused = out.status === 'paused_aborted' || out.status === 'paused_disk_full';
      const pausedByUser = out.status === 'paused_aborted';
      const needsUpdate = out.status === 'update_required';
      if (paused) {
        state.downloadPaused = true;
        btnFull.textContent = t('btnResumeDownload');
      } else if (ok) {
        state.downloadPaused = false;
        btnFull.textContent = t('btnDownloadFull');
      }
      if (!ok && out.status === 'failed') {
        const adv = document.getElementById('advanced-download-tools');
        if (adv) adv.open = true;
      }
      if (ok) {
        syncGameDirInputs(targetDir);
      }
      finalizeDataProgress(ok ? 'completed' : paused ? 'paused' : 'reset');
      showDataOutcomeLocalized(ok, out.messageEn, out.messageAr, {
        offerUpdate: needsUpdate,
        offerHelp: !ok && !pausedByUser && !needsUpdate,
        infoOnly: pausedByUser
      });
    } catch (err) {
      const adv = document.getElementById('advanced-download-tools');
      if (adv) adv.open = true;
      finalizeDataProgress('reset');
      showDataOutcomeKey(false, friendlyErrorKey(err), {}, { offerHelp: true });
    } finally {
      setBusy(false);
    }
  }

  document.getElementById('btn-start-full').addEventListener('click', () => {
    runDownload(state.downloadPaused ? state.lastDownloadMode : 'full');
  });
  document.getElementById('btn-start-critical').addEventListener('click', () => runDownload('critical'));
  document.getElementById('btn-pause-download').addEventListener('click', () => {
    const btnPause = document.getElementById('btn-pause-download');
    if (btnPause) btnPause.disabled = true;
    setDataProgressLabel('pausingLabel');
    invoke('cancel_game_download').catch(() => {});
  });

  document.getElementById('btn-repair-data').addEventListener('click', async () => {
    if (state.busy) return;
    const url = document.getElementById('manifest-url-input').value.trim();
    const targetDir = document.getElementById('preflight-data-dir').value.trim();
    if (!url || !targetDir) {
      showDataOutcomeKey(false, 'errEmptyPath', {}, { resetReady: false });
      return;
    }
    setBusy(true, { cancellable: true });
    startDataProgress('checkingFolder');
    try {
      const rep = await invoke('verify_or_repair_data', {
        manifestUrl: url,
        targetDir,
        refetchMissing: true
      });
      const cancelled = Boolean(rep.cancelled);
      const needsUpdate = Boolean(rep.updateRequired);
      if (rep.ok) syncGameDirInputs(targetDir);
      finalizeDataProgress(rep.ok ? 'completed' : cancelled ? 'paused' : 'reset');
      showDataOutcomeLocalized(rep.ok, rep.messageEn, rep.messageAr, {
        offerUpdate: needsUpdate,
        offerHelp: !rep.ok && !cancelled && !needsUpdate,
        infoOnly: cancelled
      });
    } catch (err) {
      finalizeDataProgress('reset');
      showDataOutcomeKey(false, friendlyErrorKey(err), {}, { offerHelp: true });
    } finally {
      setBusy(false);
    }
  });

  document.getElementById('btn-export-checklist').addEventListener('click', async () => {
    if (state.busy || state.dialogOpen) return;
    const url = document.getElementById('manifest-url-input').value.trim();
    if (!url) {
      showDataOutcomeKey(false, 'errEmptyPath', {}, { resetReady: false });
      return;
    }
    state.dialogOpen = true;
    let destPath = null;
    try {
      destPath = await dialog.save({ defaultPath: 'dukkan-file-checklist.txt' });
    } finally {
      state.dialogOpen = false;
    }
    if (!destPath || state.busy) return;
    setBusy(true);
    try {
      const saved = await invoke('export_checklist', { manifestUrl: url, destPath });
      const inlineNext = document.getElementById('btn-data-continue-inline');
      const updateBtn = document.getElementById('btn-data-update-setup');
      const waBtn = document.getElementById('btn-data-whatsapp');
      if (inlineNext) inlineNext.hidden = !state.dataReady;
      if (updateBtn) updateBtn.hidden = true;
      if (waBtn) waBtn.hidden = true;
      setStatusKey('data-status', 'data-status-text', 'checklistSaved', { path: saved }, 'ok');
    } catch (err) {
      const inlineNext = document.getElementById('btn-data-continue-inline');
      const updateBtn = document.getElementById('btn-data-update-setup');
      const waBtn = document.getElementById('btn-data-whatsapp');
      if (inlineNext) inlineNext.hidden = true;
      if (updateBtn) updateBtn.hidden = true;
      if (waBtn) waBtn.hidden = false;
      setStatusKey('data-status', 'data-status-text', friendlyErrorKey(err), {}, 'error');
    } finally {
      setBusy(false);
    }
  });

  async function importOffline(bundleDir) {
    if (state.busy) return;
    const targetDir = document.getElementById('preflight-data-dir').value.trim();
    if (!bundleDir || !targetDir) {
      showDataOutcomeKey(false, 'errEmptyPath', {}, { resetReady: false });
      return;
    }
    setBusy(true, { cancellable: true });
    startDataProgress('startingImport');
    try {
      const rep = await invoke('import_offline_package', { bundleDir, targetDir });
      const cancelled = Boolean(rep.cancelled);
      const needsUpdate = Boolean(rep.updateRequired);
      if (rep.ok) syncGameDirInputs(targetDir);
      finalizeDataProgress(rep.ok ? 'completed' : cancelled ? 'paused' : 'reset');
      showDataOutcomeLocalized(rep.ok, rep.messageEn, rep.messageAr, {
        offerUpdate: needsUpdate,
        offerHelp: !rep.ok && !cancelled && !needsUpdate,
        infoOnly: cancelled
      });
    } catch (err) {
      finalizeDataProgress('reset');
      showDataOutcomeKey(false, friendlyErrorKey(err), {}, { offerHelp: true });
    } finally {
      setBusy(false);
    }
  }

  document.getElementById('btn-import-offline-detected').addEventListener('click', () => {
    if (!state.busy && state.offlineBundle?.bundleDir) importOffline(state.offlineBundle.bundleDir);
  });
  document.getElementById('btn-import-offline-browse').addEventListener('click', async () => {
    if (state.busy) return;
    const picked = await pickDirectory();
    if (picked && !state.busy) importOffline(picked);
  });

  document.getElementById('btn-browse-existing').addEventListener('click', async () => {
    if (state.busy) return;
    const picked = await pickDirectory();
    if (picked) {
      document.getElementById('existing-folder-input').value = picked;
    }
  });

  document.getElementById('btn-use-existing').addEventListener('click', async () => {
    if (state.busy) return;
    const targetDir = document.getElementById('existing-folder-input').value.trim();
    if (!targetDir) {
      showDataOutcomeKey(false, 'errEmptyPath', {}, { resetReady: false });
      document.getElementById('existing-folder-input')?.focus();
      return;
    }
    const manifestUrl = document.getElementById('manifest-url-input').value.trim();
    setBusy(true, { cancellable: true });
    startDataProgress('checkingFolder');
    try {
      const res = await invoke('verify_existing_folder', {
        targetDir,
        manifestUrl: manifestUrl || null
      });
      const cancelled = Boolean(res.cancelled);
      if (res.ok) {
        syncGameDirInputs(res.path);
        finalizeDataProgress(res.verified ? 'completed' : 'reset');
      } else {
        finalizeDataProgress(cancelled ? 'paused' : 'reset');
        if (!cancelled && res.verified?.verifiedOk > 0) {
          syncGameDirInputs(res.path);
          const adv = document.getElementById('advanced-download-tools');
          if (adv) adv.open = true;
        }
      }
      const needsUpdate = Boolean(res.verified?.updateRequired);
      showDataOutcomeLocalized(res.ok, res.messageEn, res.messageAr, {
        offerUpdate: needsUpdate,
        offerHelp: !res.ok && !cancelled && !needsUpdate,
        infoOnly: cancelled
      });
    } catch (err) {
      finalizeDataProgress('reset');
      showDataOutcomeKey(false, friendlyErrorKey(err), {}, { offerHelp: true });
    } finally {
      setBusy(false);
    }
  });

  document.getElementById('btn-launch-port').addEventListener('click', async () => {
    const btn = document.getElementById('btn-launch-port');
    if (btn.disabled) return;
    btn.disabled = true;
    setStatusKey('finish-status', 'finish-status-text', 'launchingPort', {}, 'ok');
    try {
      await invoke('finalize_port_config', {
        language: state.lang,
        gamePath: state.gameDataDir,
        launchNow: true,
        portDir: state.portDir || null
      });
      setStatusKey('finish-status', 'finish-status-text', 'portLaunchedOk', {}, 'ok');
      setTimeout(() => {
        btn.disabled = false;
      }, 2500);
    } catch (err) {
      btn.disabled = false;
      setStatusKey('finish-status', 'finish-status-text', friendlyErrorKey(err), {}, 'error');
    }
  });

  listen('port-install-progress', (evt) => {
    if (!state.busy) return;
    const p = evt.payload;
    if (!p) return;
    setPortProgressStage(portStageKeyFor(p.stage), p.stage);
    if (p.totalBytes > 0) {
      const pct = Math.min(100, Math.round((p.bytesDownloaded / p.totalBytes) * 100));
      setProgress('port-progress-bar', pct);
      document.getElementById('port-progress-pct').textContent = `${pct}%`;
    } else if (p.stage === 'done') {
      setProgress('port-progress-bar', 100);
      document.getElementById('port-progress-pct').textContent = '100%';
    } else {
      setProgress('port-progress-bar', null);
      document.getElementById('port-progress-pct').textContent = '…';
    }
  });

  listen('game-download-progress', (evt) => {
    if (!state.busy) return;
    const p = evt.payload;
    if (!p) return;
    if (p.stage === 'paused') {
      setDataProgressLabel('pausedLabel');
      return;
    }
    if (p.totalBytes > 0) {
      const pct = Math.min(100, Math.round((p.bytesDone / p.totalBytes) * 100));
      setProgress('data-progress-bar', pct);
      document.getElementById('data-progress-pct').textContent = `${pct}%`;
      const doneGb = (p.bytesDone / 1024 ** 3).toFixed(2);
      const totalGb = (p.totalBytes / 1024 ** 3).toFixed(2);
      const stageKey =
        p.stage === 'verifying'
          ? 'verifyingStage'
          : p.stage === 'importing'
            ? 'importingStage'
            : p.stage === 'done'
              ? 'downloadDone'
              : 'downloadingStage';
      setDataProgressLabel(stageKey, {
        done: doneGb,
        total: totalGb
      });
    } else {
      setProgress('data-progress-bar', null);
    }
  });

  bootstrap().catch((err) => {
    console.error('[dukkangames-launcher bootstrap]', err);
    const hasLocales = Boolean(state.locales?.en?.errBootstrap);
    if (hasLocales) {
      setStatusKey('welcome-status', 'welcome-status-text', 'errBootstrap', {}, 'error');
    } else {
      applyStatusToDom(
        'welcome-status',
        'welcome-status-text',
        'Setup could not finish loading cleanly. Please reopen DukkanGamesLauncher.exe.',
        'error'
      );
    }
  });
})();
