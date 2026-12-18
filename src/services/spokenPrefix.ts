/** Monotonic audio-clock estimate using an actual or conservative stream duration. */
export class SpokenPrefix {
  private readonly characters: string[];
  private count = 0;
  constructor(text: string) { this.characters = Array.from(text); }
  sample(current: number, start: number, end: number): string {
    if (Number.isFinite(current) && Number.isFinite(start) && Number.isFinite(end) && end > start) {
      const ratio = Math.max(0, Math.min(1, (current - start) / (end - start)));
      this.count = Math.max(this.count, Math.floor(ratio * this.characters.length));
    }
    return this.characters.slice(0, this.count).join('');
  }
}

