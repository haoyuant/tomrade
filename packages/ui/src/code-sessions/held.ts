/** Past this much held, a hidden cell keeps nothing and paints afresh when it shows: one write of it fits in a frame. */
export const HELD_MAX = 256 * 1024;

interface Frame {
  seq: number;
  full: boolean;
  bytes: Uint8Array;
}

/**
 * The frames a cell nobody can see keeps instead of drawing. Frames draw only what changed since the one before, so
 * it keeps every byte since the last full frame, in order; past `max` it keeps none, and the screen is stale until a
 * full frame comes.
 */
export function heldFrames(max = HELD_MAX) {
  let parts: Uint8Array[] = [];
  let size = 0;
  let seq = 0;
  let stale = false;
  const clear = () => {
    parts = [];
    size = 0;
  };
  return {
    hold(frame: Frame): void {
      if (frame.full) {
        clear();
        stale = false;
      }
      seq = frame.seq;
      if (stale) return;
      if (size + frame.bytes.length > max) {
        clear();
        stale = true;
        return;
      }
      parts.push(frame.bytes);
      size += frame.bytes.length;
    },
    /** Too much went by to keep: only a full frame puts the screen right. */
    get stale(): boolean {
      return stale;
    },
    /** The bytes held, in one piece, with the last frame's seq; none once taken, or while stale. */
    take(): { bytes: Uint8Array; seq: number } | null {
      if (stale || !parts.length) return null;
      const bytes = parts.length === 1 ? parts[0]! : new Uint8Array(size);
      if (parts.length > 1) {
        let at = 0;
        for (const part of parts) {
          bytes.set(part, at);
          at += part.length;
        }
      }
      clear();
      return { bytes, seq };
    }
  };
}
