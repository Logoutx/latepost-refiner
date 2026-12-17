// ===== Deterministic Stage & File Checkpoint / Resume =====
// Persists hashed Scout & audited Refine records in <outputDir>/.refiner-checkpoint.json (mode 0o600)
// so a re-run with `--resume` skips unchanged Scout/Refine/Audit work and can generate new derivatives
// (summary / timeline / logic) directly on top of previously audited transcripts.
//
// Fail-closed guarantees:
//   • A file's refined output is reused ONLY when (1) source fingerprint matches, (2) glossary fingerprint
//     matches, (3) prior audit status was strictly 'ok', and (4) the on-disk refined file still exists
//     and matches its recorded SHA-256 hash.
//   • Garbled or missing scout findings are never saved or reused.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const CHECKPOINT_FILENAME = '.refiner-checkpoint.json'
const CHECKPOINT_VERSION = 1
const FILE_MODE = 0o600

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex')
}

// Hash the semantic spelling contract of a rendered 校对表.md (canonical → variants + lock/contested status)
// rather than raw markdown whitespace/headers, so round-tripping an unchanged persisted 校对表 through
// parseGlossary → renderGlossary on `--resume` stays stable while any real spelling/entity change invalidates.
export function glossaryFingerprint(glossaryText) {
  const raw = String(glossaryText || '').trim()
  if (!raw) return sha256Text('')
  const rules = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^- \*\*/.test(line))
    .map((line) => line.replace(/\s*〔核实(?:·[0-9]{4}-[0-9]{2})?〕\s*$/, '').replace(/\s*｜.*$/, '').trim())
    .sort()
  return sha256Text(rules.length ? rules.join('\n') : raw)
}

export function sha256File(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
  } catch {
    return null
  }
}

export function fileFingerprint(file = {}, { headingPolicy = 'none' } = {}) {
  const sourceHash = sha256File(file.path) || ''
  return sha256Text(JSON.stringify({
    sourceHash,
    headingPolicy: headingPolicy || 'none',
    speakerHints: file.speakerHints || '',
    notes: file.notes || '',
  }))
}

export function checkpointPath(outputDir) {
  return path.join(path.resolve(outputDir), CHECKPOINT_FILENAME)
}

export function loadCheckpoint(outputDir) {
  const fp = checkpointPath(outputDir)
  try {
    if (!fs.existsSync(fp)) return null
    const data = JSON.parse(fs.readFileSync(fp, 'utf8'))
    if (!data || data.schemaVersion !== CHECKPOINT_VERSION || typeof data !== 'object') return null
    return {
      schemaVersion: CHECKPOINT_VERSION,
      updatedAt: data.updatedAt || null,
      scouts: (data.scouts && typeof data.scouts === 'object') ? data.scouts : {},
      refined: (data.refined && typeof data.refined === 'object') ? data.refined : {},
      glossaryHash: typeof data.glossaryHash === 'string' ? data.glossaryHash : null,
    }
  } catch {
    return null
  }
}

export function saveCheckpoint(outputDir, state) {
  const fp = checkpointPath(outputDir)
  const payload = {
    schemaVersion: CHECKPOINT_VERSION,
    updatedAt: new Date().toISOString(),
    scouts: (state && state.scouts) || {},
    refined: (state && state.refined) || {},
    glossaryHash: (state && state.glossaryHash) || null,
  }
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true })
    const tmp = `${fp}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: FILE_MODE })
    fs.chmodSync(tmp, FILE_MODE)
    fs.renameSync(tmp, fp)
    return fp
  } catch {
    return null
  }
}

// Create the host capability hooks consumed by core/pipeline.js when `resume` is active (or saving state for future resumes).
export function createCheckpointCapabilities(outputDir, { enabled = false, headingPolicy = 'none' } = {}) {
  const existing = loadCheckpoint(outputDir) || {
    schemaVersion: CHECKPOINT_VERSION,
    scouts: {},
    refined: {},
    glossaryHash: null,
  }
  const state = {
    scouts: { ...(existing.scouts || {}) },
    refined: { ...(existing.refined || {}) },
    glossaryHash: existing.glossaryHash || null,
  }
  const resumed = { scoutReused: [], refinedReused: [] }

  const flush = () => saveCheckpoint(outputDir, state)

  return {
    resumed: () => ({ scoutReused: [...resumed.scoutReused], refinedReused: [...resumed.refinedReused] }),
    getScoutCheckpoint(file) {
      if (!enabled) return null
      const fp = fileFingerprint(file, { headingPolicy })
      const hit = state.scouts[file.label]
      if (!hit || hit.fileHash !== fp || !hit.finding) return null
      resumed.scoutReused.push(file.label)
      return hit.finding
    },
    saveScoutCheckpoint(file, finding) {
      if (!finding || typeof finding !== 'object') return
      const fp = fileFingerprint(file, { headingPolicy })
      state.scouts[file.label] = {
        fileHash: fp,
        savedAt: new Date().toISOString(),
        finding,
      }
      flush()
    },
    getRefinedCheckpoint(file, glossaryText) {
      if (!enabled) return null
      const fp = fileFingerprint(file, { headingPolicy })
      const gHash = glossaryFingerprint(glossaryText)
      const hit = state.refined[file.label]
      if (!hit || hit.auditStatus !== 'ok') return null
      if (hit.fileHash !== fp || hit.glossaryHash !== gHash) return null
      const outPath = file.outPath
      if (!outPath || !fs.existsSync(outPath)) return null
      const diskHash = sha256File(outPath)
      if (!diskHash || diskHash !== hit.outHash) return null
      resumed.refinedReused.push(file.label)
      return {
        path: outPath,
        outPath,
        headings: Array.isArray(hit.headings) ? hit.headings : [],
        key_fixes: Array.isArray(hit.key_fixes) ? hit.key_fixes : [],
        open_questions: [],
        speakerResolution: hit.speakerResolution || null,
        resumedFromCheckpoint: true,
        audit: {
          status: 'ok',
          hardFindings: [],
          softFindings: Array.isArray(hit.softFindings) ? hit.softFindings : [],
          repaired: false,
          repairAttempts: [],
          anchorsAdded: Number(hit.anchorsAdded) || 0,
          auditUnavailable: false,
        },
      }
    },
    saveRefinedCheckpoint(file, glossaryText, rep, auditResult) {
      if (!file || !file.outPath || !fs.existsSync(file.outPath)) return
      if (!auditResult || auditResult.status !== 'ok' || auditResult.auditUnavailable) return
      const fp = fileFingerprint(file, { headingPolicy })
      const gHash = glossaryFingerprint(glossaryText)
      const outHash = sha256File(file.outPath)
      if (!outHash) return
      state.glossaryHash = gHash
      state.refined[file.label] = {
        fileHash: fp,
        glossaryHash: gHash,
        outPath: path.resolve(file.outPath),
        outHash,
        headings: (rep && rep.headings) || [],
        key_fixes: (rep && rep.key_fixes) || [],
        speakerResolution: file.speakerResolution || null,
        auditStatus: 'ok',
        softFindings: (auditResult && auditResult.softFindings) || [],
        anchorsAdded: (auditResult && auditResult.anchorsAdded) || 0,
        savedAt: new Date().toISOString(),
      }
      flush()
    },
    // Check whether all requested files already have valid on-disk audited transcripts (for derivatives-only --resume).
    loadAuditedRefinedSet(files = []) {
      if (!enabled || !files.length) return null
      const out = []
      for (const file of files) {
        const fp = fileFingerprint(file, { headingPolicy })
        const hit = state.refined[file.label]
        if (!hit || hit.auditStatus !== 'ok' || hit.fileHash !== fp) return null
        if (!file.outPath || !fs.existsSync(file.outPath)) return null
        if (sha256File(file.outPath) !== hit.outHash) return null
        out.push({ file, hit })
      }
      return out
    },
  }
}
