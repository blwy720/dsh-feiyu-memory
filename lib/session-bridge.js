import { readPointerLine } from './recall-read-pointer.js';
import { redactText } from './redaction.js';

// Store validation supplies the ordered blocks. Never turn a missing or newly
// redacted part into an apparently complete exchange.
function wholeRound(round) {
  if (round.pointerOnly) return null;
  const lines = [];
  for (const block of round.blocks) {
    if (block.role === 'tool') {
      lines.push(`[工具输出 ${block.toolChars} 字，id=${block.id}]`);
      continue;
    }
    if (typeof block.text !== 'string' || block.originalCodePoints !== [...block.text].length
      || redactText(block.text).changed) return null;
    const quoted = JSON.stringify(block.text).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
    lines.push((block.role === 'user' ? '先生原话：' : '她的回复：') + quoted);
  }
  if (round.omittedNonText) lines.push('[本轮另含未保存的非文本内容]');
  return lines.join('\n');
}

// The section is assembled newest first, but delivered in conversation order.
// The context envelope is shared with other sections; count this section's
// escaped contribution to it, and leave the actual escaping to the host.
export function formatSessionBridge(snapshot, {
  maxGapMinutes = 60, maxRounds = 5, maxPointers = 10, maxChars = 4000, recallChannel,
} = {}) {
  const result = { text: '', fullRawIds: [], shownRawIds: [], evidence: [],
    fullRounds: 0, pointerRounds: 0, omittedRounds: 0 };
  if (!snapshot?.rounds?.length) return result;
  const { selectedAt, completedAt, rounds } = snapshot;
  const available = rounds.filter(round => !round.unavailable);
  result.omittedRounds = rounds.length;
  if (!available.length) return result;
  const gap = Math.floor((Date.parse(selectedAt) - Date.parse(completedAt)) / 60000);
  const selected = new Map();
  let rowChars = 0;
  function heading(full, pointers) {
    const header = `上一会话最近 ${maxGapMinutes} 分钟内的 ${rounds.length} 轮（正文 ${full} 轮、指针 ${pointers} 行；结束于 ${gap} 分钟前；仅供衔接，当前可能已换话题）`;
    const omitted = available.length - full - pointers;
    return omitted ? `${header}\n\n另有 ${omitted} 轮未列。` : header;
  }
  function size(text) {
    if (recallChannel === 'context') text = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return text.length;
  }
  function add(round, text, blocks, full) {
    const fullRounds = result.fullRounds + (full ? 1 : 0);
    const pointerRounds = result.pointerRounds + (full ? 0 : 1);
    const chars = 2 + size(text);
    if (heading(fullRounds, pointerRounds).length + rowChars + chars > maxChars) return false;
    selected.set(round, { text, blocks, full });
    result.fullRounds = fullRounds;
    result.pointerRounds = pointerRounds;
    rowChars += chars;
    return true;
  }
  for (let i = available.length - 1; i >= 0; i--) {
    const round = available[i];
    if (result.fullRounds < maxRounds) {
      const full = wholeRound(round);
      if (full !== null && add(round, full, round.blocks, true)) continue;
    }
    if (result.pointerRounds === maxPointers) {
      if (result.fullRounds === maxRounds) break;
      continue;
    }
    const first = round.blocks.find(block => block.role === 'user' && block.originalCodePoints > 0);
    const pointer = readPointerLine({ ...first, kind: 'raw' }, selectedAt, first.originalCodePoints);
    if (!add(round, pointer, [first], false)) break;
  }
  result.omittedRounds = rounds.length - selected.size;
  const header = heading(result.fullRounds, result.pointerRounds);
  const length = header.length + rowChars;
  if (length > maxChars) return result;
  if (available.length < rounds.length) {
    // A failed verification is reported by the host even when the section is
    // too small for its optional in-place marker. Budget readable rounds first.
    if (!selected.size) return result;
    const notice = '[本轮原文无法核验，已跳过]';
    let room = maxChars - length;
    for (let i = rounds.length - 1; i >= 0 && room >= notice.length + 2; i--) {
      if (!rounds[i].unavailable) continue;
      selected.set(rounds[i], { text: notice, blocks: [] });
      room -= notice.length + 2;
    }
  }
  const lines = [header];
  for (const round of rounds) {
    const row = selected.get(round);
    if (!row) continue;
    lines.push(row.text);
    for (const block of row.blocks) {
      result.shownRawIds.push(block.id);
      if (row.full && block.role !== 'tool') {
        result.fullRawIds.push(block.id);
        result.evidence.push({ id: block.id, kind: 'raw' });
      }
    }
  }
  result.text = lines.join('\n\n');
  return result;
}
