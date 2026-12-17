// End is inclusive. Reject multipart/malformed/unsafe ranges explicitly.
export function parseRange(header, size) {
  if (!Number.isSafeInteger(size) || size < 0) return null;
  if (header === null) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if (
    (first !== null && !Number.isSafeInteger(first)) ||
    (last !== null && !Number.isSafeInteger(last))
  )
    return null;
  if (first === null) {
    if (!last) return null;
    return { start: Math.max(0, size - last), end: size - 1, partial: true };
  }
  if (first >= size || (last !== null && last < first)) return null;
  return {
    start: first,
    end: Math.min(last ?? size - 1, size - 1),
    partial: true,
  };
}
