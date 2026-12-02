// SipHash-2-4 (Aumasson and Bernstein, 2012) of `message`, a Uint8Array, under the 128-bit key (key0, key1) as 64-bit BigInts. A content script of its own, sharing inject.js's isolated global, so that test/siphash.test.ts can check it.
"use strict";
const siphash = (key0, key1, message) => {
    const mask = (1n << 64n) - 1n;
    const rotl = (x, b) => ((x << b) | (x >> (64n - b))) & mask;
    let v0 = key0 ^ 0x736f6d6570736575n, v1 = key1 ^ 0x646f72616e646f6dn, v2 = key0 ^ 0x6c7967656e657261n, v3 = key1 ^ 0x7465646279746573n;
    const round = () => {
        v0 = (v0 + v1) & mask; v1 = rotl(v1, 13n) ^ v0; v0 = rotl(v0, 32n);
        v2 = (v2 + v3) & mask; v3 = rotl(v3, 16n) ^ v2;
        v0 = (v0 + v3) & mask; v3 = rotl(v3, 21n) ^ v0;
        v2 = (v2 + v1) & mask; v1 = rotl(v1, 17n) ^ v2; v2 = rotl(v2, 32n);
    };
    const padded = new Uint8Array((message.length >> 3) + 1 << 3);
    padded.set(message);
    padded[padded.length - 1] = message.length & 0xff;
    const view = new DataView(padded.buffer);
    for (let i = 0; i < padded.length; i += 8) {
        const m = view.getBigUint64(i, true);
        v3 ^= m; round(); round(); v0 ^= m;
    }
    v2 ^= 0xffn; round(); round(); round(); round();
    return v0 ^ v1 ^ v2 ^ v3;
};
