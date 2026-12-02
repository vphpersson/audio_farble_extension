import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

// siphash.js is a classic content script, so it is evaluated rather than imported.
const siphash = runInNewContext(`${readFileSync(new URL("../siphash.js", import.meta.url), "utf8")}; siphash`, {DataView, Uint8Array}) as (key0: bigint, key1: bigint, message: Uint8Array) => bigint;

test("siphash", () => {
    // The reference vectors (vectors.h): key 00..0f, message 00..(length - 1).
    const key0 = 0x0706050403020100n, key1 = 0x0f0e0d0c0b0a0908n;
    const testCases: {name: string; length: number; expected: bigint}[] = [
        {name: "empty", length: 0, expected: 0x726fdb47dd0e0e31n},
        {name: "one byte", length: 1, expected: 0x74f839c593dc67fdn},
        {name: "one short of a block", length: 7, expected: 0xab0200f58b01d137n},
        {name: "one block", length: 8, expected: 0x93f5f5799a932462n},
        {name: "the paper's example", length: 15, expected: 0xa129ca6149be45e5n},
        {name: "eight blocks less one byte", length: 63, expected: 0x958a324ceb064572n},
    ];
    for (const testCase of testCases)
        assert.equal(siphash(key0, key1, Uint8Array.from({length: testCase.length}, (_, i) => i)), testCase.expected, testCase.name);
});
