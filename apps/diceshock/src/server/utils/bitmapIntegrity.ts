const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_BIT_DEPTHS = new Set([1, 2, 4, 8, 16]);
const PNG_COLOR_TYPES = new Set([0, 2, 3, 4, 6]);

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  crcTable = table;
  return table;
}

function crc32(bytes: Uint8Array, start: number, end: number): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc = table[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function hasJpegSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  );
}

function isJpegFrameMarker(marker: number): boolean {
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 &&
    marker !== 0xc8 &&
    marker !== 0xcc
  );
}

function isCompleteJpeg(bytes: Uint8Array): boolean {
  if (!hasJpegSignature(bytes)) return false;
  let offset = 2;
  let hasFrame = false;
  let hasScan = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return false;

    const marker = bytes[offset];
    offset += 1;
    if (marker === 0x00 || marker === 0xd8) return false;
    if (marker === 0xd9) return hasFrame && hasScan;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return false;

    const segmentLength = readU16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length)
      return false;

    if (isJpegFrameMarker(marker)) {
      if (segmentLength < 8) return false;
      const height = readU16BE(bytes, offset + 3);
      const width = readU16BE(bytes, offset + 5);
      const components = bytes[offset + 7];
      if (!height || !width || !components) return false;
      if (segmentLength !== 8 + components * 3) return false;
      hasFrame = true;
    }

    if (marker === 0xda) {
      if (!hasFrame) return false;
      const components = bytes[offset + 2];
      if (!components || segmentLength !== 6 + components * 2) return false;
      hasScan = true;
    }

    offset += segmentLength;
    if (marker !== 0xda) continue;

    // Skip entropy-coded data until the next real marker. 0xff00 is a stuffed
    // data byte and RST markers stay inside the scan.
    let scanHasData = false;
    while (offset < bytes.length) {
      if (bytes[offset] !== 0xff) {
        scanHasData = true;
        offset += 1;
        continue;
      }
      const markerStart = offset;
      let next = offset + 1;
      while (next < bytes.length && bytes[next] === 0xff) next += 1;
      if (next >= bytes.length) return false;
      const nextByte = bytes[next];
      if (nextByte === 0x00) {
        scanHasData = true;
        offset = next + 1;
        continue;
      }
      if (nextByte >= 0xd0 && nextByte <= 0xd7) {
        offset = next + 1;
        continue;
      }
      offset = markerStart;
      break;
    }
    if (!scanHasData || offset >= bytes.length) return false;
  }
  return false;
}

function isCompletePng(bytes: Uint8Array): boolean {
  if (
    bytes.length < PNG_SIGNATURE.length ||
    !PNG_SIGNATURE.every((value, index) => bytes[index] === value)
  )
    return false;

  let offset = PNG_SIGNATURE.length;
  let hasHeader = false;
  let hasImageData = false;
  let hasEnd = false;

  while (offset + 12 <= bytes.length) {
    const dataLength = readU32BE(bytes, offset);
    const dataStart = offset + 8;
    if (dataStart + 4 > bytes.length) return false;
    if (dataLength > bytes.length - dataStart - 4) return false;

    const type = ascii(bytes, offset + 4, offset + 8);
    const dataEnd = dataStart + dataLength;
    if (crc32(bytes, offset + 4, dataEnd) !== readU32BE(bytes, dataEnd))
      return false;

    if (type === "IHDR") {
      if (hasHeader || offset !== PNG_SIGNATURE.length || dataLength !== 13)
        return false;
      const width = readU32BE(bytes, dataStart);
      const height = readU32BE(bytes, dataStart + 4);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (!width || !height) return false;
      if (!PNG_BIT_DEPTHS.has(bitDepth) || !PNG_COLOR_TYPES.has(colorType))
        return false;
      if (colorType === 3 && bitDepth === 16) return false;
      if (colorType !== 3 && colorType !== 0 && bitDepth < 8) return false;
      if (compression !== 0 || filter !== 0) return false;
      if (interlace !== 0 && interlace !== 1) return false;
      hasHeader = true;
    } else if (offset === PNG_SIGNATURE.length) {
      return false;
    } else if (type === "IDAT") {
      if (dataLength > 0) hasImageData = true;
    } else if (type === "IEND") {
      if (dataLength !== 0) return false;
      hasEnd = true;
      break;
    }
    offset = dataEnd + 4;
  }

  return hasHeader && hasImageData && hasEnd;
}

function isCompleteWebp(bytes: Uint8Array): boolean {
  if (
    bytes.length < 12 ||
    ascii(bytes, 0, 4) !== "RIFF" ||
    ascii(bytes, 8, 12) !== "WEBP"
  )
    return false;
  if (readU32LE(bytes, 4) + 8 !== bytes.length) return false;

  let offset = 12;
  let hasImage = false;
  while (offset + 8 <= bytes.length) {
    const chunkType = ascii(bytes, offset, offset + 4);
    const chunkLength = readU32LE(bytes, offset + 4);
    const dataStart = offset + 8;
    const paddedEnd = dataStart + chunkLength + (chunkLength & 1);
    if (paddedEnd > bytes.length) return false;
    if (chunkLength & 1 && bytes[dataStart + chunkLength] !== 0) return false;

    if (chunkType === "VP8 ") {
      if (
        chunkLength < 10 ||
        bytes[dataStart + 3] !== 0x9d ||
        bytes[dataStart + 4] !== 0x01 ||
        bytes[dataStart + 5] !== 0x2a
      )
        return false;
      const width = bytes[dataStart + 6] | ((bytes[dataStart + 7] & 0x3f) << 8);
      const height =
        bytes[dataStart + 8] | ((bytes[dataStart + 9] & 0x3f) << 8);
      if (!width || !height) return false;
      hasImage = true;
    } else if (chunkType === "VP8L") {
      if (chunkLength < 5 || bytes[dataStart] !== 0x2f) return false;
      const bits = readU32LE(bytes, dataStart + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      if (!width || !height || bits >>> 29 !== 0) return false;
      hasImage = true;
    } else if (chunkType === "VP8X") {
      if (chunkLength !== 10) return false;
    } else if (chunkType === "ANMF") {
      if (chunkLength < 16) return false;
      hasImage = true;
    }
    offset = paddedEnd;
  }

  return offset === bytes.length && hasImage;
}

/** Identify a supported bitmap only when its container is structurally complete. */
export function detectCompleteBitmapType(
  source: ArrayBuffer,
): "image/jpeg" | "image/png" | "image/webp" | null {
  const bytes = new Uint8Array(source);
  if (hasJpegSignature(bytes))
    return isCompleteJpeg(bytes) ? "image/jpeg" : null;
  if (
    bytes.length >= PNG_SIGNATURE.length &&
    PNG_SIGNATURE.every((value, index) => bytes[index] === value)
  )
    return isCompletePng(bytes) ? "image/png" : null;
  if (
    bytes.length >= 12 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 12) === "WEBP"
  )
    return isCompleteWebp(bytes) ? "image/webp" : null;
  return null;
}
