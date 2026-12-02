import {spawn, type ChildProcess} from "node:child_process";
import {mkdtemp, readFile, rm, writeFile, copyFile} from "node:fs/promises";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

// End to end in a real Firefox, since what matters only exists there: the page measures Web Audio natively, then with the extension installed as a temporary add-on over WebDriver BiDi, on two loads and two sites. Run `make test`; FIREFOX chooses the binary.

const FIREFOX = process.env["FIREFOX"] ?? "firefox";
const ROOT = resolve(import.meta.dirname, "..");

const PAGE = `<!doctype html><meta charset="utf-8"><title>audio farble e2e</title><body><script>
const sum = (data, from, to = data.length) => { let s = 0; for (let i = from; i < to; i++) s += Math.abs(data[i]); return s; };

// FingerprintJS's graph: a triangle wave through a compressor, 5000 samples.
function graph(win = window, channels = 1) {
    const context = new win.OfflineAudioContext(channels, 5000, 44100);
    const oscillator = context.createOscillator();
    oscillator.type = "triangle";
    oscillator.frequency.value = 10000;
    const compressor = context.createDynamicsCompressor();
    compressor.threshold.value = -50;
    compressor.knee.value = 40;
    compressor.ratio.value = 12;
    compressor.attack.value = 0;
    compressor.release.value = 0.25;
    oscillator.connect(compressor);
    compressor.connect(context.destination);
    oscillator.start(0);
    return context;
}

async function constant(value) {
    const context = new OfflineAudioContext(1, 256, 44100);
    const source = context.createConstantSource();
    source.offset.value = value;
    source.connect(context.destination);
    source.start(0);
    return (await context.startRendering()).getChannelData(0)[200];
}

async function analyser() {
    const context = new OfflineAudioContext(1, 44100, 44100);
    const oscillator = context.createOscillator();
    oscillator.type = "triangle";
    oscillator.frequency.value = 1000;
    const node = context.createAnalyser();
    oscillator.connect(node);
    node.connect(context.destination);
    oscillator.start(0);
    await context.startRendering();
    const bins = node.frequencyBinCount, size = node.fftSize;
    const frequency = new Float32Array(bins + 8).fill(7), again = new Float32Array(bins), time = new Float32Array(size + 8).fill(7);
    node.getFloatFrequencyData(frequency);
    node.getFloatFrequencyData(again);
    node.getFloatTimeDomainData(time);
    // A view at an offset into a larger buffer, shorter than the bin count, as a WebAssembly visualiser passes one.
    const heap = new Float32Array(bins * 4).fill(7), offset = 16, view = new Float32Array(heap.buffer, offset * 4, bins / 2);
    node.getFloatTimeDomainData(view);
    // The same into a 128 MiB heap: natively a fraction of a millisecond, whatever the heap's size.
    const large = new Float32Array(new ArrayBuffer(128 * 1024 * 1024), 4096, bins), started = performance.now();
    node.getFloatTimeDomainData(large);
    const largeMilliseconds = performance.now() - started;
    const transferred = new ArrayBuffer(64), detached = new Float32Array(transferred);
    transferred.transfer();
    return {
        frequency: Array.from(frequency.subarray(0, 32)),
        time: Array.from(time.subarray(0, 32)),
        stable: frequency.subarray(0, bins).every((value, i) => Object.is(value, again[i])),
        tails: [...frequency.subarray(bins), ...time.subarray(size), ...heap.subarray(0, offset), ...heap.subarray(offset + bins / 2)],
        view: Array.from(view.subarray(0, 32)),
        detached: await failure(() => node.getFloatFrequencyData(detached)),
        largeMilliseconds,
    };
}

async function stereo() {
    const buffer = await graph(window, 2).startRendering(), right = new Float32Array(5000);
    buffer.copyFromChannel(right, 1);
    return [sum(buffer.getChannelData(0), 4500), sum(right, 4500)];
}

// Page code a hook must never run: getters on what a promise's then and a waiver would read, decoys there, and a species that is no constructor.
async function tamper() {
    const P = Promise, constructor = Object.getOwnPropertyDescriptor(P.prototype, "constructor"), species = Object.getOwnPropertyDescriptor(P, Symbol.species);
    const reads = {constructor: 0, species: 0, wrappedJSObject: 0};
    Object.defineProperty(P.prototype, "constructor", {get() { reads.constructor++; return P; }, configurable: true});
    Object.defineProperty(P, Symbol.species, {get() { reads.species++; return P; }, configurable: true});
    Object.defineProperty(Object.prototype, "wrappedJSObject", {get() { reads.wrappedJSObject++; return undefined; }, configurable: true});
    const context = graph(), node = context.createAnalyser();
    const rendering = context.startRendering();
    node.getFloatFrequencyData(new Float32Array(node.frequencyBinCount));
    node.getFloatTimeDomainData(new Float32Array(node.fftSize));
    await rendering;
    Object.defineProperty(P.prototype, "constructor", constructor);
    Object.defineProperty(P, Symbol.species, species);
    delete Object.prototype.wrappedJSObject;

    Object.defineProperty(P.prototype, "wrappedJSObject", {get() { return new P(() => {}); }, configurable: true});
    Object.defineProperty(Float32Array.prototype, "wrappedJSObject", {get() { return new Float32Array(4096); }, configurable: true});
    const decoyed = sum((await graph().startRendering()).getChannelData(0), 4500), decoyedAnalyser = (await analyser()).time;
    delete P.prototype.wrappedJSObject;
    delete Float32Array.prototype.wrappedJSObject;

    Object.defineProperty(P, Symbol.species, {value: 1, configurable: true});
    let thrown = "none";
    const viaEvent = await new Promise((done) => {
        const context = graph();
        context.oncomplete = (event) => done(sum(event.renderedBuffer.getChannelData(0), 4500));
        try {
            context.startRendering();
        } catch (error) {
            thrown = error.name;
        }
    });
    Object.defineProperty(P, Symbol.species, species);
    return {reads, decoyed, decoyedAnalyser, thrown, viaEvent};
}

// A cross-origin window as this or as an argument, which the natives refuse in their own ways.
async function crossOrigin() {
    const frame = document.createElement("iframe");
    frame.sandbox = "allow-scripts";
    frame.srcdoc = "<p>sandboxed";
    const loaded = new Promise((done) => frame.onload = done);
    document.body.append(frame);
    await loaded;
    const other = frame.contentWindow, node = new OfflineAudioContext(1, 128, 44100).createAnalyser();
    const outcomes = [
        await failure(() => OfflineAudioContext.prototype.startRendering.call(other)),
        await failure(() => AnalyserNode.prototype.getFloatFrequencyData.call(other)),
        await failure(() => node.getFloatTimeDomainData(other)),
    ];
    frame.remove();
    return outcomes;
}

// Another window's startRendering on this window's context: natively it renders, even with that window removed at once, which here would kill the script meant to noise it.
async function foreign() {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const start = frame.contentWindow.OfflineAudioContext.prototype.startRendering, context = graph();
    let viaEvent = null;
    context.oncomplete = (event) => viaEvent = sum(event.renderedBuffer.getChannelData(0), 4500);
    const outcome = start.call(context).then((buffer) => sum(buffer.getChannelData(0), 4500), (error) => error.name);
    frame.remove();
    const result = await Promise.race([outcome, new Promise((done) => setTimeout(() => done("never settled"), 5000))]);
    await new Promise((done) => setTimeout(done, 300));

    // A second start of a context through another window's function still leaves the page an unhandled rejection.
    const second = document.createElement("iframe");
    document.body.append(second);
    let unhandled = 0;
    const record = (event) => { unhandled++; event.preventDefault(); };
    window.addEventListener("unhandledrejection", record);
    second.contentWindow.addEventListener("unhandledrejection", record);
    const started = graph();
    started.startRendering();
    second.contentWindow.OfflineAudioContext.prototype.startRendering.call(started);
    await new Promise((done) => setTimeout(done, 300));
    window.removeEventListener("unhandledrejection", record);
    second.remove();
    return {result, viaEvent, unhandled};
}

// A frame that renders the graph itself and posts the value to its parent.
const reporter = () => "<script>const sum = " + sum + ";" + graph + ";graph().startRendering().then((buffer) => parent.postMessage({frame: sum(buffer.getChannelData(0), 4500)}, '*'));<\\/script>";
const reported = (frame) => new Promise((done) => addEventListener("message", (event) => { if (event.source === frame.contentWindow) done(event.data); }));

async function frames() {
    const values = {};
    for (const [name, src] of [["blob", URL.createObjectURL(new Blob([reporter()], {type: "text/html"}))], ["data", "data:text/html," + encodeURIComponent(reporter())]]) {
        const frame = document.createElement("iframe");
        frame.src = src;
        const value = reported(frame);
        document.body.append(frame);
        values[name] = (await value).frame;
        frame.remove();
    }
    const frame = document.createElement("iframe");
    frame.src = location.protocol + "//" + (location.hostname === "127.0.0.1" ? "localhost" : "127.0.0.1") + ":" + location.port + "/nested";
    const value = reported(frame);
    document.body.append(frame);
    values.nested = await value;
    frame.remove();
    return values;
}

// Served from the other host under a page: itself, an about:blank child and a srcdoc child, all of one origin under a cross-origin top.
if (location.pathname === "/nested") {
    (async () => {
        const blank = document.createElement("iframe"), srcdoc = document.createElement("iframe");
        document.body.append(blank);
        srcdoc.srcdoc = reporter();
        const fromSrcdoc = reported(srcdoc);
        document.body.append(srcdoc);
        parent.postMessage({
            nested: sum((await graph().startRendering()).getChannelData(0), 4500),
            blankChild: sum((await graph(blank.contentWindow).startRendering()).getChannelData(0), 4500),
            srcdocChild: (await fromSrcdoc).frame,
        }, "*");
    })();
}

window.measure = async () => {
    const buffer = await graph().startRendering();
    const samples = buffer.getChannelData(0);
    const again = await graph().startRendering();

    // Read one buffer copy-first and another one view-first: both orders must agree.
    const copyFirst = await graph().startRendering(), copy = new Float32Array(5000);
    copyFirst.copyFromChannel(copy, 0);
    const copyAgrees = copy.every((value, i) => value === copyFirst.getChannelData(0)[i]);
    const viewFirst = await graph().startRendering(), view = viewFirst.getChannelData(0), copied = new Float32Array(5000);
    viewFirst.copyFromChannel(copied, 0);
    const viewAgrees = copied.every((value, i) => value === view[i]);

    const written = Float32Array.from({length: 64}, (_, i) => Math.sin(i + 1) / 2);
    const pageBuffer = new AudioBuffer({length: 64, numberOfChannels: 2, sampleRate: 44100});
    pageBuffer.copyToChannel(written, 0);
    pageBuffer.getChannelData(1).set(written);
    const readBack = new Float32Array(64);
    pageBuffer.copyFromChannel(readBack, 1);
    const pageBufferIntact = written.every((value, i) => pageBuffer.getChannelData(0)[i] === value && readBack[i] === value);

    const viaEvent = await new Promise((done) => {
        const context = graph();
        context.oncomplete = (event) => done(sum(event.renderedBuffer.getChannelData(0), 4500));
        context.startRendering();
    });

    const silence = (await new OfflineAudioContext(1, 512, 44100).startRendering()).getChannelData(0).every((value) => value === 0);

    let trapStack = "";
    new AudioBuffer({length: 1, sampleRate: 44100}).getChannelData({valueOf() { trapStack = new Error().stack; return 0; }});

    const frame = document.createElement("iframe");
    document.body.append(frame);
    const inFrame = sum((await graph(frame.contentWindow).startRendering()).getChannelData(0), 4500);
    frame.remove();

    const rendered = graph();
    await rendered.startRendering();
    return {
        globals: Object.getOwnPropertyNames(window).sort(),
        fingerprint: sum(samples, 4500),
        fingerprintAgain: sum(again.getChannelData(0), 4500),
        windows: [sum(samples, 4500, 4750), sum(samples, 4750, 5000)],
        samples: Array.from(samples.subarray(4500)),
        copyAgrees,
        viewAgrees,
        pageBufferIntact,
        viaEvent,
        half: await constant(0.5),
        silence,
        analyser: await analyser(),
        trapStack,
        inFrame,
        hooks: await Promise.all([
            [OfflineAudioContext.prototype, "startRendering"],
            [AnalyserNode.prototype, "getFloatFrequencyData"],
            [AnalyserNode.prototype, "getFloatTimeDomainData"],
        ].map(([proto, name]) => describe(proto, name))),
        renderedTwice: await failure(() => rendered.startRendering()),
        unhandled: await unhandled(),
        stereo: await stereo(),
        tamper: await tamper(),
        crossOrigin: await crossOrigin(),
        frames: await frames(),
        foreign: await foreign(),
    };
};

// Rejections the page leaves unhandled: a start with the wrong this, and a second start of one context.
async function unhandled() {
    const seen = [];
    const record = (event) => seen.push(event.reason?.name);
    window.addEventListener("unhandledrejection", record);
    try {
        OfflineAudioContext.prototype.startRendering.call({});
    } catch (error) {
        seen.push("thrown " + error.name);
    }
    const context = graph();
    context.startRendering();
    context.startRendering();
    await new Promise((done) => setTimeout(done, 300));
    window.removeEventListener("unhandledrejection", record);
    return seen;
}

// What a tamper check can see of a function: its source text, name, length, descriptor and prototype, and the error a call with the wrong this gets, stack included.
async function describe(proto, name) {
    const fn = proto[name];
    const {value, ...attributes} = Object.getOwnPropertyDescriptor(proto, name);
    return {
        name,
        source: Function.prototype.toString.call(fn),
        ownName: fn.name,
        length: fn.length,
        attributes,
        own: Object.getOwnPropertyNames(fn),
        constructible: await failure(() => new fn()),
        badThis: await failure(() => fn.call({})),
    };
}

async function failure(run) {
    try {
        await run();
        return "no error";
    } catch (error) {
        try {
            return [Object.prototype.toString.call(error), error instanceof Error, error.name, error.message, error.stack];
        } catch (unreadable) {
            return ["unreadable error", String(unreadable)];
        }
    }
}
</script>`;

interface Measurement {
    globals: string[];
    fingerprint: number;
    fingerprintAgain: number;
    windows: [number, number];
    samples: number[];
    copyAgrees: boolean;
    viewAgrees: boolean;
    pageBufferIntact: boolean;
    viaEvent: number;
    half: number;
    silence: boolean;
    analyser: {frequency: number[]; time: number[]; stable: boolean; tails: number[]; view: number[]; detached: unknown; largeMilliseconds: number};
    trapStack: string;
    inFrame: number;
    hooks: Hook[];
    renderedTwice: unknown;
    unhandled: string[];
    stereo: [number, number];
    tamper: {reads: Record<string, number>; decoyed: number; decoyedAnalyser: number[]; thrown: string; viaEvent: number};
    crossOrigin: unknown[];
    frames: {blob: number; data: number; nested: {nested: number; blankChild: number; srcdocChild: number}};
    foreign: {result: number | string; viaEvent: number | null; unhandled: number};
}

interface Hook {
    name: string;
    constructible: unknown[];
}

const server = createServer((request, response) => {
    if (request.url !== "/" && request.url !== "/nested") {
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, {"content-type": "text/html; charset=utf-8"});
    response.end(PAGE);
});
await new Promise<void>((done) => server.listen(0, done));
const port = (server.address() as AddressInfo).port;

const failures: string[] = [];
function check(condition: boolean, message: string): void {
    console.log(`${condition ? "ok  " : "FAIL"} ${message}`);
    if (!condition)
        failures.push(message);
}

// Whatever waits on Firefox fails, rather than hangs, once Firefox or its socket is gone.
const pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void}>();
let gone: Error | null = null;
function fail(error: Error): void {
    gone ??= error;
    for (const waiter of pending.values())
        waiter.reject(error);
    pending.clear();
}

let firefox: ChildProcess | null = null, socket: WebSocket | null = null, extension = "", profile = "";

async function cleanup(): Promise<void> {
    socket?.close();
    if (firefox !== null && firefox.exitCode === null && firefox.signalCode === null) {
        const exited = new Promise((done) => firefox!.once("exit", done));
        firefox.kill();
        const timer = setTimeout(() => firefox!.kill("SIGKILL"), 5_000);
        await exited;
        clearTimeout(timer);
    }
    server.close();
    for (const directory of [profile, extension])
        if (directory !== "")
            await rm(directory, {recursive: true, force: true});
}

let nextId = 1;
function send(method: string, params: object): Promise<any> {
    if (gone !== null || socket === null)
        return Promise.reject(gone ?? new Error("no BiDi session"));
    const id = nextId++;
    socket.send(JSON.stringify({id, method, params}));
    return new Promise((resolveResult, reject) => pending.set(id, {resolve: resolveResult, reject}));
}

async function start(): Promise<void> {
    // The extension as `make` builds it, with a test salt rather than the private one.
    extension = await mkdtemp(join(tmpdir(), "audio-farble-e2e-extension-"));
    await copyFile(join(ROOT, "manifest.json"), join(extension, "manifest.json"));
    await copyFile(join(ROOT, "siphash.js"), join(extension, "siphash.js"));
    await writeFile(join(extension, "inject.js"), (await readFile(join(ROOT, "inject.js"), "utf8")).replace("__SALT__", "0123456789abcdef0123456789abcdef"));

    profile = await mkdtemp(join(tmpdir(), "audio-farble-e2e-profile-"));
    await writeFile(join(profile, "user.js"), [
        `user_pref("network.proxy.type", 0);`,
        `user_pref("browser.shell.checkDefaultBrowser", false);`,
        `user_pref("datareporting.policy.dataSubmissionEnabled", false);`,
        `user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);`,
    ].join("\n"));

    const process = spawn(FIREFOX, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", "0"], {stdio: ["ignore", "ignore", "pipe"]});
    firefox = process;
    const endpoint = await new Promise<string>((resolveEndpoint, reject) => {
        let output = "";
        const timer = setTimeout(() => reject(new Error(`Firefox did not start BiDi:\n${output}`)), 30_000);
        process.once("error", (error) => { clearTimeout(timer); reject(error); });
        process.once("exit", (code, signal) => {
            clearTimeout(timer);
            const error = new Error(`Firefox exited (${code ?? signal}):\n${output}`);
            reject(error);
            fail(error);
        });
        process.stderr!.on("data", (chunk: Buffer) => {
            output += chunk.toString();
            const match = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(output);
            if (match !== null) {
                clearTimeout(timer);
                resolveEndpoint(match[1]!);
            }
        });
    });

    const opened = new WebSocket(`${endpoint}/session`);
    socket = opened;
    await new Promise((done, reject) => {
        opened.addEventListener("open", done, {once: true});
        opened.addEventListener("error", () => reject(new Error("BiDi socket failed")), {once: true});
    });
    opened.addEventListener("close", () => fail(new Error("BiDi socket closed")));
    opened.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data));
        const waiter = message.id === undefined ? undefined : pending.get(message.id);
        if (waiter === undefined)
            return;
        pending.delete(message.id);
        if (message.type === "error")
            waiter.reject(new Error(`${message.error}: ${message.message}`));
        else
            waiter.resolve(message.result);
    });
}

async function measure(context: string, url: string): Promise<Measurement> {
    await send("browsingContext.navigate", {context, url, wait: "complete"});
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => timer = setTimeout(() => reject(new Error(`measure() did not finish on ${url}`)), 120_000));
    const result = await Promise.race([send("script.evaluate", {expression: "measure().then(JSON.stringify)", target: {context}, awaitPromise: true}), timeout]).finally(() => clearTimeout(timer));
    if (result.type !== "success")
        throw new Error(`measure() failed on ${url}: ${JSON.stringify(result.exceptionDetails)}`);
    return JSON.parse(result.result.value) as Measurement;
}

const relative = (a: number, b: number): number => Math.abs(a - b) / Math.abs(b);

try {
    await start();
    await send("session.new", {capabilities: {}});
    const {contexts} = await send("browsingContext.getTree", {});
    const context: string = contexts[0].context;
    const first = `http://127.0.0.1:${port}/`, second = `http://localhost:${port}/`;

    const native = await measure(context, first);
    check(native.fingerprint === native.fingerprintAgain && native.viaEvent === native.fingerprint, `native rendering is deterministic: ${native.fingerprint}`);
    check(native.copyAgrees && native.viewAgrees && native.pageBufferIntact && native.silence, "native reads agree");

    const installed = await send("webExtension.install", {extensionData: {type: "path", path: extension}});
    check(typeof installed.extension === "string", `installed ${installed.extension}`);

    const load = await measure(context, first);
    const reload = await measure(context, first);
    const otherSite = await measure(context, second);

    const added = load.globals.filter((name) => !native.globals.includes(name));
    const removed = native.globals.filter((name) => !load.globals.includes(name));
    check(added.length === 0 && removed.length === 0, `no global added or removed (added ${JSON.stringify(added)}, removed ${JSON.stringify(removed)})`);

    check(load.fingerprint !== native.fingerprint, `fingerprint differs from native: ${load.fingerprint}`);
    check(load.fingerprint === load.fingerprintAgain, "rendering the same graph twice in one load gives the same result");
    check(load.viaEvent === load.fingerprint, "a page reading the complete event sees the same noised buffer as one awaiting the promise");
    check(reload.fingerprint !== load.fingerprint, `a reload gives a new value: ${reload.fingerprint}`);
    // Every document has its own timeOrigin, so this cannot single out the site's part of the key.
    check(otherSite.fingerprint !== load.fingerprint && otherSite.fingerprint !== reload.fingerprint, `a page on another site, loaded later, gives another value: ${otherSite.fingerprint}`);

    check(load.copyAgrees, "copyFromChannel, then getChannelData, read the same samples");
    check(load.viewAgrees, "getChannelData, then copyFromChannel, read the same samples");
    check(load.pageBufferIntact, "a buffer the page filled reads back exactly as written");
    check(load.silence, "silence renders as silence");

    const ratios = load.samples.map((value, i) => value / native.samples[i]!).filter((ratio) => Number.isFinite(ratio));
    check(ratios.every((ratio) => Math.abs(ratio - 1) <= 1e-3 + 1e-6), `every sample stays within ±0.1% of native (${ratios.length} compared)`);
    // Float32 rounding alone spreads one factor's ratios by about 1e-7.
    const spread = Math.max(...ratios) - Math.min(...ratios);
    check(spread > 1e-4, `the samples carry different factors, not one (ratios to native spread over ${spread})`);

    // The old version's flaw: one factor per load, measured on a known signal and divided out; float32 rounding of the measurement alone leaves up to about 6e-8.
    const measuredFactor = load.half / 0.5;
    check(relative(load.fingerprint / measuredFactor, native.fingerprint) > 2e-7, `dividing by the factor a constant signal shows does not recover native (${load.fingerprint / measuredFactor} vs ${native.fingerprint})`);
    const windowRatio = load.windows[0] / load.windows[1], nativeWindowRatio = native.windows[0] / native.windows[1];
    check(relative(windowRatio, nativeWindowRatio) > 1e-8, `a scale-invariant statistic, the ratio of two window sums, differs from native (${windowRatio} vs ${nativeWindowRatio})`);

    check(load.analyser.frequency.some((value, i) => value !== native.analyser.frequency[i]) && load.analyser.time.some((value, i) => value !== native.analyser.time[i]), "analyser frequency and time-domain data differ from native");
    check(load.analyser.stable === native.analyser.stable, `analyser frequency data is as stable across two reads as native (${native.analyser.stable})`);
    check(load.analyser.tails.every((value) => value === 7), "analyser leaves the array past what it fills, and a view's buffer outside the view, untouched");
    check(load.analyser.view.some((value, i) => value !== native.analyser.view[i]), "analyser noises a view at an offset, shorter than the bin count");
    check(load.analyser.largeMilliseconds < 30, `analyser cost does not grow with the size of a view's buffer: ${load.analyser.largeMilliseconds} ms (native ${native.analyser.largeMilliseconds} ms)`);
    check(JSON.stringify(load.analyser.detached) === JSON.stringify(native.analyser.detached), `analyser treats a detached array as natively: ${JSON.stringify(load.analyser.detached)}`);
    check(load.stereo[0] === load.stereo[1] && load.stereo[0] !== native.stereo[0] && native.stereo[0] === native.stereo[1], `a stereo render is noised in both channels alike: ${JSON.stringify(load.stereo)}`);

    check(!load.trapStack.includes("<anonymous code>") && !load.trapStack.includes("-extension://"), "getChannelData is the browser's own: no extension frame on an argument's stack");
    // A native's "is not a constructor" message names the caller's expression, which a replacement cannot know; everything else must match.
    const comparable = (hook: Hook): string => JSON.stringify({...hook, constructible: hook.constructible.filter((_, i) => i !== 3)});
    for (const [i, hook] of load.hooks.entries()) {
        const same = comparable(hook) === comparable(native.hooks[i]!);
        check(same, `${hook.name} looks native: source, name, length, descriptor, own properties, and the errors and stacks of a bad call or construct`);
        if (!same)
            console.log(`     native   ${JSON.stringify(native.hooks[i])}\n     replaced ${JSON.stringify(hook)}`);
    }
    check(JSON.stringify(load.renderedTwice) === JSON.stringify(native.renderedTwice), `rendering a context twice fails as natively: ${JSON.stringify(load.renderedTwice)}`);
    check(JSON.stringify(load.unhandled) === JSON.stringify(native.unhandled), `the page gets the unhandled rejections it does natively: ${JSON.stringify(load.unhandled)} (native ${JSON.stringify(native.unhandled)})`);
    check(JSON.stringify(load.tamper.reads) === JSON.stringify(native.tamper.reads), `the hooks read no page getter: ${JSON.stringify(load.tamper.reads)} (native ${JSON.stringify(native.tamper.reads)})`);
    check(load.tamper.decoyed === load.fingerprint, `a decoy wrappedJSObject on Promise.prototype changes nothing: ${load.tamper.decoyed}`);
    check(JSON.stringify(load.tamper.decoyedAnalyser) === JSON.stringify(load.analyser.time), "a decoy wrappedJSObject on Float32Array.prototype changes nothing");
    check(load.tamper.thrown === native.tamper.thrown && load.tamper.viaEvent === load.fingerprint, `a species that is no constructor neither makes startRendering throw nor stops the noise (thrown ${load.tamper.thrown}, ${load.tamper.viaEvent})`);
    check(JSON.stringify(load.crossOrigin) === JSON.stringify(native.crossOrigin), `a cross-origin this or argument fails as natively: ${JSON.stringify(load.crossOrigin).slice(0, 300)}`);
    check(load.frames.blob === load.fingerprint, `a blob: frame renders what its page does (${load.frames.blob})`);
    check(load.frames.data !== native.frames.data, `a data: frame is noised too (${load.frames.data})`);
    const nested = load.frames.nested;
    check(nested.nested === nested.blankChild && nested.nested === nested.srcdocChild && nested.nested !== native.frames.nested.nested, `under a cross-origin top, same-origin frames render alike: ${JSON.stringify(nested)}`);
    check(native.foreign.result === native.fingerprint && load.foreign.result !== native.fingerprint && load.foreign.viaEvent !== native.fingerprint, `another window's startRendering, that window removed mid-render, yields no native samples: ${JSON.stringify(load.foreign)}`);
    check(load.foreign.unhandled === native.foreign.unhandled, `a second start through another window's function leaves the page its unhandled rejection (${load.foreign.unhandled}, native ${native.foreign.unhandled})`);
    check(load.inFrame === load.fingerprint, `a fresh same-origin iframe renders what its page does (${load.inFrame}, native ${native.inFrame})`);
} catch (error) {
    failures.push(String(error));
    console.log(`FAIL ${String(error)}`);
} finally {
    await cleanup();
}

if (failures.length > 0) {
    console.log(`${failures.length} failed`);
    process.exit(1);
}
console.log("all passed");
