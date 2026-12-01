import { ListenerSet } from "./listeners.js";
import type { ControlState } from "./types.js";

/** 初期の制御状態。何も送らない（安全側、DD §2.3）。 */
export const INITIAL_CONTROL: ControlState = {
  sendFilter: { mode: "NONE" },
  holderId: null,
};

/**
 * Control Store（DD F-002）。サーバーから受け取った最新の制御状態と
 * controlSeq を保持する。Domain Store とは分離する（制御状態を変えても
 * ドメイン状態は変化しない）。
 */
export class ControlStore {
  private control: ControlState = INITIAL_CONTROL;
  private seq = 0;
  private readonly listeners = new ListenerSet();

  /**
   * @param onListenerError `subscribe` で登録した通知先が例外を投げたときに呼ぶ。
   *   省略した場合は、例外を無視する（状態の更新と他の通知先への通知は続ける）。
   */
  constructor(private readonly onListenerError?: (error: unknown) => void) { }

  /**
   * 制御状態または controlSeq が変わったときだけ呼ぶ通知先を登録し、解除する関数を返す
   * （DD F-002）。React の `useSyncExternalStore` に、そのまま渡せる。
   * メソッドを取り出して呼んでも動くよう、アロー関数で `this` を束縛する。
   */
  readonly subscribe = (listener: () => void): (() => void) =>
    this.listeners.subscribe(listener);

  /** 現在の制御状態を返す（`getControl` と同じ）。反映されない限り、同じ参照を返す。 */
  readonly getSnapshot = (): ControlState => this.control;

  getControl(): ControlState {
    return this.control;
  }

  getControlSeq(): number {
    return this.seq;
  }

  /**
   * 制御状態を反映する（DD F-002）。保持している値より小さい controlSeq は、
   * 古い応答として反映しない（false を返す）。
   * controlSeq は、0 以上の整数でなければならない（そうでない場合は RangeError）。
   * NaN などを受け入れると、以後の比較が常に false になり、古い応答も反映されるため。
   */
  applyControl(controlSeq: number, control: ControlState): boolean {
    if (!Number.isInteger(controlSeq) || controlSeq < 0) {
      throw new RangeError(`invalid controlSeq: ${controlSeq}`);
    }
    if (controlSeq < this.seq) {
      return false;
    }
    const changed = controlSeq !== this.seq || control !== this.control;
    this.seq = controlSeq;
    this.control = control;
    if (changed) {
      this.listeners.notify(this.onListenerError);
    }
    return true;
  }
}
