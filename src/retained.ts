/**
 * Bounded text retention shared by the remote shell branch and the WSL branch.
 * Appends decoded chunks, drops the head once the cap is exceeded, and serves
 * both the consuming read cursor and the non-consuming offset readers from the
 * same window, so a read that lost text reports `lossy` instead of silently
 * skipping it.
 * @module dsh-remote-development/retained
 */

import type { CollectedOutput } from '@deepseek-ai/dsh-shell'

/** One bounded, head-trimming text window over a process stream. */
export class RetainedText {
  private readonly chunks: string[] = []
  /** Absolute offset of the retained window's first character. */
  private base = 0
  private length = 0
  private dropped = 0

  private readonly maxChars: number

  /** @param maxChars - retained characters; `<= 0` retains everything. */
  constructor(maxChars: number) {
    this.maxChars = maxChars
  }

  /** Absolute offset just past the last character appended. */
  get end(): number {
    return this.base + this.length
  }

  /** Whether truncation ever dropped text from this stream. */
  get truncated(): boolean {
    return this.dropped > 0
  }

  /**
   * Append one decoded chunk, trimming the head to the cap.
   * @param text - the decoded chunk.
   */
  append(text: string): void {
    if (text.length === 0) return
    this.chunks.push(text)
    this.length += text.length
    if (this.maxChars > 0 && this.length > this.maxChars) {
      const cut = this.length - this.maxChars
      let remaining = cut
      while (remaining > 0 && this.chunks.length > 0) {
        const head = this.chunks[0]
        /* v8 ignore next -- the loop condition already proved a chunk exists. */
        if (head === undefined) break
        if (head.length <= remaining) {
          remaining -= head.length
          this.chunks.shift()
        } else {
          this.chunks[0] = head.slice(remaining)
          remaining = 0
        }
      }
      this.base += cut
      this.length = this.maxChars
      this.dropped += cut
    }
  }

  /**
   * Read from an absolute offset, clamped to the retained window.
   * @param from - absolute offset, as returned by a previous read.
   * @returns the text, whether truncation dropped text this read cannot
   *   include, and the offset to continue from.
   */
  readFrom(from: number): { text: string; lossy: boolean; nextOffset: number } {
    if (from >= this.end) return { text: '', lossy: false, nextOffset: this.end }
    const start = Math.max(from, this.base)
    let skip = start - this.base
    let text = ''
    for (const chunk of this.chunks) {
      if (skip >= chunk.length) {
        skip -= chunk.length
        continue
      }
      text += skip > 0 ? chunk.slice(skip) : chunk
      skip = 0
    }
    return { text, lossy: start > from, nextOffset: this.end }
  }

  /** The retained window as a collected stream output. */
  collected(): CollectedOutput {
    return { text: this.readFrom(this.base).text, truncated: this.truncated }
  }
}
