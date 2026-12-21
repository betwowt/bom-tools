/**
 * Minimal DOM globals required by pdf.js when it is initialized inside the SEA
 * bundle (no node_modules / @napi-rs/canvas on disk). Call before importing
 * pdf-parse or the bundled CLI.
 */
export function ensurePdfDomGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.DOMMatrix === "undefined") {
    g.DOMMatrix = class DOMMatrix {
      a = 1;
      b = 0;
      c = 0;
      d = 1;
      e = 0;
      f = 0;
      m11 = 1;
      m12 = 0;
      m13 = 0;
      m14 = 0;
      m21 = 0;
      m22 = 1;
      m23 = 0;
      m24 = 0;
      m31 = 0;
      m32 = 0;
      m33 = 1;
      m34 = 0;
      m41 = 0;
      m42 = 0;
      m43 = 0;
      m44 = 1;
      is2D = true;
      isIdentity = true;
      multiply(): this {
        return this;
      }
      multiplySelf(): this {
        return this;
      }
      preMultiplySelf(): this {
        return this;
      }
      inverse(): this {
        return this;
      }
      invertSelf(): this {
        return this;
      }
      translate(): this {
        return this;
      }
      translateSelf(): this {
        return this;
      }
      scale(): this {
        return this;
      }
      scaleSelf(): this {
        return this;
      }
      rotate(): this {
        return this;
      }
      rotateSelf(): this {
        return this;
      }
      transformPoint(point: unknown): unknown {
        return point;
      }
      toFloat32Array(): Float32Array {
        return new Float32Array([1, 0, 0, 1, 0, 0]);
      }
    };
  }
  if (typeof g.ImageData === "undefined") {
    g.ImageData = class ImageData {
      width: number;
      height: number;
      data: Uint8ClampedArray;
      constructor(width = 0, height = 0) {
        this.width = width;
        this.height = height;
        this.data = new Uint8ClampedArray(Math.max(0, width * height * 4));
      }
    };
  }
  if (typeof g.Path2D === "undefined") {
    g.Path2D = class Path2D {
      addPath(): void {}
      closePath(): void {}
      moveTo(): void {}
      lineTo(): void {}
      bezierCurveTo(): void {}
      quadraticCurveTo(): void {}
      arc(): void {}
      arcTo(): void {}
      ellipse(): void {}
      rect(): void {}
    };
  }
}
