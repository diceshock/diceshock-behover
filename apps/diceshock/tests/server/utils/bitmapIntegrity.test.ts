import { describe, expect, it } from "vitest";
import {
  detectCompleteBitmapType,
  detectDecodableBitmapType,
} from "@/server/utils/bitmapIntegrity";
import {
  completeAlphaPng,
  completeAlphaWebp,
  completeImageBytes,
  completePalettePng,
  incompleteHeaderOnlyWebps,
  incompleteJpegMissingSecondQuantization,
  incompleteJpegNoHuffman,
  incompleteJpegNoQuantization,
  incompleteOneByteIdatPng,
  incompletePalettePng,
  incompleteVp8lWithOneByte,
  oversized16BitRgbaPng,
} from "../fixtures/bitmapImages";

function bufferOf(bytes: number[]): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

describe("detectCompleteBitmapType", () => {
  for (const [type, bytes] of Object.entries(completeImageBytes)) {
    it(`accepts a complete decodable ${type} image`, () => {
      expect(detectCompleteBitmapType(bufferOf([...bytes]))).toBe(type);
    });

    it(`rejects a truncated ${type} image with a valid header`, () => {
      expect(detectCompleteBitmapType(bufferOf(bytes.slice(0, -1)))).toBeNull();
    });
  }

  it("rejects a JPEG that reaches EOI without scan data", () => {
    const jpeg = completeImageBytes["image/jpeg"];
    const scanMarker = jpeg.findIndex(
      (value, index) =>
        value === 0xda &&
        jpeg[index - 1] === 0xff &&
        jpeg[index - 2] !== 0xff,
    );
    expect(scanMarker).toBeGreaterThan(0);
    const scanLength = (jpeg[scanMarker + 1] << 8) | jpeg[scanMarker + 2];
    const truncated = [
      ...jpeg.slice(0, scanMarker + 1 + scanLength),
      0xff,
      0xd9,
    ];
    expect(detectCompleteBitmapType(bufferOf(truncated))).toBeNull();
  });

  it("accepts transparent PNG and WebP samples", () => {
    expect(detectCompleteBitmapType(bufferOf(completeAlphaPng))).toBe(
      "image/png",
    );
    expect(detectCompleteBitmapType(bufferOf(completeAlphaWebp))).toBe(
      "image/webp",
    );
    expect(detectCompleteBitmapType(bufferOf(completePalettePng))).toBe(
      "image/png",
    );
  });

  it("rejects JPEGs without quantization or Huffman tables", () => {
    expect(detectCompleteBitmapType(bufferOf(incompleteJpegNoQuantization))).toBeNull();
    expect(detectCompleteBitmapType(bufferOf(incompleteJpegNoHuffman))).toBeNull();
  });

  it("rejects indexed PNGs without a palette", () => {
    expect(detectCompleteBitmapType(bufferOf(incompletePalettePng))).toBeNull();
  });

  it("rejects WebP chunks whose image headers have no compressed data", () => {
    for (const webp of Object.values(incompleteHeaderOnlyWebps)) {
      expect(detectCompleteBitmapType(bufferOf(webp))).toBeNull();
    }
  });

  it("rejects a PNG whose chunk CRC is corrupt", () => {
    const png = [...completeImageBytes["image/png"]];
    png[png.length - 1] = (png[png.length - 1] ?? 0) ^ 0xff;
    expect(detectCompleteBitmapType(bufferOf(png))).toBeNull();
  });

  it("rejects a WebP with an inconsistent RIFF size", () => {
    const webp = [...completeImageBytes["image/webp"]];
    webp[4] = (webp[4] ?? 0) + 1;
    expect(detectCompleteBitmapType(bufferOf(webp))).toBeNull();
  });

  it("decodes complete JPEG, PNG and WebP fixtures", async () => {
    for (const [type, bytes] of Object.entries(completeImageBytes)) {
      await expect(detectDecodableBitmapType(bufferOf([...bytes]))).resolves.toBe(
        type,
      );
    }
    await expect(
      detectDecodableBitmapType(bufferOf(completeAlphaPng)),
    ).resolves.toBe("image/png");
    await expect(
      detectDecodableBitmapType(bufferOf(completeAlphaWebp)),
    ).resolves.toBe("image/webp");
    await expect(
      detectDecodableBitmapType(bufferOf(completePalettePng)),
    ).resolves.toBe("image/png");
  });

  it("rejects structurally plausible images that fail pixel decoding", async () => {
    const samples = [
      {
        bytes: incompleteJpegMissingSecondQuantization,
        structuralType: "image/jpeg",
      },
      { bytes: incompleteOneByteIdatPng, structuralType: "image/png" },
      { bytes: incompleteVp8lWithOneByte, structuralType: "image/webp" },
    ];
    for (const sample of samples) {
      const buffer = bufferOf(sample.bytes);
      expect(detectCompleteBitmapType(buffer)).toBe(sample.structuralType);
      await expect(detectDecodableBitmapType(buffer)).resolves.toBeNull();
    }
  });

  it("rejects a 16-bit oversized image before decoding pixels", async () => {
    const buffer = bufferOf(oversized16BitRgbaPng);
    expect(detectCompleteBitmapType(buffer)).toBe("image/png");
    await expect(detectDecodableBitmapType(buffer)).resolves.toBeNull();
  });
});
