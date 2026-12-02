# Audio Farble

A minimal Firefox (MV3) extension that resists **AudioContext fingerprinting** by adding imperceptible noise, per sample and new on every page load, to what Web Audio renders.

It covers the one high-signal surface Firefox's built-in fingerprinting protection (`privacy.fingerprintingProtection`) does **not** touch: the AudioContext hash. It leaves canvas / WebGL / screen / navigator / timezone to the engine, so it never collides with FPP.

## What it does

A content script (`siphash.js` and `inject.js`, in the isolated world) runs at `document_start`, before any page script, and replaces three functions in the page:

- `OfflineAudioContext.prototype.startRendering` (the dominant vector: render a graph offline, read the samples). The rendered buffer is changed **once, in place**, before the page's own handlers see it. Every way of reading it afterwards (`getChannelData`, `copyFromChannel`, the `complete` event, again later) agrees, because the browser's own functions do the reading.
- `AnalyserNode.prototype.getFloatFrequencyData` / `getFloatTimeDomainData`. Only the entries the analyser fills are changed.

Each sample is scaled by **its own factor within ±0.1%**, drawn from the sample's exact value and a key: SipHash-2-4, keyed by a private build salt, of the site and `performance.timeOrigin` of the highest same-origin ancestor document:

| property | consequence |
|---|---|
| a factor per sample, not one per load | no single factor to measure on a known signal and divide out; ratios and other scale-invariant statistics change too |
| the factor follows the sample's value | equal values stay equal, `x` and `-x` stay opposite, silence stays silent; rendering the same graph twice in one load gives the same result |
| buffers the page fills itself are never touched | writing known values and reading them back finds nothing |
| new key on every page load | a site can't recognise a cookieless returning visitor by audio |
| different key per site | the audio hash can't link you across sites |
| same key in same-origin frames, under any top | a document and its same-origin iframes (`about:blank`, `srcdoc`, `blob:`) render alike |
| build salt is private | the page knows `timeOrigin` but not the salt, so it cannot compute the noise |
| the key is a SipHash of the salt | a page that somehow learned one load's key could work back neither to the salt nor to another load's key |

The page sees genuine-looking natives. The replacements are exported from the content script's isolated world with `exportFunction`. Their source text (`function startRendering() { [native code] }`), name, length, property descriptor and own properties are those of the originals. Errors from a bad call are the page's own, with the native stack, a cross-origin `this` or argument included, and Firefox keeps the content script's frames off every stack the page can read. The hooks read no property the page can define: nothing the page puts on `Promise`, its prototype or `Object.prototype` runs or redirects them. Nothing is added to the page's globals.

## Rotation granularity

This rotates **per page load** (every navigation/reload gets a new key), which is *stronger* anti-linking than per-session. The tradeoff: because the audio value changes on every page view, a site that fingerprints audio as a cross-page *consistency* check could notice it changing (a weak "this user randomizes" signal).

Per-*session* rotation would need a per-session salt delivered to a `document_start` hook synchronously, before the page's scripts run, and Firefox offers no way to do that (asynchronous storage loses the race against early fingerprinting scripts). `performance.timeOrigin` is available synchronously, which is why rotation is per load.

## Permissions

**None.** No host access, no `storage`, no `webRequest`, no background. It is one content script in two files.

## Build

```sh
make          # generates salt.txt (once), writes dist/audio_farble.xpi
make test     # SipHash against its reference vectors, then end to end in headless Firefox; FIREFOX=... chooses the binary
make clean
```

`salt.txt` (128 bits in hex) is gitignored and reused across rebuilds, so the noise stays unique to your build. The test builds its own copy with a test salt.

## Install

- **Temporary**: `about:debugging#/runtime/this-firefox` → *Load Temporary Add-on* → pick `dist/audio_farble.xpi`.
- **Permanent** (Developer Edition): set `xpinstall.signatures.required=false`, then install the `.xpi`.

## Verify

`make test` measures natively, installs the extension and measures again. It checks:
- the value differs from native, stays the same within a load, and changes on a reload and on another site;
- reads agree, stereo included;
- page-filled buffers stay intact, and analyser views at an offset, detached arrays and views into a large heap behave;
- dividing by a known signal's factor does not recover native;
- the replaced functions are indistinguishable from the originals, also for a cross-origin `this` or argument;
- no page getter, species constructor or decoy on `Promise`, `Float32Array` or `Object.prototype` runs or diverts a hook;
- same-origin frames render alike, under a same-origin and a cross-origin top, and `blob:` and `data:` frames are noised.

By hand: the audio value on [tools.altshift.se/fingerprint](https://tools.altshift.se/fingerprint) differs from its no-extension value (native `35.749972…` on Firefox 160, Linux x86-64) and changes on every reload. Its extension section shows `AudioBuffer.getChannelData` as clean.

## Limits

Noise from an extension raises the cost of audio fingerprinting. It does not make the browser provably native:

- **Detectable as noise.** Natively, rendering a constant (a `ConstantSourceNode` at 0.5) returns exactly 0.5, and so does playing a buffer back through a render. Here both come back noised. Firefox does not noise audio, so a site that looks can tell this browser apart from other Firefoxes.
- **Frames read before they load.** A frame given a `src`, `srcdoc` or `javascript:` URL has an initial window that Firefox runs no content script in. A page that reads it synchronously after inserting the frame can take the native `startRendering` from it and use it on its own contexts. A content script cannot close this: `window[0]` reaches a frame's window without any function to hook. A frame with no `src`, or `about:blank`, is covered from the start.
- **Another window's function.** A page that calls one window's `startRendering` on another window's context could remove the first window mid-render, and with it the script meant to noise the result. Such a call is refused as a non-context is, where natively it renders; ordinary code has no reason to make it.
- **Constructible.** Firefox makes every exported function a constructor. `new startRendering()` still throws a `TypeError` with the native stack, but its message names the function rather than the caller's expression. `class extends startRendering {}` and `Reflect.construct(Object, [], startRendering)` behave as for a constructor.
- **Reproducible by a targeted script.** The noise is a fixed function of each value within one load. A script that knows this extension can render candidate sample values through a buffer, and compare them with the fingerprint render to pick out the native one.
- **Unhooked paths.**
  - An `AudioWorklet` processor sees the samples before the rendered buffer exists, and content scripts do not run in worklets.
  - So do `ScriptProcessorNode` input buffers in a realtime context, and the byte variants of the analyser (`getByte…Data`), which round the noise away.
- **Long renders** cost about 20 ns per sample, so 110 ms for a minute of stereo, and carry modulation noise about 65 dB below the signal.

Engine-level protection (RFP/FPP) is stealthier; this only fills FPP's audio gap.
