/**
 * DeepSeek step guard — Host half.
 *
 * Gates `agent/pre-step` for DeepSeek-routed sessions: before the loop enters a
 * model step, the user is asked to confirm it. The card stays small and readable:
 * one Chinese conclusion line (produced by the route's own model), the calls the
 * previous step made with their arguments and outcome, and a short output
 * excerpt. A typed answer is injected into the next step as a live correction.
 *
 * Noise control: a step is asked about whenever the card has something to show —
 * its visible text, or a Chinese conclusion drawn from its reasoning. Only a
 * bare tool round (no thinking, no text) is skipped. The card also offers "skip
 * this turn" so one answer covers the rest of the turn. Declining returns
 * `{ kind: 'reject' }`, which ends the turn as `blocked` instead of spending
 * another model request.
 *
 * Zero `@deepseek-ai/*` imports on purpose: a locally linked bundle resolves no
 * such package from its own directory, so this file relies only on the runtime
 * contracts (`ctx.on`, `ctx.llm`, `ctx.userQuestions.ask`, the agent/session/
 * stream shapes) plus Node builtins for the failure log.
 *
 * @module dsh-deepseek-step-guard
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

/** Loader row name for this plugin. */
export const name = 'deepseek-step-guard'

/** `userQuestions` answers the card; `llm` writes the conclusion; `approval` gives one-click buttons. */
export const inject = ['userQuestions', 'llm', 'approval']

/** Defaults for every tunable value; the row's `config` mapping overrides them. */
const DEFAULTS = Object.freeze({
  enabled: true,
  providerPattern: 'deepseek',
  modelPattern: 'deepseek',
  confirmFirstStep: false,
  skipWhenEmpty: true,
  // The approval channel answers without a card only when the session's
  // approval policy is `ask`. Under `never` it returns `rejected` with no user
  // action, which would end turns on its own — so the card is the default.
  interaction: 'question',
  reasoningMode: 'off',
  maxDetailChars: 400,
  maxTools: 6,
  showToolArguments: true,
  showToolResults: true,
  showSuccessResults: false,
  maxArgChars: 160,
  maxResultChars: 160,
  pathSegments: 2,
  summary: 'llm',
  summaryMaxChars: 100,
  summaryTimeoutMs: 8000,
  onUnavailable: 'continue',
  header: '步骤确认',
  approveLabel: '继续',
  rejectLabel: '停止',
  skipLabel: '本轮跳过',
  approveDescription: '请求模型执行这一步',
  rejectDescription: '结束本回合，不再请求模型',
  skipDescription: '本回合后续步骤不再确认',
})

/** Instruction for the one-line Chinese conclusion. */
const SUMMARY_SYSTEM = [
  '你是会话内的审阅助手。把给定的一步「模型思考 + 工具调用」压成一句简体中文结论，',
  '说清这一步打算做什么或已经做了什么，不超过 100 个字。',
  '只输出这一句话本身：不要分点、不要编号、不要复述推理过程、不要引号或前缀。',
].join('')

/**
 * Validate the row's config mapping against {@link DEFAULTS}.
 * @param {unknown} raw - value of the loader row's `config` mapping.
 * @returns {typeof DEFAULTS} a complete config, or defaults for omitted fields.
 * @throws when a supplied value is invalid, so a misconfiguration fails at load.
 */
function resolveConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  const text = (key) => {
    const value = source[key]
    if (value === undefined || value === null) return DEFAULTS[key]
    if (typeof value !== 'string') throw new TypeError(`deepseek-step-guard: config.${key} must be a string`)
    return value
  }
  const flag = (key) => {
    const value = source[key]
    if (value === undefined || value === null) return DEFAULTS[key]
    if (typeof value !== 'boolean') throw new TypeError(`deepseek-step-guard: config.${key} must be a boolean`)
    return value
  }
  const count = (key, min, max) => {
    const value = source[key]
    if (value === undefined || value === null) return DEFAULTS[key]
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new TypeError(`deepseek-step-guard: config.${key} must be an integer from ${String(min)} to ${String(max)}`)
    }
    return value
  }
  const oneOf = (key, allowed) => {
    const value = text(key)
    if (!allowed.includes(value)) {
      throw new TypeError(`deepseek-step-guard: config.${key} must be one of ${allowed.join(', ')}`)
    }
    return value
  }

  const onUnavailable = oneOf('onUnavailable', ['continue', 'reject'])
  const approveLabel = text('approveLabel')
  const rejectLabel = text('rejectLabel')
  const skipLabel = text('skipLabel')
  if (new Set([approveLabel, rejectLabel, skipLabel]).size !== 3) {
    throw new TypeError('deepseek-step-guard: config.approveLabel, config.rejectLabel and config.skipLabel must differ')
  }

  return Object.freeze({
    enabled: flag('enabled'),
    providerPattern: text('providerPattern'),
    modelPattern: text('modelPattern'),
    confirmFirstStep: flag('confirmFirstStep'),
    skipWhenEmpty: flag('skipWhenEmpty'),
    interaction: oneOf('interaction', ['approval', 'question']),
    reasoningMode: oneOf('reasoningMode', ['off', 'tail', 'full']),
    maxDetailChars: count('maxDetailChars', 120, 20000),
    maxTools: count('maxTools', 0, 50),
    showToolArguments: flag('showToolArguments'),
    showToolResults: flag('showToolResults'),
    showSuccessResults: flag('showSuccessResults'),
    maxArgChars: count('maxArgChars', 20, 2000),
    maxResultChars: count('maxResultChars', 20, 2000),
    pathSegments: count('pathSegments', 0, 12),
    summary: oneOf('summary', ['llm', 'off']),
    summaryMaxChars: count('summaryMaxChars', 20, 400),
    summaryTimeoutMs: count('summaryTimeoutMs', 500, 60000),
    onUnavailable,
    header: text('header'),
    approveLabel,
    rejectLabel,
    skipLabel,
    approveDescription: text('approveDescription'),
    rejectDescription: text('rejectDescription'),
    skipDescription: text('skipDescription'),
  })
}

/**
 * Compile a case-insensitive route pattern.
 * @param {string} pattern - source text; an empty string disables that half of the filter.
 * @param {string} key - config key, used in the error message.
 * @returns {RegExp | undefined} the compiled pattern.
 * @throws when the pattern is not a valid regular expression.
 */
function compilePattern(pattern, key) {
  if (pattern === '') return undefined
  try {
    return new RegExp(pattern, 'i')
  } catch (error) {
    throw new TypeError(`deepseek-step-guard: config.${key} is not a valid regular expression`, { cause: error })
  }
}

/**
 * Whether the step's durable model selection is a DeepSeek route.
 * @param {{ provider?: unknown, model?: unknown } | undefined} selection - the step's `modelSelection`.
 * @param {RegExp | undefined} providerPattern - provider filter, or `undefined` for any provider.
 * @param {RegExp | undefined} modelPattern - model id filter, or `undefined` for any model.
 * @returns {boolean} true when either configured pattern matches its field.
 */
function matchesRoute(selection, providerPattern, modelPattern) {
  if (providerPattern === undefined && modelPattern === undefined) return true
  if (selection === undefined || selection === null || typeof selection !== 'object') return false
  const provider = typeof selection.provider === 'string' ? selection.provider : ''
  const model = typeof selection.model === 'string' ? selection.model : ''
  return (providerPattern !== undefined && providerPattern.test(provider))
    || (modelPattern !== undefined && modelPattern.test(model))
}

/**
 * Read the visible text and reasoning of one assembled assistant message.
 *
 * Reasoning rarely reaches `message.content`: adapters publish it as streamed
 * `reasoning-delta` chunks, which the durable `assistant/message` event keeps in
 * its compacted `stream` as `reasoning-chunks` runs. Both shapes are read here,
 * which is what makes the confirmation card worth reading at all.
 *
 * @param {unknown} message - `assistant/message` event data's `message`.
 * @param {unknown} stream - the same event's compacted `stream`.
 * @returns {{ text: string, reasoning: string }} both parts, empty when the step produced none.
 */
function readAssistantContent(message, stream) {
  let text = ''
  let reasoning = ''
  const content = message !== null && typeof message === 'object' && Array.isArray(message.content)
    ? message.content
    : []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') text += block.text
    else if (block.type === 'reasoning' && typeof block.text === 'string') reasoning += block.text
  }
  if (Array.isArray(stream)) {
    for (const record of stream) {
      if (record === null || typeof record !== 'object') continue
      if (record.type === 'reasoning-chunks' && Array.isArray(record.texts)) reasoning += record.texts.join('')
      else if (record.type === 'text-chunks' && Array.isArray(record.texts) && text === '') text += record.texts.join('')
    }
  }
  return { text, reasoning }
}

/**
 * Read the model-facing text of one `tool/result` message.
 * @param {unknown} message - `tool/result` event data's `message`.
 * @returns {{ text: string, isError: boolean }} the result text and failure flag.
 */
function readToolResult(message) {
  if (message === null || typeof message !== 'object') return { text: '', isError: false }
  let text = ''
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') text += block.text
    }
  }
  return { text, isError: message.isError === true }
}

/** Collapse any whitespace (including newlines) into single spaces. */
function oneLine(value) {
  return String(value).replace(/\s+/g, ' ').trim()
}

/**
 * Shorten absolute Windows paths inside one line.
 *
 * Cards repeat the same directory prefix (`D:\…\default-workspace\plugins\…`)
 * on every call, which crowds out the only part that differs. Keeping the last
 * `keep` segments preserves the file identity while dropping the shared prefix.
 *
 * @param {string} text - one-line text.
 * @param {number} keep - trailing segments to preserve; `0` disables shortening.
 * @returns {string} the text with shortened paths.
 */
function shortenPaths(text, keep) {
  if (!Number.isSafeInteger(keep) || keep <= 0) return text
  return text.replace(/([A-Za-z]:[\\/]|\\\\)[^\s"'`<>|*?]+/g, (match, prefix) => {
    const separator = match.includes('\\') ? '\\' : '/'
    const parts = match.slice(prefix.length).split(/[\\/]/).filter(part => part !== '')
    if (parts.length <= keep) return match
    return `…${separator}${parts.slice(-keep).join(separator)}`
  })
}

/**
 * Turn raw tool-call arguments into one readable line.
 *
 * A model emits arguments as a raw JSON string; a single-field call reads best as
 * its value (`python x.py --flag`), while a multi-field call joins its scalar
 * values. Anything unparsable falls back to the raw text.
 *
 * @param {unknown} raw - the `tool/call` event's `arguments` string.
 * @param {number} limit - maximum retained characters.
 * @param {number} segments - trailing path segments to keep, `0` for full paths.
 * @returns {string} the preview, empty when there is nothing to show.
 */
function previewArguments(raw, limit, segments) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  let value = raw
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'string') {
      value = parsed
    } else if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const parts = []
      for (const item of Object.values(parsed)) {
        if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') parts.push(String(item))
      }
      if (parts.length > 0) value = parts.join(' · ')
    }
  } catch { /* keep the raw text */ }
  const text = shortenPaths(oneLine(value), segments)
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/** Keep the head of a text within a character budget. */
function head(value, limit) {
  const text = value.trim()
  return text.length <= limit ? text : `${text.slice(0, limit)}…（已截断）`
}

/** Keep the tail of a text within a character budget. */
function tail(value, limit) {
  const text = value.trim()
  return text.length <= limit ? text : `…（已截断）${text.slice(text.length - limit)}`
}

/**
 * Shorten a conclusion at a sentence boundary instead of mid-clause.
 *
 * The model is asked for one sentence, but it overshoots sometimes. Cutting on
 * the last stop punctuation before the budget keeps the shown text readable;
 * a comma is the next best break, and a hard cut stays the last resort.
 *
 * @param {string} value - the model's conclusion.
 * @param {number} limit - maximum displayed characters.
 * @returns {string} the conclusion, shortened with an ellipsis when cut.
 */
function clipSentence(value, limit) {
  const text = value.replace(/\s+/g, ' ').trim()
  if (text.length <= limit) return text

  const window = text.slice(0, limit)
  const stops = ['。', '！', '？', '；', '!', '?', ';']
  let cut = -1
  for (const mark of stops) cut = Math.max(cut, window.lastIndexOf(mark))
  if (cut >= Math.floor(limit * 0.4)) return `${window.slice(0, cut + 1)}…`

  const commas = ['，', '、', ',', ' ']
  cut = -1
  for (const mark of commas) cut = Math.max(cut, window.lastIndexOf(mark))
  if (cut >= Math.floor(limit * 0.4)) return `${window.slice(0, cut).trimEnd()}…`

  return `${window.trimEnd()}…`
}

/**
 * Whether a recorded step has anything a human can review.
 * @param {{ turn: number, step: number, text: string, reasoning: string } | undefined} reviewed - candidate step.
 * @param {number} turn - open turn number.
 * @param {number} step - step about to start.
 * @returns {boolean} true when the step matches this turn and produced text or reasoning.
 */
function hasReviewableContent(reviewed, turn, step) {
  if (reviewed === undefined || reviewed.turn !== turn || reviewed.step !== step - 1) return false
  return reviewed.text.trim() !== '' || reviewed.reasoning.trim() !== ''
}

/**
 * Render one call as a single bullet: name, argument preview, and outcome.
 * @param {{ name: string, args: string, resultText: string, isError: boolean, recorded: boolean }} call - recorded call.
 * @param {typeof DEFAULTS} config - resolved config.
 * @returns {string} one markdown bullet.
 */
function renderCall(call, config) {
  const parts = [`\`${call.name}\``]
  if (config.showToolArguments) {
    const args = previewArguments(call.args, config.maxArgChars, config.pathSegments)
    if (args !== '') parts.push(`：${args}`)
  }
  if (config.showToolResults) {
    if (!call.recorded) {
      parts.push(' → 结果未记录')
    } else if (!call.isError && !config.showSuccessResults) {
      // A successful call's body is usually boilerplate ("The file … was
      // updated"); the word alone carries the whole message.
      parts.push(' → 成功')
    } else {
      const body = shortenPaths(oneLine(call.resultText), config.pathSegments)
      const clipped = body.length <= config.maxResultChars ? body : `${body.slice(0, config.maxResultChars)}…`
      parts.push(clipped === ''
        ? (call.isError ? ' → 失败' : ' → 成功')
        : ` → ${call.isError ? '失败' : '成功'}：${clipped}`)
    }
  }
  return `- ${parts.join('')}`
}

/**
 * Build the input for the one-line conclusion, including what each call did.
 * @param {{ calls: Array<{ name: string, args: string, resultText: string, isError: boolean, recorded: boolean }>, text: string, reasoning: string }} previous - reviewed step.
 * @param {typeof DEFAULTS} config - resolved config.
 * @returns {string} framed prompt text, empty when there is nothing to condense.
 */
function buildSummaryInput(previous, config) {
  const parts = []
  if (previous.calls.length > 0) {
    const rendered = previous.calls.map((call) => {
      const args = config.showToolArguments ? previewArguments(call.args, 300, config.pathSegments) : ''
      const outcome = !call.recorded
        ? '结果未记录'
        : call.isError
          ? `失败${call.resultText.trim() === '' ? '' : `：${shortenPaths(oneLine(call.resultText), config.pathSegments).slice(0, 300)}`}`
          : '成功'
      return `- ${call.name}${args === '' ? '' : `(${args})`} → ${outcome}`
    })
    parts.push(`上一步调用：\n${rendered.join('\n')}`)
  }
  if (previous.reasoning.trim() !== '') parts.push(`模型思考（原文可能是英文）：\n${previous.reasoning.trim()}`)
  return parts.join('\n\n')
}

/**
 * Ask the route's own model for a one-line Chinese conclusion.
 *
 * The whole step is used — nothing is truncated, and it is one request. The call
 * is an independent one-shot `ctx.llm.stream()`: nothing enters the session log
 * or the step's request, and a failure degrades instead of blocking the card.
 *
 * @param {object} input - call inputs.
 * @param {import('@deepseek-ai/cordis').Context} input.ctx - plugin context.
 * @param {{ provider?: string, model?: string } | undefined} input.selection - the step's route.
 * @param {{ calls: unknown[], text: string, reasoning: string }} input.previous - reviewed step.
 * @param {typeof DEFAULTS} input.config - resolved config.
 * @param {AbortSignal | undefined} input.signal - the step's cancellation signal.
 * @returns {Promise<string | undefined>} the conclusion, or `undefined` when unavailable.
 */
async function summarizeStep({ ctx, selection, previous, config, signal, sessionId }) {
  if (config.summary !== 'llm') return undefined
  const llm = ctx.llm
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') return undefined
  if (selection === undefined || selection === null) return undefined
  const { provider, model } = selection
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  const input = buildSummaryInput(previous, config)
  if (input === '') return undefined

  const text = await askModel({
    ctx, provider, model, system: SUMMARY_SYSTEM, text: input,
    timeoutMs: config.summaryTimeoutMs, signal, sessionId,
  })
  return text === undefined ? undefined : clipSentence(text, config.summaryMaxChars)
}

/**
 * One one-shot model request, reduced to its visible text.
 * @param {object} input - request inputs.
 * @param {import('@deepseek-ai/cordis').Context} input.ctx - plugin context.
 * @param {string} input.provider - provider route.
 * @param {string} input.model - model id.
 * @param {string} input.system - system instruction.
 * @param {string} input.text - user text.
 * @param {number} input.timeoutMs - per-request deadline.
 * @param {AbortSignal | undefined} input.signal - the step's cancellation signal.
 * @param {string | undefined} input.sessionId - session identity; the provider maps it to a routing header.
 * @returns {Promise<string | undefined>} collapsed text, or `undefined` on any failure.
 */
async function askModel({ ctx, provider, model, system, text, timeoutMs, signal, sessionId }) {
  const llm = ctx.llm
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') return undefined
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('deepseek-step-guard: summary timeout')), timeoutMs)
  const forward = () => controller.abort(signal?.reason)
  signal?.addEventListener?.('abort', forward, { once: true })

  try {
    let out = ''
    const finished = []
    const kinds = []
    const stream = llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      // No maxTokens: the provider's default ceiling applies, so a reasoning
      // model can think freely and still emit its one-sentence answer.
      ...sessionId === undefined ? {} : { sessionId },
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk === null || typeof chunk !== 'object') continue
      kinds.push(chunk.type === 'finish' ? `finish:${String(chunk.reason?.kind ?? '?')}` : chunk.type)
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
      else if (chunk.type === 'block-end') {
        const blockText = block_text(chunk)
        if (blockText !== undefined) finished.push(blockText)
      } else if (chunk.type === 'finish') {
        // `llm.stream()` normalizes provider failures into a terminal `error`
        // finish instead of throwing, so an unchecked finish looks like an
        // empty answer. Record the real reason.
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted') {
          const failure = chunk.reason?.failure ?? {}
          noteSummaryFailure(ctx, provider, model,
            `finish ${String(kind)}: ${String(failure.code ?? '?')} ${String(failure.message ?? '').slice(0, 200)}`)
        } else if (kind === 'max-tokens') {
          noteSummaryFailure(ctx, provider, model, 'finish max-tokens before any text (provider default ceiling)')
        }
      }
    }
    // Adapters that only publish whole blocks land here.
    if (out.trim() === '') out = finished.join('')
    const clean = out.replace(/\s+/g, ' ').trim()
    if (clean === '') {
      noteSummaryFailure(ctx, provider, model, `model returned no text (chunks: ${kinds.join(',') || '(none)'})`)
      return undefined
    }
    return clean
  } catch (error) {
    if (signal?.aborted !== true) {
      noteSummaryFailure(ctx, provider, model, error instanceof Error ? error.message : String(error))
    }
    return undefined
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', forward)
  }
}

/** Text of a `block-end` chunk, or `undefined` for other blocks. */
function block_text(chunk) {
  const block = chunk === null || typeof chunk !== 'object' ? undefined : chunk.block
  return block !== null && typeof block === 'object' && typeof block.text === 'string' ? block.text : undefined
}

/**
 * Diagnostic line beside this module, never throwing into the agent loop.
 *
 * The log sits next to the file rather than under `DSH_HOME`: the Host process
 * does not necessarily export that variable, and a silent no-write is
 * indistinguishable from "the plugin never loaded". Offline test harnesses have
 * no `ctx.logger`, so they never touch the real file.
 */
function noteDiagnostic(ctx, reason) {
  if (typeof ctx?.logger?.warn !== 'function') return
  try {
    const logPath = new URL('./step-guard.log', import.meta.url)
    appendFileSync(logPath, `${new Date().toISOString()}\t${reason}\n`)
  } catch { /* diagnostics are optional */ }
  try {
    ctx.logger.warn(`deepseek-step-guard: ${reason}`)
  } catch { /* logging is optional */ }
}

/** Record one summary failure without interrupting the confirmation. */
function noteSummaryFailure(ctx, provider, model, reason) {
  noteDiagnostic(ctx, `summary failed for ${provider}/${model}: ${reason}`)
}

/**
 * Build the compact confirmation detail.
 *
 * Layout, top to bottom, is fixed so the card reads the same every time:
 * route → conclusion → calls (name, arguments, outcome) → optional raw thinking
 * → what the two actions mean. The visible output is deliberately absent: it is
 * already in the transcript right above the card.
 *
 * @param {object} input - question inputs.
 * @param {number} input.turn - open turn number.
 * @param {number} input.step - step about to start.
 * @param {{ turn: number, step: number, text: string, reasoning: string, calls: unknown[] } | undefined} input.previous -
 *   the latest recorded model step for this session.
 * @param {{ provider?: string, model?: string } | undefined} input.selection - the step's model selection.
 * @param {string | undefined} input.summary - the one-line conclusion, when produced.
 * @param {typeof DEFAULTS} input.config - resolved config.
 * @returns {string} markdown rendered under the question.
 */
function buildDetail({ turn, step, previous, selection, summary, config }) {
  const lines = []
  if (selection !== undefined && selection !== null) {
    lines.push(`模型：\`${selection.provider ?? '?'}\` / \`${selection.model ?? '?'}\``)
  }

  const reviewed = previous !== undefined && previous.turn === turn && previous.step === step - 1
    ? previous
    : undefined

  if (reviewed === undefined) {
    lines.push('', step === 1 ? '这是本轮第 1 步，确认后模型开始回答。' : '没有可展示的上一步内容。')
    return lines.join('\n')
  }

  lines.push('', `**上一步结论**：${summary ?? '（摘要不可用）'}`)

  const calls = Array.isArray(reviewed.calls) ? reviewed.calls : []
  if (calls.length > 0) {
    lines.push('', '**上一步调用**')
    for (const call of calls) lines.push(renderCall(call, config))
  }
  // The visible output is already in the transcript above the card, so repeating
  // it here would only add noise. It still feeds the conclusion below.
  if (config.reasoningMode !== 'off' && reviewed.reasoning.trim() !== '') {
    const reasoning = config.reasoningMode === 'full'
      ? head(reviewed.reasoning, config.maxDetailChars)
      : tail(reviewed.reasoning, Math.min(config.maxDetailChars, 300))
    lines.push('', '**上一步思考原文**', reasoning)
  }

  return lines.join('\n')
}

/**
 * Split the human's answer into a verdict and any free-text note.
 *
 * Fails open: only an explicit "stop" ends the turn. A typed note is not
 * dropped — it is returned so the caller can inject it into the next step as a
 * live correction. An unreadable answer passes through as `continue`.
 *
 * @param {{ answers?: Array<{ id?: unknown, selected?: unknown, custom?: unknown }> } | undefined} answer - `ctx.userQuestions.ask` result.
 * @param {string} id - the answered question's id.
 * @param {typeof DEFAULTS} config - resolved config.
 * @returns {{ verdict: 'continue' | 'skip' | 'reject', note: string }} the verdict and any typed correction.
 */
function readAnswer(answer, id, config) {
  const answers = answer !== null && typeof answer === 'object' && Array.isArray(answer.answers) ? answer.answers : []
  const item = answers.find(entry => entry !== null && typeof entry === 'object' && entry.id === id)
  if (item === undefined) return { verdict: 'continue', note: '' }
  const selected = Array.isArray(item.selected) ? item.selected : []
  const note = typeof item.custom === 'string' ? item.custom.trim() : ''
  if (selected.includes(config.rejectLabel)) return { verdict: 'reject', note }
  if (selected.includes(config.skipLabel)) return { verdict: 'skip', note }
  return { verdict: 'continue', note }
}

/**
 * Build one user-role message carrying a live correction. It mirrors
 * `createUserMessage` without importing `@deepseek-ai/dsh-llm`: the agent loop
 * appends every non-`runtime-context` message of an `enter` decision to the
 * session log as `user/message`, so this note is both model-visible and durable.
 * @param {string} text - the correction text.
 * @returns {{ id: string, role: 'user', content: [{ type: 'text', text: string }], source: { kind: 'user' } }} the message.
 */
function makeUserNote(text) {
  const id = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/**
 * Install the guard.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context; listeners are removed with it.
 * @param {unknown} rawConfig - the loader row's `config` mapping.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return
  if (typeof ctx.userQuestions?.ask !== 'function') return

  const providerPattern = compilePattern(config.providerPattern, 'providerPattern')
  const modelPattern = compilePattern(config.modelPattern, 'modelPattern')

  /** Latest model step per Session: what the guard shows before the next one starts. */
  const steps = new WeakMap()

  /** Turn numbers whose remaining steps the user chose to skip; stale turns self-clear. */
  const skippedTurns = new WeakMap()

  ctx.on('session/event', (session, event) => {
    const data = event?.data
    if (session === undefined || data === null || typeof data !== 'object') return

    if (event.type === 'assistant/message') {
      if (typeof data.turn !== 'number' || typeof data.step !== 'number') return
      steps.set(session, {
        turn: data.turn,
        step: data.step,
        ...readAssistantContent(data.message, data.stream),
        calls: [],
      })
      return
    }

    if (event.type === 'tool/call') {
      const record = steps.get(session)
      if (record === undefined || record.turn !== data.turn || record.step !== data.step) return
      if (typeof data.name !== 'string' || record.calls.length >= config.maxTools) return
      record.calls.push({
        id: typeof data.callId === 'string' ? data.callId : '',
        name: data.name,
        args: typeof data.arguments === 'string' ? data.arguments : '',
        resultText: '',
        isError: false,
        recorded: false,
      })
      return
    }

    if (event.type === 'tool/result') {
      const record = steps.get(session)
      if (record === undefined) return
      const message = data.message
      const callId = message !== null && typeof message === 'object' && typeof message.toolCallId === 'string'
        ? message.toolCallId
        : typeof data.callId === 'string' ? data.callId : ''
      if (callId === '') return
      const call = record.calls.find(entry => entry.id === callId)
      if (call === undefined) return
      const { text, isError } = readToolResult(message)
      call.resultText = text
      call.isError = isError
      call.recorded = true
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, turn, step, signal, modelSelection } = payload ?? {}
    if (agent === undefined || typeof turn !== 'number' || typeof step !== 'number') return next()
    if (step === 1 && !config.confirmFirstStep) return next()
    if (agent.session?.header?.origin === 'subagent') return next()
    if (!matchesRoute(modelSelection, providerPattern, modelPattern)) return next()
    if (skippedTurns.get(agent.session) === turn) return next()

    const previous = steps.get(agent.session)
    // Nothing to review means nothing to confirm. Reasoning counts even when
    // `reasoningMode` hides the raw text: the card still shows its Chinese
    // conclusion. Only a step with neither thinking nor visible text — a bare
    // tool round — is skipped.
    if (config.skipWhenEmpty && step > 1 && !hasReviewableContent(previous, turn, step)) return next()

    const reviewed = previous !== undefined && previous.turn === turn && previous.step === step - 1
      ? previous
      : undefined
    const summary = reviewed === undefined
      ? undefined
      : await summarizeStep({
        ctx, selection: modelSelection, previous: reviewed, config, signal,
        sessionId: agent.session?.id,
      })

    const id = `deepseek-step-${String(turn)}-${String(step)}`
    const detail = buildDetail({ turn, step, previous, selection: modelSelection, summary, config })

    // Approval mode: the client renders this as buttons that answer on the first
    // click, so the user never has to select and then submit. It carries no
    // free-text field, which is why the question mode stays available.
    if (config.interaction === 'approval' && typeof ctx.approval?.request === 'function') {
      let outcome
      try {
        outcome = await ctx.approval.request({
          agent,
          toolName: 'step-confirmation',
          reason: detail,
          displayReason: { en: detail, zh: detail },
          signal,
        })
      } catch (error) {
        if (signal?.aborted === true) throw error
        outcome = 'unavailable'
      }
      if (outcome === 'allowed-once') return next()
      if (outcome === 'rejected') {
        // A `never` policy rejects in milliseconds with no prompt, so the raw
        // outcome cannot be read as a user decision. Fall through to the card —
        // only an explicit "stop" there ends the turn.
        noteDiagnostic(ctx, `approval rejected for step ${String(step)}; falling back to question card`)
      } else {
        // cancelled / unavailable
        if (signal?.aborted === true) throw Object.assign(new Error('step confirmation cancelled'), { name: 'AbortError' })
        return config.onUnavailable === 'reject' ? { kind: 'reject' } : next()
      }
    }

    const question = {
      id,
      header: config.header,
      question: `继续第 ${String(step)} 步（第 ${String(turn)} 轮）？`,
      detail,
      options: [
        { label: config.approveLabel, description: config.approveDescription },
        { label: config.skipLabel, description: config.skipDescription },
        { label: config.rejectLabel, description: config.rejectDescription },
      ],
    }

    let answer
    try {
      answer = await ctx.userQuestions.ask({ questions: [question], agent, signal })
    } catch (error) {
      // Cancellation belongs to the loop: let it settle the turn as aborted
      // instead of rewriting it into a blocked one.
      if (signal?.aborted === true) throw error
      return config.onUnavailable === 'reject' ? { kind: 'reject' } : next()
    }

    const { verdict, note } = readAnswer(answer, id, config)
    if (verdict === 'reject') return { kind: 'reject' }
    if (verdict === 'skip') {
      skippedTurns.set(agent.session, turn)
      return next()
    }
    if (note === '') return next()

    // The user typed a live correction: fold it into the step the loop is about
    // to enter as one extra user message, so the model acts on it immediately.
    const decision = await next()
    if (decision === undefined || decision.kind !== 'enter') return decision
    return { ...decision, messages: [...decision.messages, makeUserNote(note)] }
  })
}
