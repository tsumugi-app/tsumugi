/**
 * 「もう一度確認する」を確認実行中に押した場合の待ち行列。
 * 走査は重ねない。実行中の確認が終わった直後に、押した分の再確認を1回だけ走らせる。
 * 連打は1回にまとめ、保存先が切り替わった（世代が変わった）待ちは捨てる。
 */
export class RecoveryRecheckQueue {
  private queuedGeneration: number | null = null;

  /** 再確認の要求。実行中でなければ即実行、実行中なら待ちに入れる。 */
  request(inFlightGeneration: number | null, generation: number): "run" | "queued" {
    if (inFlightGeneration !== generation) return "run";
    this.queuedGeneration = generation;
    return "queued";
  }

  get queued(): boolean {
    return this.queuedGeneration !== null;
  }

  /**
   * 確認が終わったときに呼ぶ。待っていた再確認を今走らせるべきなら true。
   * 世代が変わっていたら、古い保存先向けの待ちは捨てて false。
   */
  take(finishedGeneration: number, currentGeneration: number): boolean {
    if (this.queuedGeneration === null) return false;
    const queued = this.queuedGeneration;
    this.queuedGeneration = null;
    return queued === finishedGeneration && queued === currentGeneration;
  }
}
