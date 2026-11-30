export {
  PayloadCodecMismatchError,
  StorageCorruptionError,
  UnsupportedStorageVersionError,
} from "./errors.js";
export type {
  OpfsDirectoryHandleLike,
  OpfsFileHandleLike,
  OpfsFileLike,
  OpfsWritableLike,
} from "./opfs-types.js";
export {
  DEFAULT_DIR_NAME,
  OpfsStoragePort,
  STORAGE_VERSION,
} from "./opfs-storage.js";
export type { OpfsStorageOptions } from "./opfs-storage.js";
export {
  createCompressionPayloadCodec,
  IDENTITY_PAYLOAD_CODEC_NAME,
  identityPayloadCodec,
} from "./payload-codec.js";
export type { CompressionFormat, PayloadCodec } from "./payload-codec.js";
