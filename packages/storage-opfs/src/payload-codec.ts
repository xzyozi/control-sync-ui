// lib に DOM を含めないので、使う分の Compression Streams / Encoding / base64 の型だけを宣言する
// （実行時はブラウザまたは Node >= 20 のグローバル）。

type ReadResult<T> =
  | { readonly done: false; readonly value: T }
  | { readonly done: true; readonly value?: undefined };

interface ByteReader {
  read(): Promise<ReadResult<Uint8Array>>;
}

interface ByteWriter {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

interface ByteTransformStream {
  readonly readable: { getReader(): ByteReader };
  readonly writable: { getWriter(): ByteWriter };
}

type ByteTransformStreamConstructor = new (format: string) => ByteTransformStream;

declare const CompressionStream: ByteTransformStreamConstructor | undefined;
declare const DecompressionStream: ByteTransformStreamConstructor | undefined;
declare const TextEncoder:
  | (new () => { encode(input?: string): Uint8Array })
  | undefined;
declare const TextDecoder:
  | (new (
    label?: string,
    options?: { readonly fatal?: boolean },
  ) => { decode(input?: Uint8Array): string })
  | undefined;
declare const btoa: ((data: string) => string) | undefined;
declare const atob: ((data: string) => string) | undefined;

/**
 * `payload` を `JSON.stringify` した文字列と、`events.jsonl` の 1 行に書ける文字列とを相互に変換する。
 *
 * - `name` は `meta.json` の `payloadCodec` に記録し、開くときに一致を確認する（DS §4.2）。
 * - `name` が `"identity"` のコーデックは、`payload` をそのまま JSON で保存する従来の形式を使う（予約名）。
 * - `encode` の結果は文字列で、`decode(encode(json))` は `json` と等しくなければならない。
 */
export interface PayloadCodec {
  readonly name: string;
  encode(json: string): Promise<string>;
  decode(encoded: string): Promise<string>;
}

export type CompressionFormat = "gzip" | "deflate";

export const IDENTITY_PAYLOAD_CODEC_NAME = "identity";

/** 互換用の既定のコーデック。`OpfsStoragePort` は、このコーデックのとき `payload` をそのまま JSON で保存する。 */
export const identityPayloadCodec: PayloadCodec = {
  name: IDENTITY_PAYLOAD_CODEC_NAME,
  encode: async (json) => json,
  decode: async (encoded) => encoded,
};

/** `String.fromCharCode` の引数の数を抑え、大きいバイト列でもスタックがあふれないようにする。 */
const BASE64_CHUNK_SIZE = 0x8000;

function bytesToBase64(bytes: Uint8Array, encode: (data: string) => string): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    parts.push(
      String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_SIZE)),
    );
  }
  return encode(parts.join(""));
}

function base64ToBytes(text: string, decode: (data: string) => string): Uint8Array {
  const binary = decode(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/** 変換ストリームへ全体を書き込み、出力をすべて読み出す。 */
async function transformAll(
  stream: ByteTransformStream,
  input: Uint8Array,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  // 読み出しと並行して書き込む（先に書き込みを待つと、背圧で止まる）。
  const writing = writer.write(input).then(() => writer.close());
  // 読み出し側の失敗で先に抜けた場合も、書き込み側の失敗を未処理の拒否にしない。
  writing.catch(() => undefined);
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let result = await reader.read();
  while (!result.done) {
    chunks.push(result.value);
    result = await reader.read();
  }
  await writing;
  return concatBytes(chunks);
}

/**
 * `payload` の JSON を圧縮し、base64 の文字列にするコーデック（既定は `"gzip"`）。
 * `name` は `"gzip+base64"` または `"deflate+base64"`。
 *
 * グローバルの `CompressionStream`、`DecompressionStream`、`TextEncoder`、`TextDecoder`、`btoa`、`atob` だけを使う。
 * いずれかが無い環境では、生成時にエラーを投げる。
 */
export function createCompressionPayloadCodec(
  format: CompressionFormat = "gzip",
): PayloadCodec {
  if (
    typeof CompressionStream === "undefined" ||
    typeof DecompressionStream === "undefined" ||
    typeof TextEncoder === "undefined" ||
    typeof TextDecoder === "undefined" ||
    typeof btoa === "undefined" ||
    typeof atob === "undefined"
  ) {
    throw new Error(
      "CompressionStream / DecompressionStream / TextEncoder / TextDecoder / btoa / atob is not available in this environment",
    );
  }
  const Compress = CompressionStream;
  const Decompress = DecompressionStream;
  const toBase64 = btoa;
  const fromBase64 = atob;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return {
    name: `${format}+base64`,
    encode: async (json) => {
      const compressed = await transformAll(
        new Compress(format),
        encoder.encode(json),
      );
      return bytesToBase64(compressed, toBase64);
    },
    decode: async (encoded) => {
      const decompressed = await transformAll(
        new Decompress(format),
        base64ToBytes(encoded, fromBase64),
      );
      return decoder.decode(decompressed);
    },
  };
}
