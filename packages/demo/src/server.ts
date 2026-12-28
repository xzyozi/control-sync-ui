import {
  ERROR_STATUS,
  type IncomingRequest,
  RelayCore,
  RelayError,
  type RelayOptions,
  type RelayRequestContext,
  type RelayServer,
  type RelayServerOptions,
  type ServerResponseLike,
  roomKeyString,
  startRelayServer,
} from "@xzyozi/csu-relay";
import {
  DEFAULT_DEMO_ROOM_ID,
  DEMO_SCHEMA_VERSION,
} from "./shared.js";
import {
  renderIndexHtml,
  renderOperatorHtml,
  renderTargetHtml,
} from "./pages.js";

interface FsModuleLike {
  readFile(path: string, encoding: "utf-8"): Promise<string>;
}

interface PathModuleLike {
  dirname(p: string): string;
  resolve(...segments: string[]): string;
}

interface UrlModuleLike {
  fileURLToPath(url: string): string;
}

interface TranspileModuleLike {
  transpileModule(
    input: string,
    transpileOptions: {
      compilerOptions: { module: number; target: number };
    },
  ): { outputText: string };
  ModuleKind: { ESNext: number };
  ScriptTarget: { ES2022: number };
}

export interface DemoServerOptions extends RelayOptions, RelayServerOptions {
  /** 事前に作成しておく Room ID 一覧（既定: `[DEFAULT_DEMO_ROOM_ID, "room-e2e"]`）。 */
  readonly initialRooms?: readonly string[];
  /** `packages/` ルートの位置（テスト注入用）。 */
  readonly packagesRoot?: string;
}

export interface DemoServer extends RelayServer {
  readonly relay: RelayCore;
  createRoom(
    roomId: string,
    roomOpts?: Parameters<RelayCore["createRoom"]>[1],
  ): void;
}

interface ServerEventRecord {
  readonly eventSeq: number;
  readonly eventId: string;
  readonly targetId: string;
  readonly type: string;
  readonly amount: number;
}

const ALLOWED_PACKAGES = new Set([
  "core",
  "storage-indexeddb",
  "transport-http",
  "demo",
]);

const MODULE_PATH_RE =
  /^\/modules\/(core|storage-indexeddb|transport-http|demo)\/([a-zA-Z0-9_/-]+\.js)$/;
const DEMO_SUMMARY_RE = /^\/demo-api\/rooms\/([^/]+)\/summary$/;

async function importNodeBuiltin<T>(specifier: string): Promise<T> {
  return (await import(specifier)) as T;
}

async function resolveDefaultPackagesRoot(): Promise<string> {
  const pathMod = await importNodeBuiltin<PathModuleLike>("node:path");
  const urlMod = await importNodeBuiltin<UrlModuleLike>("node:url");
  const selfDir = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
  return pathMod.resolve(selfDir, "../..");
}

function rewriteModuleImports(code: string): string {
  return code.replace(
    /((?:from|import)\s*["'])(\.\.?\/[^"']+?)(["'])/g,
    (_full, pre: string, spec: string, post: string) =>
      spec.endsWith(".js") ? `${pre}${spec}${post}` : `${pre}${spec}.js${post}`,
  );
}

function writeText(
  res: ServerResponseLike,
  status: number,
  contentType: string,
  body: string,
): void {
  if (res.writableEnded) {
    return;
  }
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end(body);
}

function parseQuery(rawUrl: string): {
  readonly pathname: string;
  readonly query: URLSearchParams;
  readonly queryMap: ReadonlyMap<string, string>;
} {
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) {
    return {
      pathname: rawUrl,
      query: new URLSearchParams(),
      queryMap: new Map(),
    };
  }
  const rawQuery = rawUrl.slice(qIndex + 1);
  const queryMap = new Map<string, string>();
  for (const part of rawQuery.split("&")) {
    if (part.length === 0) {
      continue;
    }
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawVal = eq === -1 ? "" : part.slice(eq + 1);
    try {
      queryMap.set(
        decodeURIComponent(rawKey.replace(/\+/g, " ")),
        decodeURIComponent(rawVal.replace(/\+/g, " ")),
      );
    } catch {
      queryMap.set(rawKey, rawVal);
    }
  }
  return {
    pathname: rawUrl.slice(0, qIndex),
    query: new URLSearchParams(rawQuery),
    queryMap,
  };
}

/**
 * 2画面デモ用の HTTP サーバーを起動する。
 * `/rooms/*` は `RelayCore`（IF-001〜IF-006）へ委譲し、HTML とビルド済み ESM を配信する。
 */
export async function startDemoServer(
  options: DemoServerOptions = {},
): Promise<DemoServer> {
  const now = options.now ?? (() => Date.now());
  const schemaVersion = options.schemaVersion ?? DEMO_SCHEMA_VERSION;
  const presenceTtlMs = options.presenceTtlMs ?? 15_000;
  const relay = new RelayCore({
    ...options,
    now,
    schemaVersion,
    presenceTtlMs,
  });

  const initialRooms = options.initialRooms ?? [
    DEFAULT_DEMO_ROOM_ID,
    "room-e2e",
  ];
  for (const roomId of initialRooms) {
    relay.createRoom(roomId);
  }

  const sseCounts = new Map<string, Map<string, number>>();
  const presenceExpiry = new Map<string, Map<string, number>>();
  const roomEvents = new Map<string, Map<number, ServerEventRecord>>();

  const summaryRoomKey = (
    roomId: string,
    context?: Parameters<RelayCore["getControl"]>[3],
  ): string => {
    const tenantId = context?.principal?.tenantId ?? context?.tenantId;
    // relay 本体と同じキー形式にそろえ、tenantId / roomId に区切り文字が含まれても衝突させない。
    return roomKeyString({
      tenantId:
        tenantId !== undefined && tenantId.length > 0 ? tenantId : undefined,
      roomId,
    });
  };

  const getCounter = (
    outer: Map<string, Map<string, number>>,
    key: string,
  ): Map<string, number> => {
    let inner = outer.get(key);
    if (inner === undefined) {
      inner = new Map();
      outer.set(key, inner);
    }
    return inner;
  };

  // RelayCore の契約を変えずにデモ画面用の状態サマリを収集する薄いラッパー。
  const observedRelay = {
    createRoom: (
      roomId: string,
      roomOpts?: Parameters<RelayCore["createRoom"]>[1],
    ) => relay.createRoom(roomId, roomOpts),
    tick: () => relay.tick(),
    nextExpiry: () => relay.nextExpiry(),
    getControl: (
      roomId: string,
      request: { targetId: string },
      env: Parameters<RelayCore["getControl"]>[2],
      context?: Parameters<RelayCore["getControl"]>[3],
    ) => relay.getControl(roomId, request, env, context),
    lease: (
      roomId: string,
      request: { operatorId: string; action: string },
      env: Parameters<RelayCore["lease"]>[2],
      context?: Parameters<RelayCore["lease"]>[3],
    ) => relay.lease(roomId, request, env, context),
    changeControl: (
      roomId: string,
      request: { operatorId: string; targetId: string; sendFilter: unknown },
      env: Parameters<RelayCore["changeControl"]>[2],
      context?: Parameters<RelayCore["changeControl"]>[3],
    ) => relay.changeControl(roomId, request, env, context),
    presence: (
      roomId: string,
      request: { targetId: string },
      env: Parameters<RelayCore["presence"]>[2],
      context?: Parameters<RelayCore["presence"]>[3],
    ) => {
      relay.presence(roomId, request, env, context);
      getCounter(presenceExpiry, summaryRoomKey(roomId, context)).set(
        request.targetId,
        now() + presenceTtlMs,
      );
    },
    connect: (
      roomId: string,
      request: { targetId: string },
      listener: Parameters<RelayCore["connect"]>[2],
      env: Parameters<RelayCore["connect"]>[3],
      context?: Parameters<RelayCore["connect"]>[4],
    ) => {
      const closeInner = relay.connect(roomId, request, listener, env, context);
      const counts = getCounter(sseCounts, summaryRoomKey(roomId, context));
      counts.set(request.targetId, (counts.get(request.targetId) ?? 0) + 1);
      let closed = false;
      return () => {
        if (closed) {
          return;
        }
        closed = true;
        const next = (counts.get(request.targetId) ?? 1) - 1;
        if (next <= 0) {
          counts.delete(request.targetId);
        } else {
          counts.set(request.targetId, next);
        }
        closeInner();
      };
    },
    pushEvents: (
      roomId: string,
      request: { targetId: string; controlSeq: number; events: unknown },
      env: Parameters<RelayCore["pushEvents"]>[2],
      context?: Parameters<RelayCore["pushEvents"]>[3],
    ) => {
      const res = relay.pushEvents(roomId, request, env, context);
      const key = summaryRoomKey(roomId, context);
      let log = roomEvents.get(key);
      if (log === undefined) {
        log = new Map();
        roomEvents.set(key, log);
      }
      const rawEvents = Array.isArray(request.events) ? request.events : [];
      const payloadById = new Map<
        string,
        { readonly type: string; readonly amount: number }
      >();
      for (const item of rawEvents) {
        if (
          typeof item === "object" &&
          item !== null &&
          typeof (item as { eventId?: unknown }).eventId === "string"
        ) {
          const rec = item as {
            eventId: string;
            payload?: { type?: unknown; amount?: unknown };
          };
          const type =
            typeof rec.payload?.type === "string" ? rec.payload.type : "unknown";
          const amount =
            typeof rec.payload?.amount === "number" ? rec.payload.amount : 0;
          payloadById.set(rec.eventId, { type, amount });
        }
      }
      for (const acc of res.accepted) {
        if (!log.has(acc.eventSeq)) {
          const meta = payloadById.get(acc.eventId) ?? {
            type: "unknown",
            amount: 0,
          };
          log.set(acc.eventSeq, {
            eventSeq: acc.eventSeq,
            eventId: acc.eventId,
            targetId: request.targetId,
            type: meta.type,
            amount: meta.amount,
          });
        }
      }
      return res;
    },
  };

  const fsMod = await importNodeBuiltin<FsModuleLike>("node:fs/promises");
  const pathMod = await importNodeBuiltin<PathModuleLike>("node:path");
  const packagesRoot =
    options.packagesRoot ?? (await resolveDefaultPackagesRoot());
  let tsCompiler: TranspileModuleLike | null = null;

  async function loadBrowserModule(
    pkg: string,
    subpath: string,
  ): Promise<string | null> {
    if (!ALLOWED_PACKAGES.has(pkg) || subpath.includes("..")) {
      return null;
    }
    const distFile = pathMod.resolve(packagesRoot, pkg, "dist", subpath);
    try {
      const js = await fsMod.readFile(distFile, "utf-8");
      return rewriteModuleImports(js);
    } catch {
      const tsFile = pathMod.resolve(
        packagesRoot,
        pkg,
        "src",
        subpath.replace(/\.js$/, ".ts"),
      );
      try {
        const tsSource = await fsMod.readFile(tsFile, "utf-8");
        if (tsCompiler === null) {
          tsCompiler = await importNodeBuiltin<TranspileModuleLike>("typescript");
        }
        const compiled = tsCompiler.transpileModule(tsSource, {
          compilerOptions: {
            module: tsCompiler.ModuleKind.ESNext,
            target: tsCompiler.ScriptTarget.ES2022,
          },
        });
        return rewriteModuleImports(compiled.outputText);
      } catch {
        return null;
      }
    }
  }

  const httpMod = await importNodeBuiltin<{
    createServer: NonNullable<RelayServerOptions["createServer"]>;
  }>("node:http");

  async function handleDemoOrRelay(
    req: IncomingRequest,
    res: ServerResponseLike,
    relayHandler: (req: IncomingRequest, res: ServerResponseLike) => void,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const { pathname, query, queryMap } = parseQuery(req.url ?? "/");

    if (method === "GET" && pathname === "/favicon.ico") {
      writeText(res, 204, "image/x-icon", "");
      return;
    }
    if (method === "GET" && pathname === "/") {
      writeText(res, 200, "text/html; charset=utf-8", renderIndexHtml());
      return;
    }
    if (method === "GET" && pathname === "/target.html") {
      writeText(res, 200, "text/html; charset=utf-8", renderTargetHtml());
      return;
    }
    if (method === "GET" && pathname === "/operator.html") {
      writeText(res, 200, "text/html; charset=utf-8", renderOperatorHtml());
      return;
    }

    if (method === "GET") {
      const modMatch = MODULE_PATH_RE.exec(pathname);
      if (modMatch !== null) {
        const pkg = modMatch[1] ?? "";
        const subpath = modMatch[2] ?? "";
        const content = await loadBrowserModule(pkg, subpath);
        if (content === null) {
          writeText(res, 404, "text/plain; charset=utf-8", "module not found");
          return;
        }
        writeText(
          res,
          200,
          "application/javascript; charset=utf-8",
          content,
        );
        return;
      }

      const summaryMatch = DEMO_SUMMARY_RE.exec(pathname);
      if (summaryMatch !== null) {
        const roomId = decodeURIComponent(summaryMatch[1] ?? "");
        const targetId = query.get("targetId") ?? "target-1";
        const queryTenantId = query.get("tenantId") ?? undefined;
        try {
          let principal: RelayRequestContext["principal"];
          if (options.authenticate !== undefined) {
            const rawAuth = req.headers.authorization;
            const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
            const bearerMatch =
              typeof authHeader === "string"
                ? /^Bearer\s+(.+)$/i.exec(authHeader)
                : null;
            const candidate = bearerMatch?.[1]?.trim();
            const token =
              candidate !== undefined && candidate.length > 0
                ? candidate
                : undefined;
            const resolved = await options.authenticate({
              method,
              pathname,
              roomId,
              endpoint: "control",
              token,
              headers: req.headers,
              query: queryMap,
            });
            if (resolved === null || resolved === undefined) {
              throw new RelayError("UNAUTHORIZED", "authentication required");
            }
            principal = resolved;
          }
          const summaryContext: RelayRequestContext | undefined =
            principal !== undefined ||
            (queryTenantId !== undefined && queryTenantId.length > 0)
              ? {
                  ...(principal !== undefined ? { principal } : {}),
                  ...(queryTenantId !== undefined && queryTenantId.length > 0
                    ? { tenantId: queryTenantId }
                    : {}),
                }
              : undefined;
          const summaryKey = summaryRoomKey(roomId, summaryContext);
          const snapshot = relay.getControl(
            roomId,
            { targetId },
            { schemaVersion, requestId: `demo-summary-${now()}` },
            summaryContext,
          );
          const connected = (sseCounts.get(summaryKey)?.get(targetId) ?? 0) > 0;
          const expiresAt = presenceExpiry.get(summaryKey)?.get(targetId);
          const targetOnline =
            connected && expiresAt !== undefined && expiresAt > now();
          const events = [...(roomEvents.get(summaryKey)?.values() ?? [])].sort(
            (a, b) => a.eventSeq - b.eventSeq,
          );
          writeText(
            res,
            200,
            "application/json; charset=utf-8",
            JSON.stringify({
              roomId,
              controlSeq: snapshot.controlSeq,
              control: snapshot.control,
              targetOnline,
              serverEvents: events,
            }),
          );
        } catch (err) {
          if (err instanceof RelayError) {
            writeText(
              res,
              ERROR_STATUS[err.code] ?? 500,
              "application/json; charset=utf-8",
              JSON.stringify({ code: err.code, message: err.message }),
            );
            return;
          }
          writeText(
            res,
            404,
            "application/json; charset=utf-8",
            JSON.stringify({ code: "ROOM_NOT_FOUND" }),
          );
        }
        return;
      }
    }

    relayHandler(req, res);
  }

  const demoServer = await startRelayServer(
    observedRelay as unknown as RelayCore,
    {
      ...options,
      createServer: (relayHandler) =>
        (options.createServer ?? httpMod.createServer)((req, res) => {
          void handleDemoOrRelay(req, res, relayHandler);
        }),
    },
  );

  return {
    port: demoServer.port,
    baseUrl: demoServer.baseUrl,
    close: () => demoServer.close(),
    relay,
    createRoom: (roomId, roomOpts) => relay.createRoom(roomId, roomOpts),
  };
}
