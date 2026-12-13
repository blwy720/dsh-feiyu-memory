import { redactText } from './redaction.js';

// Only the ordinary quote-mismatch protocol has pre-existing, authorized original slices.
// Recovery instructions themselves never interpolate arguments, record bodies or service diagnostics.
const quoteMethod = '引文与原文不一致。用 memory_read 的 id 填来源 rawId、kind 填 "raw"，按 candidates 的 offset 和 length 分别填 offset 和 limit；核对逐字引文和标点后再提交。本次未写入。';
const classify = '核对来源。本人自述用 statementType:"self_report"；从线索推测时用 memory_core_write，填 statementType:"inference" 以及 inference.reasoning、inference.uncertainty。有独立依据才声明 fact。';
const endpoints = '关系端点未确认。用 memory_search 的 pool:"c"、type:"entity" 和 q 查主体，再用 memory_read 的 id 查候选。确属新主体且有依据时，用 memory_core_write 的 kind:"entity" 建节点；节点成功后再按其 id 填 from、to。无法确认就暂缓写边。';
const version = '版本未匹配。用 memory_read 的 id 读取目标当前版本，核对变更，再决定是否按返回的 version 填 expectedVersion；已确认是新建才用 0。';
const evidence = '核对依据。用 memory_search 的 q 查相关原话，再用 memory_read 的 id 和 kind:"raw" 核对来源。只填能逐字对应的 sources[].rawId、quote；证据不足时暂缓该操作。';
const scopeMethod = '本轮来源权限或可读状态不满足。停止读取该来源，保留待核状态；只有取得本轮对应授权并确认来源可读后再操作。';
const accessCodes = new Set(['HOST_SOURCE_SCOPE_DENIED', 'SOURCE_ACCESS_PENDING']);

function publicField(path, schema) {
  const fields = [];
  for (const key of path.slice(0, 240).replace(/\[\d+\]/gu, '.[]').split('.')) {
    if (key === '[]') { schema = schema?.items; continue; }
    if (!Object.hasOwn(schema?.properties ?? {}, key)) break;
    fields.push(key);
    schema = schema.properties[key];
  }
  return fields.join('.');
}

export function quoteFailureDetails(error) {
  const details = error?.details;
  if (error?.code !== 'QUOTE_MISMATCH' || details?.offsetUnit !== 'utf16') return {};
  const result = { offsetUnit: 'utf16' };
  if (typeof details.rawId === 'string' && details.rawId.length <= 200 &&
      /^[\p{L}\p{N}][\p{L}\p{N}._:@-]*$/u.test(details.rawId) && !redactText(details.rawId).changed) result.rawId = details.rawId;
  if (Array.isArray(details.candidates)) {
    result.candidates = [];
    for (const item of details.candidates.slice(0, 3)) {
      if (!Number.isSafeInteger(item?.offset) || item.offset < 0 || !Number.isSafeInteger(item.length) || item.length < 1 || item.length > 500) continue;
      const candidate = { offset: item.offset, length: item.length };
      if (Number.isSafeInteger(item.originalLineLength) && item.originalLineLength >= item.length) candidate.originalLineLength = item.originalLineLength;
      if (typeof item.truncated === 'boolean') candidate.truncated = item.truncated;
      if (typeof item.text === 'string' && item.text.length === item.length && !redactText(item.text).changed) candidate.text = item.text;
      result.candidates.push(candidate);
    }
  }
  result.action = 'Read the exact original slice and resubmit; punctuation and Markdown remain significant.';
  return result;
}

export function toolFailureMessage(toolName, error, parameters) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (error?.code === 'HOST_SOURCE_SCOPE_DENIED') return 'HOST_SOURCE_SCOPE_DENIED。' + scopeMethod;
  if (error?.code === 'SOURCE_ACCESS_PENDING') return 'SOURCE_ACCESS_PENDING。' + scopeMethod;
  if (error?.code === 'MEMORY_SENSITIVE_CONTENT') return '检测到凭据。停止提交含凭据的内容；需引用时用 memory_read 的 id、kind:"raw" 读取已经脱敏的原文，再评估是否可写。';
  if (toolName === 'memory_episode') {
    const actions = parameters?.properties?.action?.enum;
    const compatible = actions?.includes('dream') && !actions.includes('dream_note');
    if (compatible && message === 'DREAM_NOTE_ARGUMENTS') return '用 note 并填 nature:"recollection"、已展示的 dreamId、同页发言的 rawId 和 text。只在修订已有回想时填 noteSeq。';
    if (compatible && message === 'DREAM_NOTE_REVISION') return '用 memory_search 搜标题，沿 read 核对有效版本。用 note、nature:"recollection" 和本页 dreamId、rawId，另填要修订的 noteSeq。';
    if (message === 'DREAM_NOTE_ANCHOR') return '用已展示梦页的 dreamId 和该页真人或助手发言的 rawId；工具占位、其他页和已不可读的发言不能作锚。没有合适发言时暂缓。';
    if (message === 'DREAM_NOTE_ARGUMENTS') return 'dream_note 需要 dreamId、同页发言的 rawId 和 1..2000 字的 text。requestId、title、revisesNoteSeq 按需填写。体会自动标为 recollection。';
    if (message === 'DREAM_NOTE_TITLE' || message === 'invalid arguments.title') return '可以省略 title，或给回想起一个 1..60 字的短标题。用一两个原词或自己的话都可以。普通 note 带标题时用 nature:"recollection"。';
    if (message === 'DREAM_NOTE_REVISION' || message === 'invalid arguments.revisesNoteSeq') return '先用 memory_search 的 q 搜标题，按指针查看要修订的体会。确认后把其当前有效的 noteSeq 填入 dream_note 的 revisesNoteSeq，并使用本次已展示梦页的 dreamId 和 rawId。想另记一条就省略 revisesNoteSeq。';
    if (message === 'DREAM_NOTE_CONFLICT: requestId') return 'requestId 已用于另一条体会或回看。先用 memory_episode 的 locate 按 rawId 核对已有笔记；确有新理解时再用独立的 requestId 另记。';
    if (message === 'DREAM_NOTE_KEEP_PENDING') return '这页已有梦中体会，原待审条目已保留。可以停在这里；要登记回看结果时用同一 dreamId 和 extracted:true，确要完成原文审查请用 memory_review。';
    if (message === 'DREAM_NOTE_CLOSED') return '该梦页先前已按无提炼结案。用 memory_episode 的 locate 按 rawId 核对，需要补充新理解时用 note 明确标 recollection；原回执保留。';
  }
  if (error?.code === 'QUOTE_MISMATCH') return quoteMethod;
  if (message === 'Core inference requires explicit from and to') return '关系推测须写明 from 和 to，self 只表示肥鱼本人。先用 memory_search 查讲述者和对方各自的 C 实体 ID，不能确认双方就先不写。';
  if (/^(?:(?:missing|invalid) arguments\.inference(?:\.(?:reasoning|uncertainty))?|Invalid inference (?:reasoning|uncertainty))$/u.test(message)) {
    return '推断缺少依据或不确定性。先核对已有线索，在 memory_core_write 的 inference.reasoning 填推断理由，inference.uncertainty 填仍未确认的部分；无法说明依据就暂缓写入。';
  }
  if (/(?:Non-inference C assertion|Explicit core statementType|A2\/A3 require explicit statementType|arguments\.statementType$|statementType 必须明确)/u.test(message)) return classify;
  if (/^(?:Entry version conflict|expectedVersion is required|missing arguments\.expectedVersion|invalid arguments\.expectedVersion|Invalid dependency version)/u.test(message)) return version;
  if (/^(?:Core endpoints require|Core relation endpoints|Relation endpoint must resolve|Graph center must|(?:from|to) must be a non-empty|Invalid (?:from|to)$)/u.test(message)) return endpoints;
  if (/^(?:Source must resolve to original raw|Missing original|Original quoted evidence|Correction requires original quoted evidence|Correction evidence must match|Promotion requires (?:valid original evidence|original evidence)|Audited evidence must be repaired)/u.test(message)) {
    return evidence + (toolName === 'memory_core_write' ? '如果原意确是你自己的推测，可以独立标为 inference 并说明依据和不确定性，不冒用原话。' : '');
  }
  if (/^(?:Preference subject|Preference target|Nonself preference|Declaration must match|Preference references are context_only)/u.test(message)) return '先用 memory_graph({center:"self",depth:1}) 核对主体。非自身的偏好须有该主体明确自述，核对原文后填写 subject、declaration 及对应的 sources；无法归属就暂缓写入。';
  if (message === 'requestId already exists with different payload') return '这个 requestId 已用于其他内容。先按原目标 id 用 memory_read 核对已有结果。仅在确认需要独立的新操作后，使用新的 requestId。';
  if (toolName === 'memory_tools') return '工具名称或注册状态不合要求。调用 memory_tools({}) 查看本插件白名单，再将目录里的准确名称放入 names 数组。注册失败时先核对已启用列表。';
  if (toolName === 'memory_read' && message === 'unknown arguments.ref') return 'unknown arguments.ref。肥鱼的 memory_read 需要 id。World 的 memory_read 使用它自己的 ref；请确认当前工具属于哪个插件，并使用同一插件搜索返回的定位信息。';
  if (toolName === 'memory_read' && message === 'limit必须是 1 至 16000 的整数') return 'memory_read 的 limit 须为 1 到 16000 的整数。读完一页后用响应中的 nextOffset 填 offset，按页继续。';
  if (toolName === 'memory_read' && message === 'evidenceLimit必须是 0 至 10 的整数') return 'memory_read 的 evidenceLimit 须为 0 到 10 的整数。保留目标 id，在 evidenceOffset 填下一页的来源起点。';
  if (/^读取游标已过期/u.test(message)) return '读取游标已过期。用 memory_fetch 原先的 ids 或 anchorId 重新定位，只使用新响应的 cursor 续读。';
  if (/^(?:unknown|invalid|missing) arguments\b/u.test(message)) {
    const type = message.split(' ', 1)[0];
    const field = type === 'unknown' ? '' : publicField(message.slice(type.length + ' arguments.'.length), parameters);
    return `${type} arguments${field ? '.' + field : ''}。对照当前工具的参数说明，补齐必填字段、校正类型或移除未列出的字段，再提交。`;
  }
  if (toolName === 'memory_fetch' || toolName === 'memory_read') return '读取失败。核对候选的 id、kind、版本和本轮读取权限；必要时用 memory_search 的 q 重新定位。仍不可读就保留待核状态。';
  return '工具未能确认结果。核对当前工具的参数说明；涉及写入时，先用 memory_read 按已知目标 id 核对当前状态。不能确认就停止重试，并说明尚未核实。';
}

export function toolFailure(toolName, error, parameters) {
  const message = toolFailureMessage(toolName, error, parameters);
  if (error?.code === 'QUOTE_MISMATCH') {
    return { committed: false, error: { ...quoteFailureDetails(error), code: error.code, message } };
  }
  const Type = error instanceof TypeError ? TypeError : error instanceof RangeError ? RangeError : Error;
  const failure = new Type(message);
  // Codes are machine metadata. Never add arbitrary codes or service messages to the model text.
  if (typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/u.test(error.code)) failure.code = error.code;
  if (accessCodes.has(failure.code)) {
    for (const key of ['reason', 'reasons', 'status']) if (Object.hasOwn(error, key)) failure[key] = error[key];
  }
  throw failure;
}
