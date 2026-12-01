// Keep raw/entry IDs unambiguous and pin entries to the version that was ranked.
export function readReference(item) {
  return item.kind === 'raw' ? { id: item.id, kind: 'raw' } : { id: item.id, kind: item.kind, version: item.version };
}

function age(recordedAt, now) {
  const ms = new Date(now).getTime() - Date.parse(recordedAt);
  if (!Number.isFinite(ms)) return '记录时间未知';
  if (ms < 0) return '记录时间在将来';
  if (ms < 60000) return '刚刚';
  if (ms < 3600000) return Math.floor(ms / 60000) + ' 分钟前';
  if (ms < 86400000) return Math.floor(ms / 3600000) + ' 小时前';
  return Math.floor(ms / 86400000) + ' 天前';
}

export function readPointerLine(item, now, chars, via) {
  let source = '她写的条目';
  if (item.kind === 'raw') {
    if (via === 'spread') source = '经历';
    else source = { user: '先生原话', assistant: '她的回复', tool: '工具输出' }[item.role] ?? '来源未记';
  }
  return `- memory_read(${JSON.stringify(readReference(item))})｜${age(item.recordedAt, now)}｜${source}｜${chars} 字`;
}
