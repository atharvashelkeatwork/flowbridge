// Node does not provide the Workers-only crypto.subtle.timingSafeEqual extension.
// Supply an equivalent for protocol unit tests only; production code is unchanged.
const subtle = crypto.subtle as SubtleCrypto & {
  timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean;
};

if (!subtle.timingSafeEqual) {
  Object.defineProperty(subtle, "timingSafeEqual", {
    configurable: true,
    value: (a: ArrayBuffer, b: ArrayBuffer): boolean => {
      if (a.byteLength !== b.byteLength) return false;
      const left = new Uint8Array(a);
      const right = new Uint8Array(b);
      let diff = 0;
      for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
      return diff === 0;
    },
  });
}
