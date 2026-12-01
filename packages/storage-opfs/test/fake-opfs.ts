import type {
  OpfsDirectoryHandleLike,
  OpfsFileHandleLike,
  OpfsFileLike,
  OpfsWritableLike,
} from "../src/index";

// lib に DOM と Node の型を含めないので、使う分だけ宣言する（実行時は Node のグローバル）。
declare class TextEncoder {
  encode(input?: string): Uint8Array;
}
declare class TextDecoder {
  decode(input?: Uint8Array): string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function notFound(name: string): Error {
  const error = new Error(`A requested file or directory could not be found: ${name}`);
  error.name = "NotFoundError";
  return error;
}

/** OPFS の `createWritable` と同じく、`close()` が成功するまで元の内容を変えない。 */
class FakeWritable implements OpfsWritableLike {
  private buffer: Uint8Array;
  private position = 0;
  private done = false;

  constructor(
    private readonly file: FakeFile,
    keepExistingData: boolean,
  ) {
    this.buffer = keepExistingData ? file.bytes.slice() : new Uint8Array(0);
  }

  async seek(position: number): Promise<void> {
    this.assertOpen();
    this.position = position;
  }

  async write(data: string): Promise<void> {
    this.assertOpen();
    const chunk = encoder.encode(data);
    const end = this.position + chunk.length;
    if (end > this.buffer.length) {
      const grown = new Uint8Array(end);
      grown.set(this.buffer);
      this.buffer = grown;
    }
    this.buffer.set(chunk, this.position);
    this.position = end;
  }

  async close(): Promise<void> {
    this.assertOpen();
    this.done = true;
    if (this.file.failNextClose !== null) {
      const error = this.file.failNextClose;
      this.file.failNextClose = null;
      throw error;
    }
    this.file.bytes = this.buffer;
  }

  async abort(): Promise<void> {
    this.done = true;
  }

  private assertOpen(): void {
    if (this.done) {
      throw new Error("writable stream is already closed");
    }
  }
}

export class FakeFile implements OpfsFileHandleLike {
  bytes: Uint8Array = new Uint8Array(0);
  failNextClose: Error | null = null;

  async getFile(): Promise<OpfsFileLike> {
    const snapshot = this.bytes.slice();
    return {
      size: snapshot.length,
      text: async () => decoder.decode(snapshot),
    };
  }

  async createWritable(options?: {
    readonly keepExistingData?: boolean;
  }): Promise<OpfsWritableLike> {
    return new FakeWritable(this, options?.keepExistingData ?? false);
  }

  get text(): string {
    return decoder.decode(this.bytes);
  }
}

export class FakeDirectory implements OpfsDirectoryHandleLike {
  readonly files = new Map<string, FakeFile>();
  readonly directories = new Map<string, FakeDirectory>();

  async getFileHandle(
    name: string,
    options?: { readonly create?: boolean },
  ): Promise<OpfsFileHandleLike> {
    return this.file(name, options?.create ?? false);
  }

  async getDirectoryHandle(
    name: string,
    options?: { readonly create?: boolean },
  ): Promise<OpfsDirectoryHandleLike> {
    let dir = this.directories.get(name);
    if (dir === undefined) {
      if (options?.create !== true) {
        throw notFound(name);
      }
      dir = new FakeDirectory();
      this.directories.set(name, dir);
    }
    return dir;
  }

  /** テストの検証・注入用。存在しないファイルは `create` が真のときだけ作る。 */
  file(name: string, create = false): FakeFile {
    let file = this.files.get(name);
    if (file === undefined) {
      if (!create) {
        throw notFound(name);
      }
      file = new FakeFile();
      this.files.set(name, file);
    }
    return file;
  }

  /** 内容を直接設定する（破損データや旧版のデータを用意する）。 */
  put(name: string, text: string): void {
    this.file(name, true).bytes = encoder.encode(text);
  }
}
