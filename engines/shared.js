// ===== Shared engine primitives (DeepSeek + Gemini) =====
// Common output postconditions, validation oscillation tracking, error helpers,
// JSON/fence extraction, and bounded concurrency helpers shared across API engines.

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const MAX_TURNS = 100
export const MAX_OUTPUT_POSTCONDITION_NUDGES = 2
export const MAX_OUTPUT_VALIDATION_STATES = 8
export const FILE_TOOL_NAMES = new Set(['Read', 'Write', 'Edit', 'Concat'])
export const WRITE_TOOL_NAMES = new Set(['Write', 'Edit', 'Concat'])
// Online stages (verify/timeline) are the only ones allowed to search the web.
export const ONLINE_LABEL = /^(verify|timeline)/
// Big outputs (refine/logic/summary/timeline write whole docs via tool args / direct text)
export const BIG_LABEL = /^(refine|logic|summary|timeline)/i
export const maxTokensFor = (label = '') => (BIG_LABEL.test(label) ? 64000 : 16000)

export function safeProviderToken(value, maxLength = 200) {
  if (value == null) return null
  const text = String(value).trim()
  return text && text.length <= maxLength && /^[A-Za-z0-9._:-]+$/.test(text) ? text : null
}

export function agentError(code, message, retryable = false, providerSignal = null) {
  const err = new Error(message)
  err.code = code
  err.retryable = retryable
  if (providerSignal) err.providerSignal = providerSignal
  return err
}

export function outputSnapshot(filePath) {
  if (!filePath) return null
  const resolved = path.resolve(String(filePath))
  try {
    const stat = fs.statSync(resolved)
    const exists = stat.isFile()
    return {
      path: resolved,
      exists,
      bytes: exists ? stat.size : 0,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      sha256: exists ? createHash('sha256').update(fs.readFileSync(resolved)).digest('hex') : null,
    }
  } catch {
    return { path: resolved, exists: false, bytes: 0, mtimeMs: null, ctimeMs: null, sha256: null }
  }
}

export function checkOutputPostcondition(filePath, before) {
  if (!filePath) return { ok: true }
  const after = outputSnapshot(filePath)
  if (!after.exists) return { ok: false, code: 'OUTPUT_MISSING', message: `声明产物未生成：${after.path}` }
  if (after.bytes <= 0) return { ok: false, code: 'OUTPUT_EMPTY', message: `声明产物为空：${after.path}` }
  if (before && before.exists && before.sha256 === after.sha256) {
    return { ok: false, code: 'OUTPUT_NOT_UPDATED', message: `声明产物未在本代理调用中更新：${after.path}` }
  }
  return { ok: true, path: after.path, bytes: after.bytes, artifactHash: after.sha256 }
}

export function validationFingerprint(failure = {}) {
  const errors = Array.isArray(failure.errors)
    ? failure.errors.map((error) => ({ code: error && error.code, line: error && error.line }))
    : []
  return JSON.stringify({ code: failure.code || null, errors, message: failure.message || null })
}

export function validationStateKey(failure = {}) {
  return `${failure.artifactHash || 'no-artifact-hash'}\n${validationFingerprint(failure)}`
}

export function parseJSON(s) {
  if (s == null) return null
  if (typeof s === 'object') return s
  let t = String(s).trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) t = fence[1].trim()
  try { return JSON.parse(t) } catch { /* try to extract */ }
  const m = t.match(/[{[][\s\S]*[}\]]/)
  if (m) { try { return JSON.parse(m[0]) } catch { /* give up */ } }
  return null
}

// Strip an outer markdown code fence when a model wraps a direct text document (such as Turn IR v2) in ```...```.
export function stripOuterCodeFence(raw) {
  const text = String(raw == null ? '' : raw).trim()
  const m = text.match(/^```(?:markdown|md|html|text)?\s*\n([\s\S]*?)\n```\s*$/i)
  return m ? m[1].trim() : text
}

// Normalize a string prompt or { system, user } pair into { system, user }.
export function normalizePromptParts(promptOrParts) {
  if (promptOrParts && typeof promptOrParts === 'object' && !Array.isArray(promptOrParts)) {
    return {
      system: typeof promptOrParts.system === 'string' && promptOrParts.system.trim() ? promptOrParts.system : '',
      user: typeof promptOrParts.user === 'string' ? promptOrParts.user : '',
    }
  }
  return { system: '', user: String(promptOrParts == null ? '' : promptOrParts) }
}

export async function runOutputValidation(outputPath, beforeOutput, validateOutput) {
  const post = checkOutputPostcondition(outputPath, beforeOutput)
  if (!post.ok) return { ...post, kind: 'postcondition' }
  if (typeof validateOutput !== 'function') return post
  try {
    const validation = await validateOutput(post)
    if (validation === true || (validation && validation.ok === true)) return post
    return {
      ...(validation && typeof validation === 'object' ? validation : {}),
      ok: false,
      code: (validation && validation.code) || 'OUTPUT_VALIDATION_FAILED',
      message: (validation && validation.message) || '声明产物未通过结构校验',
      kind: 'validation',
      artifactHash: post.artifactHash,
    }
  } catch (error) {
    return {
      ok: false,
      code: (error && error.code) || 'OUTPUT_VALIDATION_FAILED',
      message: (error && error.message) || '声明产物结构校验异常',
      kind: 'validation',
      artifactHash: post.artifactHash,
    }
  }
}

export function makeValidationGuard({ getSignal }) {
  let outputPostconditionNudges = 0
  const outputValidationStates = []
  return function recordFailure(failure) {
    const signal = typeof getSignal === 'function' ? getSignal() : null
    if (failure.kind !== 'validation') {
      outputPostconditionNudges += 1
      if (outputPostconditionNudges >= MAX_OUTPUT_POSTCONDITION_NUDGES) {
        throw agentError(failure.code, failure.message, false, signal)
      }
      return
    }
    const stateKey = validationStateKey(failure)
    const previousIndex = outputValidationStates.lastIndexOf(stateKey)
    const immediatelyPrevious = previousIndex >= 0 && previousIndex === outputValidationStates.length - 1
    outputValidationStates.push(stateKey)
    if (immediatelyPrevious) {
      throw agentError(
        'OUTPUT_VALIDATION_NO_PROGRESS',
        `声明产物结构修正没有推进；最后诊断为 ${failure.code}: ${failure.message}`,
        false,
        signal,
      )
    }
    if (previousIndex >= 0) {
      throw agentError(
        'OUTPUT_VALIDATION_OSCILLATION',
        `声明产物结构修正在已见状态之间振荡；最后诊断为 ${failure.code}: ${failure.message}`,
        false,
        signal,
      )
    }
    if (outputValidationStates.length >= MAX_OUTPUT_VALIDATION_STATES) {
      throw agentError(
        'OUTPUT_VALIDATION_LIMIT',
        `声明产物结构修正达到安全上限（${MAX_OUTPUT_VALIDATION_STATES} 个不同状态）；最后诊断为 ${failure.code}: ${failure.message}`,
        false,
        signal,
      )
    }
  }
}

export function makeParallel() {
  return function parallel(thunks) {
    return Promise.all((thunks || []).map((t) => Promise.resolve().then(t).catch(() => null)))
  }
}

export function makePipeline() {
  return function pipeline(items, ...stages) {
    return Promise.all(
      (items || []).map(async (item, i) => {
        let v = item
        for (const stage of stages) {
          try { v = await stage(v, item, i) } catch { return null }
          if (!v) return null
        }
        return v
      }),
    )
  }
}
