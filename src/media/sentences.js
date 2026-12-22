// Splits a stream of text tokens into sentences so each can be synthesised as soon as it is
// complete. A sentence ends at . ! ? followed by whitespace, so "36.1" is never split.

export class SentenceChunker {
  constructor({ maxLen = 220 } = {}) {
    this.buf = '';
    this.maxLen = maxLen;
  }

  /** Add a token; returns the complete sentences now available. */
  push(token) {
    this.buf += token;
    const out = [];
    for (;;) {
      const m = /^([\s\S]*?[.!?])\s+/.exec(this.buf);
      if (m) {
        out.push(m[1].trim());
        this.buf = this.buf.slice(m[0].length);
        continue;
      }
      if (this.buf.length > this.maxLen) {
        // A very long run without a full stop: cut at the last comma or space.
        const head = this.buf.slice(0, this.maxLen);
        const cut = Math.max(head.lastIndexOf(', '), head.lastIndexOf(' '));
        if (cut > 40) {
          out.push(this.buf.slice(0, cut + 1).trim());
          this.buf = this.buf.slice(cut + 1);
          continue;
        }
      }
      break;
    }
    return out.filter(Boolean);
  }

  /** End of the reply: whatever is left. */
  flush() {
    const rest = this.buf.trim();
    this.buf = '';
    return rest ? [rest] : [];
  }

  reset() {
    this.buf = '';
  }
}
