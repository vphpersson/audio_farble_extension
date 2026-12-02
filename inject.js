// Audio Farble: noise on what an OfflineAudioContext renders and an AnalyserNode reports, per sample, keyed per site and page load (see README.md).
"use strict";
{
    const SALT = "__SALT__"; // 128 bits in hex, baked in per build and unknown to the page, which therefore cannot compute the noise
    const NOISE = 1e-3; // each sample is scaled by its own factor within 1 ± NOISE

    // The key comes from the highest same-origin ancestor, so a document and its same-origin frames render alike.
    let host = location.hostname, load = performance.timeOrigin;
    for (let frame = window; frame !== frame.parent;) {
        try {
            const parentHost = frame.parent.location.hostname, parentLoad = frame.parent.performance.timeOrigin;
            [frame, host, load] = [frame.parent, parentHost, parentLoad];
        } catch {
            break; // a cross-origin parent
        }
    }

    // SipHash keyed by the salt (siphash.js): a page that learned one load's key could work back neither to the salt nor to any other load's key.
    const salt0 = BigInt(`0x${SALT.slice(0, 16)}`), salt1 = BigInt(`0x${SALT.slice(16, 32)}`);
    const message = new TextEncoder().encode(`${(host || "local").split(".").slice(-2).join(".")}|${load}`);
    const [k0, k1, k2, k3] = [0, 1].flatMap((domain) => {
        const h = siphash(salt0, salt1, Uint8Array.of(domain, ...message));
        return [Number(h & 0xffffffffn) | 0, Number(h >> 32n) | 0];
    });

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
    // Values the page hands an exported function arrive as Xrays, whose wrappedJSObject is the waiver; on anything else it would be a page lookup.
    const waive = (value) => {
        try {
            return value?.wrappedJSObject ?? value;
        } catch {
            return value; // a cross-origin object, which the native then refuses as it would natively
        }
    };
    const native = (proto, name) => proto && Object.getOwnPropertyDescriptor(proto, name);
    const call = (fn, self, ...args) => Function.prototype.call.call(fn, self, ...args);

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
            return replacement(waive(this), Array.from(arguments, waive));
        }, proto, {defineAs: name, allowCrossOriginArguments: true});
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
        const destination = native(page.BaseAudioContext.prototype, "destination").get, destinationProto = page.AudioDestinationNode.prototype;
        const PageObject = page.Object;
        const copyFromChannel = native(bufferProto, "copyFromChannel").value;
        const copyToChannel = native(bufferProto, "copyToChannel").value;
        const numberOfChannels = native(bufferProto, "numberOfChannels").get;
        const bufferLength = native(bufferProto, "length").get;
        const farbleBuffer = exportFunction((buffer) => {
            try {
                buffer = waive(buffer);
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
        replace(contextProto, "startRendering", (self, args) => {
            try {
                call(contextLength, self);
            } catch {
                return call(startRendering, self, ...args); // not an offline context, which the native refuses in its own way
            }
            // Another window's context would be noised by this window's script, which a page could remove mid-render to keep the native samples. No ordinary code starts a context with another window's function, so it is refused as a non-context is.
            if (Object.getPrototypeOf(call(destination, self)) !== destinationProto)
                return call(startRendering, new PageObject());
            const rendering = call(startRendering, self, ...args);
            // Only a context's first start renders; a handler on any other call's rejection would hide the unhandledrejection the page is due.
            if (!started.has(self)) {
                started.add(self);
                // This realm's then, on the promise's Xray: the species lookup sees only the natives, never the page's getters.
                Promise.prototype.then.call(XPCNativeWrapper(rendering), farbleBuffer, ignore);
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
            replace(analyserProto, name, (self, args) => {
                call(original, self, ...args);
                const array = args[0], count = Math.min(call(arrayLength, array), call(filled, self));
                if (count === 0)
                    return;
                // Clone a compact copy: a view's clone would carry its whole buffer, a WebAssembly heap included.
                const written = new PageFloat32Array(call(arrayBuffer, array), call(byteOffset, array), count), compact = new PageFloat32Array(count);
                call(set, compact, written);
                call(set, written, cloneInto(farble(cloneInto(compact, globalThis)), page));
            });
        };
        analyse("getFloatFrequencyData", "frequencyBinCount");
        analyse("getFloatTimeDomainData", "fftSize");
    }
}
