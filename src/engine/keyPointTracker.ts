import { guidesToNextKeyPoint, proposesSummary } from './discourseSignals.ts';

/**
 * 群面要点游标。
 * 每条讨论发言记一次，明确小结并转题后才推进。
 * panel 不跟踪要点：reset([]) 后所有方法都是空操作。
 */
export class KeyPointTracker {
  #points: string[] = [];
  #index = 0;
  #discussionCount = 0;

  reset(points: readonly string[] | null | undefined): void {
    this.#points = Array.isArray(points) ? [...points] : [];
    this.#index = 0;
    this.#discussionCount = 0;
  }

  get points(): readonly string[] {
    return this.#points;
  }

  get index(): number {
    return this.#index;
  }

  get discussionCount(): number {
    return this.#discussionCount;
  }

  get current(): string | null {
    return this.#points[this.#index] ?? null;
  }

  get allDiscussed(): boolean {
    return this.#index >= this.#points.length;
  }

  /** 当前要点还没讨论完时，每条消息（AI + 用户）记一次 */
  noteUtterance(): void {
    if (!this.isTracking) return;
    this.#discussionCount += 1;
  }

  /**
   * 明确给出本问结论并转入下一问时推进。
   * 返回 true 表示当前要点变了，调用方要刷新快照。
   */
  advanceIfReady(content: string): boolean {
    if (!this.isTracking) return false;
    // 只有明确的小结和转题才能推进。时间规划、泛泛的“现在讨论”不能跳过小问。
    const hasConclusion = /(?:本题|这[一]?问|这个问题|这一点).{0,12}(?:结论|暂定|决定|采用)/.test(content);
    const movesOn = /(?:接下来|下面|转入|进入).{0,12}(?:下一[个道]?问题|下一问|第[一二三四五六七八九\d]+[个道]?问)/.test(content);
    const finishes = /(?:所有问题|全部小问).{0,12}(?:讨论完|结论)|(?:开始|进入).{0,6}(?:总结|汇报)/.test(content);
    if (this.#discussionCount < 2 || !hasConclusion || (!movesOn && !finishes)) return false;
    if (this.#index + 1 < this.#points.length) {
      this.#index += 1;
      this.#discussionCount = 0;
    } else {
      this.#index = this.#points.length;
    }
    return true;
  }

  /**
   * 倒计时逼近当前小问的计划节点时允许按讨论进度推进，避免十分钟结束仍卡在第一问。
   * 仅认可明确点名下一小问的真人或候选人发言，避免泛泛提到“接下来分析”误跳题。
   */
  advanceOnAgendaSignal(content: string, phaseProgressRatio: number): boolean {
    if (!this.isTracking || this.#index + 1 >= this.#points.length) return false;
    const nextIndex = this.#index + 1;
    const ordinal = nextIndex + 1;
    const chinese = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'][ordinal] ?? String(ordinal);
    const namesNext = new RegExp(`(?:第\\s*${ordinal}|第\\s*${chinese})\\s*(?:个)?\\s*小问|第\\s*${ordinal}\\s*问`).test(content);
    const namesQuestion = /(?:下一问|下一个问题|下一小问|下一题)/.test(content);
    if ((!namesNext && !namesQuestion) || !guidesToNextKeyPoint(content)) return false;
    const countReady = this.#discussionCount >= 2;
    const timeReady = phaseProgressRatio >= (0.12 + 0.78 * (nextIndex / this.#points.length));
    if (!countReady && !timeReady) return false;
    this.#index = nextIndex;
    this.#discussionCount = 0;
    return true;
  }

  /** 自荐汇报不缩短自由讨论，由阶段时钟控制结束时间。 */
  shouldAdvancePhase(content: string, phaseProgressRatio: number): boolean {
    if (!proposesSummary(content)) return false;
    return this.allDiscussed && phaseProgressRatio >= 1;
  }

  private get isTracking(): boolean {
    return this.#points.length > 0 && this.#index < this.#points.length;
  }
}
