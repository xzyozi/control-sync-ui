import { DuplicateEventError } from "./errors.js";
import { ListenerSet } from "./listeners.js";
import type { StoragePort } from "./ports.js";
import type { DomainEventInput, Reducer } from "./types.js";

/** `apply` に渡すイベント。roomId は DomainStore が付け、createdAt は省略できる。 */
export type ApplyInput = Omit<DomainEventInput, "roomId" | "createdAt"> & {
  /** 省略した場合は、追記時の時刻（UTC の ISO 8601）を使う（DD §2.3）。 */
  readonly createdAt?: string;
};

/**
 * Domain Store（DD F-001）。状態遷移は純粋関数（Reducer）で行い、
 * イベントを StoragePort に追記する。復元は、保存済みのイベントを順に適用する。
 */
export class DomainStore<S> {
  private current: S;
  private readonly listeners = new ListenerSet();

  /**
   * @param now createdAt の既定値の供給元。テストで固定できるよう、注入できる。
   *   Reducer には渡さない（Reducer は時刻に依存しない純粋関数のまま）。
   * @param onListenerError `subscribe` で登録した通知先が例外を投げたときに呼ぶ。
   *   省略した場合は、例外を無視する（状態の更新と他の通知先への通知は続ける）。
   */
  constructor(
    private readonly storage: StoragePort,
    private readonly roomId: string,
    private readonly reducer: Reducer<S>,
    private readonly initialState: S,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly onListenerError?: (error: unknown) => void,
  ) {
    this.current = initialState;
  }

  get state(): S {
    return this.current;
  }

  /**
   * 状態が変わったとき（参照が変わったとき）だけ呼ぶ通知先を登録し、解除する関数を返す
   * （DD F-001）。React の `useSyncExternalStore` に、そのまま渡せる。
   * メソッドを取り出して呼んでも動くよう、アロー関数で `this` を束縛する。
   */
  readonly subscribe = (listener: () => void): (() => void) =>
    this.listeners.subscribe(listener);

  /** 現在の状態を返す（`state` と同じ）。状態が変わらない限り、同じ参照を返す。 */
  readonly getSnapshot = (): S => this.current;

  /**
   * イベントを追記し、状態を更新する。
   * - 追記に失敗した場合は、状態を更新しない（StoragePort のエラーを、そのまま投げる）。
   * - 同じ eventId がすでに追記されている場合は、追記済みとして扱い、
   *   状態を更新せずに、現在の状態を返す（DS §3.2）。
   */
  async apply(input: ApplyInput): Promise<S> {
    try {
      const stored = await this.storage.append({
        ...input,
        roomId: this.roomId,
        createdAt: input.createdAt ?? this.now(),
      });
      this.setState(this.reducer(this.current, stored));
    } catch (error) {
      if (!(error instanceof DuplicateEventError)) {
        throw error;
      }
    }
    return this.current;
  }

  /** 保存済みのイベントから、状態を復元する。同じイベント列から、常に同じ状態になる。 */
  async restore(): Promise<S> {
    const events = await this.storage.readAll(this.roomId);
    this.setState(events.reduce(this.reducer, this.initialState));
    return this.current;
  }

  /** 状態を更新し、参照が変わった場合だけ通知する。 */
  private setState(next: S): void {
    if (Object.is(this.current, next)) {
      return;
    }
    this.current = next;
    this.listeners.notify(this.onListenerError);
  }
}
