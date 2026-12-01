export const SMALLTALK = Object.freeze({
  maxSmalltalkChars: 12,
  smalltalk: Object.freeze(['早上好', '晚上好', '早安', '晚安', '你好', '您好', '哈哈', '嗯嗯', '好的', '收到',
    '谢谢', '多谢', '可以', '知道了', '好', '嗯', '哦', '哈', '早', '行']),
});

export function isSmalltalk(text, policy = SMALLTALK) {
  let rest = text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '');
  if (!rest || [...rest].length > policy.maxSmalltalkChars) return false;
  while (rest) {
    const word = policy.smalltalk.find(word => rest.startsWith(word));
    if (!word) return false;
    rest = rest.slice(word.length);
  }
  return true;
}
