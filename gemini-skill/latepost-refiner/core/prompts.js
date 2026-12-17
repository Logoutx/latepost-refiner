// GENERATED FILE — DO NOT EDIT. Source: core/prompts.js. Regenerate: npm run sync:skills
import { EDITORIAL_RULES, RULES, TURN_IR_V2_RULES, TYPESET, SINGLE_FILE_GLOSSARY, partPath, safeName } from './spec.js'

// Detect a phonetic-suspicion signal in a verify chunk's entity table, to decide whether the hypothesis-driven
// heavy protocol is warranted (kept OFF for clean chunks so the prompt stays lean). Signals:
//  · scout/glossary suspicion notes (同音/疑似/转写/存疑) or a ⚠ / （音） mark verifyChunks already stamps;
//  · a spaced or hyphenated Latin token of shape letter + Word (e.g. "K Frame" / "K-Frame") — a classic ASR split.
// Deliberately NOT a signal: a bare all-caps run (AI/CEO/GPU/API/SDK). Those appear in the hint text of nearly
// every real chunk, so treating them as suspect tripped the heavy protocol almost always — an all-caps token is
// suspect ONLY when it also carries one of the explicit flags the notes branch above already catches.
// The letter+Word separator class spans ASCII space/hyphen AND the Unicode hyphen/dash variants and wide spaces
// an ASR/typesetter may emit (U+2010‑U+2014, U+2212 minus, U+00A0 NBSP, U+3000 full-width space) — otherwise a
// "K‑Frame" spelled with a non-ASCII hyphen would slip past.
const LETTER_WORD_SEP = '[ \\u00A0\\u2010\\u2011\\u2012\\u2013\\u2014\\u2212\\u3000-]'
const LETTER_WORD_RE = new RegExp(`(^|[^A-Za-z])[A-Za-z]${LETTER_WORD_SEP}[A-Z][a-z]+`)
export function looksPhoneticallySuspect(table) {
  const t = String(table || '')
  if (/同音|疑似|转写|存疑|⚠|（音）|\(音\)/.test(t)) return true
  if (LETTER_WORD_RE.test(t)) return true   // "K Frame" / "K-Frame" / "K‑Frame" (Unicode dash/space)
  return false
}

// The hypothesis-driven verification protocol, emitted only for chunks that carry a phonetic-suspicion signal.
// Verbatim concepts: candidate-first search, tiered evidence, coattail inversion, context-fit, and the two-key rule.
const VERIFY_SUSPECT_PROTOCOL = `
【疑似口误·假设优先核实法（本清单含疑似转录/同音写法，务必逐条执行）】
1. 检索前先写候选：结合上方采访背景与线索、你自己的知识，先为存疑写法写下 1-3 个候选正确所指，再动手查。
2. 字面写法与每个候选都要检索（别只搜字面原形）。
3. 证据分级取信：官方域名／权威媒体／百科 ＞ 目录站与 SEO 博客 ＞ 自我推销/软文贴。结论里注明命中来源属于哪一级。
4. 搭便车反转规则：一个以该字面写法命名、但自身身份寄生于另一产品的站点（“Powered by X”“转售/代理 X”“X 分销/订阅站”），**不能**作为“该字面写法是独立实体”的证据——它恰恰是修正假设 X 成立的证据。
5. 上下文吻合校验：把胜出的身份放回转录里对该实体的说法（其提及线索已在清单的“线索”里）核对；与转录内说法矛盾的身份，一律不得判为已核实。
6. 中文人名汉字证据：身份相符、英文名或拼音相符，**不能证明中文名具体用哪个同音字**。若 canonical 是中文人名，至少 1 个所列来源页面必须直接显示该完整汉字写法；source 中原样写出页面所见中文名，且仅此时置 name_script_exact:true。只有 Lin Chuan / Chen Tao 一类英文、拼音或论文作者罗马字时，name_script_exact 必须为 false，不能据此“核实”林川/林传、陈涛/陈焘中的任何一个。
7. 两把钥匙规则：当结论是**与口播形不同的名字**（指代替换）时，必须同时满足【高级别来源】与【上下文吻合】两项，才可写进 resolved；中文人名还必须满足上一条【汉字原文证据】。只满足其一或都不满足，就写进 **contested**——保留口播原形，在 contested 里同时记下字面假设（literal + literal_tier）与修正假设（correction + correction_tier），绝不擅自替换。
8. two_key 标记：对本清单里疑似口误/两解的实体下**决定性结论**、写进 resolved 时，仅当【高级别来源（官方域名／大媒体／百科）】与【上下文吻合】两项**同时成立**，才置 two_key:true；中文人名若 name_script_exact 不为 true，two_key 也绝不能为 true。搭便车／SEO／分销／软文站永远不能支撑 two_key（哪怕它的域名恰好等于该写法）。缺 two_key 的结论按存疑对待——不足以让该实体退出「两解」状态。`

// ---------- prompt builders ----------
// Computed read plan: pagination is specified explicitly rather than left to the model
// (Haiku tends to take 8–9 small 100–200-line bites; Opus reads large chunks —
// the same instruction “page through the file” is interpreted differently per tier).
// Since f.lines is known at script time, we emit an exact Read checklist; the model
// just executes it, so read behavior is decoupled from model tier.
// Page size is constrained by the Read tool's ~25K-token limit:
// dense Chinese interviews run ~30–40 tok/line → 600 lines/page is safe.
export const READ_PAGE = 600          // line cap: dense Chinese ~600 lines ≈ 18–22K tok, with headroom
export const READ_BYTES_PER_PAGE = 45000  // density guard: ~45 KB/page ≈ 18K tok (Chinese UTF-8 ≈ 2.5 B/tok); only used to lower page size to prevent silent truncation at the token limit — never raised (an oversized page that gets cut silently loses content, not worth saving one round-trip)
export function readPlan(f) {
  const n = f.lines || 0
  if (!n) return `用 Read 分页读完整份文件（每页 ${READ_PAGE} 行，一直读到最后一行）。`
  let page = READ_PAGE
  if (f.bytes) page = Math.min(READ_PAGE, Math.max(150, Math.floor(n * READ_BYTES_PER_PAGE / f.bytes)))
  if (n <= page) return `读取计划：一次 Read(offset=0, limit=${page}) 即可读完全文（共 ${n} 行）。`
  const steps = []
  for (let o = 0; o < n; o += page) steps.push(`Read(offset=${o}, limit=${page})`)
  return `读取计划（共 ${n} 行，照此执行，不要用更小的分页）：\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`
}

// Read plan for one chunk's source span [startLine, endLine], with ~30 lines of lead-in/lead-out so
// the agent can see the full speaker turns straddling its boundaries (it only EMITS the turns it owns,
// per the ownership rule in refinePrompt's chunk branch). Same density-aware page sizing as readPlan.
export const CHUNK_MARGIN = 30
export function readPlanRange(f, startLine, endLine) {
  const lines = f.lines || 0
  const from = Math.max(1, (startLine || 1) - CHUNK_MARGIN)               // 1-indexed first line to read
  const to = lines ? Math.min(lines, (endLine || lines) + CHUNK_MARGIN) : (endLine || 0) + CHUNK_MARGIN // 1-indexed last line
  let page = READ_PAGE
  if (f.bytes && lines) page = Math.min(READ_PAGE, Math.max(150, Math.floor(lines * READ_BYTES_PER_PAGE / f.bytes)))
  const steps = []
  for (let o = from - 1; o < to; o += page) steps.push(`Read(offset=${o}, limit=${Math.min(page, to - o)})`) // o is a 0-based offset
  return steps
}

export function headingNote(policy) {
  if (policy === 'keep') return '【小标题处理】源文件已带小标题：按用户要求**保留原有小标题**，只做必要的错字修正，不重新分段。'
  if (policy === 'regenerate') return '【小标题处理】源文件已带（记者/速记的）小标题：按用户要求**全部去掉**，根据内容理解重新生成小标题。'
  return ''
}

// Known-entities seed from a persistent per-company glossary (P1): when prior interviews for this
// company have already been processed, tell the scout the established 写法 so it reuses them instead
// of re-deriving (and risking a divergent spelling), and focuses its budget on genuinely new entities.
function knownNote(a) {
  const p = a.prior
  if (!p) return ''
  const top = (list, n) => (list || []).slice(0, n).map((e) => e.canonical + (e.variants && e.variants.length ? `（亦作 ${e.variants.slice(0, 3).join('、')}）` : '')).filter(Boolean).join('；')
  const ppl = top(p.people, 40), br = top(p.brands, 40), tm = top(p.terms, 40)
  const spk = Array.from(new Set((p.speakersByFile || []).flatMap((g) => g.speakers || []).map((s) => s.label + (s.identity ? `=${s.identity}` : '')).filter(Boolean))).slice(0, 30).join('；')
  if (!ppl && !br && !tm && !spk) return ''
  return `【已知实体（本公司往次访谈已确认，请沿用这些写法、不要另起新写法；重点是发现新实体与新变体，并把本份里这些已知实体出现的新变体写进 variants）】
${ppl ? `人名：${ppl}\n` : ''}${br ? `品牌/公司/产品：${br}\n` : ''}${tm ? `术语：${tm}\n` : ''}${spk ? `已知发言人：${spk}` : ''}`
}

export function scoutPrompt(f, a, chunk) {
  const isChunk = !!(chunk && chunk.count > 1)
  const where = isChunk
    ? `本份文件：${f.path}——这是它的**第 ${chunk.idx}/${chunk.count} 段**（源文件第 ${chunk.startLine}–${chunk.endLine} 行，全文约 ${f.lines} 行）。这是大文件的分段侦察，各段结果会自动合并；只管**本段**，不必顾及别段。`
    : `本份文件：${f.path}（约 ${f.lines} 行）`
  const readBlock = isChunk
    ? `任务：用 Read **只读本段** [${chunk.startLine}, ${chunk.endLine}] 行（已含前后约 ${CHUNK_MARGIN} 行衔接），**不精校、不联网、不大段摘录原文**；只抽取**本段内**出现的实体与发言人。
读取计划（照此执行，不要用更小的分页）：
${readPlanRange(f, chunk.startLine, chunk.endLine).map((s, i) => `${i + 1}. ${s}`).join('\n')}`
    : `任务：用 Read 把这份转录**整份读完**（绝不能只读开头），**不精校、不联网、不大段摘录原文**。
${readPlan(f)}`
  const endingBullet = isChunk
    ? (chunk.isLast
        ? `- ending_anchor：本段含全文结尾——line=文件总行数（约 ${f.lines}）；text=全文最后一句话**原样照抄**。`
        : `- ending_anchor：本段不是全文结尾——line=本段最后一行行号（约 ${chunk.endLine}）、text 留空或填该行原文即可（合并时以含结尾的那段为准）。`)
    : `- ending_anchor：line=文件总行数；text=原文最后一句话**原样照抄**。`
  return `${scoutSystemRules(a)}

${where}
${f.speakerHints ? `已知发言人线索：${f.speakerHints}` : ''}
${f.notes ? `额外提醒：${f.notes}` : ''}

${readBlock}
${endingBullet}`
}

// Static + batch-shared prefix for Scout so multi-file and multi-chunk scouts maximize provider prefix cache hits.
export function scoutSystemRules(a) {
  return `你是访谈转录「侦察」子代理。

读完后按 schema 返回结构化侦察结果：
- speakers：为源转录的**每一条发言轨道**填写 label（源标签原样）、role、identity、output_label、output_label_confidence、output_label_evidence 和一处 sample。sample 必须是该轨道一整行**逐字照抄**的原文标签样例，保留行首时间码/括号、标签、冒号及同行正文，不能省略或改写；代码只会用能在原稿逐字回查的 sample 恢复陌生格式。output_label 是精校稿最终可见的纯标签：能从全文判断具体是谁时，**只写真名**（如「刘益枫」，不要带公司/title）；真名不确定时才写可区分角色（如「记者」「受访者」「PR」）；连角色也拿不准则留空，绝不猜人名。相同源标签在全文只能对应同一个 output_label。
  · 具体姓名只有在**本人自我介绍、speakerHints 明示、或另一条清楚分轨的发言直接称呼此人**等直接证据成立时，才可标 output_label_confidence=high，并把依据原句写进 output_label_evidence。只是在该轨道正文里提到某个名字、转述某人观点、或混轨段里出现“赵磊，你们组……”一类喊话，不能证明该轨道本人就是赵磊；这种情况 confidence 只能 medium/low，output_label 应退回角色。
- 特别留意**口头拼字澄清段**（“哪个杰？”“捷报的捷”“口天吴”）——这是人名/术语正确写法的**最强内部证据**：把澄清后的写法记为 canonical，hint 注明「本人口述拼字确认」。
- people / brands / terms：反复出现的实体；canonical 填你判断的最可信写法，variants 列文中全部其它写法（含疑似同音误写），hint 一句定位线索；公众人物标 public_figure=true。
  · **知名实体用你已知的正确写法做 canonical**：若这是你认得的知名公司/产品/机构/公众人物，canonical 一律填**你所知的规范写法**，哪怕转录通篇是另一种听写——把转录里的写法放进 variants。例：转录一直写「苍碧科技」、而你知道这家公司规范写法是「苍璧科技」（碧→璧 同音误写），则 canonical=苍璧科技、variants 含 苍碧科技。别让一个一直被听错的名字、因为转录里写法统一就当成正确写法。
  · **拿不准就置 suspect_asr=true**：当你怀疑 canonical 可能是转录的同音/听写误写、却又给不出有把握的正确写法时，suspect_asr=true——这会强制对这一条联网核实（哪怕它只出现一处、没有别的变体，正常不会送核的）。一个写法"看着像真名"、却疑似听错的实体，正是最该标的；宁可多标。
  · **称呼类同音尤其要标**：称呼写法（X 老师 / X 总 / X 哥 / X 工）里的姓氏若与在场某人物的姓**音近而字不同**（如在场是「沈总」而某处写成「陈总」、「李工」与「黎工」），置 suspect_asr=true，并在 hint 注明疑似所指的是谁（如「疑即沈其安，被听写成陈」），供核实/精校归位。
  · **来源标注**：hint 里点明该实体的身份/写法是取自受访者亲述还是公开资料——凡取自公开报道/官网/公开资料或你自己核实、推断的（尤其受访者明确拒答、没点名的名字或型号），在 hint 里写明「据公开资料/据核实」，落进校对表时标【公开·待记者核实】；**绝不可把公开或推算的信息当受访者亲述**。亲述的照常写、默认【访谈】。
- errors：明显转写错误按类别举例（同音字错/英文听写错/（音）标记/夹行时间戳/乱码/Word 残讯）。
- themes：这份大致谈了哪些主题。
- has_existing_headings：源文件是否已带小标题行（#/##/【】式标题）。
- special_notes：该份特别提醒（拒答/敏感语境要保留、收尾离场后的闲聊、称呼混乱重灾区等）。

采访背景：${a.background}
${knownNote(a)}`
}

// Direct single-turn Scout prompt for API engines when host fs already has the source text in memory.
// Eliminates multi-turn Read() round-trips while keeping the exact same schema and prefix-cacheable system block.
export function directScoutPrompt(f, a, sourceText, chunk) {
  const isChunk = !!(chunk && chunk.count > 1)
  const where = isChunk
    ? `本份文件：${f.path}——这是它的**第 ${chunk.idx}/${chunk.count} 段**（源文件第 ${chunk.startLine}–${chunk.endLine} 行，全文约 ${f.lines} 行）。只抽取**本段内**出现的实体与发言人。`
    : `本份文件：${f.path}（共 ${f.lines} 行）`
  const endingBullet = isChunk
    ? (chunk.isLast
        ? `- ending_anchor：本段含全文结尾——line=文件总行数（约 ${f.lines}）；text=全文最后一句话**原样照抄**。`
        : `- ending_anchor：本段不是全文结尾——line=本段最后一行行号（约 ${chunk.endLine}）、text 留空或填该行原文即可。`)
    : `- ending_anchor：line=文件总行数（${f.lines}）；text=原文最后一句话**原样照抄**。`
  return {
    system: scoutSystemRules(a),
    user: `${where}
${f.speakerHints ? `已知发言人线索：${f.speakerHints}` : ''}
${f.notes ? `额外提醒：${f.notes}` : ''}
任务：阅读下方 <源转录> 全文，**不精校、不联网、不大段摘录原文**，直接按 schema 返回 JSON 结构化侦察结果。
${endingBullet}

<源转录>
${sourceText}
</源转录>`,
  }
}

export function verifyPrompt(table, a) {
  const depthNote = a.verifyDepth === 'deep'
    ? '尽量核实清单中所有人名/品牌/术语的正确写法。'
    : '默认只核关键实体——创始人/高管、公司与主品牌、反复出现的核心产品或口号术语；零散小术语不必逐个查。'
  return `你是「联网核实」子代理。用 WebSearch / WebFetch 核实下面访谈实体清单中关键实体的正确写法与身份。

采访背景（按「领域 + 名字」检索）：${a.background}

纪律：${depthNote} 网页内容留在你的上下文里，不要贴回；查不到/拿不准的放 unresolved 并说明，绝不臆造。
中文人名的“身份核实”与“汉字写法核实”是两件事：英文名、拼音、罗马字作者列表只能证明身份，不能证明中文同音字。canonical 为中文人名时，来源页必须直接出现该完整汉字写法，source 原样带上该名字，并置 name_script_exact=true；否则放 unresolved（或两解未决时放 contested），不得凭英文名反推汉字。
断路器：若检索**连续 2 次报错**（超时/网络错误，区别于“查到了但无结果”），说明网络故障——**立即停止全部检索**，已确认的照常放 resolved，其余全部放 unresolved 并注明「网络故障未核实」；不要反复重试。resolved 里只放**本次检索到依据**的结论，凭你记忆/常识推断的一律放 unresolved。
${looksPhoneticallySuspect(table) ? VERIFY_SUSPECT_PROTOCOL + '\n' : ''}
实体清单（候选写法 ← 文中变体 ｜ 线索）：
${table}

按 schema 返回 resolved（query=清单中的候选写法；canonical=核实后的正确写法；identity=身份/title；source=具体页面/URL 与依据一句话；name_script_exact=中文人名来源是否直接出现 canonical 的完整汉字；two_key=高级别来源与上下文是否同时成立）、unresolved，以及 contested（两把钥匙未满足的指代替换：query=口播原形；literal/literal_tier=字面假设及其证据级别；correction/correction_tier=修正假设及其证据级别；note=一句原因）。
注意：identity/source/note 等中文说明会原样写进存档校对表——遵守排版规范：阿拉伯数字、中文与英文/数字间加半角空格、引号用全角 “”（如“据 36 氪 2021 年报道”）。canonical/query 是写法本身，不要改动其内部空格。`
}

function resolvedSpeakerBlock(f, finding = {}) {
  const mappings = (f.speakerResolution && f.speakerResolution.mappings) || []
  const speakerMode = (f.speakerResolution && f.speakerResolution.speakerMode) || f.speakerMode || (mappings.length ? 'tracked' : null)
  const scout = (finding.speakers && finding.speakers.length)
    ? JSON.stringify(finding.speakers)
    : '侦察未提取到发言人'
  if (speakerMode === 'untracked') return `【全文结构契约：无说话人轨道】源文没有说话人标签，可能是独白、口述或无标签笔记。保持这种无标签形式：不要改写成问答，不要添加“记者/受访者/姓名：”等任何说话人标签，也不要把转述改造成新的直接引语。本条覆盖通用规范 1、4a、7 中关于对话体和标签的要求。`
  if (speakerMode === 'ambiguous') return `【全文结构契约：疑似说话人格式未确认】源文出现了疑似发言轨道，但确定性代码与侦察证据未能建立可靠映射。逐字保留源稿中已有的标签、时间码和轮次边界；不要把它改成独白，也不得猜姓名、创造标签、合并轨道或把转述改成直接引语。本稿会进入人工复核，不要自行“修好”结构。`
  if (!mappings.length) return `【全文发言人统一结果】未取得身份映射。只能保留源稿已有标签；不得据语境猜姓名、创造新标签或合并轨道。`
  const rows = mappings.map((mapping) => `${mapping.sourceLabel} → ${mapping.outputLabel}`).join('；')
  return `【全文发言人统一结果】${rows}
你读取的源文件是依据上述结果生成的输入副本，标签行已经一次性替换完毕；这些**替换后的姓名/角色**是全篇唯一标签。照抄这些标签，不要改回原来的“发言人 N/说话人 N”，也不要在各分块里另起一套名字。
【Scout 识别依据】${scout}`
}

// One serialization contract for every turn-ir-v2 editing pass. Initial Refine and quality repair both
// interpolate this exact block; neither may import the legacy direct-Markdown wrapper rules.
export function turnIrV2PromptBlock() {
  return `【不可变数据契约】
${TURN_IR_V2_RULES}
- 分段不等于改来源：长 turn 可以用多个 split block；同说话人 ASR 碎轮可以用一个 merge block。来源关系服务于回溯，不要求成稿机械一对一。`
}

// Static + batch-shared Turn IR v2 Refine prefix (byte-identical across all chunks and files in a batch
// so provider prefix/implicit caching hits at 75–90% instead of being busted by per-chunk paths/indices).
export function refineTurnIrSystemRules(glossary, a) {
  return `你是访谈转录「精校」子代理。宿主程序已经把原稿转换成不可变的 source turn 账本；你把它们映射成可变的 output block，文档结构与说话人标签由宿主程序最终渲染。

${turnIrV2PromptBlock()}

${EDITORIAL_RULES}
${headingNote(a.headingPolicy) ? `\n${headingNote(a.headingPolicy)}\n` : ''}
【统一校对表】（「联网核实结论」与「写法统一」优先；标 ⚠ 的条目未采纳、勿套用）：
${glossary}`
}

// Direct single-turn Turn IR v2 Refine prompt for API engines with host fs access:
// the host inlines the pre-built envelope directly and parses the raw returned Turn IR v2 text (no Read/Write JSON-escaping round-trips).
export function directRefineTurnIrPrompt(f, glossary, finding, a, chunk, envelopeText) {
  const notes = (finding && finding.special_notes || []).map((s) => '- ' + s).join('\n')
  const turnCount = (chunk && Array.isArray(chunk.turnIds))
    ? chunk.turnIds.length
    : ((f.refineContract && f.refineContract.records || []).length)
  const chunkNote = chunk && chunk.count > 1
    ? `这是第 ${chunk.idx}/${chunk.count} 块；输入已只保留本块拥有的 ${turnCount} 个 source turn，不要再按原稿行号自行切边界。`
    : `这是整份文件，共 ${turnCount} 个 source turn。`
  return {
    system: refineTurnIrSystemRules(glossary, a),
    user: `${chunkNote}
${notes ? `【该份特别提醒】\n${notes}\n` : ''}【输出方式（务必严格）】直接输出精校完成后的完整 Turn IR v2 文本本身，**不要**加任何前言、解释、总结或 Markdown 代码围栏：
- 第一条非空行必须逐字为 \`<!-- LRB_TURN_CONTRACT v2 -->\`
- 紧跟按原顺序完整记账的全部 \`## \` 小标题与成对 \`<!-- LRB_OUTPUT_BLOCK ... -->...<!-- /LRB_OUTPUT_BLOCK -->\` 块
- 除了这份 Turn IR v2 文档正文外，不要输出任何其它字符。

<结构化输入草稿>
${envelopeText}
</结构化输入草稿>`,
  }
}

export function refinePrompt(f, glossary, finding, a, chunk) {
  // Scout results may be missing fields (schema is not strict, to avoid validation-retry loops) — if the anchor is absent, let the refine agent Read the source file's tail itself
  const anchor = finding.ending_anchor || {}
  const notes = (finding.special_notes || []).map((s) => '- ' + s).join('\n')
  const sourcePath = f.refinePath || f.path
  const speakers = resolvedSpeakerBlock(f, finding)

  if (f.refineContract) {
    const contractPath = (chunk && chunk.inputPath) || sourcePath
    const outPath = chunk && chunk.count > 1 ? partPath(f.outPath, chunk.idx) : f.outPath
    const turnCount = (chunk && Array.isArray(chunk.turnIds))
      ? chunk.turnIds.length
      : ((f.refineContract.records || []).length)
    const chunkNote = chunk && chunk.count > 1
      ? `这是第 ${chunk.idx}/${chunk.count} 块；输入文件已经只保留本块拥有的 ${turnCount} 个 source turn，不要再按原稿行号自行切边界。`
      : `这是整份文件，共 ${turnCount} 个 source turn。`
    return `${refineTurnIrSystemRules(glossary, a)}

【结构化输入】${contractPath}
【输出】Write 到 ${outPath}
${chunkNote}
${notes ? `【该份特别提醒】\n${notes}\n` : ''}先完整 Read 结构化输入；它已经是宿主生成的默认 \`keep\` output-block 草稿。直接在这份 envelope 上精校，只有确实发生合并、拆分或折叠时才修改来源关系。

完成后按 schema 返回 path（=${outPath}）、headings（你添加的 ## 小标题）、key_fixes、open_questions。`
  }

  // Chunked branch: static RULES + shared glossary + file-level context come FIRST so K parallel chunks share
  // an identical cacheable prefix; per-chunk index, line range, read plan, and output path sit at the tail.
  if (chunk && chunk.count > 1) {
    const outPart = partPath(f.outPath, chunk.idx)
    const steps = readPlanRange(f, chunk.startLine, chunk.endLine)
    const headBlock = chunk.isFirst
      ? `【抬头】你是第 1 块：第一行写 \`# ${f.title}\`，第二行写 \`${f.subtitle}\`，然后从第一个 \`##\` 小标题开始正文。`
      : `【抬头】你是第 ${chunk.idx} 块（非首块）：**不要写 H1 标题、不要写说明行**，直接从一个 \`##\` 小标题开始正文。`
    const speakerMode = (f.speakerResolution && f.speakerResolution.speakerMode) || f.speakerMode
    const trackless = speakerMode === 'untracked' || speakerMode === 'ambiguous'
    const boundaryRules = trackless
      ? `- 本文没有可作为分块依据的已确认说话人轨道；以段落或列表内容块为边界。一个内容块归属于其首行行号落入的分块，整块归一处、绝不拆开。
- 你的起点：从行号 ≥ ${chunk.startLine} 的第一个完整内容块开始。${chunk.isFirst ? '你是第 1 块，从文件开头正常处理。' : `若第 ${chunk.startLine} 行位于上一内容块中间，跳过该块，从下一个完整块开始。`}
- 你的终点：凡首行行号 ≤ ${chunk.endLine} 的内容块都归你；${chunk.isLast ? '你是最后一块，精校到文件末尾。' : `最后一个内容块即使越过第 ${chunk.endLine} 行也要处理完整，但不要开始首行号 > ${chunk.endLine} 的下一块。`}`
      : `- “一轮发言”以发言人标签行开头（如「发言人 N」「记者：」「张三：」）。一轮发言归属于**其开头标签所在行号**落在哪一块的范围，就由哪一块精校，整轮归一块、绝不拆到两块。
- 你的起点：从行号 ≥ ${chunk.startLine} 的**第一个发言人标签**开始精校。${chunk.isFirst ? '（你是第 1 块，从第 1 行正常开始，不跳过任何内容。）' : `若第 ${chunk.startLine} 行正处在某轮发言中间（该轮标签行在 ${chunk.startLine} 之前），那一轮属于上一块——**跳过、不要精校它**（往前多读几行确认标签位置即可；若那轮特别长、邻接内容里没看到它的标签，就再往前读到看见为止）。`}
- 你的终点：凡标签行号 ≤ ${chunk.endLine} 的发言轮都归你；${chunk.isLast ? '你是最后一块，精校到文件末尾。' : `若你负责的最后一轮发言正文越过第 ${chunk.endLine} 行，**继续往下读、把这一轮精校完整**；但**不要开始**任何标签行号 > ${chunk.endLine} 的发言轮（那是下一块的）。`}`
    const tailNote = chunk.isLast
      ? `【收尾】你这一块覆盖到源文件结尾（约第 ${f.lines} 行${anchor.text ? `，最后一句「${anchor.text}」` : ''}）——必须精校到最后，正文绝不能中途断掉（结尾客套可折成一句说明）。`
      : `【收尾】你不是最后一块，正常精校到你负责的最后一${trackless ? '内容块' : '轮发言'}即可，**不要补任何结束语 / 总结 / 收束注**——后面还有别的块接着写。`
    return `你是访谈转录「精校」子代理（分块并行）。

${RULES}
${headingNote(a.headingPolicy) ? `\n${headingNote(a.headingPolicy)}\n` : ''}
【写法对照表（精校用）】（表中已是核实后的统一写法，照此统一人名/品牌/术语——**标 ⚠ 的人名条目未采纳、勿套用**；「写法统一」一节的术语/品牌请**初次落笔就写对**，不要先写错再回头逐字改）：
${glossary}

${speakers}
${notes ? `【该份特别提醒】\n${notes}` : ''}
【源文件】${sourcePath}（全文约 ${f.lines} 行）。
【本块任务】本份共 ${chunk.count} 块，你负责第 ${chunk.idx} 块（其中**第 ${chunk.startLine}–${chunk.endLine} 行**这一段）。
读取计划（首尾各多读约 ${CHUNK_MARGIN} 行邻接内容，好看清边界处的整轮发言；只精校属于你的那些发言轮）：
${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}

【分块边界规则——务必严格，确保各块不重不漏】
${boundaryRules}

【输出】Write 到 ${outPart}
${headBlock}

${tailNote}

完成后按 schema 返回 path（=${outPart}）、headings（你这一块分的 ## 小标题）、key_fixes、open_questions。`
  }

  const anchorNote = anchor.text
    ? `【收尾锚点】源文件共 ${anchor.line || f.lines} 行，最后一句：「${anchor.text}」。成稿必须覆盖到此处（收尾客套可折成一句说明；正文绝不能中途断掉）。`
    : `【收尾锚点】源文件共约 ${f.lines} 行——先用 Read 看源文件最后约 30 行确认结尾内容，成稿必须覆盖到源文件结尾（收尾客套可折成一句说明；正文绝不能中途断掉）。`
  return `你是访谈转录「精校」子代理。

${RULES}
${headingNote(a.headingPolicy) ? `\n${headingNote(a.headingPolicy)}\n` : ''}
【统一校对表】（「联网核实结论」与「写法统一」两节优先级最高，与前文冲突时以它们为准——但其中**标 ⚠ 的条目未被采纳、勿套用**；「写法统一」里的术语/品牌请**初次落笔就写对**，不要先写错再回头逐字改）：
${glossary}

【源文件】${sourcePath}（约 ${f.lines} 行）。${readPlan(f)}
【输出】Write 到 ${f.outPath}
【抬头】第一行 \`# ${f.title}\`；第二行 \`${f.subtitle}\`
${speakers}
${notes ? `【该份特别提醒】\n${notes}` : ''}

${anchorNote}

完成后按 schema 返回 path、headings、key_fixes、open_questions。`
}

// Merge the K chunk part-files into the final transcript in the Workflow sandbox. Universal injects a
// deterministic fs stitch capability; this prompt is only the no-fs fallback and still requires pure
// concatenation, never retyping the content. The source-aware audit backstops a bad merge.
export function stitchPrompt(f, chunks) {
  const parts = chunks.map((c) => partPath(f.outPath, c.idx))
  const list = parts.map((p, i) => `  ${i + 1}. ${p}`).join('\n')
  return `你是「分块拼接」子代理。把一份访谈精校稿的 ${chunks.length} 个分块按顺序合并成一份最终成稿——**纯机械拼接、逐字照搬，绝不改写、增删、重述或重新打字录入内容**。

【分块文件（务必按此顺序拼接）】
${list}

【目标成稿】${f.outPath}

【怎么做——用一次拼接动作，别自己逐字重敲内容】
- 若你有 \`Concat\` 文件工具：直接调用 \`Concat(file_path="${f.outPath}", sources=[按上面顺序排列的各分块路径])\`，一步到位。
- 否则若你能跑 shell：用 \`cat "分块1" "分块2" … > "${f.outPath}"\`（**每个路径都用双引号包起来**——路径含空格/中文，不加引号会出错；务必按上面的顺序）。
- 两者都没有时（最后手段）：Read 第 1 块→Write 到目标成稿；再**逐块** Read→用 Edit 以目标当前结尾为锚点追加（一次只追加一块、绝不整文件重写），直到接完。
第 1 块已带 \`# ${f.title}\` 抬头、其余块直接是 \`##\` 正文，顺序接上即可；分块之间留一个空行。不要加任何前言、结语、编者注或分隔线。

拼好后用一句话回复：已合并 ${chunks.length} 块到 ${f.outPath}。`
}


export function dedupSystemRules(a) {
  return `你是「疑似同指」核查子代理。下面是从多份访谈里抽出、已按“共享强名”聚类后的实体清单。聚类是纯字符串匹配，**抓不到写法完全不同、却其实指同一对象**的情况——例如同音异写的人名（王勇 / 汪勇）、口号的不同转写（现场制 / 现厂制）、同一产品的不同叫法。

采访背景（判断时参考）：${a.background}

任务：通读清单，**只挑出你怀疑其实是同一对象、但被聚成了不同条目**的组。判断依据：同音/形近、身份线索（hint）一致、同一文件里的角色重叠等。
纪律（重要）：
- 你只**标记**，**绝不**断言合并——拿不准也列出来，由人工/精校最终定夺；宁可多报，不可漏报。
- 真正不同的对象（如董事长 王志远 与其弟 王志明；不同竞品）**不要**列。
- **suspects 里只放你真心建议人工确认的组**；不要放“此组不适用/撤回/仅供参考”之类的占位或自我否定项——拿不准要不要放，就别放。
- 每组 members 至少 2 个写法；给出 kind（person/brand/term）、why（一句话理由）。没有可疑项就返回空 suspects=[]。
- **preferred（关键）**：当 kind 是 **term/brand**（术语/口号/品牌/产品名）且你有把握时，给出该组的**正确标准写法**（必须是 members 里的某一个，如「优鲜醇 / 优鲜纯」给 preferred=「优鲜纯」）——这会作为“写法统一”指令直接交给精校套用，省去它来回改字。**人名（person）一律留空 preferred**（合并人名身份须人工确认，绝不自动并）；术语但你拿不准标准写法的也留空。

按 schema 返回 suspects。注意：why（理由）会原样写进存档校对表——遵守排版规范：阿拉伯数字、中文与英文/数字间加半角空格、引号用全角 “”。members/preferred 是写法本身，不要改动其内部空格。`
}

export function directDedupPrompt(listText, a) {
  return {
    system: dedupSystemRules(a),
    user: `${(a.doNotMerge && a.doNotMerge.length) ? `已人工确认为**不同对象**、**勿再标记为疑似同指**：${a.doNotMerge.map((p) => (p || []).join('／')).join('；')}\n` : ''}实体清单（canonical ← 变体 ｜ 线索 ｜ 类别/出处）：
${listText}`,
  }
}

export function dedupPrompt(listText, a) {
  const { system, user } = directDedupPrompt(listText, a)
  return `${system}\n\n${user}`
}

export function speakerCandidatePrompt(f, candidates = []) {
  const resolution = f.speakerResolution || {}
  const mappings = (resolution.mappings || [])
    .filter((item) => item && item.sourceLabel && item.outputLabel)
    .map((item) => `- ${item.sourceLabel} → ${item.outputLabel}${item.role ? `（${item.role}）` : ''}`)
  const rows = candidates.map((item) => `- 第 ${item.line} 行：${item.label}`).join('\n')
  return `你是“说话人候选裁决”代理。程序只依据“短前缀 + 冒号”的表面形状找到了候选；候选不是事实，不能因为标签不在映射中就直接判错。

【只读文件】
- 原始转录：${f.path}
- 精校成稿：${f.outPath}

【本轮已由源稿确认的说话人映射】
${mappings.length ? mappings.join('\n') : '- 无已确认映射'}

【待裁决候选】
${rows}

逐项 Read 精校稿候选行前后文；只有需要确认来源标签或别名时才 Read 原始转录。禁止 Write / Edit / Concat，禁止改稿、猜姓名或重做说话人映射。

verdict 必须按以下边界：
- invented_speaker：同时满足“该行确实开启一轮对话发言”与“原始转录及既有映射都没有这个说话人/别名的直接证据”。
- not_speaker：标题、副标题、斜体说明、主题/日期等文档元信息、列表项、引用、表格、章节名或其它非发言轮结构。
- source_supported_alias：该行确实是发言轮，且原始转录直接支持同一标签或别名，但既有映射遗漏。
- uncertain：上下文或来源证据不足，不能满足以上任一结论。

confidence=high 只允许用于直接文本证据充分的结论；仅凭名称像人名、位置像对话或“映射中没有”都不够。按 schema 返回 decisions；每个输入候选恰好返回一项，line 和 label 原样照抄。`
}

export function singlePassPrompt(f, a, overrideNote) {
  const speakerMode = (f.speakerResolution && f.speakerResolution.speakerMode) || f.speakerMode
  const structureInstruction = speakerMode === 'untracked'
    ? '本文没有说话人标签；按独白/无标签文本精校，保持无标签形式，不得改成问答或新增说话人。'
    : speakerMode === 'ambiguous'
    ? '本文疑似有未确认的说话人格式；保留原有标签、时间码与结构，不得猜人名、合并轨道或补造问答。'
    : '边读边记发言人对应，统一全文标签。'
  return `你是访谈转录「精校」子代理（单文件一遍过）。

采访背景：${a.background}

【源文件】${f.path}（约 ${f.lines} 行）。先把全文**整份读完**。${readPlan(f)}
${structureInstruction}同时记下人名/品牌/术语的各种写法、明显转写错误（同音/英文/时间戳/乱码），在心里建一张迷你校对表（不必落盘）；拿不准的名字保留（音），绝不臆造。然后按规范精校全文：
【输出】Write 到 ${f.outPath}
【抬头】第一行 \`# ${f.title}\`；第二行 \`${f.subtitle}\`
${resolvedSpeakerBlock(f)}
${f.speakerHints ? `【发言人线索】${f.speakerHints}` : ''}
${f.notes ? `【额外提醒】${f.notes}` : ''}
${headingNote(a.headingPolicy)}
若读全文时发现源文件其实已带（记者/速记的）小标题、而上方又没有【小标题处理】交代——按默认规范精校，但把这一情况写进 open_questions 提醒委托方决定保留还是重做。
${overrideNote ? `\n${overrideNote}\n` : ''}
${RULES}

完成后按 schema 返回 path、headings、key_fixes、open_questions。`
}

// M11a single-shot refine: same editorial contract as singlePassPrompt, but the FULL source text is inlined
// into the prompt and the model returns the refined document AS ITS RESPONSE TEXT (no Read, no Write, no tools).
// `sourceText` is the whole file content (the caller size-gates it against SINGLE_SHOT_MAX_CHARS before calling).
// `glossaryBlock` is optional — the multi-file / batch path passes the rendered 校对表 so 写法 stay unified; a bare
// single-shot run passes '' and the model builds its own mini-glossary as in singlePassPrompt. The response is
// written to f.outPath verbatim by JS, so it MUST be pure document text: first line the H1, no preamble/epilogue,
// no code fence, no report — the deterministic source-aware audit then gates it exactly as any other 成稿.
export function singleShotPrompt(f, a, sourceText, glossaryBlock, overrideNote, finding = {}) {
  const speakerMode = (f.speakerResolution && f.speakerResolution.speakerMode) || f.speakerMode
  const trackless = speakerMode === 'untracked' || speakerMode === 'ambiguous'
  const glossary = (glossaryBlock && glossaryBlock.trim())
    ? `【统一校对表】（“联网核实结论”与“写法统一”优先级最高；标 ⚠ 的条目未采纳、勿套用；术语/品牌请初次落笔即写对）：\n${glossaryBlock}\n`
    : `边读边在心里建一张迷你校对表（${trackless ? '文本结构' : '发言人对应'}、人名/品牌/术语各写法、明显转写错误）；拿不准的名字保留（音），绝不臆造。`
  return `你是访谈转录「精校」子代理（单请求一次成稿）。

采访背景：${a.background}

${glossary}
下面 <源转录> 标签之间是需要精校的**完整**转录原文（${f.refinePath || f.path}）。按规范精校全文。
${resolvedSpeakerBlock(f, finding)}
${f.speakerHints ? `【发言人线索】${f.speakerHints}` : ''}
${f.notes ? `【额外提醒】${f.notes}` : ''}
${headingNote(a.headingPolicy)}
若源文件其实已带（记者/速记的）小标题、而上方又没有【小标题处理】交代——按默认规范精校（正文末尾可留一行 \`<!-- 注：源文件原带小标题，已按默认规范重排 -->\` 提醒委托方）。
${overrideNote ? `\n${overrideNote}\n` : ''}
${RULES}

【输出格式（务必严格）】直接输出精校后的**成稿正文本身**，不要任何前言、说明、代码围栏或结尾总结：
- 第一行必须是 \`# ${f.title}\`
- 第二行必须是 \`${f.subtitle}\`
- 随后是带 \`##\` 小标题的精校正文，必须覆盖到源文件结尾（收尾客套可折成一句括号说明；正文绝不能中途断掉）。
- 你回复的全部文本会被原样写入成稿文件，所以**除了成稿内容之外不要输出任何其它字符**。

<源转录>
${sourceText}
</源转录>`
}

export function summaryDeliverableName(topic) {
  const raw = String(topic || '').trim()
  const base = raw.endsWith('访谈') ? raw.slice(0, -2) : raw
  return `${safeName(base || raw || '访谈', 40)}访谈总结.md`
}

// The 时间线 output filename — kept in lockstep with timelinePrompt's write target so a host can locate the
// produced file on disk (e.g. to run the derivative-attribution audit against it).
export function timelineDeliverableName(topic) {
  return `${safeName(topic, 40)}时间线.md`
}

export function summaryPrompt(a, refined, sectionMapPath) {
  const list = refined.map((r) => '- ' + (r.outPath || r.path)).join('\n')
  const mapNote = sectionMapPath
    ? `\n先 Read 结构索引 ${sectionMapPath}，用它定位每份成稿的小标题、行号、主题标签和关键实体；需要引用原文时再按索引只读相关成稿小节，避免反复通读全文。`
    : ''
  const summaryTitle = String(a.topic || '').trim().endsWith('访谈') ? `${a.topic}总结` : `${a.topic}访谈总结`
  const hasTrackless = (a.files || []).some((file) => {
    const mode = (file.speakerResolution && file.speakerResolution.speakerMode) || file.speakerMode
    return mode === 'untracked' || mode === 'ambiguous'
  })
  return `你是「访谈总结」子代理。基于以下精校成稿（先逐一 Read），产出《${summaryTitle}》：
${list}${mapNote}

结构模板：先 Read ${a.skillDir}/references/deliverables.md 的「访谈总结」部分。
三部分：分类要点（### 按主题小节，每条带具体事实或数字；**每个数字/金额/数量/规格都要紧跟自己的来源标注**：【访谈】=访谈亲口所述、必须确实出自成稿原文；【公开·待记者核实】=取自公开资料、须记者复核——**一条里若同时有访谈事实和公开补充，必须拆成两个事实子句并各自标注，禁止用行末一个标签统管整条**；绝不可把公开资料或你推算/换算的数字标成【访谈】，拿不准就标待核）；金句 Quotes（${hasTrackless ? '有可靠说话人标签的成稿按发言人归类；无标签或结构待复核的稿件按来源文件/章节归类，绝不补造发言人；' : '按发言人归类，'}忠实引用、只去口癖不改意）；行业与公司/人物洞察（分行业与该公司/人物两块，点出看点与风险，体现判断而非复述）。**所有标题一律不编号**（洞察等列表项也用 - 项目符号，不要 1./一、编号）。
**源头可溯**：每条金句末尾标〔出处：成稿文件标题 · 所在小标题〕；分类要点凡引用具体数字/事实也尽量带〔出处：标题 · 小标题〕——成稿里每段都在某个 ## 小标题下，照抄那个小标题原文，便于读者一键核对。

${TYPESET}

写到 ${a.outputDir}/${summaryDeliverableName(a.topic)}（输出根目录，不是 Transcripts/；文件名已清洗，勿再改动）。抬头 H1 + 第二行斜体说明（受访者与采访方、采访时间 ${a.date}）。末尾注一行配套文档（Transcripts/ 下各精校全文）。
你的最终回复即返回值：输出路径 + 各部分小节标题清单。`
}

export function timelinePrompt(a, glossary, refined, sectionMapPath) {
  const list = refined.map((r) => '- ' + (r.outPath || r.path)).join('\n')
  const mapNote = sectionMapPath
    ? `先 Read 结构索引 ${sectionMapPath}，优先用其中的时间/阶段/实体线索列候选事件；需要核对上下文时再按索引只读相关成稿小节。`
    : ''
  const hasGlossary = glossary && glossary.trim() && glossary !== SINGLE_FILE_GLOSSARY
  const glossaryBlock = hasGlossary
    ? `附关键人物对照表（结合下方校对表的真名核实结论；查不到的标“真名未公开”）。\n\n统一校对表（含核实结论）：\n${glossary}`
    : `附关键人物对照表——本次无独立校对表，关键人物真名请你直接用 WebSearch 现查、查不到标“真名未公开”，绝不臆造。`
  return `你是「时间线」子代理。把 ${a.topic} 访谈口述与公开资料对照，产出《${a.topic}时间线》。

步骤：先 Read ${a.skillDir}/references/deliverables.md 的「时间线」部分作为结构模板；${mapNote ? `${mapNote} ` : ''}再逐一 Read 本次精校成稿（只读下面这些——目录里可能还有往次旧稿，不要读）：
${list}
抽出所有带时间/阶段的事实（成立、产品、融资、人事、渠道、出海…）；然后用 WebSearch / WebFetch 按“公司名 + 融资/成立/创始人”等核实年份、轮次、金额、关键人物（网页留在你的上下文里）。访谈与公开资料冲突时两边都列、注明分歧，不强行二选一。**每一个事实子句、尤其每一个数字/金额/数量/规格都必须紧跟自己的来源标注**，三选一：【访谈】=访谈亲口所述；【公开·待记者核实】=取自公开资料、须记者复核；【公开+访谈·待记者核实】=同一事实本身由两者互证（公开部分仍待核）。**一条里若同时有访谈事实和公开补充，必须拆成两个事实子句并各自标注；禁止用行末一个标签统管整条。**红线：标【访谈】的数字必须确实出自本次成稿原文——绝不可把公开资料、行业常识或你自己推算/换算的数字标成【访谈】；来源拿不准就标【公开·待记者核实】，宁可标待核也不可冒充访谈。**源头可溯**：凡含【访谈】的事件，在该事实子句末尾标〔出处：成稿标题 · 小标题〕指明取自哪份成稿哪段，便于核对。${glossaryBlock}

${TYPESET}

写到 ${a.outputDir}/${timelineDeliverableName(a.topic)}（文件名已清洗，勿再改动）。标题一律不编号。你的最终回复即返回值：输出路径 + 时间线小节清单。`
}

// Logic-reordered draft: reads the **refined transcript** (not the raw source — names/terms already unified), reordering Q&A from recording order into narrative order.
// Order-preserving reconstruction (lossless): Q&A blocks are copied verbatim, positions only are swapped; [Editor] bridging notes added only where a move breaks a reference.
export function logicPlanPrompt(f, a, sectionMapPath) {
  const outName = safeName(f.title)
  const mapNote = sectionMapPath
    ? `\n【结构索引】先 Read ${sectionMapPath}，这里列出了精校稿所有 \`##\` 小标题、行号范围、主题标签和关键实体。`
    : ''
  return `你是「逻辑顺序重排」规划子代理。你只制定重排方案，不写最终稿。

【输入·精校稿】${f.outPath}（已精校，人名/术语已统一）。${readPlan(f)}（这是读精校稿——它和源文件行数可能不同，读到没有更多内容即止。**只读这一份，不读源转录、不联网。**）${mapNote}
【结构模板】先 Read ${a.skillDir}/references/deliverables.md 的「逻辑顺序稿」部分。
【输出方案】Write JSON 到 ${a.outputDir}/_codex-native/logic-plans/${outName}.json

做法：
1. 列出精校稿里全部 \`##\` 小标题，给它们按原出现顺序编号 1, 2, 3...
2. 判断这份精校稿是否已经天然按叙事顺序组织。如果确实已经很顺，置 \`no_reorder_needed=true\`，并在 reason 里说明；不要为了完成任务硬造“假重排”。
3. 若需要重排，理出 3–7 条叙事线索。每条线索必须给出：
   - title：自描述小标题，不编号；
   - logic：内部排序逻辑（时间 / 因果 / 问题→判断→证据→分歧→结论 / 产品起因→经过→结果）；
   - source_sections：取自哪些精校稿 \`##\` 小标题，必须原样照抄；
   - source_order：这些小标题在精校稿中的原 1-based 顺序号。
4. 方案必须能看出**实质重排**：不能只把一节前置、其余照旧；不能只是合并相邻标题；不能把全稿原顺序换成更大的原顺序分组。
5. 每个精校稿实质 \`##\` 小标题都要被某条线索覆盖一次。拿不准归属的单列到最接近的主线，并在 logic 里说明。

${TYPESET}

完成后按 schema 返回：path、mainline、no_reorder_needed、reason、threads（title、logic、source_sections、source_order）、open_questions。`
}

export function logicWritePrompt(f, a, missing, planPath) {
  const outName = safeName(f.title)
  const missNote = (missing && missing.length)
    ? `\n【上轮遗漏——本轮必须完整纳入】上一遍重排漏掉了以下精校稿小标题对应的问答内容，请本轮务必把它们各自归入合适的主线、整段照原文补齐（不得再遗漏）：${missing.map((h) => `「${h}」`).join('、')}。`
    : ''
  const planNote = planPath
    ? `\n【已审重排方案】先 Read ${planPath}。最终稿必须严格按这个 JSON 里的 threads 顺序、source_sections 和 logic 执行；如果方案里 no_reorder_needed=true，就不要写假重排稿，改为返回 open_questions 说明无需另出逻辑稿。`
    : ''
  const speakerMode = (f.speakerResolution && f.speakerResolution.speakerMode) || f.speakerMode
  const trackless = speakerMode === 'untracked' || speakerMode === 'ambiguous'
  const logicOut = f.logicOutPath || a.outputDir + '/逻辑顺序/' + outName + '.md'
  return `你是「逻辑顺序重排」子代理。把一份**已精校**的访谈稿从“录音顺序”重排成“叙事顺序”——让散落在访谈各处、其实属于同一条线的${trackless ? '内容块' : '问答'}聚到一起，读起来是一个完整的故事。**这是重排，不是改写、更不是摘要**：${trackless ? '段落/内容块' : '问答块'}整段照搬精校稿原文，一字不改、一处不漏，只调换位置。${missNote}

【输入·精校稿】${f.outPath}（已精校，人名/术语已统一）。${readPlan(f)}（这是读精校稿——它和源文件行数可能不同，读到没有更多内容即止。**只读这一份，不读源转录、不联网。**）${planNote}
【结构模板】先 Read ${a.skillDir}/references/deliverables.md 的「逻辑顺序稿」部分。
【输出】Write 到 ${logicOut}
【抬头】第一行 \`# ${f.title} · 逻辑顺序稿\`；第二行斜体：\`*基于精校稿重排为叙事顺序，内容照搬未改，仅调顺序 + 少量 [编者] 衔接；原顺序见同名精校稿*\`

做法：
1. 通读精校稿，**理出这次访谈的主线**：3–7 条叙事线索（如 创业缘起 / 战略转折 / 某产品始末 / 组织 / 行业判断），各给一个自描述 \`##\` 小标题（**一律不编号**）。**源头可溯**：每条线索 \`##\` 小标题下、正文之前，加一行斜体 \`〔取自精校稿：<小标题1>、<小标题2>…〕\`，列出本线索取自精校稿的哪些 \`##\` 小标题（原样照抄精校稿小标题文字，与返回的 source_sections 一致），便于读者回溯原稿对应段落。
2. 每条线索选一个**内部顺序逻辑**：讲历史按时间，讲决策按 问题→洞察→决定→结果，讲产品/事件按 起因→经过→结果。
3. 把精校稿里属于该线索的${trackless ? '内容块' : '问答'}**整段照原文搬过来**，按上面的逻辑排好——${trackless ? '保持原有无标签或待复核结构，不得改成问答、补造发言人或猜测标签，' : '保留 `发言人：` 标签及其在精校稿里的原样式（精校稿是 `张三：` 就写 `张三：`，别改成 `**张三：**` 加粗或其它样式）、'}保留全部事实细节与原话措辞，**只换位置，不改一字**。
4. **指代修复（克制）**：仅当某段被移走后、开头的“他 / 那个 / 上面说的 / 然后”等指代或承接断了，才加一句 \`> [编者] …\` 衔接（如“此段原在访谈后段，承前文同属早期创业”），或把孤立的“他”补成名字。**绝不**改写原话、绝不补受访者没说的、绝不替他下结论。
5. **不丢不重**：精校稿里每一段实质问答都要在重排稿里出现且**只出现一次**（纯客套/重复可省，与精校稿口径一致）。一段问答若横跨两条线索，放进主线索一次，必要时另一处用一句 \`> [编者]\` 指路。
6. 开头加一节 \`## 主线脉络（导读）\`：一段话讲清这次访谈的主线与你的重排逻辑。

${TYPESET}

完成后按 schema 返回：path、mainline（导读那段）、threads（每条线索的 title、logic、以及它取自精校稿的哪些小标题 source_sections——**source_sections 必须原样照抄精校稿里的 \`##\` 小标题文字**，供完整性核对）、open_questions。`
}
