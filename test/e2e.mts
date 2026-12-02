import {spawn} from "node:child_process";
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
function graph(win = window) {
    const context = new win.OfflineAudioContext(1, 5000, 44100);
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
    return {
        frequency: Array.from(frequency.subarray(0, 32)),
        time: Array.from(time.subarray(0, 32)),
        stable: frequency.subarray(0, bins).every((value, i) => Object.is(value, again[i])),
        tails: [...frequency.subarray(bins), ...time.subarray(size)],
    };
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
        return [Object.prototype.toString.call(error), error instanceof Error, error.name, error.message, error.stack];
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
    analyser: {frequency: number[]; time: number[]; stable: boolean; tails: number[]};
    trapStack: string;
    inFrame: number;
    hooks: Hook[];
    renderedTwice: unknown;
    unhandled: string[];
}

interface Hook {
    name: string;
    constructible: unknown[];
}

const server = createServer((request, response) => {
    if (request.url !== "/") {
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, {"content-type": "text/html; charset=utf-8"});
    response.end(PAGE);
});
await new Promise<void>((done) => server.listen(0, done));
const port = (server.address() as AddressInfo).port;

// The extension as `make` builds it, with a test salt rather than the private one.
const extension = await mkdtemp(join(tmpdir(), "audio-farble-e2e-extension-"));
await copyFile(join(ROOT, "manifest.json"), join(extension, "manifest.json"));
await writeFile(join(extension, "inject.js"), (await readFile(join(ROOT, "inject.js"), "utf8")).replace("__SALT__", "e2e-test-salt"));

const profile = await mkdtemp(join(tmpdir(), "audio-farble-e2e-profile-"));
await writeFile(join(profile, "user.js"), [
    `user_pref("network.proxy.type", 0);`,
    `user_pref("browser.shell.checkDefaultBrowser", false);`,
    `user_pref("datareporting.policy.dataSubmissionEnabled", false);`,
    `user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);`,
].join("\n"));

const firefox = spawn(FIREFOX, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", "0"], {stdio: ["ignore", "ignore", "pipe"]});

async function cleanup(): Promise<void> {
    firefox.kill();
    server.close();
    await new Promise((done) => setTimeout(done, 500));
    await rm(profile, {recursive: true, force: true});
    await rm(extension, {recursive: true, force: true});
}

const endpoint = await new Promise<string>((resolveEndpoint, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Firefox did not start BiDi:\n${output}`)), 30_000);
    firefox.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        const match = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(output);
        if (match !== null) {
            clearTimeout(timer);
            resolveEndpoint(match[1]!);
        }
    });
});

const socket = new WebSocket(`${endpoint}/session`);
await new Promise((done, reject) => {
    socket.addEventListener("open", done, {once: true});
    socket.addEventListener("error", reject, {once: true});
});

let nextId = 1;
const pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void}>();
socket.addEventListener("message", (event) => {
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

function send(method: string, params: object): Promise<any> {
    const id = nextId++;
    socket.send(JSON.stringify({id, method, params}));
    return new Promise((resolveResult, reject) => pending.set(id, {resolve: resolveResult, reject}));
}

const failures: string[] = [];
function check(condition: boolean, message: string): void {
    console.log(`${condition ? "ok  " : "FAIL"} ${message}`);
    if (!condition)
        failures.push(message);
}

async function measure(context: string, url: string): Promise<Measurement> {
    await send("browsingContext.navigate", {context, url, wait: "complete"});
    const result = await send("script.evaluate", {expression: "measure().then(JSON.stringify)", target: {context}, awaitPromise: true});
    if (result.type !== "success")
        throw new Error(`measure() failed on ${url}: ${JSON.stringify(result.exceptionDetails)}`);
    return JSON.parse(result.result.value) as Measurement;
}

const relative = (a: number, b: number): number => Math.abs(a - b) / Math.abs(b);

try {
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
    check(otherSite.fingerprint !== load.fingerprint && otherSite.fingerprint !== reload.fingerprint, `another site gives another value: ${otherSite.fingerprint}`);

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
    check(load.analyser.tails.every((value) => value === 7), "analyser leaves the array past what it fills untouched");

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
    check(load.inFrame === load.fingerprint, `a fresh same-origin iframe renders what its page does (${load.inFrame}, native ${native.inFrame})`);
} catch (error) {
    failures.push(String(error));
    console.log(`FAIL ${String(error)}`);
} finally {
    socket.close();
    await cleanup();
}

if (failures.length > 0) {
    console.log(`${failures.length} failed`);
    process.exit(1);
}
console.log("all passed");
