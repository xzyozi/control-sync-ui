// lib に DOM を含めず、使う分の File System Access / OPFS API の型だけをここで定義する。

export interface OpfsFileLike {
  /** バイト数。 */
  readonly size: number;
  text(): Promise<string>;
}

export interface OpfsWritableLike {
  seek(position: number): Promise<void>;
  write(data: string): Promise<void>;
  /** コミットする。`close()` が成功するまで、ファイルの内容は変わらない。 */
  close(): Promise<void>;
  abort?(): Promise<void>;
}

export interface OpfsFileHandleLike {
  getFile(): Promise<OpfsFileLike>;
  createWritable(options?: {
    readonly keepExistingData?: boolean;
  }): Promise<OpfsWritableLike>;
}

export interface OpfsDirectoryHandleLike {
  getFileHandle(
    name: string,
    options?: { readonly create?: boolean },
  ): Promise<OpfsFileHandleLike>;
  getDirectoryHandle(
    name: string,
    options?: { readonly create?: boolean },
  ): Promise<OpfsDirectoryHandleLike>;
}
