require('dotenv').config();
const express = require('express');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const path = require('path');
const fs = require('fs').promises;
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data', 'cases');

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Temporary store for multi-step Case Creation (expires after 30 minutes)
const pendingExtractions = new Map();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 20 * 1024 * 1024, // 20 MB per file
    files: 12
  }
});

// Ensure persistence directory exists
async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

// Determine configured AI provider (keys remain strictly server-side)
function getProviderConfig() {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
    return {
      provider: 'gemini',
      name: 'Google Gemini',
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      supportsVision: true,
      supportsRawPdf: true
    };
  }
  if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim()) {
    return {
      provider: 'openai',
      name: process.env.OPENAI_BASE_URL ? 'OpenAI-Compatible API' : 'OpenAI',
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
      supportsVision: true,
      supportsRawPdf: false
    };
  }
  if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim()) {
    return {
      provider: 'anthropic',
      name: 'Anthropic Claude',
      model: process.env.ANTHROPIC_MODEL || 'claude-3-5-sonnet-latest',
      supportsVision: true,
      supportsRawPdf: false
    };
  }
  return {
    provider: null,
    name: 'Not Configured',
    supportsVision: false,
    supportsRawPdf: false
  };
}

// Robust JSON extractor for LLM responses
function extractJSON(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('Empty AI response');
  }
  let cleaned = rawText.trim();
  // Remove markdown code fences if present
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const slice = cleaned.slice(firstBrace, lastBrace + 1);
      return JSON.parse(slice);
    }
    throw new Error('Could not parse structured JSON from AI response');
  }
}

// Unified AI caller supporting Gemini, OpenAI, and Anthropic
async function callAI({ systemPrompt, userPrompt, images = [], rawPdfs = [], expectJson = true, temperature = 0.35 }) {
  const cfg = getProviderConfig();
  if (!cfg.provider) {
    throw new Error('No AI provider API key is configured on the server. Please add a key to your .env file.');
  }

  async function executeRequest(extraInstruction = '') {
    const fullUserPrompt = extraInstruction ? `${userPrompt}\n\n${extraInstruction}` : userPrompt;

    if (cfg.provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY.trim())}`;
      const parts = [{ text: fullUserPrompt }];

      for (const img of images) {
        parts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.base64
          }
        });
      }
      for (const pdf of rawPdfs) {
        parts.push({
          inlineData: {
            mimeType: 'application/pdf',
            data: pdf.base64
          }
        });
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

    if (cfg.provider === 'openai') {
      const url = `${cfg.baseUrl}/chat/completions`;
      const userContent = [{ type: 'text', text: fullUserPrompt }];
      for (const img of images) {
        userContent.push({
          type: 'image_url',
          image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
        });
      }

      const body = {
        model: cfg.model,
        temperature,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: images.length ? userContent : fullUserPrompt }
        ],
        ...(expectJson && !process.env.OPENAI_BASE_URL ? { response_format: { type: 'json_object' } } : {})
      };

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.OPENAI_API_KEY.trim()}`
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

    if (cfg.provider === 'anthropic') {
      const url = 'https://api.anthropic.com/v1/messages';
      const userContent = [];
      for (const img of images) {
        userContent.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: img.mimeType,
            data: img.base64
          }
        });
      }
      userContent.push({ type: 'text', text: fullUserPrompt });

      const body = {
        model: cfg.model,
        max_tokens: 4096,
        temperature,
        system: systemPrompt,
        messages: [{ role: 'user', content: userContent }]
      };

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY.trim(),
          'anthropic-version': '2023-06-01'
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
  } catch (err) {
    // One automatic repair attempt
    const retryRaw = await executeRequest('IMPORTANT: Return ONLY valid JSON matching the requested schema. No markdown fences or commentary.');
    return extractJSON(retryRaw);
  }
}

// Split plain text into logical pages for page-by-page analysis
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

// Extract PDF page-by-page using pdf-parse pagerender hook
async function extractPdfPages(buffer, fileName) {
  const pages = [];
  let pageIndex = 0;
  const data = await pdfParse(buffer, {
    pagerender: async (pageData) => {
      pageIndex += 1;
      const textContent = await pageData.getTextContent();
      let lastY = null;
      let text = '';
      for (const item of textContent.items) {
        if (lastY === item.transform[5] || lastY === null) {
          text += item.str;
        } else {
          text += '\n' + item.str;
        }
        lastY = item.transform[5];
      }
      const trimmed = text.trim();
      if (trimmed) {
        pages.push({ fileName, pageNumber: pageIndex, content: trimmed });
      }
      return trimmed;
    }
  });
  return { pages, totalPages: data.numpages || pageIndex };
}

// Extract notes from all uploaded files gracefully
async function extractNotesFromFiles(files, providerConfig) {
  const pages = [];
  const images = [];
  const rawPdfs = [];
  const warnings = [];
  const fileReports = [];

  for (const file of files) {
    const ext = path.extname(file.originalname).toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();

    if (!file.buffer || file.buffer.length === 0) {
      warnings.push(`"${file.originalname}" is empty (0 bytes) and was skipped.`);
      continue;
    }

    if (ext === '.txt' || ext === '.md' || mime === 'text/plain') {
      const text = file.buffer.toString('utf8').replace(/\u0000/g, '').trim();
      if (text.length < 15) {
        warnings.push(`"${file.originalname}" contains almost no readable text.`);
        continue;
      }
      const textPages = splitIntoPages(text, file.originalname);
      pages.push(...textPages);
      fileReports.push({ name: file.originalname, type: 'TXT', pagesRead: textPages.length, status: 'Extracted' });
    } else if (ext === '.docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      try {
        const result = await mammoth.extractRawText({ buffer: file.buffer });
        const text = (result.value || '').trim();
        if (text.length < 15) {
          warnings.push(`"${file.originalname}" appears blank or contains only embedded images.`);
          continue;
        }
        const docPages = splitIntoPages(text, file.originalname);
        pages.push(...docPages);
        fileReports.push({ name: file.originalname, type: 'DOCX', pagesRead: docPages.length, status: 'Extracted' });
      } catch (err) {
        warnings.push(`Could not read "${file.originalname}" as a valid DOCX file (${err.message}).`);
      }
    } else if (ext === '.doc') {
      warnings.push(`"${file.originalname}" uses legacy .doc format. Please save it as .docx or .pdf.`);
    } else if (ext === '.pdf' || mime === 'application/pdf') {
      try {
        const { pages: pdfPages, totalPages } = await extractPdfPages(file.buffer, file.originalname);
        const totalChars = pdfPages.reduce((sum, p) => sum + p.content.length, 0);
        if (totalChars >= 40) {
          pages.push(...pdfPages);
          fileReports.push({ name: file.originalname, type: 'PDF', pagesRead: pdfPages.length, totalPages, status: 'Extracted page-by-page' });
        } else if (providerConfig.supportsRawPdf) {
          rawPdfs.push({ fileName: file.originalname, base64: file.buffer.toString('base64') });
          fileReports.push({ name: file.originalname, type: 'PDF (Scanned)', pagesRead: totalPages || 1, status: 'Queued for Visual OCR' });
        } else {
          warnings.push(`"${file.originalname}" appears to be a scanned/image-based PDF with no selectable text. Please upload screenshots/images (PNG/JPG) of the pages or configure Gemini for direct scanned-PDF reading.`);
        }
      } catch (err) {
        warnings.push(`"${file.originalname}" appears corrupted or password-protected (${err.message}).`);
      }
    } else if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext) || ['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
      if (!providerConfig.supportsVision) {
        warnings.push(`"${file.originalname}" is an image, but the current AI provider configuration does not support Vision reading.`);
        continue;
      }
      const safeMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      images.push({
        fileName: file.originalname,
        mimeType: safeMime,
        base64: file.buffer.toString('base64')
      });
      fileReports.push({ name: file.originalname, type: 'Image Note', pagesRead: 1, status: 'Queued for Visual Reading' });
    } else {
      warnings.push(`Unsupported file type for "${file.originalname}". Accepted formats: PDF, DOCX, TXT, PNG, JPG, WEBP.`);
    }
  }

  return { pages, images, rawPdfs, warnings, fileReports };
}

// Persistence helpers
async function saveCase(caseObj) {
  await ensureDataDir();
  caseObj.updatedAt = new Date().toISOString();
  const filePath = path.join(DATA_DIR, `${caseObj.id}.json`);
  await fs.writeFile(filePath, JSON.stringify(caseObj, null, 2), 'utf8');
}

async function loadCase(caseId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(caseId)) {
    throw new Error('Invalid case ID');
  }
  const filePath = path.join(DATA_DIR, `${caseId}.json`);
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

// Strip hidden spoilers before sending state to the frontend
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

  const witnesses = caseObj.mystery.witnesses.map(w => ({
    id: w.id,
    name: w.name,
    role: w.role,
    conceptLink: w.conceptLink,
    statement: w.unlocked || isSolved ? w.statement : 'Witness has not yet been located.',
    unlocked: Boolean(w.unlocked || isSolved)
  }));

  const evidence = caseObj.mystery.evidence.map(e => ({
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

  const connections = caseObj.mystery.secretConnections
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
    status: caseObj.status, // 'active' | 'final_unlocked' | 'solved'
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

// ==================== ACCESS CONTROL & PER-STUDENT ISOLATION ====================

function getConfiguredAccessCode() {
  return (process.env.ACCESS_CODE || '').trim();
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAccessAuthorized(req, candidateCode) {
  const required = getConfiguredAccessCode();
  if (!required) return true;
  const supplied = candidateCode !== undefined ? candidateCode : (req.headers['x-access-code'] || '');
  return safeEqual(String(supplied).trim(), required);
}

function getClientId(req) {
  const raw = (req.headers['x-client-id'] || '').toString().trim();
  return /^[a-zA-Z0-9_-]{8,64}$/.test(raw) ? raw : null;
}

function requireAuthorizedCaseAccess(req, res, next) {
  if (!isAccessAuthorized(req)) {
    return res.status(401).json({ error: 'Invalid or missing access code.', code: 'ACCESS_CODE_REQUIRED' });
  }
  const clientId = getClientId(req);
  if (!clientId) {
    return res.status(400).json({ error: 'Missing valid client session ID.' });
  }
  req.clientId = clientId;
  next();
}

async function loadOwnedCase(caseId, clientId) {
  const caseObj = await loadCase(caseId);
  if (caseObj.ownerId !== clientId) {
    const err = new Error('Case file not found.');
    err.statusCode = 404;
    throw err;
  }
  return caseObj;
}

// ==================== API ROUTES ====================

app.get('/api/health', (req, res) => {
  const cfg = getProviderConfig();
  const accessCodeRequired = Boolean(getConfiguredAccessCode());
  res.json({
    ok: true,
    providerConfigured: Boolean(cfg.provider),
    providerName: cfg.name,
    supportsVision: cfg.supportsVision,
    supportsRawPdf: cfg.supportsRawPdf,
    accessCodeRequired,
    authorized: isAccessAuthorized(req)
  });
});

app.post('/api/auth/verify', (req, res) => {
  const code = (req.body?.code || '').toString().trim();
  if (!isAccessAuthorized(req, code)) {
    return res.status(401).json({ ok: false, error: 'Incorrect access code. Ask the site owner for the classmate passcode.' });
  }
  res.json({ ok: true });
});

app.use('/api/cases', requireAuthorizedCaseAccess);

app.get('/api/cases', async (req, res) => {
  try {
    await ensureDataDir();
    const files = await fs.readdir(DATA_DIR);
    const list = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(DATA_DIR, file), 'utf8');
        const c = JSON.parse(raw);
        if (c.ownerId !== req.clientId) continue;
        const totalAttempts = c.progress.correctCount + c.progress.incorrectCount;
        const accuracy = totalAttempts > 0 ? Math.round((c.progress.correctCount / totalAttempts) * 100) : 100;
        const completionPct = c.status === 'solved'
          ? 100
          : Math.min(95, Math.round((c.progress.questionsCleared / (c.questionPlan.length || 1)) * 95));
        list.push({
          id: c.id,
          caseTitle: c.mystery.caseTitle,
          caseCode: c.mystery.caseCode,
          subject: c.chapterMeta.subject,
          chapterTitle: c.chapterMeta.chapterTitle,
          status: c.status,
          accuracy,
          completionPct,
          updatedAt: c.updatedAt
        });
      } catch (_) {
        // Ignore corrupt single file
      }
    }
    list.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    res.json({ cases: list });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load case archive.' });
  }
});

app.get('/api/cases/:id', async (req, res) => {
  try {
    const caseObj = await loadOwnedCase(req.params.id, req.clientId);
    res.json({ caseData: sanitizeCaseForClient(caseObj) });
  } catch (err) {
    res.status(404).json({ error: 'Case file not found.' });
  }
});

app.delete('/api/cases/:id', async (req, res) => {
  try {
    if (!/^[a-zA-Z0-9_-]+$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid case ID.' });
    }
    await loadOwnedCase(req.params.id, req.clientId);
    await fs.unlink(path.join(DATA_DIR, `${req.params.id}.json`));
    res.json({ ok: true });
  } catch (err) {
    res.status(404).json({ error: 'Case file not found.' });
  }
});

// STAGE 1 OF CASE CREATION: Extract & validate uploaded notes
app.post('/api/cases/extract', (req, res) => {
  upload.array('notes', 12)(req, res, async (uploadErr) => {
    if (uploadErr) {
      return res.status(400).json({ error: uploadErr.message || 'File upload failed.' });
    }
    try {
      const cfg = getProviderConfig();
      if (!cfg.provider) {
        return res.status(503).json({
          error: 'No AI API key is configured on the server. Add GEMINI_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY to .env and restart the server.'
        });
      }

      const files = req.files || [];
      if (files.length === 0) {
        return res.status(400).json({ error: 'Please upload at least one PDF, DOCX, TXT, or image note.' });
      }

      const extracted = await extractNotesFromFiles(files, cfg);
      if (extracted.pages.length === 0 && extracted.images.length === 0 && extracted.rawPdfs.length === 0) {
        return res.status(400).json({
          error: 'None of the uploaded files contained readable academic content.',
          warnings: extracted.warnings
        });
      }

      const extractionId = crypto.randomUUID();
      pendingExtractions.set(extractionId, {
        ownerId: req.clientId,
        createdAt: Date.now(),
        subjectHint: (req.body.subjectHint || '').trim(),
        examFocus: (req.body.examFocus || '').trim(),
        ...extracted
      });

      // Clean expired extractions (> 30 mins)
      const now = Date.now();
      for (const [k, v] of pendingExtractions.entries()) {
        if (now - v.createdAt > 30 * 60 * 1000) pendingExtractions.delete(k);
      }

      res.json({
        extractionId,
        fileReports: extracted.fileReports,
        warnings: extracted.warnings,
        totalTextPages: extracted.pages.length,
        totalImages: extracted.images.length,
        totalScannedPdfs: extracted.rawPdfs.length
      });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to read uploaded notes.' });
    }
  });
});

// STAGE 2 OF CASE CREATION: Note Analysis Engine -> Build Hidden Knowledge Database
app.post('/api/cases/build-knowledge', async (req, res) => {
  try {
    const { extractionId } = req.body;
    const bundle = pendingExtractions.get(extractionId);
    if (!bundle || bundle.ownerId !== req.clientId) {
      return res.status(404).json({ error: 'Extraction session expired. Please upload your notes again.' });
    }

    const systemPrompt = `You are a meticulous Academic Note Analysis Engine.
Read the uploaded school/college notes carefully, page by page.
CRITICAL GROUNDING RULE:
- Extract ONLY information present in the provided notes or images.
- NEVER invent, extrapolate, or add external academic facts not found in the material.
- Do not skip small but examination-relevant details (conditions, exceptions, units, dates, NCERT-style points).
- If an image or page is partially illegible or blank, mention it in "unreadableNotes" rather than guessing.
Return ONLY valid JSON.`;

    // Format text pages cleanly, capping huge inputs safely while preserving page tags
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
${formattedPages || '[No selectable text pages; analyze the attached images/scanned PDFs carefully page by page.]'}

Return JSON with this exact schema:
{
  "subject": "Detected academic subject",
  "chapterTitle": "Detected chapter or topic title",
  "readabilityOk": true,
  "unreadableNotes": ["Any warnings if pages/images were hard to read, else empty array"],
  "pageSummaries": [
    { "source": "filename & page", "keyTakeaway": "string" }
  ],
  "facts": [
    { "id": "F1", "topic": "subtopic", "fact": "exact academic fact", "source": "filename p.X" }
  ],
  "definitions": [
    { "id": "D1", "term": "string", "definition": "exact definition from notes", "source": "filename p.X" }
  ],
  "datesNamesEvents": [
    { "id": "E1", "item": "date/name/event", "detail": "significance in notes", "source": "filename p.X" }
  ],
  "formulasEquations": [
    { "id": "Q1", "name": "formula/equation name", "expression": "formula or equation", "conditions": "variables/conditions", "source": "filename p.X" }
  ],
  "scientificConcepts": [
    { "id": "C1", "concept": "concept name", "mechanismOrRule": "how/why it works according to notes", "source": "filename p.X" }
  ],
  "examples": [
    { "id": "X1", "concept": "related concept", "example": "example from notes", "source": "filename p.X" }
  ],
  "relationships": [
    { "id": "R1", "conceptA": "string", "conceptB": "string", "relationship": "how they interact or depend on each other", "source": "filename p.X" }
  ],
  "similaritiesDifferences": [
    { "id": "S1", "itemA": "string", "itemB": "string", "comparison": "similarities and differences from notes", "source": "filename p.X" }
  ],
  "commonlyConfused": [
    { "id": "M1", "pair": "Concept X vs Concept Y", "clarification": "exact distinction in notes", "source": "filename p.X" }
  ],
  "examPoints": [
    { "id": "N1", "point": "important examination / NCERT-style detail or exception", "source": "filename p.X" }
  ]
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
      return res.status(400).json({
        error: 'The uploaded material did not contain enough readable academic facts to construct an investigation. Please upload clearer or more detailed notes.'
      });
    }

    bundle.knowledgeDB = knowledgeDB;
    pendingExtractions.set(extractionId, bundle);

    res.json({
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
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Note Analysis Engine failed.' });
  }
});

// STAGE 3 OF CASE CREATION: Mystery Conversion Engine -> Crime Scene, Suspects, Connections, Question Plan
app.post('/api/cases/build-mystery', async (req, res) => {
  try {
    const { extractionId } = req.body;
    const bundle = pendingExtractions.get(extractionId);
    if (!bundle || !bundle.knowledgeDB || bundle.ownerId !== req.clientId) {
      return res.status(404).json({ error: 'Analyzed notes not found. Please start a new upload.' });
    }

    const db = bundle.knowledgeDB;

    const systemPrompt = `You are the Master Narrative Architect for "THE EVIDENCE ROOM", an atmospheric detective learning game.
Transform the provided Hidden Knowledge Database into an original, compelling, non-graphic mystery investigation (e.g., a locked-room sabotage, vanished archival formula, forged historical ledger, missing laboratory specimen, or disrupted clockwork protocol).
STRICT RULES:
1. NO graphic violence or gore. Keep it classic detective noir mystery.
2. Every suspect MUST represent a real academic concept, event, formula, or entity from the Hidden Knowledge Database.
3. Every alibi, motive, contradiction, evidence clue, and secret connection MUST be grounded strictly in the academic facts from the database. NEVER invent external academic facts.
4. Create a progressive Question Plan of 9 to 12 questions (scaled to the depth of the notes) covering Levels 1 to 5 and touching every important part of the chapter:
   - Level 1 (Basic evidence identification): 2-3 questions
   - Level 2 (Understanding the evidence): 2 questions
   - Level 3 (Connecting multiple clues): 2 questions
   - Level 4 (Detecting contradictions / commonly confused concepts): 2 questions
   - Level 5 (Solving the mystery using the entire chapter): 1-2 synthesis questions
5. Exactly 2 suspects, 1 witness, 3 locations, and 2 pieces of evidence should start with "unlocked": true. All others start with "unlocked": false so the player unlocks them by answering questions!
Return ONLY valid JSON.`;

    const userPrompt = `Convert this Hidden Knowledge Database into a Detective Mystery Case:
${JSON.stringify(db, null, 2)}

Return JSON matching this exact schema:
{
  "caseTitle": "Evocative noir case title",
  "caseCode": "CASE-XXX",
  "setting": "Atmospheric location & era/context fitting the subject",
  "incidentBrief": "2-3 sentence gripping non-graphic opening briefing describing what went wrong and why the detective was summoned",
  "locations": [
    { "id": "L1", "name": "Location Name", "description": "Atmospheric description tied to a syllabus subtopic", "clueNote": "Environmental detail hinting at a concept" }
  ],
  "suspects": [
    {
      "id": "S1",
      "name": "Fictional Suspect Name (or personified concept title)",
      "role": "Their role in the setting",
      "conceptRepresented": "Exact concept/event/entity from the notes",
      "alibi": "Fictional alibi embedding a real syllabus detail",
      "motive": "Fictional motive tied to their academic role/relationship",
      "statement": "Their interrogation statement (may contain a subtle academic flaw if guilty or suspicious)",
      "contradictionClue": "The exact syllabus contradiction or verification behind their statement",
      "unlocked": true
    }
  ],
  "culpritId": "S_ID of the true culprit (chosen from suspects)",
  "culpritSolution": "Complete explanation of whodunit, how the syllabus contradictions prove it, and how the chapter concepts connect",
  "witnesses": [
    {
      "id": "W1",
      "name": "Witness Name",
      "role": "Role",
      "conceptLink": "Academic detail they witnessed",
      "statement": "Witness testimony grounded in a fact/example from notes",
      "unlocked": true
    }
  ],
  "evidence": [
    {
      "id": "EV1",
      "title": "Evidence Item Title",
      "category": "Document | Specimen | Formula Log | Encrypted Note | Artifact",
      "summary": "What the item shows in the mystery",
      "hiddenMessage": "Decoded clue or hidden syllabus insight inside this evidence",
      "academicConcept": "Exact fact/formula/definition from notes",
      "sourceRef": "filename p.X",
      "linkedSuspectIds": ["S1"],
      "unlocked": true
    }
  ],
  "secretConnections": [
    {
      "id": "CONN1",
      "fromId": "S1",
      "toId": "S2",
      "conceptA": "Concept 1",
      "conceptB": "Concept 2",
      "mysteryClue": "Why these two clues/suspects unexpectedly link together in the crime",
      "academicExplanation": "The real academic relationship/comparison/cause-effect from the notes",
      "discovered": false
    }
  ],
  "questionPlan": [
    {
      "id": "Q1",
      "level": 1,
      "levelLabel": "Level 1: Evidence Identification",
      "targetConcept": "Short topic label",
      "suspectId": "S1",
      "locationId": "L1",
      "groundTruthFact": "The exact answer & source reference from the notes",
      "questionPrompt": "Atmospheric detective question testing the concept (ONE question only, answerable in student's own words)",
      "unlockEvidenceId": "EV3",
      "unlockSuspectId": "S3",
      "unlockWitnessId": null,
      "discoverConnectionId": null
    }
  ]
}
Ensure at least 4 suspects, at least 2 witnesses, at least 6 evidence items, at least 3 secretConnections (using valid suspect/evidence IDs for fromId/toId), and 9-12 questionPlan items covering Levels 1 through 5.`;

    const mystery = await callAI({
      systemPrompt,
      userPrompt,
      expectJson: true,
      temperature: 0.45
    });

    // Defensive normalization to guarantee valid starting state
    if (!Array.isArray(mystery.suspects) || mystery.suspects.length < 3) {
      throw new Error('Generated case did not include enough suspects.');
    }
    if (!Array.isArray(mystery.questionPlan) || mystery.questionPlan.length < 4) {
      throw new Error('Generated case did not include a valid interrogation plan.');
    }

    // Guarantee at least 2 suspects, 1 witness, 2 evidence start unlocked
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

    const caseId = `case_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const caseObj = {
      id: caseId,
      ownerId: req.clientId,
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

    await saveCase(caseObj);
    pendingExtractions.delete(extractionId);

    res.json({
      ok: true,
      caseData: sanitizeCaseForClient(caseObj)
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Mystery Conversion Engine failed.' });
  }
});

// Helper to unlock next rewards on correct answer or skip-with-explanation
function applyQuestionUnlocks(caseObj, q) {
  const unlocked = { evidence: [], suspects: [], witnesses: [], connections: [] };

  // Unlock targeted evidence or next locked evidence
  let ev = caseObj.mystery.evidence.find(e => e.id === q.unlockEvidenceId && !e.unlocked);
  if (!ev) ev = caseObj.mystery.evidence.find(e => !e.unlocked);
  if (ev) {
    ev.unlocked = true;
    unlocked.evidence.push(ev);
  }

  // Unlock targeted suspect or next locked suspect
  let susp = caseObj.mystery.suspects.find(s => s.id === q.unlockSuspectId && !s.unlocked);
  if (!susp && caseObj.progress.questionsCleared % 2 === 0) {
    susp = caseObj.mystery.suspects.find(s => !s.unlocked);
  }
  if (susp) {
    susp.unlocked = true;
    unlocked.suspects.push({ id: susp.id, name: susp.name, role: susp.role, conceptRepresented: susp.conceptRepresented });
  }

  // Reveal contradiction if Level 4+
  if (q.level >= 4) {
    const activeSusp = caseObj.mystery.suspects.find(s => s.id === q.suspectId);
    if (activeSusp) activeSusp.contradictionRevealed = true;
  }

  // Unlock witness if specified or periodically
  let wit = (caseObj.mystery.witnesses || []).find(w => w.id === q.unlockWitnessId && !w.unlocked);
  if (!wit && caseObj.progress.questionsCleared % 3 === 1) {
    wit = (caseObj.mystery.witnesses || []).find(w => !w.unlocked);
  }
  if (wit) {
    wit.unlocked = true;
    unlocked.witnesses.push(wit);
  }

  // Discover hidden connection if Level >= 3 or specified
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

// Advance to next question or unlock Final Investigation
function advanceInterrogation(caseObj) {
  caseObj.currentPlanIndex += 1;
  if (caseObj.currentPlanIndex >= caseObj.questionPlan.length) {
    // Unlock everything remaining so player can review full evidence in Final Investigation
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

// INTERROGATION: Submit student answer
app.post('/api/cases/:id/interrogate', async (req, res) => {
  try {
    const caseObj = await loadOwnedCase(req.params.id, req.clientId);
    if (caseObj.status !== 'active' || !caseObj.currentQuestion) {
      return res.status(400).json({ error: 'No active interrogation question. Check Final Investigation or Case Report.' });
    }

    const answer = (req.body.answer || '').trim();
    if (!answer) {
      return res.status(400).json({ error: 'Please enter your deduction before submitting.' });
    }

    const q = caseObj.currentQuestion;
    const nextAttempt = (q.attemptCount || 0) + 1;

    // Record user's message in history
    caseObj.interrogationHistory.push({
      role: 'detective',
      type: 'answer',
      timestamp: new Date().toISOString(),
      text: answer
    });

    const systemPrompt = `You are the Chief Inspector / Game Master in "THE EVIDENCE ROOM".
Evaluate the student detective's natural-language answer STRICTLY against the Hidden Knowledge Database and the Ground Truth Fact.
RULES:
1. Accept valid answers expressed in the student's own words if the core academic meaning matches the notes. Be fair about phrasing, while strict about key syllabus conditions/facts.
2. NEVER invent academic facts outside the Hidden Knowledge Database.
3. IF CORRECT:
   - "correct": true
   - "detectiveResponse": Congratulate them in noir detective character (1-2 sentences) without sounding like a generic school quiz.
   - "academicExplanation": Briefly explain why their answer is right (citing the note fact) AND connect it to another related concept in the chapter.
   - "hint": null
4. IF INCORRECT:
   - "correct": false
   - DO NOT reveal the correct answer!
   - "detectiveResponse": Tell them in character that something doesn't quite match the evidence on file.
   - "hint": If attemptNumber == 1, give a SUBTLE directional hint. If attemptNumber >= 2, give a STRONGER hint pointing to the specific mechanism, relationship, or detail without giving away the exact answer word-for-word.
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
{
  "correct": true or false,
  "detectiveResponse": "string",
  "academicExplanation": "string or null",
  "hint": "string or null"
}`;

    const evaluation = await callAI({
      systemPrompt,
      userPrompt,
      expectJson: true,
      temperature: 0.25
    });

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
      await saveCase(caseObj);

      return res.json({
        correct: true,
        unlocked,
        caseData: sanitizeCaseForClient(caseObj)
      });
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

      await saveCase(caseObj);

      return res.json({
        correct: false,
        caseData: sanitizeCaseForClient(caseObj)
      });
    }
  } catch (err) {
    res.status(500).json({ error: err.message || 'Interrogation evaluation failed.' });
  }
});

// INTERROGATION: Reveal explanation ONLY after at least 1 incorrect attempt & user request
app.post('/api/cases/:id/reveal-explanation', async (req, res) => {
  try {
    const caseObj = await loadOwnedCase(req.params.id, req.clientId);
    if (caseObj.status !== 'active' || !caseObj.currentQuestion) {
      return res.status(400).json({ error: 'No active question to reveal.' });
    }
    const q = caseObj.currentQuestion;
    if ((q.attemptCount || 0) < 1) {
      return res.status(400).json({ error: 'Investigate and submit at least one attempt before requesting the archive file.' });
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
    await saveCase(caseObj);

    res.json({
      ok: true,
      unlocked,
      caseData: sanitizeCaseForClient(caseObj)
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to reveal explanation.' });
  }
});

// FINAL INVESTIGATION: Accuse culprit & explain syllabus reasoning
app.post('/api/cases/:id/final-investigation', async (req, res) => {
  try {
    const caseObj = await loadOwnedCase(req.params.id, req.clientId);
    if (caseObj.status !== 'final_unlocked') {
      return res.status(400).json({ error: 'Final Investigation is not currently awaiting verdict.' });
    }

    const { culpritId, reasoning } = req.body;
    if (!culpritId || !reasoning || reasoning.trim().length < 20) {
      return res.status(400).json({ error: 'Select a culprit and provide a detailed explanation connecting the contradictions and chapter facts.' });
    }

    caseObj.finalAttempts = (caseObj.finalAttempts || 0) + 1;
    const accused = caseObj.mystery.suspects.find(s => s.id === culpritId);
    const trueCulprit = caseObj.mystery.suspects.find(s => s.id === caseObj.mystery.culpritId);
    const correctCulprit = culpritId === caseObj.mystery.culpritId;

    const evalSystem = `You are the Chief Inspector presiding over the Final Investigation tribunal.
Evaluate whether the detective identified the right culprit AND demonstrated solid academic reasoning using the actual syllabus notes.
- Allow a verdict to pass ("accepted": true) if they chose the correct culprit AND accurately explained key syllabus facts/contradictions (or if this is attempt >= 2 and they identified the culprit or showed genuine syllabus understanding, guide and resolve cleanly).
- If they chose the wrong culprit or missed core syllabus reasoning on attempt 1, set "accepted": false and give pointed detective feedback without spoiling the culprit yet.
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
{
  "accepted": true or false,
  "inspectorFeedback": "Atmospheric evaluation of their culprit choice and academic reasoning",
  "missedPoints": ["Any syllabus facts or contradictions they overlooked"]
}`;

    const verdictEval = await callAI({
      systemPrompt: evalSystem,
      userPrompt: evalPrompt,
      expectJson: true,
      temperature: 0.25
    });

    if (!verdictEval.accepted && caseObj.finalAttempts < 2) {
      await saveCase(caseObj);
      return res.json({
        solved: false,
        feedback: verdictEval.inspectorFeedback,
        missedPoints: verdictEval.missedPoints || [],
        caseData: sanitizeCaseForClient(caseObj)
      });
    }

    // Generate comprehensive FINAL CASE REPORT grounded in uploaded notes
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
  "mysteryResolutionEpilogue": "Cinematic non-graphic epilogue revealing how the mystery unfolded and how the syllabus truths cracked the case",
  "verdictFeedback": "Personalized assessment of the student's final deduction",
  "importantFactsLearned": [
    { "category": "Fact / Definition / Formula / Exam Point", "detail": "string", "source": "page ref" }
  ],
  "conceptsStruggledWith": ["List of concepts needing review"],
  "incorrectAnswersReviewed": [
    { "question": "string", "whatWentWrong": "string", "correctExplanation": "string" }
  ],
  "hiddenConnectionsSummary": [
    { "pair": "Concept A ↔ Concept B", "explanation": "academic significance" }
  ],
  "importantExamQuestions": [
    { "question": "Exam-style question strictly from notes", "modelAnswer": "Concise accurate answer from notes", "marksHint": "2-3 marks / conceptual" }
  ],
  "revisionChecklist": ["Actionable revision items based on weak areas & key exam points"]
}`;

    const caseReport = await callAI({
      systemPrompt: reportSystem,
      userPrompt: reportPrompt,
      expectJson: true,
      temperature: 0.25
    });

    caseObj.status = 'solved';
    caseObj.caseReport = caseReport;
    caseObj.interrogationHistory.push({
      role: 'inspector',
      type: 'solved',
      timestamp: new Date().toISOString(),
      text: `CASE CLOSED. ${caseReport.mysteryResolutionEpilogue}`
    });

    await saveCase(caseObj);

    res.json({
      solved: true,
      caseData: sanitizeCaseForClient(caseObj)
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Final investigation evaluation failed.' });
  }
});

// RESET CURRENT CASE: Replay investigation from Question 1 using the same analyzed notes
app.post('/api/cases/:id/reset', async (req, res) => {
  try {
    const caseObj = await loadOwnedCase(req.params.id, req.clientId);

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
    caseObj.mystery.witnesses.forEach((w, i) => {
      w.unlocked = i < 1;
    });
    caseObj.mystery.evidence.forEach((e, i) => {
      e.unlocked = i < 2;
    });
    caseObj.mystery.secretConnections.forEach(c => {
      c.discovered = false;
    });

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

    await saveCase(caseObj);
    res.json({ ok: true, caseData: sanitizeCaseForClient(caseObj) });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to reset case.' });
  }
});

// Fallback to index.html for SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

ensureDataDir().then(() => {
  app.listen(PORT, () => {
    const cfg = getProviderConfig();
    console.log(`\n🕵️  THE EVIDENCE ROOM running at http://localhost:${PORT}`);
    console.log(`🔎 AI Provider: ${cfg.name}${cfg.provider ? ` (${cfg.model})` : ' — Add API key to .env'}\n`);
  });
});
