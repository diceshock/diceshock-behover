function decode(base64: string): number[] {
  return Array.from(atob(base64), (character) => character.charCodeAt(0));
}

function ascii(value: string): number[] {
  return Array.from(value, (character) => character.charCodeAt(0));
}

function u32le(value: number): number[] {
  return [
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ];
}

function riffWebp(chunks: Array<{ type: string; data: number[] }>): number[] {
  const body = ascii("WEBP");
  for (const chunk of chunks) {
    body.push(...ascii(chunk.type), ...u32le(chunk.data.length), ...chunk.data);
    if (chunk.data.length & 1) body.push(0);
  }
  return [...ascii("RIFF"), ...u32le(body.length), ...body];
}

function withoutPngChunk(image: number[], type: string): number[] {
  const result = image.slice(0, 8);
  let offset = 8;
  while (offset + 12 <= image.length) {
    const length =
      ((image[offset] << 24) |
        (image[offset + 1] << 16) |
        (image[offset + 2] << 8) |
        image[offset + 3]) >>>
      0;
    const chunkType = String.fromCharCode(
      ...image.slice(offset + 4, offset + 8),
    );
    const end = offset + 12 + length;
    if (chunkType !== type) result.push(...image.slice(offset, end));
    offset = end;
  }
  return result;
}

function withoutJpegSegment(image: number[], marker: number): number[] {
  const result = image.slice(0, 2);
  let offset = 2;
  while (offset < image.length) {
    if (image[offset] !== 0xff) {
      result.push(...image.slice(offset));
      break;
    }
    const segmentMarker = image[offset + 1];
    if (segmentMarker === 0xda || segmentMarker === 0xd9) {
      result.push(...image.slice(offset));
      break;
    }
    const length = (image[offset + 2] << 8) | image[offset + 3];
    if (segmentMarker !== marker)
      result.push(...image.slice(offset, offset + 2 + length));
    offset += 2 + length;
  }
  return result;
}

function withoutJpegSegmentAt(
  image: number[],
  marker: number,
  targetIndex: number,
): number[] {
  const result = image.slice(0, 2);
  let offset = 2;
  let seen = 0;
  while (offset < image.length) {
    if (image[offset] !== 0xff) {
      result.push(...image.slice(offset));
      break;
    }
    const segmentMarker = image[offset + 1];
    if (segmentMarker === 0xda || segmentMarker === 0xd9) {
      result.push(...image.slice(offset));
      break;
    }
    const length = (image[offset + 2] << 8) | image[offset + 3];
    const matches = segmentMarker === marker;
    if (!matches || seen !== targetIndex)
      result.push(...image.slice(offset, offset + 2 + length));
    if (matches) seen += 1;
    offset += 2 + length;
  }
  return result;
}

// Each sample was generated from a 2x2 RGB Pillow image and is decodable.
// They are deliberately complete containers so tests distinguish real images
// from header-only or truncated payloads.
export const completeJpeg = decode(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAB//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJwAmj1//9k=",
);
export const completePng = decode(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mMUqbjDwMDAxMDAwMDAAAAQQgFsymdX+wAAAABJRU5ErkJggg==",
);
export const completeWebp = decode(
  "UklGRjwAAABXRUJQVlA4IDAAAAAQAgCdASoCAAIAAUAmJaACdLoB+AH4AAPIAP7tzt/+yr4TI/9Uz/6nCXIMfQoAAAA=",
);
export const completeAlphaPng = decode(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mMUqbjTwMDAwMDEAAUAHO4B7KnU5MgAAAAASUVORK5CYII=",
);
export const completeAlphaWebp = decode(
  "UklGRlwAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAABKGBEBABWUDggMAAAABACAJ0BKgIAAgABQCYloAJ0ugH4AfgAA8gA/u3O3/7KvhMj/1TP/qcJcgx9CgAAAA==",
);
export const completePalettePng = decode(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAAA1BMVEUUeNzU1lt3AAAAC0lEQVR42mNgQAUAABAAAaoZ+IIAAAAASUVORK5CYII=",
);
export const incompleteOneByteIdatPng = decode(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAAUlEQVR4duaE5gAAAABJRU5ErkJggg==",
);
export const oversized16BitRgbaPng = decode(
  "iVBORw0KGgoAAAANSUhEUgAAD6AAAA+gEAYAAAC+7z9BAAAAAUlEQVR4duaE5gAAAABJRU5ErkJggg==",
);

export const completeImageBytes = {
  "image/jpeg": completeJpeg,
  "image/png": completePng,
  "image/webp": completeWebp,
} as const;

export const incompleteJpegNoQuantization = withoutJpegSegment(
  completeJpeg,
  0xdb,
);
export const incompleteJpegNoHuffman = withoutJpegSegment(completeJpeg, 0xc4);
export const incompleteJpegMissingSecondQuantization = withoutJpegSegmentAt(
  completeJpeg,
  0xdb,
  1,
);
export const incompletePalettePng = withoutPngChunk(
  completePalettePng,
  "PLTE",
);

const vp8HeaderOnly = [
  0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 0x02, 0x00, 0x02, 0x00,
];
const vp8lHeaderOnly = [0x2f, 0x01, 0x40, 0x00, 0x00];
const anmfHeaderOnly = [
  0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0,
];
export const incompleteHeaderOnlyWebps = {
  vp8: riffWebp([{ type: "VP8 ", data: vp8HeaderOnly }]),
  vp8l: riffWebp([{ type: "VP8L", data: vp8lHeaderOnly }]),
  anmf: riffWebp([
    { type: "VP8X", data: Array.from({ length: 10 }, () => 0) },
    { type: "ANMF", data: anmfHeaderOnly },
  ]),
};
export const incompleteVp8lWithOneByte = riffWebp([
  { type: "VP8L", data: [0x2f, 0x01, 0x40, 0x00, 0x00, 0x00] },
]);
