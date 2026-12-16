const PROTOCOL_VERSION = 1;
const CONTENT_TYPE = "JsonRPC";
const MAX_STRING_LENGTH = 16 * 1024 * 1024;

export const flag = (v: unknown): boolean | undefined => (v === true || v === 1 ? true : v === false || v === 0 ? false : undefined);

export function encodeInt32LE(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeInt32LE(value, 0);
  return buf;
}

export function decodeInt32LE(
  buf: Buffer,
  offset: number
): { value: number; bytesRead: number } {
  if (buf.length < offset + 4) {
    throw new Error(
      `Buffer too short to read int32 at offset ${offset} (length ${buf.length})`
    );
  }
  return { value: buf.readInt32LE(offset), bytesRead: 4 };
}

export function encodePascalString(s: string): Buffer {
  const strBuf = Buffer.from(s, "utf-8");
  const lenBuf = encodeInt32LE(strBuf.length);
  return Buffer.concat([lenBuf, strBuf]);
}

export function decodePascalString(
  buf: Buffer,
  offset: number
): { value: string; bytesRead: number } {
  const { value: length } = decodeInt32LE(buf, offset);
  if (length < 0) {
    throw new Error(`Invalid string length: ${length}`);
  }
  if (length > MAX_STRING_LENGTH) {
    throw new Error(`String length ${length} exceeds maximum allowed (${MAX_STRING_LENGTH})`);
  }
  const strStart = offset + 4;
  if (buf.length < strStart + length) {
    throw new Error(
      `Buffer too short to read string of length ${length} at offset ${strStart} (buffer length ${buf.length})`
    );
  }
  const value = buf.toString("utf-8", strStart, strStart + length);
  return { value, bytesRead: 4 + length };
}

export function encodeRequest(
  clientId: string,
  apiFunc: string,
  params: Record<string, unknown> = {}
): Buffer {
  const payload = JSON.stringify({ ...params, APIFunc: apiFunc });
  return Buffer.concat([
    encodeInt32LE(PROTOCOL_VERSION),
    encodePascalString(clientId),
    encodePascalString(CONTENT_TYPE),
    encodePascalString(payload),
  ]);
}

const bareOk = (message: string) => Object.assign(new Error(message), { bareOk: true });

export function decodeResponse<T = Record<string, unknown>>(buf: Buffer): T {
  const { value: status, bytesRead } = decodePascalString(buf, 0);

  if (status !== "Ok") {
    throw new Error(`Workbench error: ${status}`);
  }

  if (buf.length > bytesRead) {
    const { value: payload } = decodePascalString(buf, bytesRead);
    if (payload.length > 0) {
      try {
        return JSON.parse(payload) as T;
      } catch {
        throw new Error(
          `Failed to parse response JSON: ${payload.slice(0, 200)}`
        );
      }
    }
    throw bareOk("Workbench error: Ok status with empty payload");
  }

  throw bareOk("Workbench error: Ok status with no payload: possible truncated response");
}
