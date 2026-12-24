/**
 * Быстрый StackBlur (аппроксимация гауссова размытия) на чистом JS —
 * без DOM и ctx.filter, поэтому работает в Safari/WKWebView и покрывается node-тестами.
 *
 * Сепарабельная свёртка треугольным ядром radius: weights [1,2,…,r+1,…,2,1],
 * нормировка (r+1)^2; края зажимаются (clamp-to-edge). O(width * height) на канал
 * через префиксные суммы. Альфа-канал сохраняется без изменений (фото непрозрачны).
 */

const PREFIX_POOL: { p?: Float64Array; q?: Float64Array } = {};

function getBuffers(length: number): { p: Float64Array; q: Float64Array } {
  if (!PREFIX_POOL.p || PREFIX_POOL.p.length < length + 1) {
    PREFIX_POOL.p = new Float64Array(length + 1);
    PREFIX_POOL.q = new Float64Array(length + 1);
  }
  return { p: PREFIX_POOL.p!, q: PREFIX_POOL.q! };
}

export function stackBlurRGBA(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
): void {
  const w = Math.floor(width);
  const h = Math.floor(height);
  const r = Math.min(254, Math.max(0, Math.floor(radius)));
  if (r < 1 || w < 1 || h < 1 || data.length < w * h * 4) return;
  const divisor = (r + 1) * (r + 1);
  const temp = new Uint8ClampedArray(data.length);
  const maxLen = Math.max(w, h);
  const { p, q } = getBuffers(maxLen);

  // ── Горизонтальный проход ──
  for (let y = 0; y < h; y++) {
    const rowBase = y * w * 4;
    for (let c = 0; c < 3; c++) {
      p[0] = 0;
      q[0] = 0;
      for (let x = 0; x < w; x++) {
        const v = data[rowBase + x * 4 + c];
        p[x + 1] = p[x] + v;
        q[x + 1] = q[x] + x * v;
      }
      const first = data[rowBase + c];
      const last = data[rowBase + (w - 1) * 4 + c];
      for (let x = 0; x < w; x++) {
        let sum = 0;
        const lo = Math.max(0, x - r);
        sum += (r + 1 - x) * (p[x + 1] - p[lo]) + (q[x + 1] - q[lo]);
        if (x - r < 0) {
          const nOut = r - x;
          sum += ((nOut * (nOut + 1)) / 2) * first;
        }
        const hi = Math.min(w - 1, x + r);
        if (x + 1 <= hi) {
          sum += (r + 1 + x) * (p[hi + 1] - p[x + 1]) - (q[hi + 1] - q[x + 1]);
        }
        if (x + r > w - 1) {
          const nOut = x + r - (w - 1);
          sum += ((nOut * (nOut + 1)) / 2) * last;
        }
        temp[rowBase + x * 4 + c] = Math.round(sum / divisor);
      }
    }
    for (let x = 0; x < w; x++) {
      temp[rowBase + x * 4 + 3] = data[rowBase + x * 4 + 3];
    }
  }

  // ── Вертикальный проход ──
  for (let x = 0; x < w; x++) {
    for (let c = 0; c < 3; c++) {
      p[0] = 0;
      q[0] = 0;
      for (let y = 0; y < h; y++) {
        const v = temp[(y * w + x) * 4 + c];
        p[y + 1] = p[y] + v;
        q[y + 1] = q[y] + y * v;
      }
      const first = temp[x * 4 + c];
      const last = temp[((h - 1) * w + x) * 4 + c];
      for (let y = 0; y < h; y++) {
        let sum = 0;
        const lo = Math.max(0, y - r);
        sum += (r + 1 - y) * (p[y + 1] - p[lo]) + (q[y + 1] - q[lo]);
        if (y - r < 0) {
          const nOut = r - y;
          sum += ((nOut * (nOut + 1)) / 2) * first;
        }
        const hi = Math.min(h - 1, y + r);
        if (y + 1 <= hi) {
          sum += (r + 1 + y) * (p[hi + 1] - p[y + 1]) - (q[hi + 1] - q[y + 1]);
        }
        if (y + r > h - 1) {
          const nOut = y + r - (h - 1);
          sum += ((nOut * (nOut + 1)) / 2) * last;
        }
        data[(y * w + x) * 4 + c] = Math.round(sum / divisor);
      }
    }
  }
}
