import { describe, it, expect } from "vitest";
import { deflateSync } from "node:zlib";
import { blit, canvas, decodePng, downscale, drawText, encodePng, fillRect, GLYPH_HEIGHT, resize, singleColour, textWidth, PngError } from "../../src/utils/png.js";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function crc(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  out.writeUInt32BE(crc(out.subarray(4, body.length + 8)), body.length + 8);
  return out;
}
function build(width: number, height: number, raw: number[], { depth = 8, colour = 6, interlace = 0 } = {}): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([depth, colour, 0, 0, interlace], 8);
  const idat = deflateSync(Buffer.from(raw));
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("gAMA", Buffer.alloc(4)), chunk("IDAT", idat.subarray(0, 3)), chunk("IDAT", idat.subarray(3)), chunk("IEND", Buffer.alloc(0))]);
}
const pixels = (width: number, height: number, bytes: number[]) => ({ width, height, data: Buffer.from(bytes) });
const gray = (values: number[]) => values.flatMap((v) => [v, v, v, 255]);

describe("png", () => {
  it("round-trips RGBA and reads RGB as opaque", () => {
    const image = pixels(3, 2, Array.from({ length: 24 }, (_, i) => (i * 37) % 256));
    expect(decodePng(encodePng(image))).toEqual(image);
    expect(decodePng(build(2, 1, [0, 1, 2, 3, 4, 5, 6], { colour: 2 }))).toEqual(pixels(2, 1, [1, 2, 3, 255, 4, 5, 6, 255]));
  });

  const first = [0, 10, 20, 30, 40, 50, 60, 70, 80];
  const want = [10, 20, 30, 40, 50, 60, 70, 80, 11, 22, 33, 44, 55, 66, 77, 88];
  it.each([
    ["none", 0, [11, 22, 33, 44, 55, 66, 77, 88]],
    ["sub", 1, [11, 22, 33, 44, 44, 44, 44, 44]],
    ["up", 2, [1, 2, 3, 4, 5, 6, 7, 8]],
    ["average", 3, [6, 12, 18, 24, 25, 25, 26, 26]],
    ["paeth", 4, [1, 2, 3, 4, 5, 6, 7, 8]],
  ])("decodes the %s filter", (_name, filter, row) => {
    expect([...decodePng(build(2, 2, [...first, filter, ...row])).data]).toEqual(want);
  });

  it("wraps filtered bytes modulo 256", () => {
    expect([...decodePng(build(2, 1, [1, 200, 200, 200, 200, 100, 100, 100, 100])).data]).toEqual([200, 200, 200, 200, 44, 44, 44, 44]);
  });

  const good = build(1, 1, [0, 1, 2, 3, 4]);
  const ihdr = good.subarray(8, 33);
  const data = deflateSync(Buffer.from([0, 1, 2, 3, 4]));
  const idat = [chunk("IDAT", data.subarray(0, 3)), chunk("IDAT", data.subarray(3))];
  const end = chunk("IEND", Buffer.alloc(0));
  const file = (...chunks: Buffer[]) => Buffer.concat([SIGNATURE, ihdr, ...chunks]);
  const crcBroken = Buffer.from(good);
  crcBroken[good.indexOf("IDAT") + 4] ^= 1;
  it.each([
    ["a palette image", build(1, 1, [0, 0], { colour: 3 }), "PNG: palette images are not supported"],
    ["16-bit", build(1, 1, [0, 0, 0, 0, 0, 0, 0, 0, 0], { depth: 16 }), "PNG: bit depth 16 is not supported"],
    ["grey", build(1, 1, [0, 0], { colour: 0 }), "PNG: colour type 0 is not supported"],
    ["interlaced", build(1, 1, [0, 1, 2, 3, 4], { interlace: 1 }), "PNG: interlaced images are not supported"],
    ["a bad CRC", crcBroken, 'PNG: bad CRC in "IDAT"'],
    ["a cut file", good.subarray(0, good.length - 5), "PNG: truncated"],
    ["short image data", build(2, 2, [0, 1, 2, 3, 4]), "PNG: short image data"],
    ["too much image data", build(1, 1, [0, 1, 2, 3, 4, 5]), "PNG: bad image data"],
    ["an unknown filter", build(1, 1, [5, 1, 2, 3, 4]), "PNG: unknown filter type 5"],
    ["no width", build(0, 1, [0]), "PNG: size 0 x 1 is not allowed"],
    ["too many pixels", build(4001, 4000, [0]), "PNG: size 4001 x 4000 is not allowed"],
    ["another file", Buffer.from("GIF89a, not this"), "PNG: bad signature"],
    ["a second IHDR", file(ihdr, ...idat, end), "PNG: second IHDR"],
    ["a chunk before IHDR", Buffer.concat([SIGNATURE, chunk("gAMA", Buffer.alloc(4)), ihdr, ...idat, end]), "PNG: no IHDR"],
    ["bytes after IEND", file(...idat, end, Buffer.from([0])), "PNG: bytes after IEND"],
    ["a chunk after IEND", file(...idat, end, end), "PNG: bytes after IEND"],
    ["an IEND with data", file(...idat, chunk("IEND", Buffer.from([0]))), "PNG: IEND is not empty"],
    ["no IEND", file(...idat), "PNG: no IEND"],
    ["IDAT chunks apart", file(idat[0], chunk("tEXt", Buffer.alloc(1)), idat[1], end), "PNG: IDAT chunks are not consecutive"],
    ["a PLTE chunk", file(chunk("PLTE", Buffer.alloc(3)), ...idat, end), 'PNG: critical chunk "PLTE" is not supported'],
    ["an unknown critical chunk", file(...idat, chunk("ABCd", Buffer.alloc(0)), end), 'PNG: critical chunk "ABCd" is not supported'],
  ])("refuses %s", (_name, bytes, why) => {
    expect(() => decodePng(bytes)).toThrow(why);
    expect(() => decodePng(bytes)).toThrow(PngError);
  });

  it.each([[0x61, 0x00, 0x21, 0x21], [0x61, 0x62, 0x63, 0x31], [0x61, 0x62, 0x63, 0xe9]])("refuses a chunk type that is not four letters: %i %i %i %i", (...bytes) => {
    expect(() => decodePng(file(...idat, chunk(String.fromCharCode(...bytes), Buffer.alloc(0)), end))).toThrow("PNG: bad chunk type");
  });

  it("skips an ancillary tEXt chunk", () => {
    expect(decodePng(file(chunk("tEXt", Buffer.from("a\0b")), ...idat, end))).toEqual(pixels(1, 1, [1, 2, 3, 4]));
  });

  it("decodes 65,536 chunks and refuses more before taking the next one", () => {
    const empty = chunk("tEXt", Buffer.alloc(0));
    const padded = (n: number, ...extra: Buffer[]) => file(Buffer.alloc(n * empty.length, empty), ...extra, ...idat, end);
    expect(decodePng(padded(65_532))).toEqual(pixels(1, 1, [1, 2, 3, 4]));
    expect(() => decodePng(padded(65_533))).toThrow("PNG: too many chunks");
    expect(() => decodePng(padded(65_537))).toThrow("PNG: too many chunks");
    const broken = Buffer.from(empty);
    broken[11] ^= 1;
    expect(() => decodePng(padded(65_535, broken))).toThrow("PNG: too many chunks");
  });

  it("downscales by box average and never upscales", () => {
    const image = pixels(4, 4, gray([0, 10, 100, 100, 20, 30, 100, 100, 200, 200, 1, 2, 200, 204, 3, 4]));
    expect(downscale(image, 2)).toEqual(pixels(2, 2, gray([15, 100, 201, 3])));
    expect(downscale(image, 4)).toBe(image);
    expect(downscale(image, 100)).toBe(image);
    expect(downscale(pixels(1000, 1, Array(4000).fill(7)), 320)).toMatchObject({ width: 320, height: 1 });
    expect(downscale(pixels(3, 2, Array(24).fill(9)), 2)).toEqual(pixels(2, 1, Array(8).fill(9)));
  });

  it("weighs a boundary pixel by the part of it inside each new pixel", () => {
    expect(downscale(pixels(3, 1, gray([0, 255, 0])), 2)).toEqual(pixels(2, 1, gray([85, 85])));
    expect(downscale(pixels(1, 3, gray([0, 255, 0])), 2)).toEqual(pixels(1, 2, gray([85, 85])));
  });

  it("names a single colour, whatever the alpha", () => {
    expect(singleColour(pixels(2, 1, [1, 171, 255, 0, 1, 171, 255, 255]))).toBe("#01ABFF");
    expect(singleColour(pixels(2, 1, [1, 171, 255, 255, 1, 171, 254, 255]))).toBeUndefined();
  });
});

describe("png sheet helpers", () => {
  const black: [number, number, number] = [0, 0, 0];
  const white: [number, number, number] = [255, 255, 255];

  it("fills a clipped rectangle on an opaque canvas", () => {
    const image = canvas(3, 2, black);
    fillRect(image, 2, -1, 5, 2, white);
    expect(image).toEqual(pixels(3, 2, gray([0, 0, 255, 0, 0, 0])));
  });

  it("blits opaque, whatever the source's alpha", () => {
    const image = canvas(3, 2, black);
    blit(image, pixels(2, 1, [9, 9, 9, 0, 8, 8, 8, 7]), 1, 1);
    expect(image).toEqual(pixels(3, 2, gray([0, 0, 0, 0, 9, 8])));
  });

  it("resizes to an exact size and returns the same size as it is", () => {
    const image = pixels(4, 1, gray([0, 10, 20, 30]));
    expect(resize(image, 2, 1)).toEqual(pixels(2, 1, gray([5, 25])));
    expect(resize(image, 4, 1)).toBe(image);
  });

  function mask(text: string) {
    const image = canvas(200, 20, black);
    drawText(image, 10, 5, text, white);
    const at = Array.from({ length: 200 * 20 }, (_, i) => i).filter((i) => image.data[i * 4] === 255);
    const x = at.map((i) => (i % 200) - 10);
    const y = at.map((i) => Math.floor(i / 200) - 5);
    return { left: Math.min(...x), right: Math.max(...x), top: Math.min(...y), bottom: Math.max(...y) };
  }

  it("draws every glyph of a label 7 px high, as wide as textWidth says", () => {
    expect(GLYPH_HEIGHT).toBe(7);
    for (const text of ["#16 +60.000 s", "#16 +120.000 s", "late", "0123456789"]) {
      expect(mask(text), text).toMatchObject({ top: 0, bottom: 6, left: text === "late" ? 1 : 0, right: textWidth(text) - 1 });
    }
    expect(textWidth("#16 +120.000 s")).toBeLessThanOrEqual(78);
    for (const c of "0123456789+#.slate") expect(mask(c).right, c).toBeGreaterThanOrEqual(0);
  });
});
