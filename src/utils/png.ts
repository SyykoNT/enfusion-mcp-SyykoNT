import { deflateSync, inflateSync } from "node:zlib";

export interface Image {
  width: number;
  height: number;
  data: Buffer;
}

export class PngError extends Error {
  constructor(why: string) {
    super(`PNG: ${why}`);
    this.name = "PngError";
  }
}

const MAX_PIXELS = 16_000_000;
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function decodePng(png: Buffer): Image {
  if (!png.subarray(0, 8).equals(SIGNATURE)) throw new PngError("bad signature");
  let header: Buffer | undefined;
  const idat: Buffer[] = [];
  let previous = "";
  for (let at = 8, chunks = 1; ; chunks++) {
    if (at === png.length) throw new PngError("no IEND");
    if (chunks > 65_536) throw new PngError("too many chunks");
    if (at + 12 > png.length) throw new PngError("truncated");
    const length = png.readUInt32BE(at);
    const end = at + 8 + length;
    if (end + 4 > png.length) throw new PngError("truncated");
    const type = png.toString("latin1", at + 4, at + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) throw new PngError(`bad chunk type ${JSON.stringify(type)}`);
    if (crc32(png.subarray(at + 4, end)) !== png.readUInt32BE(end)) throw new PngError(`bad CRC in ${JSON.stringify(type)}`);
    const body = png.subarray(at + 8, end);
    if (!header) {
      if (type !== "IHDR" || length !== 13) throw new PngError("no IHDR");
      header = body;
    } else if (type === "IHDR") throw new PngError("second IHDR");
    else if (type === "IDAT") {
      if (idat.length && previous !== "IDAT") throw new PngError("IDAT chunks are not consecutive");
      idat.push(body);
    } else if (type === "IEND") {
      if (length) throw new PngError("IEND is not empty");
      if (end + 4 !== png.length) throw new PngError("bytes after IEND");
      break;
    } else if (!/^[a-z]/.test(type)) {
      throw new PngError(`critical chunk ${JSON.stringify(type)} is not supported`);
    }
    previous = type;
    at = end + 4;
  }
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [depth, colour, compression, filtering, interlace] = header.subarray(8);
  if (!width || !height || width * height > MAX_PIXELS) throw new PngError(`size ${width} x ${height} is not allowed`);
  if (colour === 3) throw new PngError("palette images are not supported");
  if (depth !== 8) throw new PngError(`bit depth ${depth} is not supported`);
  if (colour !== 2 && colour !== 6) throw new PngError(`colour type ${colour} is not supported`);
  if (compression || filtering) throw new PngError("unknown compression or filter method");
  if (interlace) throw new PngError("interlaced images are not supported");

  const bpp = colour === 6 ? 4 : 3;
  const stride = width * bpp;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height });
  } catch (e) {
    throw new PngError(`bad image data (${e instanceof Error ? e.message : String(e)})`);
  }
  if (raw.length !== (stride + 1) * height) throw new PngError("short image data");

  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1) + 1;
    const filter = raw[row - 1];
    if (filter > 4) throw new PngError(`unknown filter type ${filter}`);
    for (let x = 0; x < stride; x++) {
      const i = row + x;
      const a = x >= bpp ? raw[i - bpp] : 0;
      const b = y ? raw[i - stride - 1] : 0;
      const c = y && x >= bpp ? raw[i - stride - 1 - bpp] : 0;
      if (filter) raw[i] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
    }
    for (let x = 0; x < width; x++) {
      for (let k = 0; k < bpp; k++) data[(y * width + x) * 4 + k] = raw[row + x * bpp + k];
    }
  }
  return { width, height, data };
}

export function encodePng({ width, height, data }: Image): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "latin1");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export function downscale(image: Image, max: number): Image {
  const { width, height } = image;
  const longest = Math.max(width, height);
  if (longest <= max) return image;
  return resize(image, Math.max(1, Math.round((width * max) / longest)), Math.max(1, Math.round((height * max) / longest)));
}

export function resize(image: Image, w: number, h: number): Image {
  const { width, height, data } = image;
  if (w === width && h === height) return image;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const top = y * height;
    const bottom = top + height;
    for (let x = 0; x < w; x++) {
      const left = x * width;
      const right = left + width;
      const sum = [0, 0, 0, 0];
      for (let sy = Math.floor(top / h); sy * h < bottom; sy++) {
        const wy = Math.min(bottom, (sy + 1) * h) - Math.max(top, sy * h);
        for (let sx = Math.floor(left / w); sx * w < right; sx++) {
          const weight = wy * (Math.min(right, (sx + 1) * w) - Math.max(left, sx * w));
          for (let k = 0; k < 4; k++) sum[k] += data[(sy * width + sx) * 4 + k] * weight;
        }
      }
      for (let k = 0; k < 4; k++) out[(y * w + x) * 4 + k] = Math.round(sum[k] / (width * height));
    }
  }
  return { width: w, height: h, data: out };
}

export function singleColour({ data }: Image): string | undefined {
  for (let i = 4; i < data.length; i += 4) {
    if (data[i] !== data[0] || data[i + 1] !== data[1] || data[i + 2] !== data[2]) return undefined;
  }
  return `#${data.subarray(0, 3).toString("hex").toUpperCase()}`;
}

export type Colour = [number, number, number];

export function canvas(width: number, height: number, colour: Colour): Image {
  return { width, height, data: Buffer.alloc(width * height * 4, Buffer.from([...colour, 255])) };
}

export function fillRect({ width, height, data }: Image, x: number, y: number, w: number, h: number, colour: Colour): void {
  for (let row = Math.max(0, y); row < Math.min(height, y + h); row++) {
    for (let col = Math.max(0, x); col < Math.min(width, x + w); col++) data.set([...colour, 255], (row * width + col) * 4);
  }
}

export function blit(target: Image, source: Image, x: number, y: number): void {
  for (let row = 0; row < source.height; row++) {
    const to = ((y + row) * target.width + x) * 4;
    source.data.copy(target.data, to, row * source.width * 4, (row + 1) * source.width * 4);
    for (let col = 0; col < source.width; col++) target.data[to + col * 4 + 3] = 255;
  }
}

export const GLYPH_HEIGHT = 7;
const GLYPHS: Record<string, number[]> = {
  "0": [14, 17, 19, 21, 25, 17, 14],
  "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 2, 4, 8, 31],
  "3": [31, 2, 4, 2, 1, 17, 14],
  "4": [2, 6, 10, 18, 31, 2, 2],
  "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [6, 8, 16, 30, 17, 17, 14],
  "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14],
  "9": [14, 17, 17, 15, 1, 2, 12],
  "+": [0, 4, 4, 31, 4, 4, 0],
  "#": [10, 10, 31, 10, 31, 10, 10],
  ".": [0, 0, 0, 0, 0, 0, 2],
  " ": [0, 0, 0, 0, 0, 0, 0],
  s: [0, 0, 15, 16, 14, 1, 30],
  l: [12, 4, 4, 4, 4, 4, 14],
  a: [0, 0, 14, 1, 15, 17, 15],
  t: [8, 8, 28, 8, 8, 9, 6],
  e: [0, 0, 14, 17, 31, 16, 14],
};
const advance = (c: string) => (c === "." || c === " " ? 3 : 6);

export const textWidth = (text: string) => [...text].reduce((sum, c) => sum + advance(c), 0) - 1;

export function drawText(image: Image, x: number, y: number, text: string, colour: Colour): void {
  for (const c of text) {
    const width = advance(c) - 1;
    GLYPHS[c]?.forEach((bits, row) => {
      for (let col = 0; col < width; col++) if (bits & (1 << (width - 1 - col))) fillRect(image, x + col, y + row, 1, 1, colour);
    });
    x += advance(c);
  }
}
