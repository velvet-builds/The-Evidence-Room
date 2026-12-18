(() => {
  const STORAGE_KEY = 'evidenceRoomActiveCaseId';
  const CLIENT_ID_KEY = 'evidenceRoomClientId';
  const ACCESS_CODE_KEY = 'evidenceRoomAccessCode';

  const state = {
    activeCase: null,
    stagedFiles: [],
    archiveFilter: 'all',
    busy: false,
    standaloneMode: window.location.protocol === 'file:'
  };

  function getClientId() {
    let id = localStorage.getItem(CLIENT_ID_KEY);
    if (!id || !/^[a-zA-Z0-9_-]{8,64}$/.test(id)) {
      const rand = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID().replace(/-/g, '')
        : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
      id = `stu_${rand}`;
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  }

  function getStoredAccessCode() {
    return localStorage.getItem(ACCESS_CODE_KEY) || '';
  }

  async function apiFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('X-Client-Id', getClientId());
    const code = getStoredAccessCode();
    if (code) headers.set('X-Access-Code', code);
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      showAccessGate('Please enter the valid Bureau Passcode.');
    }
    return res;
  }

  function showAccessGate(errMsg = '') {
    const modal = $('#access-gate-modal');
    const errEl = $('#access-gate-error');
    if (errMsg) {
      errEl.textContent = errMsg;
      errEl.style.display = 'block';
    } else {
      errEl.style.display = 'none';
    }
    modal.style.display = 'grid';
  }

  function getBrowserEngine() {
    if (!window.EvidenceEngine) {
      throw new Error('Standalone browser engine failed to load.');
    }
    return window.EvidenceEngine;
  }

  // DOM helpers
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(title, message) {
    const stack = $('#toast-stack');
    const el = document.createElement('div');
    el.className = 'toast';
    el.innerHTML = `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span>`;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 220);
    }, 4400);
  }

  function askConfirm(title, message) {
    return new Promise((resolve) => {
      $('#confirm-title').textContent = title;
      $('#confirm-message').textContent = message;
      $('#confirm-modal').style.display = 'grid';

      const cleanup = (result) => {
        $('#confirm-modal').style.display = 'none';
        $('#confirm-ok').onclick = null;
        $('#confirm-cancel').onclick = null;
        resolve(result);
      };
      $('#confirm-ok').onclick = () => cleanup(true);
      $('#confirm-cancel').onclick = () => cleanup(false);
    });
  }

  // NAVIGATION
  function navigateTo(screenId) {
    $$('.screen').forEach(s => s.classList.remove('active'));
    const target = $(`#screen-${screenId}`);
    if (target) target.classList.add('active');

    $$('.nav-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.screen === screenId);
    });

    $('#sidebar').classList.remove('open');

    if (screenId === 'suspect-board') {
      requestAnimationFrame(() => drawRedStrings());
    }
    if (screenId === 'hq') {
      loadSavedCasesList();
    }
  }

  // HEALTH & SAVED CASES
  async function checkHealth() {
    const pill = $('#provider-status');
    const settingsBtn = $('#btn-ai-settings');
    const banner = $('#standalone-key-banner');

    if (!state.standaloneMode) {
      try {
        const res = await apiFetch('/api/health');
        if (!res.ok) throw new Error('Server error');
        const data = await res.json();
        settingsBtn.style.display = 'none';
        banner.style.display = 'none';
        if (data.providerConfigured) {
          pill.textContent = `Bureau AI: ${data.providerName}`;
          pill.className = 'provider-pill ok';
        } else {
          pill.textContent = 'Bureau AI Key Missing (.env)';
          pill.className = 'provider-pill err';
        }
        if (data.accessCodeRequired && !data.authorized) {
          showAccessGate('');
        } else {
          $('#access-gate-modal').style.display = 'none';
        }
        return data;
      } catch (_) {
        state.standaloneMode = true;
      }
    }

    // Standalone Browser Mode
    const data = getBrowserEngine().health();
    settingsBtn.style.display = 'block';
    if (data.providerConfigured) {
      pill.textContent = `Bureau AI: ${data.providerName}`;
      pill.className = 'provider-pill ok';
      banner.style.display = 'none';
    } else {
      pill.textContent = 'Browser Mode: Add AI Key';
      pill.className = 'provider-pill err';
      banner.style.display = 'block';
    }
  }

  function openAISettingsModal() {
    const cfg = getBrowserEngine().getAIConfig();
    $('#ai-provider-select').value = cfg.provider || 'gemini';
    $('#ai-api-key-input').value = cfg.apiKey || '';
    $('#ai-model-input').value = cfg.model || '';
    $('#ai-baseurl-input').value = cfg.baseUrl || '';
    syncAIModalFields();
    $('#ai-settings-modal').style.display = 'grid';
  }

  function syncAIModalFields() {
    const prov = $('#ai-provider-select').value;
    const modelInput = $('#ai-model-input');
    const baseGroup = $('#ai-baseurl-group');
    if (prov === 'gemini') {
      modelInput.placeholder = 'gemini-2.5-flash';
      baseGroup.style.display = 'none';
    } else if (prov === 'openai') {
      modelInput.placeholder = 'gpt-4o-mini';
      baseGroup.style.display = 'block';
    } else {
      modelInput.placeholder = 'claude-3-5-sonnet-latest';
      baseGroup.style.display = 'none';
    }
  }

  async function loadSavedCasesList() {
    try {
      const data = state.standaloneMode
        ? getBrowserEngine().listCases()
        : await (await apiFetch('/api/cases')).json();
      const listEl = $('#saved-cases-list');
      const cases = data.cases || [];
      $('#saved-count-tag').textContent = `${cases.length} FILE${cases.length === 1 ? '' : 'S'}`;

      if (cases.length === 0) {
        listEl.innerHTML = '<p class="muted-empty">No closed or active dossiers found yet. Upload notes to begin.</p>';
        return;
      }

      listEl.innerHTML = cases.map(c => `
        <div class="saved-case-row">
          <div>
            <h4>${escapeHtml(c.caseTitle)}</h4>
            <div class="saved-case-meta">
              ${escapeHtml(c.caseCode)} · ${escapeHtml(c.subject)} · ${c.completionPct}% · Acc ${c.accuracy}% · ${c.status.toUpperCase()}
            </div>
          </div>
          <div class="saved-case-btns">
            <button class="btn-secondary btn-open-saved" data-id="${escapeHtml(c.id)}">Open</button>
            <button class="btn-ghost-sm danger btn-del-saved" data-id="${escapeHtml(c.id)}" title="Delete Case">✕</button>
          </div>
        </div>
      `).join('');

      $$('.btn-open-saved').forEach(btn => {
        btn.onclick = () => openExistingCase(btn.dataset.id);
      });
      $$('.btn-del-saved').forEach(btn => {
        btn.onclick = async () => {
          const ok = await askConfirm('Delete Case Dossier?', 'This permanently removes the saved investigation file.');
          if (!ok) return;
          if (state.standaloneMode) {
            getBrowserEngine().deleteCase(btn.dataset.id);
          } else {
            await apiFetch(`/api/cases/${btn.dataset.id}`, { method: 'DELETE' });
          }
          if (state.activeCase?.id === btn.dataset.id) {
            state.activeCase = null;
            localStorage.removeItem(STORAGE_KEY);
            syncCaseUI();
          }
          loadSavedCasesList();
        };
      });
    } catch (_) {
      $('#saved-cases-list').innerHTML = '<p class="muted-empty">Unable to reach case archive.</p>';
    }
  }

  async function openExistingCase(caseId, targetScreen = 'interrogation') {
    try {
      let data;
      if (state.standaloneMode) {
        data = getBrowserEngine().getCase(caseId);
      } else {
        const res = await apiFetch(`/api/cases/${caseId}`);
        if (!res.ok) throw new Error('Case not found');
        data = await res.json();
      }
      state.activeCase = data.caseData;
      localStorage.setItem(STORAGE_KEY, state.activeCase.id);
      syncCaseUI();
      navigateTo(state.activeCase.status === 'solved' ? 'report' : targetScreen);
    } catch (_) {
      localStorage.removeItem(STORAGE_KEY);
      syncCaseUI();
    }
  }

  // FILE UPLOAD STAGING
  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function addFiles(fileList) {
    const allowed = ['.pdf', '.docx', '.txt', '.md', '.png', '.jpg', '.jpeg', '.webp'];
    const errBox = $('#upload-error-box');
    errBox.style.display = 'none';

    for (const file of fileList) {
      const ext = '.' + (file.name.split('.').pop() || '').toLowerCase();
      if (!allowed.includes(ext)) {
        errBox.textContent = `Unsupported file "${file.name}". Allowed: PDF, DOCX, TXT, PNG, JPG, WEBP.`;
        errBox.style.display = 'block';
        continue;
      }
      if (state.stagedFiles.length >= 12) {
        errBox.textContent = 'Maximum of 12 files per investigation.';
        errBox.style.display = 'block';
        break;
      }
      const duplicate = state.stagedFiles.some(f => f.name === file.name && f.size === file.size);
      if (!duplicate) state.stagedFiles.push(file);
    }
    renderStagedFiles();
  }

  function renderStagedFiles() {
    const list = $('#staged-files-list');
    $('#staged-count').textContent = state.stagedFiles.length;
    $('#btn-analyze-upload').disabled = state.stagedFiles.length === 0 || state.busy;

    if (state.stagedFiles.length === 0) {
      list.innerHTML = '<li class="muted-empty">No files staged yet.</li>';
      return;
    }

    list.innerHTML = state.stagedFiles.map((f, idx) => `
      <li class="staged-file-item">
        <span>${escapeHtml(f.name)} <small style="color:var(--text-muted)">(${formatBytes(f.size)})</small></span>
        <button type="button" class="remove-file-btn" data-idx="${idx}" aria-label="Remove">×</button>
      </li>
    `).join('');

    $$('.remove-file-btn').forEach(btn => {
      btn.onclick = () => {
        state.stagedFiles.splice(Number(btn.dataset.idx), 1);
        renderStagedFiles();
      };
    });
  }

  // CASE CREATION PIPELINE (3 REAL ASYNC STAGES)
  function setCreationStep(stepNum, status, label) {
    const el = $(`#c-step-${stepNum}`);
    el.classList.remove('running', 'done', 'failed');
    if (status) el.classList.add(status);
    el.querySelector('.step-state').textContent = label;
  }

  function appendCreationLog(text) {
    const box = $('#creation-log-lines');
    if (box.querySelector('.muted-empty')) box.innerHTML = '';
    const line = document.createElement('div');
    line.textContent = `[${new Date().toLocaleTimeString()}] ${text}`;
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }

  async function startCaseCreationPipeline() {
    if (state.stagedFiles.length === 0 || state.busy) return;
    state.busy = true;
    $('#upload-error-box').style.display = 'none';
    $('#creation-error-actions').style.display = 'none';
    $('#creation-log-lines').innerHTML = '';
    setCreationStep(1, 'running', 'READING...');
    setCreationStep(2, '', 'PENDING');
    setCreationStep(3, '', 'PENDING');

    navigateTo('creation');

    try {
      const subjectHint = $('#subject-hint').value.trim();
      const examFocus = $('#exam-focus').value.trim();

      // STAGE 1: Extract notes
      appendCreationLog(`Reading ${state.stagedFiles.length} evidence file(s) at Intake Desk...`);
      let extData;
      if (state.standaloneMode) {
        extData = await getBrowserEngine().extractNotes(state.stagedFiles, subjectHint, examFocus);
      } else {
        const formData = new FormData();
        state.stagedFiles.forEach(f => formData.append('notes', f));
        formData.append('subjectHint', subjectHint);
        formData.append('examFocus', examFocus);

        const extRes = await apiFetch('/api/cases/extract', { method: 'POST', body: formData });
        extData = await extRes.json();
        if (!extRes.ok) throw new Error(extData.error || 'Extraction failed');
      }

      setCreationStep(1, 'done', 'COMPLETE');
      appendCreationLog(`Extracted ${extData.totalTextPages} text page(s), ${extData.totalImages} image(s), ${extData.totalScannedPdfs} PDF(s).`);
      (extData.warnings || []).forEach(w => appendCreationLog(`WARNING: ${w}`));

      // STAGE 2: Note Analysis Engine
      setCreationStep(2, 'running', 'ANALYZING...');
      appendCreationLog('Note Analysis Engine reading material page by page...');
      let knowData;
      if (state.standaloneMode) {
        knowData = await getBrowserEngine().buildKnowledge(extData.extractionId);
      } else {
        const knowRes = await apiFetch('/api/cases/build-knowledge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ extractionId: extData.extractionId })
        });
        knowData = await knowRes.json();
        if (!knowRes.ok) throw new Error(knowData.error || 'Knowledge analysis failed');
      }

      setCreationStep(2, 'done', 'COMPLETE');
      const s = knowData.extractedStats;
      appendCreationLog(`Detected: ${knowData.subject} — ${knowData.chapterTitle}.`);
      appendCreationLog(`Catalogued ${s.facts} facts, ${s.definitions} definitions, ${s.concepts} concepts, ${s.formulas} formulas, ${s.examPoints} exam points.`);

      // STAGE 3: Mystery Conversion Engine
      setCreationStep(3, 'running', 'CONSTRUCTING...');
      appendCreationLog('Casting academic concepts into suspects, motives, contradictions, and Level 1–5 leads...');
      let mysData;
      if (state.standaloneMode) {
        mysData = await getBrowserEngine().buildMystery(extData.extractionId);
      } else {
        const mysRes = await apiFetch('/api/cases/build-mystery', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ extractionId: extData.extractionId })
        });
        mysData = await mysRes.json();
        if (!mysRes.ok) throw new Error(mysData.error || 'Mystery construction failed');
      }

      setCreationStep(3, 'done', 'CASE OPENED');
      appendCreationLog(`Case "${mysData.caseData.mystery.caseTitle}" sealed and ready.`);

      state.activeCase = mysData.caseData;
      state.stagedFiles = [];
      renderStagedFiles();
      localStorage.setItem(STORAGE_KEY, state.activeCase.id);
      syncCaseUI();

      setTimeout(() => {
        navigateTo('crime-scene');
        showToast('CASE OPENED', state.activeCase.mystery.caseTitle);
      }, 650);
    } catch (err) {
      appendCreationLog(`ERROR: ${err.message}`);
      const runningStep = [1, 2, 3].find(n => $(`#c-step-${n}`).classList.contains('running')) || 1;
      setCreationStep(runningStep, 'failed', 'FAILED');
      $('#creation-error-actions').style.display = 'block';
    } finally {
      state.busy = false;
      renderStagedFiles();
    }
  }

  // MASTER UI SYNC
  function syncCaseUI() {
    const c = state.activeCase;
    const hasCase = Boolean(c);

    $$('.nav-btn.case-dep').forEach(btn => { btn.disabled = !hasCase; });
    $('#btn-reset-case-sidebar').disabled = !hasCase;
    $('#btn-hq-resume').style.display = hasCase ? 'inline-block' : 'none';

    if (!hasCase) {
      $('#topbar-case-info').innerHTML = `
        <span class="stamp-mini">NO ACTIVE CASE</span>
        <span class="topbar-title">Upload your notes to open a classified investigation</span>
      `;
      $('#topbar-metrics').style.display = 'none';
      return;
    }

    const m = c.mystery;
    const p = c.progress;
    const unlockedEvCount = m.evidence.filter(e => e.unlocked).length;

    $('#topbar-case-info').innerHTML = `
      <span class="stamp-mini">${escapeHtml(m.caseCode || 'CASE')}</span>
      <span class="topbar-title">${escapeHtml(m.caseTitle)} — <em>${escapeHtml(c.chapterMeta.subject)}</em></span>
    `;
    $('#topbar-metrics').style.display = 'flex';
    $('#top-accuracy').textContent = `${p.accuracy}%`;
    $('#top-evidence').textContent = `${unlockedEvCount}/${m.totalEvidenceCount}`;
    $('#top-progress').textContent = `${p.completionPct}%`;

    renderCrimeScene();
    renderSuspectBoard();
    renderInterrogation();
    renderArchive();
    renderCaseReport();
  }

  function renderCrimeScene() {
    const c = state.activeCase;
    const m = c.mystery;
    $('#cs-case-code').textContent = `${m.caseCode || 'CASE FILE'} // ${c.chapterMeta.subject.toUpperCase()}`;
    $('#cs-case-title').textContent = m.caseTitle;
    $('#cs-setting').textContent = `SETTING: ${m.setting}`;
    $('#cs-brief').textContent = m.incidentBrief;

    const unlockedSuspects = m.suspects.filter(s => s.unlocked).length;
    $('#cs-meta-row').innerHTML = `
      <span>Suspects Unlocked: ${unlockedSuspects}/${m.totalSuspectCount}</span>
      <span>Evidence Collected: ${m.evidence.filter(e => e.unlocked).length}/${m.totalEvidenceCount}</span>
      <span>Hidden Links Found: ${m.connections.length}/${m.totalConnectionsCount}</span>
    `;

    $('#cs-locations-grid').innerHTML = (m.locations || []).map(loc => `
      <div class="location-card">
        <h4>${escapeHtml(loc.name)}</h4>
        <p>${escapeHtml(loc.description)}</p>
        <div class="location-clue">Clue Trace: ${escapeHtml(loc.clueNote)}</div>
      </div>
    `).join('');

    const unlockedEv = m.evidence.filter(e => e.unlocked);
    $('#cs-initial-evidence').innerHTML = unlockedEv.map(ev => renderEvidenceCardHtml(ev)).join('');
  }

  function renderEvidenceCardHtml(ev) {
    if (!ev.unlocked) {
      return `
        <div class="evidence-card locked">
          <span class="ev-cat">SEALED EVIDENCE</span>
          <h4>${escapeHtml(ev.title)}</h4>
          <p>Answer interrogation leads to unseal this evidence item.</p>
        </div>
      `;
    }
    return `
      <div class="evidence-card">
        <span class="ev-cat">${escapeHtml(ev.category)}</span>
        <h4>${escapeHtml(ev.title)}</h4>
        <p>${escapeHtml(ev.summary)}</p>
        ${ev.hiddenMessage ? `<div class="ev-hidden-msg"><strong>Decoded Note:</strong> ${escapeHtml(ev.hiddenMessage)}</div>` : ''}
        <div class="ev-academic">
          <strong>Syllabus Link:</strong> ${escapeHtml(ev.academicConcept)}
          ${ev.sourceRef ? `<div><small>Source: ${escapeHtml(ev.sourceRef)}</small></div>` : ''}
        </div>
      </div>
    `;
  }

  // SUSPECT BOARD + SVG RED STRINGS
  function renderSuspectBoard() {
    const c = state.activeCase;
    const grid = $('#suspects-board-grid');

    grid.innerHTML = c.mystery.suspects.map(s => {
      if (!s.unlocked) {
        return `
          <div class="suspect-pin-card locked-suspect" data-node-id="${escapeHtml(s.id)}">
            <div class="pin-head"></div>
            <div class="suspect-role">UNIDENTIFIED PERSON OF INTEREST</div>
            <h4>${escapeHtml(s.name)}</h4>
            <p style="font-size:13px;">Continue interrogating leads to bring this suspect onto the board.</p>
          </div>
        `;
      }
      return `
        <div class="suspect-pin-card" data-suspect-id="${escapeHtml(s.id)}" data-node-id="${escapeHtml(s.id)}">
          <div class="pin-head"></div>
          <div class="suspect-role">${escapeHtml(s.role)}</div>
          <h4>${escapeHtml(s.name)}</h4>
          <div class="suspect-concept-pill">Concept: ${escapeHtml(s.conceptRepresented)}</div>
          <p style="font-size:13px; margin:0;">"${escapeHtml(s.statement.slice(0, 110))}${s.statement.length > 110 ? '...' : ''}"</p>
          ${s.contradictionClue ? `<span class="contradiction-badge">CONTRADICTION FLAGGED</span>` : ''}
          ${s.isCulprit ? `<span class="contradiction-badge" style="background:#1d6b42;">CULPRIT IDENTIFIED</span>` : ''}
        </div>
      `;
    }).join('');

    $$('.suspect-pin-card[data-suspect-id]').forEach(card => {
      card.onclick = () => openSuspectModal(card.dataset.suspectId);
    });

    const connBox = $('#board-connections-list');
    if (c.mystery.connections.length === 0) {
      connBox.innerHTML = '<p class="muted-empty">No hidden red-string connections uncovered yet. Progress to Level 3+ leads to link distant clues.</p>';
    } else {
      connBox.innerHTML = c.mystery.connections.map(conn => `
        <div class="connection-note">
          <h5>${escapeHtml(conn.conceptA)} ↔ ${escapeHtml(conn.conceptB)}</h5>
          <p style="font-size:13px; margin:0 0 6px;">${escapeHtml(conn.mysteryClue)}</p>
          <p style="font-size:12.5px; color:var(--text-muted); margin:0;"><strong>Academic Link:</strong> ${escapeHtml(conn.academicExplanation)}</p>
        </div>
      `).join('');
    }

    requestAnimationFrame(() => drawRedStrings());
  }

  function drawRedStrings() {
    const svg = $('#red-strings-svg');
    const wrapper = $('#corkboard-wrapper');
    if (!svg || !wrapper || !state.activeCase) return;

    const wrapRect = wrapper.getBoundingClientRect();
    if (wrapRect.width === 0) return;

    svg.setAttribute('viewBox', `0 0 ${wrapRect.width} ${wrapRect.height}`);
    svg.innerHTML = '';

    const connections = state.activeCase.mystery.connections || [];
    connections.forEach((conn, idx) => {
      const elA = wrapper.querySelector(`[data-node-id="${conn.fromId}"]`);
      const elB = wrapper.querySelector(`[data-node-id="${conn.toId}"]`);
      if (!elA || !elB) return;

      const rA = elA.getBoundingClientRect();
      const rB = elB.getBoundingClientRect();

      const x1 = rA.left - wrapRect.left + rA.width / 2;
      const y1 = rA.top - wrapRect.top + 10;
      const x2 = rB.left - wrapRect.left + rB.width / 2;
      const y2 = rB.top - wrapRect.top + 10;

      const midX = (x1 + x2) / 2;
      const sag = 34 + (idx % 3) * 16;
      const midY = Math.max(y1, y2) + sag;

      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', `M ${x1} ${y1} Q ${midX} ${midY} ${x2} ${y2}`);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', '#d1343f');
      path.setAttribute('stroke-width', '2.5');
      path.setAttribute('stroke-opacity', '0.88');
      svg.appendChild(path);
    });
  }

  function openSuspectModal(suspectId) {
    const s = state.activeCase.mystery.suspects.find(x => x.id === suspectId);
    if (!s || !s.unlocked) return;

    $('#modal-suspect-status').textContent = s.isCulprit ? 'CONFIRMED CULPRIT' : 'SUSPECT DOSSIER';
    $('#modal-suspect-name').textContent = s.name;
    $('#modal-suspect-role').textContent = s.role;
    $('#modal-suspect-concept').textContent = `Syllabus Representation: ${s.conceptRepresented}`;
    $('#modal-suspect-alibi').textContent = s.alibi;
    $('#modal-suspect-motive').textContent = s.motive;
    $('#modal-suspect-statement').textContent = `"${s.statement}"`;

    if (s.contradictionClue) {
      $('#modal-suspect-contradiction-wrap').style.display = 'block';
      $('#modal-suspect-contradiction').textContent = s.contradictionClue;
    } else {
      $('#modal-suspect-contradiction-wrap').style.display = 'none';
    }

    $('#suspect-modal').style.display = 'grid';
  }

  // INTERROGATION ROOM
  function renderInterrogation() {
    const c = state.activeCase;
    const inter = c.interrogation;
    const p = c.progress;

    // Telemetry
    $('#int-progress-fill').style.width = `${p.completionPct}%`;
    $('#stat-correct').textContent = p.correctCount;
    $('#stat-incorrect').textContent = p.incorrectCount;
    $('#stat-accuracy').textContent = `${p.accuracy}%`;

    $('#mastered-topics-list').innerHTML = p.topicsMastered.length
      ? p.topicsMastered.map(t => `<li>${escapeHtml(t)}</li>`).join('')
      : '<li class="muted-empty">Answer leads on your first attempt to master topics.</li>';

    $('#revision-topics-list').innerHTML = p.topicsNeedingRevision.length
      ? p.topicsNeedingRevision.map(t => `<li>${escapeHtml(t)}</li>`).join('')
      : '<li class="muted-empty">No flagged concepts yet.</li>';

    // Dialogue Feed
    const feed = $('#dialogue-feed');
    feed.innerHTML = inter.history.map(item => {
      if (item.role === 'detective') {
        return `
          <div class="msg-bubble msg-detective">
            <span class="msg-role">YOU (DETECTIVE)</span>
            <div>${escapeHtml(item.text)}</div>
          </div>
        `;
      }
      const cls = item.type ? `type-${item.type}` : '';
      let extraHtml = '';
      if (item.academicExplanation) {
        extraHtml += `<div class="msg-extra-box"><strong>Case File Note:</strong> ${escapeHtml(item.academicExplanation)}</div>`;
      }
      if (item.hint) {
        extraHtml += `<div class="msg-extra-box"><strong>Inspector's Hint (Attempt ${item.attemptNumber}):</strong> ${escapeHtml(item.hint)}</div>`;
      }
      if (item.unlockedSummary && item.unlockedSummary.length) {
        extraHtml += `<div class="msg-unlocks">${item.unlockedSummary.map(u => `<span class="unlock-chip">${escapeHtml(u)}</span>`).join('')}</div>`;
      }
      return `
        <div class="msg-bubble msg-inspector ${cls}">
          <span class="msg-role">CHIEF INSPECTOR ${item.levelLabel ? `· ${escapeHtml(item.levelLabel)}` : ''}</span>
          <div>${escapeHtml(item.text)}</div>
          ${extraHtml}
        </div>
      `;
    }).join('');
    feed.scrollTop = feed.scrollHeight;

    // Mode switching: active question vs final investigation vs solved
    const composer = $('#interrogation-composer');
    const finalBox = $('#final-investigation-box');
    const solvedBox = $('#int-solved-banner');

    composer.style.display = 'none';
    finalBox.style.display = 'none';
    solvedBox.style.display = 'none';

    if (c.status === 'active' && inter.currentQuestion) {
      const q = inter.currentQuestion;
      $('#int-level-badge').textContent = q.levelLabel.toUpperCase();
      $('#int-suspect-tag').textContent = `Lead: ${q.suspectName} · ${q.locationName}`;
      $('#active-question-text').textContent = q.prompt;
      $('#btn-reveal-explanation').style.display = q.canRevealExplanation ? 'inline-block' : 'none';
      composer.style.display = 'block';
    } else if (c.status === 'final_unlocked') {
      $('#int-level-badge').textContent = 'FINAL INVESTIGATION';
      $('#int-suspect-tag').textContent = 'All Leads Interrogated';
      const select = $('#final-culprit-select');
      select.innerHTML = c.mystery.suspects.map(s => `
        <option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} — (${escapeHtml(s.conceptRepresented)})</option>
      `).join('');
      finalBox.style.display = 'block';
    } else if (c.status === 'solved') {
      $('#int-level-badge').textContent = 'CASE CLOSED';
      $('#int-suspect-tag').textContent = 'Verdict Archived';
      solvedBox.style.display = 'block';
    }
  }

  async function submitInterrogationAnswer() {
    if (state.busy || !state.activeCase) return;
    const input = $('#answer-input');
    const answer = input.value.trim();
    if (!answer) return;

    state.busy = true;
    $('#btn-submit-answer').disabled = true;
    $('#btn-submit-answer').textContent = 'Examining Evidence...';

    try {
      let data;
      if (state.standaloneMode) {
        data = await getBrowserEngine().interrogate(state.activeCase.id, answer);
      } else {
        const res = await apiFetch(`/api/cases/${state.activeCase.id}/interrogate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ answer })
        });
        data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Submission failed');
      }

      input.value = '';
      state.activeCase = data.caseData;
      syncCaseUI();

      if (data.correct && data.unlocked) {
        data.unlocked.evidence.forEach(ev => showToast('NEW EVIDENCE UNLOCKED', ev.title));
        data.unlocked.suspects.forEach(s => showToast('SUSPECT BROUGHT IN', `${s.name} (${s.conceptRepresented})`));
        data.unlocked.witnesses.forEach(w => showToast('WITNESS LOCATED', w.name));
        data.unlocked.connections.forEach(conn => showToast('RED-STRING CONNECTION', `${conn.conceptA} ↔ ${conn.conceptB}`));
      }
    } catch (err) {
      showToast('INTERROGATION ERROR', err.message);
    } finally {
      state.busy = false;
      $('#btn-submit-answer').disabled = false;
      $('#btn-submit-answer').textContent = 'Submit Deduction';
    }
  }

  async function requestRevealExplanation() {
    if (state.busy || !state.activeCase) return;
    const ok = await askConfirm(
      'Open Sealed Archive Explanation?',
      'This reveals the exact note-grounded answer for this lead, logs the topic for revision, and advances to the next lead.'
    );
    if (!ok) return;

    state.busy = true;
    try {
      let data;
      if (state.standaloneMode) {
        data = getBrowserEngine().revealExplanation(state.activeCase.id);
      } else {
        const res = await apiFetch(`/api/cases/${state.activeCase.id}/reveal-explanation`, { method: 'POST' });
        data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to reveal');
      }
      state.activeCase = data.caseData;
      syncCaseUI();
    } catch (err) {
      showToast('ERROR', err.message);
    } finally {
      state.busy = false;
    }
  }

  async function submitFinalVerdict() {
    if (state.busy || !state.activeCase) return;
    const culpritId = $('#final-culprit-select').value;
    const reasoning = $('#final-reasoning-input').value.trim();
    const alertEl = $('#final-feedback-alert');
    alertEl.style.display = 'none';

    if (reasoning.length < 20) {
      alertEl.textContent = 'Provide a fuller explanation connecting the contradictions and syllabus concepts before delivering your verdict.';
      alertEl.style.display = 'block';
      return;
    }

    state.busy = true;
    $('#btn-submit-final').disabled = true;
    $('#btn-submit-final').textContent = 'Tribunal Evaluating Reasoning...';

    try {
      let data;
      if (state.standaloneMode) {
        data = await getBrowserEngine().finalInvestigation(state.activeCase.id, culpritId, reasoning);
      } else {
        const res = await apiFetch(`/api/cases/${state.activeCase.id}/final-investigation`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ culpritId, reasoning })
        });
        data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Evaluation failed');
      }

      state.activeCase = data.caseData;
      syncCaseUI();

      if (!data.solved) {
        alertEl.innerHTML = `<strong>Tribunal Challenge:</strong> ${escapeHtml(data.feedback)}${
          data.missedPoints?.length ? `<br/><small>Overlooked leads: ${escapeHtml(data.missedPoints.join('; '))}</small>` : ''
        }`;
        alertEl.style.display = 'block';
      } else {
        showToast('CASE CLOSED', 'Final Case Report is now unsealed.');
        navigateTo('report');
      }
    } catch (err) {
      alertEl.textContent = err.message;
      alertEl.style.display = 'block';
    } finally {
      state.busy = false;
      $('#btn-submit-final').disabled = false;
      $('#btn-submit-final').textContent = 'Deliver Final Verdict';
    }
  }

  // EVIDENCE ARCHIVE
  function renderArchive() {
    const c = state.activeCase;
    const m = c.mystery;
    const f = state.archiveFilter;
    const items = [];

    if (f === 'all' || f === 'evidence') {
      m.evidence.forEach(ev => items.push(renderEvidenceCardHtml(ev)));
    }
    if (f === 'all' || f === 'witnesses') {
      m.witnesses.forEach(w => {
        if (!w.unlocked) {
          items.push(`
            <div class="evidence-card locked">
              <span class="ev-cat">WITNESS UNLOCATED</span>
              <h4>${escapeHtml(w.name)}</h4>
              <p>Continue interrogating leads to obtain this witness statement.</p>
            </div>
          `);
        } else {
          items.push(`
            <div class="evidence-card">
              <span class="ev-cat">WITNESS TESTIMONY · ${escapeHtml(w.role)}</span>
              <h4>${escapeHtml(w.name)}</h4>
              <p>"${escapeHtml(w.statement)}"</p>
              <div class="ev-academic"><strong>Academic Link:</strong> ${escapeHtml(w.conceptLink)}</div>
            </div>
          `);
        }
      });
    }
    if (f === 'all' || f === 'connections') {
      m.connections.forEach(conn => {
        items.push(`
          <div class="evidence-card">
            <span class="ev-cat">HIDDEN CONNECTION DISCOVERED</span>
            <h4>${escapeHtml(conn.conceptA)} ↔ ${escapeHtml(conn.conceptB)}</h4>
            <p>${escapeHtml(conn.mysteryClue)}</p>
            <div class="ev-academic"><strong>Syllabus Mechanism:</strong> ${escapeHtml(conn.academicExplanation)}</div>
          </div>
        `);
      });
    }

    $('#archive-grid').innerHTML = items.length
      ? items.join('')
      : '<p class="muted-empty">No unlocked records match this filter yet.</p>';
  }

  // FINAL CASE REPORT
  function renderCaseReport() {
    const c = state.activeCase;
    const lockedEl = $('#report-locked-state');
    const contentEl = $('#report-content');
    const actionsEl = $('#report-actions');

    if (c.status !== 'solved' || !c.caseReport) {
      lockedEl.style.display = 'block';
      contentEl.style.display = 'none';
      actionsEl.style.display = 'none';
      return;
    }

    lockedEl.style.display = 'none';
    contentEl.style.display = 'block';
    actionsEl.style.display = 'flex';

    const r = c.caseReport;
    const culprit = c.mystery.suspects.find(s => s.isCulprit);

    contentEl.innerHTML = `
      <div class="stamp-red">CASE CLOSED // ACCURACY ${c.progress.accuracy}%</div>
      <h2 style="font-family:var(--font-display); margin:0 0 6px;">${escapeHtml(c.mystery.caseTitle)}</h2>
      <p style="font-family:var(--font-mono); font-size:12px; color:var(--ink-muted); margin:0 0 18px;">
        Subject: ${escapeHtml(c.chapterMeta.subject)} · Chapter: ${escapeHtml(c.chapterMeta.chapterTitle)} · Culprit: ${escapeHtml(culprit?.name || 'Resolved')} (${escapeHtml(culprit?.conceptRepresented || '')})
      </p>

      <div class="report-section" style="margin-top:0; border-top:none; padding-top:0;">
        <h3>1. Mystery Resolution</h3>
        <p style="line-height:1.65;">${escapeHtml(r.mysteryResolutionEpilogue)}</p>
        <p><strong>Tribunal Assessment:</strong> ${escapeHtml(r.verdictFeedback)}</p>
      </div>

      <div class="report-section">
        <h3>2. Important Facts Learned From Your Notes</h3>
        ${(r.importantFactsLearned || []).map(f => `
          <div class="report-item-box">
            <strong>[${escapeHtml(f.category)}]</strong> ${escapeHtml(f.detail)}
            ${f.source ? `<div style="font-size:12px; color:var(--ink-muted); margin-top:4px;">Source: ${escapeHtml(f.source)}</div>` : ''}
          </div>
        `).join('')}
      </div>

      <div class="report-section">
        <h3>3. Hidden Connections Discovered</h3>
        ${(r.hiddenConnectionsSummary || []).map(conn => `
          <div class="report-item-box">
            <strong>${escapeHtml(conn.pair)}</strong>
            <div>${escapeHtml(conn.explanation)}</div>
          </div>
        `).join('')}
      </div>

      <div class="report-section">
        <h3>4. Concepts Struggled With &amp; Mistakes Reviewed</h3>
        <p><strong>Flagged Topics:</strong> ${(r.conceptsStruggledWith || []).length ? escapeHtml(r.conceptsStruggledWith.join(', ')) : 'None — strong mastery across all leads!'}</p>
        ${(r.incorrectAnswersReviewed || []).map(inc => `
          <div class="report-item-box">
            <div><strong>Lead:</strong> ${escapeHtml(inc.question)}</div>
            <div><strong>Slip:</strong> ${escapeHtml(inc.whatWentWrong)}</div>
            <div><strong>Syllabus Correction:</strong> ${escapeHtml(inc.correctExplanation)}</div>
          </div>
        `).join('')}
      </div>

      <div class="report-section">
        <h3>5. Important Examination Questions</h3>
        ${(r.importantExamQuestions || []).map((eq, i) => `
          <div class="report-item-box">
            <div><strong>Q${i + 1} (${escapeHtml(eq.marksHint || 'Exam Focus')}):</strong> ${escapeHtml(eq.question)}</div>
            <div style="margin-top:6px;"><strong>Model Answer:</strong> ${escapeHtml(eq.modelAnswer)}</div>
          </div>
        `).join('')}
      </div>

      <div class="report-section">
        <h3>6. Topics Requiring Revision</h3>
        <ul>
          ${(r.revisionChecklist || []).map(item => `<li>${escapeHtml(item)}</li>`).join('')}
        </ul>
      </div>
    `;
  }

  function exportReportMarkdown() {
    const c = state.activeCase;
    if (!c || !c.caseReport) return;
    const r = c.caseReport;
    const lines = [
      `# FINAL CASE REPORT: ${c.mystery.caseTitle}`,
      `Subject: ${c.chapterMeta.subject} | Chapter: ${c.chapterMeta.chapterTitle} | Accuracy: ${c.progress.accuracy}%`,
      '',
      `## Mystery Resolution`,
      r.mysteryResolutionEpilogue,
      '',
      `## Important Facts Learned`,
      ...(r.importantFactsLearned || []).map(f => `- **[${f.category}]** ${f.detail} (${f.source || 'Notes'})`),
      '',
      `## Hidden Connections`,
      ...(r.hiddenConnectionsSummary || []).map(x => `- **${x.pair}**: ${x.explanation}`),
      '',
      `## Incorrect Answers Reviewed`,
      ...(r.incorrectAnswersReviewed || []).map(x => `- **${x.question}**\n  - Correction: ${x.correctExplanation}`),
      '',
      `## Important Exam Questions`,
      ...(r.importantExamQuestions || []).map((q, i) => `${i + 1}. **${q.question}**\n   - *Answer:* ${q.modelAnswer}`),
      '',
      `## Revision Checklist`,
      ...(r.revisionChecklist || []).map(t => `- [ ] ${t}`)
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(c.mystery.caseCode || 'case-report').toLowerCase()}.md`;
    a.click();
  }

  // EVENT WIRING
  function bindEvents() {
    $$('.nav-btn').forEach(btn => {
      btn.onclick = () => {
        if (!btn.disabled) navigateTo(btn.dataset.screen);
      };
    });

    $('#mobile-menu-btn').onclick = () => $('#sidebar').classList.toggle('open');
    $('#btn-hq-start').onclick = () => navigateTo('upload');
    $('#btn-new-case-sidebar').onclick = () => navigateTo('upload');
    $('#btn-hq-resume').onclick = () => navigateTo(state.activeCase?.status === 'solved' ? 'report' : 'interrogation');
    $('#btn-cs-to-interrogation').onclick = () => navigateTo('interrogation');
    $('#btn-go-report').onclick = () => navigateTo('report');
    $('#btn-back-to-upload').onclick = () => navigateTo('upload');

    $('#btn-reset-case-sidebar').onclick = async () => {
      if (!state.activeCase) return;
      const ok = await askConfirm('Restart Current Investigation?', 'This resets all interrogation progress, clues, and accuracy back to Question 1 using your already analyzed notes.');
      if (!ok) return;
      let data;
      let okResp = true;
      if (state.standaloneMode) {
        data = getBrowserEngine().resetCase(state.activeCase.id);
      } else {
        const res = await apiFetch(`/api/cases/${state.activeCase.id}/reset`, { method: 'POST' });
        data = await res.json();
        okResp = res.ok;
      }
      if (okResp) {
        state.activeCase = data.caseData;
        syncCaseUI();
        navigateTo('crime-scene');
        showToast('CASE RESET', 'Investigation reopened from the beginning.');
      }
    };

    // Access Gate (Hosted Multi-Student Mode)
    async function unlockWithAccessCode() {
      const code = $('#access-gate-input').value.trim();
      const errEl = $('#access-gate-error');
      errEl.style.display = 'none';
      if (!code) {
        errEl.textContent = 'Enter a passcode.';
        errEl.style.display = 'block';
        return;
      }
      const res = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        errEl.textContent = data.error || 'Incorrect passcode.';
        errEl.style.display = 'block';
        return;
      }
      localStorage.setItem(ACCESS_CODE_KEY, code);
      $('#access-gate-modal').style.display = 'none';
      await checkHealth();
      await loadSavedCasesList();
      const savedId = localStorage.getItem(STORAGE_KEY);
      if (savedId) await openExistingCase(savedId, 'hq');
      showToast('ACCESS GRANTED', 'Welcome to The Evidence Room.');
    }

    $('#btn-access-gate-unlock').onclick = unlockWithAccessCode;
    $('#access-gate-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') unlockWithAccessCode();
    });

    // AI Key Settings (Standalone Browser Mode)
    $('#btn-ai-settings').onclick = openAISettingsModal;
    $('#btn-banner-open-key').onclick = openAISettingsModal;
    $('#ai-provider-select').onchange = syncAIModalFields;
    $('#close-ai-settings-modal').onclick = () => { $('#ai-settings-modal').style.display = 'none'; };
    $('#btn-cancel-ai-key').onclick = () => { $('#ai-settings-modal').style.display = 'none'; };
    $('#ai-settings-modal').onclick = (e) => {
      if (e.target.id === 'ai-settings-modal') $('#ai-settings-modal').style.display = 'none';
    };
    $('#btn-save-ai-key').onclick = async () => {
      getBrowserEngine().saveAIConfig({
        provider: $('#ai-provider-select').value,
        apiKey: $('#ai-api-key-input').value,
        model: $('#ai-model-input').value,
        baseUrl: $('#ai-baseurl-input').value
      });
      $('#ai-settings-modal').style.display = 'none';
      await checkHealth();
      showToast('AI KEY SAVED', 'Stored locally in your browser.');
    };
    $('#btn-clear-ai-key').onclick = async () => {
      getBrowserEngine().saveAIConfig({ provider: 'gemini', apiKey: '', model: '', baseUrl: '' });
      $('#ai-api-key-input').value = '';
      $('#ai-settings-modal').style.display = 'none';
      await checkHealth();
      showToast('AI KEY CLEARED', 'Removed from browser storage.');
    };

    // Upload drag & drop
    const dropzone = $('#dropzone');
    const fileInput = $('#file-input');
    $('#browse-btn').onclick = (e) => { e.stopPropagation(); fileInput.click(); };
    dropzone.onclick = () => fileInput.click();
    fileInput.onchange = (e) => { addFiles(e.target.files); fileInput.value = ''; };

    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      addFiles(e.dataTransfer.files);
    });

    $('#clear-files-btn').onclick = () => { state.stagedFiles = []; renderStagedFiles(); };
    $('#btn-analyze-upload').onclick = startCaseCreationPipeline;

    // Interrogation
    $('#btn-submit-answer').onclick = submitInterrogationAnswer;
    $('#answer-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        submitInterrogationAnswer();
      }
    });
    $('#btn-reveal-explanation').onclick = requestRevealExplanation;
    $('#btn-submit-final').onclick = submitFinalVerdict;

    // Archive filters
    $$('.pill-btn').forEach(btn => {
      btn.onclick = () => {
        $$('.pill-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.archiveFilter = btn.dataset.filter;
        renderArchive();
      };
    });

    // Modals & Reports
    $('#close-suspect-modal').onclick = () => { $('#suspect-modal').style.display = 'none'; };
    $('#suspect-modal').onclick = (e) => {
      if (e.target.id === 'suspect-modal') $('#suspect-modal').style.display = 'none';
    };
    $('#btn-print-report').onclick = () => window.print();
    $('#btn-export-md').onclick = exportReportMarkdown;

    window.addEventListener('resize', () => {
      if ($('#screen-suspect-board').classList.contains('active')) {
        drawRedStrings();
      }
    });
  }

  // INIT
  async function init() {
    bindEvents();
    const health = await checkHealth();
    if (!state.standaloneMode && health && health.accessCodeRequired && !health.authorized) {
      syncCaseUI();
      return;
    }
    await loadSavedCasesList();

    const savedId = localStorage.getItem(STORAGE_KEY);
    if (savedId) {
      await openExistingCase(savedId, 'hq');
    } else {
      syncCaseUI();
    }
  }

  init();
})();
