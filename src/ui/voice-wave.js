export function fixWaveSizes(bytes) {
  if (bytes.byteLength < 44) return bytes;
  const view = new DataView(bytes);
  if (view.getUint32(4, true) === 0xffffffff) view.setUint32(4, bytes.byteLength - 8, true);
  if (view.getUint32(40, true) === 0xffffffff) view.setUint32(40, bytes.byteLength - 44, true);
  return bytes;
}
