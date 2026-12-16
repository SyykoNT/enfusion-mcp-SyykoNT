import { openSync, readSync, closeSync, fstatSync } from "node:fs";
import { logger } from "../utils/logger.js";

export interface PakFileEntry {
  kind: "file";
  name: string;
  offset: number;
  compressedLen: number;
  decompressedLen: number;
  compressed: boolean;
}

export interface PakDirEntry {
  kind: "dir";
  name: string;
  children: Map<string, PakDirEntry | PakFileEntry>;
}

export interface PakIndex {
  root: PakDirEntry;
  dataStart: number;
  dataEnd: number;
  pakPath: string;
}

const MAGIC_FORM = 0x464f524d;
const MAGIC_PAC1 = 0x50414331;
const MAGIC_HEAD = 0x48454144;
const MAGIC_DATA = 0x44415441;
const MAGIC_FILE = 0x46494c45;

const MAX_FILE_CHUNK = 256 * 1024 * 1024;
const MAX_CHUNKS = 64;

export function parsePakIndex(pakPath: string): PakIndex {
  const fd = openSync(pakPath, "r");
  try {
    const fileSize = fstatSync(fd).size;

    const formBuf = readAt(fd, 0, 12);
    const formMagic = formBuf.readUInt32BE(0);
    if (formMagic !== MAGIC_FORM) {
      throw new Error(`Not a PAK file: missing FORM header (got 0x${formMagic.toString(16)})`);
    }
    const pac1 = formBuf.readUInt32BE(8);
    if (pac1 !== MAGIC_PAC1) {
      throw new Error(`Not a PAK file: expected PAC1 identifier (got 0x${pac1.toString(16)})`);
    }

    let pos = 12;
    let dataStart = -1;
    let dataEnd = -1;
    let fileChunkOffset = -1;
    let fileChunkLen = 0;
    let chunks = 0;

    while (pos + 8 <= fileSize) {
      if (++chunks > MAX_CHUNKS + 1) throw new Error(`PAK file has more than ${MAX_CHUNKS} chunks before FILE; it is damaged`);
      const hdr = readAt(fd, pos, 8);
      const magic = hdr.readUInt32BE(0);
      const chunkLen = hdr.readUInt32BE(4);

      if (chunkLen > fileSize - pos - 8) {
        throw new Error(
          `PAK chunk 0x${magic.toString(16)} at offset ${pos} has size ${chunkLen} but only ${fileSize - pos - 8} bytes remain`
        );
      }

      if (magic === MAGIC_HEAD) {
        pos += 8 + chunkLen;
      } else if (magic === MAGIC_DATA) {
        dataStart = pos + 8;
        dataEnd = dataStart + chunkLen;
        pos += 8 + chunkLen;
      } else if (magic === MAGIC_FILE) {
        fileChunkOffset = pos + 8;
        fileChunkLen = chunkLen;
        break;
      } else {
        logger.debug(`PAK unknown chunk 0x${magic.toString(16)} at offset ${pos}, skipping`);
        pos += 8 + chunkLen;
      }
    }

    if (dataStart < 0) {
      throw new Error("PAK file missing DATA chunk");
    }
    if (fileChunkOffset < 0) {
      throw new Error("PAK file missing FILE chunk");
    }

    if (fileChunkLen > MAX_FILE_CHUNK) throw new Error(`PAK FILE chunk of ${fileChunkLen} bytes is over the ${MAX_FILE_CHUNK} byte limit`);
    const fileBuf = readAt(fd, fileChunkOffset, fileChunkLen);
    const root = parseFileTree(fileBuf);

    return { root, dataStart, dataEnd, pakPath };
  } finally {
    closeSync(fd);
  }
}

function parseFileTree(buf: Buffer): PakDirEntry {
  const state = { offset: 0 };

  const root = parseEntry(buf, state);
  if (root.kind !== "dir") {
    throw new Error("PAK FILE chunk root entry is not a directory");
  }
  return root;
}

function parseEntry(buf: Buffer, state: { offset: number }): PakDirEntry | PakFileEntry {
  const entryKind = buf.readUInt8(state.offset);
  state.offset += 1;

  const nameLen = buf.readUInt8(state.offset);
  state.offset += 1;

  if (state.offset + nameLen > buf.length) {
    throw new Error(
      `PAK entry name length ${nameLen} exceeds buffer at offset ${state.offset} (buffer size ${buf.length})`
    );
  }

  const name = buf.toString("utf8", state.offset, state.offset + nameLen);
  state.offset += nameLen;

  if (entryKind === 0) {
    const childCount = buf.readUInt32LE(state.offset);
    state.offset += 4;

    const children = new Map<string, PakDirEntry | PakFileEntry>();
    for (let i = 0; i < childCount; i++) {
      const child = parseEntry(buf, state);
      children.set(child.name, child);
    }

    return { kind: "dir", name, children };
  } else {
    const offset = buf.readUInt32LE(state.offset);
    state.offset += 4;

    const compressedLen = buf.readUInt32LE(state.offset);
    state.offset += 4;

    const decompressedLen = buf.readUInt32LE(state.offset);
    state.offset += 4;

    state.offset += 6;

    const compressed = buf.readUInt8(state.offset) !== 0;
    state.offset += 1;

    state.offset += 5;

    return {
      kind: "file",
      name,
      offset,
      compressedLen,
      decompressedLen,
      compressed,
    };
  }
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const bytesRead = readSync(fd, buf, 0, length, position);
  if (bytesRead < length) {
    throw new Error(`Unexpected EOF: wanted ${length} bytes at offset ${position}, got ${bytesRead}`);
  }
  return buf;
}
