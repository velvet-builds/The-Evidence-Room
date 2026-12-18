// Standalone browser engine for THE EVIDENCE ROOM (zero-install mode when no Node.js server is running)
window.EvidenceEngine = (() => {
  const CASES_STORAGE_KEY = 'evidenceRoomCasesDB';
  const AI_CONFIG_KEY = 'evidenceRoomAIConfig';
  const pendingExtractions = new Map();

  function getAIConfig() {
    try {
      const raw = localStorage.getItem(AI_CONFIG_KEY);
      if (!raw) return { provider: 'gemini', apiKey: '', model: 'gemini-2.5-flash', baseUrl: '' };
      const parsed = JSON.parse(raw);
      return {
        provider: parsed.provider || 'gemini',
        apiKey: (parsed.apiKey || '').trim(),
        model: (parsed.model || '').trim(),
        baseUrl: (parsed.baseUrl || '').trim()
      };
    } catch (_) {
      return { provider: 'gemini', apiKey: '', model: 'gemini-2.5-flash', baseUrl: '' };
    }
  }

  function saveAIConfig(cfg) {
    localStorage.setItem(AI_CONFIG_KEY, JSON.stringify({
      provider: cfg.provider || 'gemini',
      apiKey: (cfg.apiKey || '').trim(),
      model: (cfg.model || '').trim(),
      baseUrl: (cfg.baseUrl || '').trim()
    }));
  }

  function getProviderMeta() {
    const cfg = getAIConfig();
    if (!cfg.apiKey) {
      return {
        provider: null,
        name: 'Not Configured',
        model: '',
        supportsVision: false,
        supportsRawPdf: false
      };
    }
    if (cfg.provider === 'gemini') {
      return {
        provider: 'gemini',
        name: 'Google Gemini (Browser)',
        model: cfg.model || 'gemini-2.5-flash',
        supportsVision: true,
        supportsRawPdf: true
      };
    }
    if (cfg.provider === 'openai') {
      return {
        provider: 'openai',
        name: cfg.baseUrl ? 'OpenAI-Compatible (Browser)' : 'OpenAI (Browser)',
        model: cfg.model || 'gpt-4o-mini',
        baseUrl: (cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, ''),
        supportsVision: true,
        supportsRawPdf: false
      };
    }
    if (cfg.provider === 'anthropic') {
      return {
        provider: 'anthropic',
        name: 'Anthropic Claude (Browser)',
        model: cfg.model || 'claude-3-5-sonnet-latest',
        supportsVision: true,
        supportsRawPdf: false
      };
    }
    return { provider: null, name: 'Not Configured', supportsVision: false, supportsRawPdf: false };
  }

  function extractJSON(rawText) {
    if (!rawText || typeof rawText !== 'string') {
      throw new Error('Empty AI response');
    }
    let cleaned = rawText.trim();
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    try {
      return JSON.parse(cleaned);
    } catch (_) {
      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      }
      throw new Error('Could not parse structured JSON from AI response');
    }
  }

  async function callAI({ systemPrompt, userPrompt, images = [], rawPdfs = [], expectJson = true, temperature = 0.35 }) {
    const rawCfg = getAIConfig();
    const meta = getProviderMeta();
    if (!meta.provider) {
      throw new Error('No AI API key configured. Click "Configure AI Key" in the sidebar to add your key.');
    }

    async function executeRequest(extraInstruction = '') {
      const fullUserPrompt = extraInstruction ? `${userPrompt}\n\n${extraInstruction}` : userPrompt;

      if (meta.provider === 'gemini') {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(meta.model)}:generateContent?key=${encodeURIComponent(rawCfg.apiKey)}`;
        const parts = [{ text: fullUserPrompt }];

        for (const img of images) {
          parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
        }
        for (const pdf of rawPdfs) {
          parts.push({ inlineData: { mimeType: 'application/pdf', data: pdf.base64 } });
        }

        const body = {
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature,
            ...(expectJson ? { responseMimeType: 'application/json' } : {})
          }
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (!res.ok) {
          const errText = await res.text();
          throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 300)}`);
        }
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('\n') || '';
        if (!text) throw new Error('Gemini returned an empty response.');
        return text;
      }

      if (meta.provider === 'openai') {
        const url = `${meta.baseUrl}/chat/completions`;
        const userContent = [{ type: 'text', text: fullUserPrompt }];
        for (const img of images) {
          userContent.push({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
          });
        }

        const body = {
          model: meta.model,
          temperature,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: images.length ? userContent : fullUserPrompt }
          ],
          ...(expectJson && !rawCfg.baseUrl ? { response_format: { type: 'json_object' } } : {})
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${rawCfg.apiKey}`
          },
          body: JSON.stringify(body)
        });
        if (!res.ok) {
          const errText = await res.text();
          throw new Error(`OpenAI API error (${res.status}): ${errText.slice(0, 300)}`);
        }
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content || '';
        if (!text) throw new Error('OpenAI returned an empty response.');
        return text;
      }

      if (meta.provider === 'anthropic') {
        const url = 'https://api.anthropic.com/v1/messages';
        const userContent = [];
        for (const img of images) {
          userContent.push({
            type: 'image',
            source: { type: 'base64', media_type: img.mimeType, data: img.base64 }
          });
        }
        userContent.push({ type: 'text', text: fullUserPrompt });

        const body = {
          model: meta.model,
          max_tokens: 4096,
          temperature,
          system: systemPrompt,
          messages: [{ role: 'user', content: userContent }]
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': rawCfg.apiKey,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true'
          },
          body: JSON.stringify(body)
        });
        if (!res.ok) {
          const errText = await res.text();
          throw new Error(`Anthropic API error (${res.status}): ${errText.slice(0, 300)}`);
        }
        const data = await res.json();
        const text = data?.content?.map(c => c.text || '').join('\n') || '';
        if (!text) throw new Error('Anthropic returned an empty response.');
        return text;
      }
    }

    const raw = await executeRequest();
    if (!expectJson) return raw;

    try {
      return extractJSON(raw);
    } catch (_) {
      const retryRaw = await executeRequest('IMPORTANT: Return ONLY valid JSON matching the requested schema. No markdown fences or commentary.');
      return extractJSON(retryRaw);
    }
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function splitIntoPages(text, fileName) {
    const cleaned = text.replace(/\r\n/g, '\n').trim();
    if (!cleaned) return [];
    if (cleaned.includes('\f')) {
      return cleaned
        .split('\f')
        .map(chunk => chunk.trim())
        .filter(Boolean)
        .map((content, idx) => ({ fileName, pageNumber: idx + 1, content }));
    }
    const maxCharsPerPage = 2600;
    const pages = [];
    let cursor = 0;
    let pageNum = 1;
    while (cursor < cleaned.length) {
      let sliceEnd = Math.min(cursor + maxCharsPerPage, cleaned.length);
      if (sliceEnd < cleaned.length) {
        const lastNewline = cleaned.lastIndexOf('\n', sliceEnd);
        if (lastNewline > cursor + 800) sliceEnd = lastNewline;
      }
      const content = cleaned.slice(cursor, sliceEnd).trim();
      if (content) {
        pages.push({ fileName, pageNumber: pageNum++, content });
      }
      cursor = sliceEnd;
    }
    return pages;
  }

  // Zero-dependency DOCX extractor using built-in browser DecompressionStream
  async function extractDocxTextInBrowser(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    const decoder = new TextDecoder('utf-8');

    // Find End of Central Directory (0x06054b50)
    let eocdOffset = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset === -1) throw new Error('Invalid DOCX archive');

    const cdOffset = view.getUint32(eocdOffset + 16, true);
    const totalEntries = view.getUint16(eocdOffset + 10, true);
    let offset = cdOffset;

    for (let i = 0; i < totalEntries; i++) {
      if (view.getUint32(offset, true) !== 0x02014b50) break;
      const compressionMethod = view.getUint16(offset + 10, true);
      const compSize = view.getUint32(offset + 20, true);
      const nameLen = view.getUint16(offset + 28, true);
      const extraLen = view.getUint16(offset + 30, true);
      const commentLen = view.getUint16(offset + 32, true);
      const localHeaderOffset = view.getUint32(offset + 42, true);
      const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));

      if (name === 'word/document.xml') {
        const lNameLen = view.getUint16(localHeaderOffset + 26, true);
        const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
        const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
        const compressedData = bytes.subarray(dataStart, dataStart + compSize);

        let xmlText = '';
        if (compressionMethod === 0) {
          xmlText = decoder.decode(compressedData);
        } else if (compressionMethod === 8) {
          if (typeof DecompressionStream === 'undefined') {
            throw new Error('Browser does not support DecompressionStream for DOCX');
          }
          const ds = new DecompressionStream('deflate-raw');
          const outPromise = new Response(ds.readable).arrayBuffer();
          const writer = ds.writable.getWriter();
          writer.write(compressedData);
          writer.close();
          const outBuf = await outPromise;
          xmlText = decoder.decode(outBuf);
        } else {
          throw new Error('Unsupported DOCX compression method');
        }

        const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
        const paragraphs = Array.from(doc.getElementsByTagName('w:p'));
        if (paragraphs.length === 0) {
          return (doc.documentElement.textContent || '').trim();
        }
        return paragraphs
          .map(p => Array.from(p.getElementsByTagName('w:t')).map(t => t.textContent || '').join(''))
          .filter(Boolean)
          .join('\n')
          .trim();
      }

      offset += 46 + nameLen + extraLen + commentLen;
    }

    throw new Error('word/document.xml not found in DOCX');
  }

  async function extractNotesFromFiles(files, providerMeta) {
    const pages = [];
    const images = [];
    const rawPdfs = [];
    const warnings = [];
    const fileReports = [];

    for (const file of files) {
      const ext = '.' + (file.name.split('.').pop() || '').toLowerCase();
      const mime = (file.type || '').toLowerCase();

      if (!file.size) {
        warnings.push(`"${file.name}" is empty (0 bytes) and was skipped.`);
        continue;
      }

      if (ext === '.txt' || ext === '.md' || mime === 'text/plain') {
        const text = (await file.text()).replace(/\u0000/g, '').trim();
        if (text.length < 15) {
          warnings.push(`"${file.name}" contains almost no readable text.`);
          continue;
        }
        const textPages = splitIntoPages(text, file.name);
        pages.push(...textPages);
        fileReports.push({ name: file.name, type: 'TXT', pagesRead: textPages.length, status: 'Extracted' });
      } else if (ext === '.docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        try {
          const buf = await file.arrayBuffer();
          const text = await extractDocxTextInBrowser(buf);
          if (text.length < 15) {
            warnings.push(`"${file.name}" appears blank or contains only embedded images.`);
            continue;
          }
          const docPages = splitIntoPages(text, file.name);
          pages.push(...docPages);
          fileReports.push({ name: file.name, type: 'DOCX', pagesRead: docPages.length, status: 'Extracted in browser' });
        } catch (err) {
          warnings.push(`Could not read "${file.name}" (${err.message}). Tip: export it as PDF or TXT.`);
        }
      } else if (ext === '.pdf' || mime === 'application/pdf') {
        if (!providerMeta.supportsRawPdf) {
          warnings.push(`"${file.name}" is a PDF. In zero-install browser mode, select Google Gemini to read PDFs directly, or upload page screenshots/TXT.`);
          continue;
        }
        const buf = await file.arrayBuffer();
        rawPdfs.push({ fileName: file.name, base64: arrayBufferToBase64(buf) });
        fileReports.push({ name: file.name, type: 'PDF', pagesRead: 1, status: 'Queued for Native Gemini PDF Reading' });
      } else if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext) || ['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
        if (!providerMeta.supportsVision) {
          warnings.push(`"${file.name}" is an image, and the current AI provider does not support Vision.`);
          continue;
        }
        const safeMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        const buf = await file.arrayBuffer();
        images.push({ fileName: file.name, mimeType: safeMime, base64: arrayBufferToBase64(buf) });
        fileReports.push({ name: file.name, type: 'Image Note', pagesRead: 1, status: 'Queued for Visual Reading' });
      } else {
        warnings.push(`Unsupported file type for "${file.name}".`);
      }
    }

    return { pages, images, rawPdfs, warnings, fileReports };
  }

  // LocalStorage persistence
  function loadAllCasesMap() {
    try {
      const raw = localStorage.getItem(CASES_STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  function saveCase(caseObj) {
    caseObj.updatedAt = new Date().toISOString();
    const map = loadAllCasesMap();
    map[caseObj.id] = caseObj;
    localStorage.setItem(CASES_STORAGE_KEY, JSON.stringify(map));
  }

  function loadCase(caseId) {
    const map = loadAllCasesMap();
    const c = map[caseId];
    if (!c) throw new Error('Case file not found in browser storage.');
    return c;
  }

  function sanitizeCaseForClient(caseObj) {
    const isSolved = caseObj.status === 'solved';

    const suspects = caseObj.mystery.suspects.map(s => ({
      id: s.id,
      name: s.name,
      role: s.role,
      conceptRepresented: s.conceptRepresented,
      alibi: s.unlocked || isSolved ? s.alibi : 'CLASSIFIED — Interrogate further to uncover alibi.',
      motive: s.unlocked || isSolved ? s.motive : 'CLASSIFIED — Interrogate further to uncover motive.',
      statement: s.unlocked || isSolved ? s.statement : 'Suspect has not yet been brought in for questioning.',
      contradictionClue: (s.contradictionRevealed || isSolved) ? s.contradictionClue : null,
      unlocked: Boolean(s.unlocked || isSolved),
      isCulprit: isSolved ? s.id === caseObj.mystery.culpritId : undefined
    }));

    const witnesses = (caseObj.mystery.witnesses || []).map(w => ({
      id: w.id,
      name: w.name,
      role: w.role,
      conceptLink: w.conceptLink,
      statement: w.unlocked || isSolved ? w.statement : 'Witness has not yet been located.',
      unlocked: Boolean(w.unlocked || isSolved)
    }));

    const evidence = (caseObj.mystery.evidence || []).map(e => ({
      id: e.id,
      title: e.title,
      category: e.category,
      summary: e.unlocked || isSolved ? e.summary : null,
      hiddenMessage: e.unlocked || isSolved ? e.hiddenMessage : null,
      academicConcept: e.unlocked || isSolved ? e.academicConcept : null,
      sourceRef: e.unlocked || isSolved ? e.sourceRef : null,
      linkedSuspectIds: e.unlocked || isSolved ? (e.linkedSuspectIds || []) : [],
      unlocked: Boolean(e.unlocked || isSolved)
    }));

    const connections = (caseObj.mystery.secretConnections || [])
      .filter(c => c.discovered || isSolved)
      .map(c => ({
        id: c.id,
        fromId: c.fromId,
        toId: c.toId,
        conceptA: c.conceptA,
        conceptB: c.conceptB,
        mysteryClue: c.mysteryClue,
        academicExplanation: c.academicExplanation,
        discovered: true
      }));

    const totalAttempts = caseObj.progress.correctCount + caseObj.progress.incorrectCount;
    const accuracy = totalAttempts > 0 ? Math.round((caseObj.progress.correctCount / totalAttempts) * 100) : 100;
    const totalPlanQuestions = caseObj.questionPlan.length || 1;
    const completionPct = isSolved
      ? 100
      : Math.min(95, Math.round((caseObj.progress.questionsCleared / totalPlanQuestions) * 95));

    return {
      id: caseObj.id,
      status: caseObj.status,
      createdAt: caseObj.createdAt,
      updatedAt: caseObj.updatedAt,
      chapterMeta: caseObj.chapterMeta,
      mystery: {
        caseTitle: caseObj.mystery.caseTitle,
        caseCode: caseObj.mystery.caseCode,
        setting: caseObj.mystery.setting,
        incidentBrief: caseObj.mystery.incidentBrief,
        locations: caseObj.mystery.locations,
        suspects,
        witnesses,
        evidence,
        connections,
        totalEvidenceCount: caseObj.mystery.evidence.length,
        totalSuspectCount: caseObj.mystery.suspects.length,
        totalConnectionsCount: caseObj.mystery.secretConnections.length
      },
      interrogation: {
        currentQuestion: caseObj.currentQuestion
          ? {
              id: caseObj.currentQuestion.id,
              level: caseObj.currentQuestion.level,
              levelLabel: caseObj.currentQuestion.levelLabel,
              prompt: caseObj.currentQuestion.prompt,
              suspectId: caseObj.currentQuestion.suspectId,
              suspectName: caseObj.currentQuestion.suspectName,
              locationName: caseObj.currentQuestion.locationName,
              attemptCount: caseObj.currentQuestion.attemptCount || 0,
              canRevealExplanation: (caseObj.currentQuestion.attemptCount || 0) >= 1
            }
          : null,
        history: caseObj.interrogationHistory,
        finalAttempts: caseObj.finalAttempts || 0
      },
      progress: {
        correctCount: caseObj.progress.correctCount,
        incorrectCount: caseObj.progress.incorrectCount,
        questionsCleared: caseObj.progress.questionsCleared,
        totalQuestions: totalPlanQuestions,
        accuracy,
        completionPct,
        topicsMastered: caseObj.progress.topicsMastered,
        topicsNeedingRevision: caseObj.progress.topicsNeedingRevision,
        incorrectLog: caseObj.progress.incorrectLog
      },
      caseReport: isSolved ? caseObj.caseReport : null
    };
  }

  function applyQuestionUnlocks(caseObj, q) {
    const unlocked = { evidence: [], suspects: [], witnesses: [], connections: [] };

    let ev = caseObj.mystery.evidence.find(e => e.id === q.unlockEvidenceId && !e.unlocked);
    if (!ev) ev = caseObj.mystery.evidence.find(e => !e.unlocked);
    if (ev) {
      ev.unlocked = true;
      unlocked.evidence.push(ev);
    }

    let susp = caseObj.mystery.suspects.find(s => s.id === q.unlockSuspectId && !s.unlocked);
    if (!susp && caseObj.progress.questionsCleared % 2 === 0) {
      susp = caseObj.mystery.suspects.find(s => !s.unlocked);
    }
    if (susp) {
      susp.unlocked = true;
      unlocked.suspects.push({ id: susp.id, name: susp.name, role: susp.role, conceptRepresented: susp.conceptRepresented });
    }

    if (q.level >= 4) {
      const activeSusp = caseObj.mystery.suspects.find(s => s.id === q.suspectId);
      if (activeSusp) activeSusp.contradictionRevealed = true;
    }

    let wit = (caseObj.mystery.witnesses || []).find(w => w.id === q.unlockWitnessId && !w.unlocked);
    if (!wit && caseObj.progress.questionsCleared % 3 === 1) {
      wit = (caseObj.mystery.witnesses || []).find(w => !w.unlocked);
    }
    if (wit) {
      wit.unlocked = true;
      unlocked.witnesses.push(wit);
    }

    let conn = (caseObj.mystery.secretConnections || []).find(c => c.id === q.discoverConnectionId && !c.discovered);
    if (!conn && q.level >= 3) {
      conn = (caseObj.mystery.secretConnections || []).find(c => !c.discovered);
    }
    if (conn) {
      conn.discovered = true;
      unlocked.connections.push(conn);
    }

    return unlocked;
  }

  function advanceInterrogation(caseObj) {
    caseObj.currentPlanIndex += 1;
    if (caseObj.currentPlanIndex >= caseObj.questionPlan.length) {
      caseObj.mystery.suspects.forEach(s => { s.unlocked = true; s.contradictionRevealed = true; });
      caseObj.mystery.witnesses.forEach(w => { w.unlocked = true; });
      caseObj.mystery.evidence.forEach(e => { e.unlocked = true; });
      caseObj.mystery.secretConnections.forEach(c => { c.discovered = true; });

      caseObj.status = 'final_unlocked';
      caseObj.currentQuestion = null;
      caseObj.interrogationHistory.push({
        role: 'inspector',
        type: 'milestone',
        timestamp: new Date().toISOString(),
        text: 'All leads have been interrogated and every piece of evidence is on the board. Proceed to the FINAL INVESTIGATION panel to review contradictions, name the culprit, and present your reasoning.'
      });
      return null;
    }

    const nextQ = caseObj.questionPlan[caseObj.currentPlanIndex];
    const susp = caseObj.mystery.suspects.find(s => s.id === nextQ.suspectId) || caseObj.mystery.suspects[0];
    const loc = (caseObj.mystery.locations || []).find(l => l.id === nextQ.locationId) || (caseObj.mystery.locations || [])[0];

    caseObj.currentQuestion = {
      id: nextQ.id,
      level: nextQ.level,
      levelLabel: nextQ.levelLabel || `Level ${nextQ.level}`,
      prompt: nextQ.questionPrompt,
      targetConcept: nextQ.targetConcept,
      groundTruthFact: nextQ.groundTruthFact,
      suspectId: susp.id,
      suspectName: susp.name,
      locationName: loc ? loc.name : 'Central Archive',
      attemptCount: 0,
      unlockEvidenceId: nextQ.unlockEvidenceId || null,
      unlockSuspectId: nextQ.unlockSuspectId || null,
      unlockWitnessId: nextQ.unlockWitnessId || null,
      discoverConnectionId: nextQ.discoverConnectionId || null
    };

    caseObj.interrogationHistory.push({
      role: 'inspector',
      type: 'question',
      level: nextQ.level,
      levelLabel: caseObj.currentQuestion.levelLabel,
      suspectName: susp.name,
      timestamp: new Date().toISOString(),
      text: nextQ.questionPrompt
    });

    return caseObj.currentQuestion;
  }

  // Public API mirroring server endpoints
  return {
    getAIConfig,
    saveAIConfig,

    health() {
      const meta = getProviderMeta();
      return {
        ok: true,
        mode: 'browser',
        providerConfigured: Boolean(meta.provider),
        providerName: meta.name,
        supportsVision: meta.supportsVision,
        supportsRawPdf: meta.supportsRawPdf
      };
    },

    listCases() {
      const map = loadAllCasesMap();
      const list = Object.values(map).map(c => {
        const totalAttempts = c.progress.correctCount + c.progress.incorrectCount;
        const accuracy = totalAttempts > 0 ? Math.round((c.progress.correctCount / totalAttempts) * 100) : 100;
        const completionPct = c.status === 'solved'
          ? 100
          : Math.min(95, Math.round((c.progress.questionsCleared / (c.questionPlan.length || 1)) * 95));
        return {
          id: c.id,
          caseTitle: c.mystery.caseTitle,
          caseCode: c.mystery.caseCode,
          subject: c.chapterMeta.subject,
          chapterTitle: c.chapterMeta.chapterTitle,
          status: c.status,
          accuracy,
          completionPct,
          updatedAt: c.updatedAt
        };
      });
      list.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
      return { cases: list };
    },

    getCase(id) {
      return { caseData: sanitizeCaseForClient(loadCase(id)) };
    },

    deleteCase(id) {
      const map = loadAllCasesMap();
      delete map[id];
      localStorage.setItem(CASES_STORAGE_KEY, JSON.stringify(map));
      return { ok: true };
    },

    async extractNotes(files, subjectHint, examFocus) {
      const meta = getProviderMeta();
      if (!meta.provider) {
        throw new Error('No AI API key configured. Click "Configure AI Key" in the sidebar first.');
      }
      if (!files || files.length === 0) {
        throw new Error('Please upload at least one PDF, DOCX, TXT, or image note.');
      }
      const extracted = await extractNotesFromFiles(files, meta);
      if (extracted.pages.length === 0 && extracted.images.length === 0 && extracted.rawPdfs.length === 0) {
        throw new Error(extracted.warnings[0] || 'None of the uploaded files contained readable academic content.');
      }
      const extractionId = (crypto.randomUUID ? crypto.randomUUID() : `ext_${Date.now()}_${Math.random().toString(16).slice(2)}`);
      pendingExtractions.set(extractionId, {
        createdAt: Date.now(),
        subjectHint: (subjectHint || '').trim(),
        examFocus: (examFocus || '').trim(),
        ...extracted
      });
      return {
        extractionId,
        fileReports: extracted.fileReports,
        warnings: extracted.warnings,
        totalTextPages: extracted.pages.length,
        totalImages: extracted.images.length,
        totalScannedPdfs: extracted.rawPdfs.length
      };
    },

    async buildKnowledge(extractionId) {
      const bundle = pendingExtractions.get(extractionId);
      if (!bundle) throw new Error('Extraction session expired. Please upload your notes again.');

      const systemPrompt = `You are a meticulous Academic Note Analysis Engine.
Read the uploaded school/college notes carefully, page by page.
CRITICAL GROUNDING RULE:
- Extract ONLY information present in the provided notes or images.
- NEVER invent, extrapolate, or add external academic facts not found in the material.
- Do not skip small but examination-relevant details (conditions, exceptions, units, dates, NCERT-style points).
- If an image or page is partially illegible or blank, mention it in "unreadableNotes" rather than guessing.
Return ONLY valid JSON.`;

      let formattedPages = bundle.pages
        .map(p => `--- SOURCE: ${p.fileName} | PAGE ${p.pageNumber} ---\n${p.content}`)
        .join('\n\n');
      if (formattedPages.length > 52000) {
        formattedPages = formattedPages.slice(0, 52000) + '\n\n[NOTE: Additional text truncated due to length limit.]';
      }

      const userPrompt = `Analyze these uploaded study notes and organize a complete Hidden Knowledge Database.
Optional user context:
- Subject Hint: ${bundle.subjectHint || 'Auto-detect from notes'}
- Exam Focus: ${bundle.examFocus || 'Comprehensive conceptual & exam-detail mastery'}

UPLOADED TEXT PAGES:
${formattedPages || '[No selectable text pages; analyze the attached images/PDFs carefully page by page.]'}

Return JSON with this exact schema:
{
  "subject": "Detected academic subject",
  "chapterTitle": "Detected chapter or topic title",
  "readabilityOk": true,
  "unreadableNotes": ["Any warnings if pages/images were hard to read, else empty array"],
  "pageSummaries": [{ "source": "filename & page", "keyTakeaway": "string" }],
  "facts": [{ "id": "F1", "topic": "subtopic", "fact": "exact academic fact", "source": "filename p.X" }],
  "definitions": [{ "id": "D1", "term": "string", "definition": "exact definition from notes", "source": "filename p.X" }],
  "datesNamesEvents": [{ "id": "E1", "item": "date/name/event", "detail": "significance in notes", "source": "filename p.X" }],
  "formulasEquations": [{ "id": "Q1", "name": "formula/equation name", "expression": "formula or equation", "conditions": "variables/conditions", "source": "filename p.X" }],
  "scientificConcepts": [{ "id": "C1", "concept": "concept name", "mechanismOrRule": "how/why it works according to notes", "source": "filename p.X" }],
  "examples": [{ "id": "X1", "concept": "related concept", "example": "example from notes", "source": "filename p.X" }],
  "relationships": [{ "id": "R1", "conceptA": "string", "conceptB": "string", "relationship": "how they interact or depend on each other", "source": "filename p.X" }],
  "similaritiesDifferences": [{ "id": "S1", "itemA": "string", "itemB": "string", "comparison": "similarities and differences from notes", "source": "filename p.X" }],
  "commonlyConfused": [{ "id": "M1", "pair": "Concept X vs Concept Y", "clarification": "exact distinction in notes", "source": "filename p.X" }],
  "examPoints": [{ "id": "N1", "point": "important examination / NCERT-style detail or exception", "source": "filename p.X" }]
}`;

      const knowledgeDB = await callAI({
        systemPrompt,
        userPrompt,
        images: bundle.images,
        rawPdfs: bundle.rawPdfs,
        expectJson: true,
        temperature: 0.2
      });

      const totalItems =
        (knowledgeDB.facts?.length || 0) +
        (knowledgeDB.definitions?.length || 0) +
        (knowledgeDB.scientificConcepts?.length || 0) +
        (knowledgeDB.datesNamesEvents?.length || 0) +
        (knowledgeDB.formulasEquations?.length || 0) +
        (knowledgeDB.examPoints?.length || 0);

      if (totalItems < 3) {
        pendingExtractions.delete(extractionId);
        throw new Error('The uploaded material did not contain enough readable academic facts to construct an investigation.');
      }

      bundle.knowledgeDB = knowledgeDB;
      pendingExtractions.set(extractionId, bundle);

      return {
        ok: true,
        subject: knowledgeDB.subject,
        chapterTitle: knowledgeDB.chapterTitle,
        extractedStats: {
          facts: knowledgeDB.facts?.length || 0,
          definitions: knowledgeDB.definitions?.length || 0,
          concepts: knowledgeDB.scientificConcepts?.length || 0,
          formulas: knowledgeDB.formulasEquations?.length || 0,
          relationships: knowledgeDB.relationships?.length || 0,
          examPoints: knowledgeDB.examPoints?.length || 0
        },
        warnings: [...bundle.warnings, ...(knowledgeDB.unreadableNotes || [])]
      };
    },

    async buildMystery(extractionId) {
      const bundle = pendingExtractions.get(extractionId);
      if (!bundle || !bundle.knowledgeDB) {
        throw new Error('Analyzed notes not found. Please start a new upload.');
      }
      const db = bundle.knowledgeDB;

      const systemPrompt = `You are the Master Narrative Architect for "THE EVIDENCE ROOM", an atmospheric detective learning game.
Transform the provided Hidden Knowledge Database into an original, compelling, non-graphic mystery investigation.
STRICT RULES:
1. NO graphic violence or gore. Keep it classic detective noir mystery.
2. Every suspect MUST represent a real academic concept, event, formula, or entity from the Hidden Knowledge Database.
3. Every alibi, motive, contradiction, evidence clue, and secret connection MUST be grounded strictly in the academic facts from the database. NEVER invent external academic facts.
4. Create a progressive Question Plan of 9 to 12 questions covering Levels 1 to 5:
   - Level 1 (Basic evidence identification): 2-3 questions
   - Level 2 (Understanding the evidence): 2 questions
   - Level 3 (Connecting multiple clues): 2 questions
   - Level 4 (Detecting contradictions / commonly confused concepts): 2 questions
   - Level 5 (Solving the mystery using the entire chapter): 1-2 synthesis questions
5. Exactly 2 suspects, 1 witness, 3 locations, and 2 pieces of evidence should start with "unlocked": true. All others start with "unlocked": false.
Return ONLY valid JSON.`;

      const userPrompt = `Convert this Hidden Knowledge Database into a Detective Mystery Case:
${JSON.stringify(db, null, 2)}

Return JSON matching this exact schema:
{
  "caseTitle": "Evocative noir case title",
  "caseCode": "CASE-XXX",
  "setting": "Atmospheric location & era/context fitting the subject",
  "incidentBrief": "2-3 sentence gripping non-graphic opening briefing",
  "locations": [{ "id": "L1", "name": "Location Name", "description": "Atmospheric description", "clueNote": "Environmental detail" }],
  "suspects": [{
    "id": "S1", "name": "Fictional Suspect Name", "role": "Role", "conceptRepresented": "Exact concept from notes",
    "alibi": "Fictional alibi embedding a real syllabus detail", "motive": "Fictional motive",
    "statement": "Their interrogation statement", "contradictionClue": "Exact syllabus contradiction or verification", "unlocked": true
  }],
  "culpritId": "S_ID of true culprit",
  "culpritSolution": "Complete explanation of whodunit and how chapter concepts prove it",
  "witnesses": [{ "id": "W1", "name": "Witness Name", "role": "Role", "conceptLink": "Academic detail", "statement": "Witness testimony", "unlocked": true }],
  "evidence": [{
    "id": "EV1", "title": "Evidence Title", "category": "Document | Specimen | Formula Log | Encrypted Note | Artifact",
    "summary": "What the item shows", "hiddenMessage": "Decoded clue", "academicConcept": "Exact fact from notes",
    "sourceRef": "filename p.X", "linkedSuspectIds": ["S1"], "unlocked": true
  }],
  "secretConnections": [{
    "id": "CONN1", "fromId": "S1", "toId": "S2", "conceptA": "Concept 1", "conceptB": "Concept 2",
    "mysteryClue": "Why they link in the crime", "academicExplanation": "Real academic relationship from notes", "discovered": false
  }],
  "questionPlan": [{
    "id": "Q1", "level": 1, "levelLabel": "Level 1: Evidence Identification", "targetConcept": "Short topic label",
    "suspectId": "S1", "locationId": "L1", "groundTruthFact": "Exact answer & source ref from notes",
    "questionPrompt": "Atmospheric detective question (ONE question only)", "unlockEvidenceId": "EV3",
    "unlockSuspectId": "S3", "unlockWitnessId": null, "discoverConnectionId": null
  }]
}
Ensure at least 4 suspects, at least 2 witnesses, at least 6 evidence items, at least 3 secretConnections, and 9-12 questionPlan items covering Levels 1 through 5.`;

      const mystery = await callAI({
        systemPrompt,
        userPrompt,
        expectJson: true,
        temperature: 0.45
      });

      if (!Array.isArray(mystery.suspects) || mystery.suspects.length < 3) {
        throw new Error('Generated case did not include enough suspects.');
      }
      if (!Array.isArray(mystery.questionPlan) || mystery.questionPlan.length < 4) {
        throw new Error('Generated case did not include a valid interrogation plan.');
      }

      mystery.suspects.forEach((s, i) => {
        if (i < 2) s.unlocked = true;
        s.contradictionRevealed = false;
      });
      (mystery.witnesses || []).forEach((w, i) => {
        if (i < 1) w.unlocked = true;
      });
      (mystery.evidence || []).forEach((e, i) => {
        if (i < 2) e.unlocked = true;
      });
      (mystery.secretConnections || []).forEach(c => {
        c.discovered = false;
      });
      if (!mystery.suspects.some(s => s.id === mystery.culpritId)) {
        mystery.culpritId = mystery.suspects[mystery.suspects.length - 1].id;
      }

      const firstQ = mystery.questionPlan[0];
      const firstSuspect = mystery.suspects.find(s => s.id === firstQ.suspectId) || mystery.suspects[0];
      const firstLoc = (mystery.locations || []).find(l => l.id === firstQ.locationId) || (mystery.locations || [])[0];

      const caseId = `case_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const caseObj = {
        id: caseId,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        chapterMeta: {
          subject: db.subject || bundle.subjectHint || 'General Studies',
          chapterTitle: db.chapterTitle || 'Uploaded Chapter',
          fileReports: bundle.fileReports,
          warnings: [...bundle.warnings, ...(db.unreadableNotes || [])]
        },
        hiddenKnowledgeDB: db,
        mystery,
        questionPlan: mystery.questionPlan,
        currentPlanIndex: 0,
        currentQuestion: {
          id: firstQ.id,
          level: firstQ.level,
          levelLabel: firstQ.levelLabel || `Level ${firstQ.level}`,
          prompt: firstQ.questionPrompt,
          targetConcept: firstQ.targetConcept,
          groundTruthFact: firstQ.groundTruthFact,
          suspectId: firstSuspect.id,
          suspectName: firstSuspect.name,
          locationName: firstLoc ? firstLoc.name : 'Central Archive',
          attemptCount: 0,
          unlockEvidenceId: firstQ.unlockEvidenceId || null,
          unlockSuspectId: firstQ.unlockSuspectId || null,
          unlockWitnessId: firstQ.unlockWitnessId || null,
          discoverConnectionId: firstQ.discoverConnectionId || null
        },
        interrogationHistory: [
          {
            role: 'inspector',
            type: 'briefing',
            timestamp: new Date().toISOString(),
            text: `Case File ${mystery.caseCode || '001'} opened: ${mystery.caseTitle}. ${mystery.incidentBrief} Let us begin with our first lead.`
          },
          {
            role: 'inspector',
            type: 'question',
            level: firstQ.level,
            levelLabel: firstQ.levelLabel || `Level ${firstQ.level}`,
            suspectName: firstSuspect.name,
            timestamp: new Date().toISOString(),
            text: firstQ.questionPrompt
          }
        ],
        finalAttempts: 0,
        progress: {
          correctCount: 0,
          incorrectCount: 0,
          questionsCleared: 0,
          topicsMastered: [],
          topicsNeedingRevision: [],
          incorrectLog: []
        },
        caseReport: null
      };

      saveCase(caseObj);
      pendingExtractions.delete(extractionId);
      return { ok: true, caseData: sanitizeCaseForClient(caseObj) };
    },

    async interrogate(caseId, answerText) {
      const caseObj = loadCase(caseId);
      if (caseObj.status !== 'active' || !caseObj.currentQuestion) {
        throw new Error('No active interrogation question.');
      }
      const answer = (answerText || '').trim();
      if (!answer) throw new Error('Please enter your deduction before submitting.');

      const q = caseObj.currentQuestion;
      const nextAttempt = (q.attemptCount || 0) + 1;

      caseObj.interrogationHistory.push({
        role: 'detective',
        type: 'answer',
        timestamp: new Date().toISOString(),
        text: answer
      });

      const systemPrompt = `You are the Chief Inspector / Game Master in "THE EVIDENCE ROOM".
Evaluate the student detective's natural-language answer STRICTLY against the Hidden Knowledge Database and the Ground Truth Fact.
RULES:
1. Accept valid answers expressed in the student's own words if the core academic meaning matches the notes.
2. NEVER invent academic facts outside the Hidden Knowledge Database.
3. IF CORRECT:
   - "correct": true
   - "detectiveResponse": Congratulate them in noir detective character (1-2 sentences).
   - "academicExplanation": Briefly explain why their answer is right (citing the note fact) AND connect it to another related concept.
   - "hint": null
4. IF INCORRECT:
   - "correct": false
   - DO NOT reveal the correct answer!
   - "detectiveResponse": Tell them in character that something doesn't quite match the evidence on file.
   - "hint": Subtle directional hint on attempt 1, stronger hint on attempt >= 2 without giving away the answer word-for-word.
   - "academicExplanation": null
Return ONLY valid JSON.`;

      const userPrompt = `CURRENT QUESTION (${q.levelLabel}):
Question: ${q.prompt}
Target Concept: ${q.targetConcept}
Ground Truth from Notes: ${q.groundTruthFact}
Attempt Number: ${nextAttempt}
Student's Answer: "${answer}"

Relevant Hidden Knowledge Database Context:
${JSON.stringify({
  facts: caseObj.hiddenKnowledgeDB.facts?.slice(0, 18),
  definitions: caseObj.hiddenKnowledgeDB.definitions,
  formulasEquations: caseObj.hiddenKnowledgeDB.formulasEquations,
  scientificConcepts: caseObj.hiddenKnowledgeDB.scientificConcepts,
  relationships: caseObj.hiddenKnowledgeDB.relationships,
  commonlyConfused: caseObj.hiddenKnowledgeDB.commonlyConfused,
  examPoints: caseObj.hiddenKnowledgeDB.examPoints
})}

Return JSON:
{ "correct": true or false, "detectiveResponse": "string", "academicExplanation": "string or null", "hint": "string or null" }`;

      const evaluation = await callAI({ systemPrompt, userPrompt, expectJson: true, temperature: 0.25 });

      if (evaluation.correct) {
        caseObj.progress.correctCount += 1;
        caseObj.progress.questionsCleared += 1;
        if (q.attemptCount === 0) {
          if (!caseObj.progress.topicsMastered.includes(q.targetConcept)) {
            caseObj.progress.topicsMastered.push(q.targetConcept);
          }
        } else if (!caseObj.progress.topicsNeedingRevision.includes(q.targetConcept)) {
          caseObj.progress.topicsNeedingRevision.push(q.targetConcept);
        }

        const unlocked = applyQuestionUnlocks(caseObj, q);
        caseObj.interrogationHistory.push({
          role: 'inspector',
          type: 'correct',
          timestamp: new Date().toISOString(),
          text: evaluation.detectiveResponse,
          academicExplanation: evaluation.academicExplanation,
          unlockedSummary: [
            ...unlocked.evidence.map(e => `Evidence Unlocked: ${e.title}`),
            ...unlocked.suspects.map(s => `Suspect Brought In: ${s.name}`),
            ...unlocked.witnesses.map(w => `Witness Located: ${w.name}`),
            ...unlocked.connections.map(c => `Red-String Connection Discovered: ${c.conceptA} ↔ ${c.conceptB}`)
          ]
        });

        advanceInterrogation(caseObj);
        saveCase(caseObj);
        return { correct: true, unlocked, caseData: sanitizeCaseForClient(caseObj) };
      } else {
        q.attemptCount = nextAttempt;
        caseObj.progress.incorrectCount += 1;
        if (!caseObj.progress.topicsNeedingRevision.includes(q.targetConcept)) {
          caseObj.progress.topicsNeedingRevision.push(q.targetConcept);
        }
        caseObj.progress.incorrectLog.push({
          question: q.prompt,
          targetConcept: q.targetConcept,
          userAnswer: answer,
          attemptNumber: nextAttempt,
          groundTruth: q.groundTruthFact
        });
        caseObj.interrogationHistory.push({
          role: 'inspector',
          type: 'incorrect',
          attemptNumber: nextAttempt,
          timestamp: new Date().toISOString(),
          text: evaluation.detectiveResponse,
          hint: evaluation.hint
        });
        saveCase(caseObj);
        return { correct: false, caseData: sanitizeCaseForClient(caseObj) };
      }
    },

    revealExplanation(caseId) {
      const caseObj = loadCase(caseId);
      if (caseObj.status !== 'active' || !caseObj.currentQuestion) {
        throw new Error('No active question to reveal.');
      }
      const q = caseObj.currentQuestion;
      if ((q.attemptCount || 0) < 1) {
        throw new Error('Submit at least one attempt before requesting the archive file.');
      }
      if (!caseObj.progress.topicsNeedingRevision.includes(q.targetConcept)) {
        caseObj.progress.topicsNeedingRevision.push(q.targetConcept);
      }
      caseObj.progress.questionsCleared += 1;
      const unlocked = applyQuestionUnlocks(caseObj, q);
      caseObj.interrogationHistory.push({
        role: 'inspector',
        type: 'revealed',
        timestamp: new Date().toISOString(),
        text: 'Let us pull the sealed archive record together so we do not lose the trail.',
        academicExplanation: q.groundTruthFact,
        unlockedSummary: [
          ...unlocked.evidence.map(e => `Evidence Logged: ${e.title}`),
          ...unlocked.suspects.map(s => `Suspect Brought In: ${s.name}`)
        ]
      });
      advanceInterrogation(caseObj);
      saveCase(caseObj);
      return { ok: true, unlocked, caseData: sanitizeCaseForClient(caseObj) };
    },

    async finalInvestigation(caseId, culpritId, reasoning) {
      const caseObj = loadCase(caseId);
      if (caseObj.status !== 'final_unlocked') {
        throw new Error('Final Investigation is not currently awaiting verdict.');
      }
      if (!culpritId || !reasoning || reasoning.trim().length < 20) {
        throw new Error('Select a culprit and provide a detailed explanation.');
      }

      caseObj.finalAttempts = (caseObj.finalAttempts || 0) + 1;
      const accused = caseObj.mystery.suspects.find(s => s.id === culpritId);
      const trueCulprit = caseObj.mystery.suspects.find(s => s.id === caseObj.mystery.culpritId);
      const correctCulprit = culpritId === caseObj.mystery.culpritId;

      const evalSystem = `You are the Chief Inspector presiding over the Final Investigation tribunal.
Evaluate whether the detective identified the right culprit AND demonstrated solid academic reasoning using the actual syllabus notes.
Return ONLY valid JSON.`;

      const evalPrompt = `TRUE CULPRIT: ${trueCulprit?.name} (${trueCulprit?.conceptRepresented})
OFFICIAL SOLUTION: ${caseObj.mystery.culpritSolution}
STUDENT ACCUSED: ${accused?.name} (${accused?.conceptRepresented}) — Matches true culprit: ${correctCulprit}
ATTEMPT NUMBER: ${caseObj.finalAttempts}
STUDENT REASONING: "${reasoning}"

HIDDEN KNOWLEDGE SUMMARY:
${JSON.stringify({
  facts: caseObj.hiddenKnowledgeDB.facts?.slice(0, 15),
  relationships: caseObj.hiddenKnowledgeDB.relationships,
  commonlyConfused: caseObj.hiddenKnowledgeDB.commonlyConfused,
  examPoints: caseObj.hiddenKnowledgeDB.examPoints
})}

Return JSON:
{ "accepted": true or false, "inspectorFeedback": "string", "missedPoints": ["string"] }`;

      const verdictEval = await callAI({ systemPrompt: evalSystem, userPrompt: evalPrompt, expectJson: true, temperature: 0.25 });

      if (!verdictEval.accepted && caseObj.finalAttempts < 2) {
        saveCase(caseObj);
        return {
          solved: false,
          feedback: verdictEval.inspectorFeedback,
          missedPoints: verdictEval.missedPoints || [],
          caseData: sanitizeCaseForClient(caseObj)
        };
      }

      const reportSystem = `You are generating the official classified FINAL CASE REPORT for a student who finished an investigation.
GROUNDING RULE: All facts, definitions, connections, and examination questions MUST come strictly from the uploaded Hidden Knowledge Database. NEVER invent academic facts.
Return ONLY valid JSON.`;

      const reportPrompt = `Generate the Final Case Report for:
Case: ${caseObj.mystery.caseTitle}
True Culprit: ${trueCulprit?.name} (${trueCulprit?.conceptRepresented})
Official Mystery Solution: ${caseObj.mystery.culpritSolution}
Student Final Reasoning: "${reasoning}"
Verdict Evaluation: ${verdictEval.inspectorFeedback}
Topics Mastered: ${JSON.stringify(caseObj.progress.topicsMastered)}
Topics Needing Revision: ${JSON.stringify(caseObj.progress.topicsNeedingRevision)}
Incorrect Log: ${JSON.stringify(caseObj.progress.incorrectLog)}
Discovered Connections: ${JSON.stringify(caseObj.mystery.secretConnections)}
Hidden Knowledge DB: ${JSON.stringify(caseObj.hiddenKnowledgeDB)}

Return JSON:
{
  "mysteryResolutionEpilogue": "Cinematic non-graphic epilogue",
  "verdictFeedback": "Personalized assessment",
  "importantFactsLearned": [{ "category": "Fact / Definition / Formula / Exam Point", "detail": "string", "source": "page ref" }],
  "conceptsStruggledWith": ["List of concepts needing review"],
  "incorrectAnswersReviewed": [{ "question": "string", "whatWentWrong": "string", "correctExplanation": "string" }],
  "hiddenConnectionsSummary": [{ "pair": "Concept A ↔ Concept B", "explanation": "academic significance" }],
  "importantExamQuestions": [{ "question": "Exam-style question strictly from notes", "modelAnswer": "Concise accurate answer", "marksHint": "2-3 marks / conceptual" }],
  "revisionChecklist": ["Actionable revision items"]
}`;

      const caseReport = await callAI({ systemPrompt: reportSystem, userPrompt: reportPrompt, expectJson: true, temperature: 0.25 });

      caseObj.status = 'solved';
      caseObj.caseReport = caseReport;
      caseObj.interrogationHistory.push({
        role: 'inspector',
        type: 'solved',
        timestamp: new Date().toISOString(),
        text: `CASE CLOSED. ${caseReport.mysteryResolutionEpilogue}`
      });

      saveCase(caseObj);
      return { solved: true, caseData: sanitizeCaseForClient(caseObj) };
    },

    resetCase(caseId) {
      const caseObj = loadCase(caseId);
      caseObj.status = 'active';
      caseObj.currentPlanIndex = 0;
      caseObj.finalAttempts = 0;
      caseObj.caseReport = null;
      caseObj.progress = {
        correctCount: 0,
        incorrectCount: 0,
        questionsCleared: 0,
        topicsMastered: [],
        topicsNeedingRevision: [],
        incorrectLog: []
      };

      caseObj.mystery.suspects.forEach((s, i) => {
        s.unlocked = i < 2;
        s.contradictionRevealed = false;
      });
      (caseObj.mystery.witnesses || []).forEach((w, i) => { w.unlocked = i < 1; });
      (caseObj.mystery.evidence || []).forEach((e, i) => { e.unlocked = i < 2; });
      (caseObj.mystery.secretConnections || []).forEach(c => { c.discovered = false; });

      const firstQ = caseObj.questionPlan[0];
      const firstSuspect = caseObj.mystery.suspects.find(s => s.id === firstQ.suspectId) || caseObj.mystery.suspects[0];
      const firstLoc = (caseObj.mystery.locations || []).find(l => l.id === firstQ.locationId) || (caseObj.mystery.locations || [])[0];

      caseObj.currentQuestion = {
        id: firstQ.id,
        level: firstQ.level,
        levelLabel: firstQ.levelLabel || `Level ${firstQ.level}`,
        prompt: firstQ.questionPrompt,
        targetConcept: firstQ.targetConcept,
        groundTruthFact: firstQ.groundTruthFact,
        suspectId: firstSuspect.id,
        suspectName: firstSuspect.name,
        locationName: firstLoc ? firstLoc.name : 'Central Archive',
        attemptCount: 0,
        unlockEvidenceId: firstQ.unlockEvidenceId || null,
        unlockSuspectId: firstQ.unlockSuspectId || null,
        unlockWitnessId: firstQ.unlockWitnessId || null,
        discoverConnectionId: firstQ.discoverConnectionId || null
      };

      caseObj.interrogationHistory = [
        {
          role: 'inspector',
          type: 'briefing',
          timestamp: new Date().toISOString(),
          text: `Case File ${caseObj.mystery.caseCode || '001'} reopened for fresh investigation: ${caseObj.mystery.caseTitle}.`
        },
        {
          role: 'inspector',
          type: 'question',
          level: firstQ.level,
          levelLabel: caseObj.currentQuestion.levelLabel,
          suspectName: firstSuspect.name,
          timestamp: new Date().toISOString(),
          text: firstQ.questionPrompt
        }
      ];

      saveCase(caseObj);
      return { ok: true, caseData: sanitizeCaseForClient(caseObj) };
    }
  };
})();
