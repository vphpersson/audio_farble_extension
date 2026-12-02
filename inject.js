// Audio Farble: noise on what an OfflineAudioContext renders and an AnalyserNode reports, per sample, keyed per site and page load (see README.md).
"use strict";
{
    const SALT = "__SALT__"; // baked in per build and unknown to the page, which therefore cannot compute the noise
    const NOISE = 1e-3; // each sample is scaled by its own factor within 1 ± NOISE

    // The key comes from the top document when this frame may read it, so a page and its same-origin frames render alike.
    let host = location.hostname, load = performance.timeOrigin;
    try {
        const topHost = top.location.hostname, topLoad = top.performance.timeOrigin;
        host = topHost;
        load = topLoad;
    } catch {
        // A cross-origin top: this frame keeps its own.
    }
    const seed = `${SALT}|${(host || "local").split(".").slice(-2).join(".")}|${load}`;
    const fnv1a = (basis) => {
        let h = basis;
        for (let i = 0; i < seed.length; i++)
            h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
        return h;
    };
    const [k0, k1, k2, k3] = [0x811c9dc5, 0x050c5d1f, 0x2f8d5a3b, 0x6b43a9b5].map(fnv1a);

    const sample = new Float32Array(1);
    const bits = new Uint32Array(sample.buffer);
    // The factor depends only on the magnitude of the sample: equal values stay equal, x and -x stay opposite, and silence stays silent.
    const factor = (value) => {
        sample[0] = value;
        let h = (bits[0] & 0x7fffffff) ^ k0;
        h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) ^ k1;
        h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) ^ k2;
        h = Math.imul(h ^ (h >>> 16), 0x27d4eb2f) ^ k3;
        h ^= h >>> 15;
        return 1 + ((h >>> 0) / 2147483648 - 1) * NOISE;
    };
    const farble = (data) => {
        for (let i = 0; i < data.length; i++)
            data[i] *= factor(data[i]);
        return data;
    };

    // The page's own functions, taken before any page script runs and always called in the page's realm, so their errors and arrays are the page's.
    const page = window.wrappedJSObject;
    const waive = (value) => value?.wrappedJSObject ?? value;
    const native = (proto, name) => proto && Object.getOwnPropertyDescriptor(proto, name);
    const call = (fn, self, ...args) => Function.prototype.call.call(fn, waive(self), ...args);

    // Puts `replacement` in place of proto[name], exported so the page sees a native function and none of this script's frames on its stacks.
    const PageTypeError = page.TypeError;
    const replace = (proto, name, replacement) => {
        const original = native(proto, name)?.value;
        if (typeof original !== "function")
            return;
        const exported = exportFunction(function () {
            // Firefox makes every exported function a constructor; a native method is not one.
            if (new.target !== undefined)
                throw new PageTypeError(`${name} is not a constructor`);
            return replacement.apply(this, arguments);
        }, proto, {defineAs: name});
        // Resolving name before length keeps the native key order.
        Object.getOwnPropertyDescriptor(waive(exported), "name");
        Object.defineProperty(waive(exported), "length", {value: original.length});
    };

    // A rendered buffer is changed once, in place, before the page's own handlers see it, so every later read of it agrees.
    const PageFloat32Array = page.Float32Array;
    const contextProto = page.OfflineAudioContext?.prototype, bufferProto = page.AudioBuffer?.prototype;
    if (contextProto && bufferProto) {
        const startRendering = native(contextProto, "startRendering").value;
        const contextLength = native(contextProto, "length").get;
        const then = native(page.Promise.prototype, "then").value;
        const copyFromChannel = native(bufferProto, "copyFromChannel").value;
        const copyToChannel = native(bufferProto, "copyToChannel").value;
        const numberOfChannels = native(bufferProto, "numberOfChannels").get;
        const bufferLength = native(bufferProto, "length").get;
        const farbleBuffer = exportFunction((buffer) => {
            try {
                const length = call(bufferLength, buffer), channels = call(numberOfChannels, buffer);
                const data = new PageFloat32Array(length);
                for (let channel = 0; channel < channels; channel++) {
                    call(copyFromChannel, buffer, data, channel);
                    call(copyToChannel, buffer, cloneInto(farble(cloneInto(data, globalThis)), page), channel);
                }
            } catch {
                // Thrown on, this would reach the page as the unhandled rejection of a promise it never made.
            }
        }, page);
        const ignore = exportFunction(() => {}, page);
        const started = new WeakSet();
        replace(contextProto, "startRendering", function () {
            const rendering = call(startRendering, this);
            // Only a context's first start renders; a handler on any other call's rejection would hide the unhandledrejection the page is due.
            try {
                call(contextLength, this);
            } catch {
                return rendering;
            }
            if (!started.has(waive(this))) {
                started.add(waive(this));
                call(then, rendering, farbleBuffer, ignore);
            }
            return rendering;
        });
    }

    // An analyser fills only the first frequencyBinCount or fftSize entries; whatever the page put after them is left alone.
    const analyserProto = page.AnalyserNode?.prototype;
    if (analyserProto) {
        const typedArrayProto = Object.getPrototypeOf(PageFloat32Array.prototype);
        const arrayLength = native(typedArrayProto, "length").get;
        const arrayBuffer = native(typedArrayProto, "buffer").get;
        const byteOffset = native(typedArrayProto, "byteOffset").get;
        const set = native(typedArrayProto, "set").value;
        const analyse = (name, count) => {
            const original = native(analyserProto, name).value, filled = native(analyserProto, count).get;
            replace(analyserProto, name, function (array) {
                call(original, this, ...Array.from(arguments, waive));
                const written = new PageFloat32Array(call(arrayBuffer, array), call(byteOffset, array), Math.min(call(arrayLength, array), call(filled, this)));
                call(set, written, cloneInto(farble(cloneInto(written, globalThis)), page));
            });
        };
        analyse("getFloatFrequencyData", "frequencyBinCount");
        analyse("getFloatTimeDomainData", "fftSize");
    }
}
