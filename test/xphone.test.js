import test from 'node:test';
import assert from 'node:assert/strict';
import XPhone from '../src/xphone.js';

class Socket {
    readyState = 0;
    sent = [];
    send(value) { this.sent.push(JSON.parse(value)); }
    open() { this.readyState = 1; this.onopen?.({}); }
    close() { this.readyState = 3; this.onclose?.({ code: 1006, wasClean: false }); }
    message(type, values = {}) {
        this.onmessage?.({ data: JSON.stringify({ msg_type: type, msg_values: values }) });
    }
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function setup(t, options = {}) {
    const sockets = [];
    const phone = new XPhone({ ...options, webSocketFactory: () => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
    } });
    t.after(() => phone.destroy());
    phone.init({ login: '100', password: 'private-password' });
    const socket = sockets[0];
    socket.open();
    socket.message('route');
    await tick();
    return { phone, socket, sockets };
}

test('registration uses legacy wire format without mutating caller credentials', async (t) => {
    const { phone, socket } = await setup(t);
    assert.equal(phone.isReady(), true);
    assert.deepEqual(socket.sent[0], { connect: { login: '100', password: 'private-password', phone_number: '100' } });
    const params = Object.freeze({ login: '200', password: 'secret' });
    phone.init(params);
    assert.equal(params.phone_number, undefined);
});

test('outgoing calls, hold, conference, DTMF and hangup preserve protocol', async (t) => {
    const { phone, socket } = await setup(t);
    const line = phone.makeCall('200');
    assert.deepEqual(socket.sent.at(-1), { invite: `sip:200@${line}` });
    assert.equal(phone.holdCall(line), true);
    assert.deepEqual(socket.sent.at(-1), { info: 'on_hold', msg_values: { line } });
    assert.equal(phone.holdCall(line), false);
    assert.equal(phone.conferenceCall(line), true);
    phone.sendDTMF(line, '#');
    assert.deepEqual(socket.sent.at(-1), { info: 'sendDTMF', msg_values: { line: `#${line}` } });
    assert.throws(() => phone.sendDTMF(line, '99'), /DTMF/);
    phone.finishCall(line);
    assert.equal(phone.getCalls().length, 0);
});

test('incoming ringing and acceptance are idempotent; remote bye sends no echo', async (t) => {
    const { phone, socket } = await setup(t);
    socket.message('invited', { ani_num: '12345', id: 'incoming-id' });
    await tick();
    const line = phone.getCalls()[0].line;
    assert.deepEqual(socket.sent.at(-1), { ringing: { id: 'incoming-id', line: String(line) } });
    let connected = 0;
    phone.on('connect', () => { connected += 1; });
    phone.acceptCall(line);
    phone.acceptCall(line);
    socket.message('accepted', { line });
    await tick();
    assert.equal(connected, 1);
    assert.equal(socket.sent.filter((message) => message.accept).length, 1);
    const before = socket.sent.length;
    socket.message('byed', { line });
    await tick();
    assert.equal(socket.sent.length, before);
    assert.equal(phone.getCalls().length, 0);
});

test('server acceptance of an outgoing call does not send accept back', async (t) => {
    const { phone, socket } = await setup(t);
    const line = phone.makeCall('200');
    socket.message('accepted', { line });
    await tick();
    assert.ok(phone.getCalls()[0].connectDate);
    assert.equal(socket.sent.some((message) => message.accept), false);
});

test('transfer pairs lines and removes them without redundant bye signals', async (t) => {
    const { phone, socket } = await setup(t);
    const first = phone.makeCall('200');
    phone.forwardCall(first);
    const second = phone.makeCall('201');
    assert.deepEqual(socket.sent.at(-1), { info: 'forward', msg_values: { line: `${first}_${second}` } });
    assert.equal(phone.getCalls().length, 0);
});

test('bad JSON, absent values and stale lines do not break later messages', async (t) => {
    const { phone, socket } = await setup(t);
    const errors = [];
    phone.on('error', (error) => errors.push(error));
    socket.onmessage({ data: 'invalid json' });
    socket.onmessage({ data: '{"msg_type":"ping"}' });
    socket.message('byed', { line: 999 });
    socket.message('ping', null);
    socket.message('ping');
    await tick();
    assert.equal(errors.length, 2);
    assert.deepEqual(socket.sent.at(-1), { pong: 'pong' });
});

test('reinitialization ignores stale socket handlers and close cancels reconnect', async (t) => {
    const { phone, socket, sockets } = await setup(t, { reconnectMaxDelay: 5 });
    const staleClose = socket.onclose;
    phone.init({ login: '200', password: 'new' });
    staleClose({ code: 1006 });
    assert.equal(phone.socket, sockets[1]);
    assert.equal(phone.state, 'connecting');
    sockets[1].open();
    sockets[1].close();
    assert.equal(phone.state, 'reconnecting');
    phone.close();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(sockets.length, 2);
    assert.equal(phone.state, 'closed');
});

test('network loss reconnects once and clears calls', async (t) => {
    const { phone, socket, sockets } = await setup(t, { reconnectMaxDelay: 5 });
    phone.makeCall('200');
    socket.close();
    assert.equal(phone.getCalls().length, 0);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(sockets.length, 2);
    sockets[1].open();
    sockets[1].message('route');
    await tick();
    assert.equal(phone.isReady(), true);
    assert.equal(phone._retry, 0);
});

test('repeated registration does not duplicate open events or heartbeat timers', async (t) => {
    const { phone, socket } = await setup(t);
    let opens = 0;
    phone.on('open', () => { opens += 1; });
    const timer = phone._heartbeatTimer;
    socket.message('route');
    socket.message('route');
    await tick();
    assert.equal(opens, 0);
    assert.notEqual(phone._heartbeatTimer, timer);
});

test('logging masks passwords and SDP, listeners can unsubscribe safely', async (t) => {
    const entries = [];
    const phone = new XPhone({ webSocketFactory: () => new Socket() });
    t.after(() => phone.destroy());
    const off = phone.on('log', (entry) => entries.push(entry));
    phone.init({ login: '100', password: 'private-password' });
    phone.socket.open();
    phone.send({ type: 'offer', sdp: 'private-session' });
    assert.doesNotMatch(JSON.stringify(entries), /private-password|private-session/);
    assert.match(JSON.stringify(entries), /redacted/);
    off();
    const count = entries.length;
    phone.close();
    assert.equal(entries.length, count);
});

test('call snapshots cannot mutate internal call flags', async (t) => {
    const { phone } = await setup(t);
    phone.makeCall('200');
    const calls = phone.getCalls();
    calls[0].hold = true;
    calls[0].startDate.setFullYear(1900);
    calls.pop();
    assert.equal(phone.getCalls().length, 1);
    assert.equal(phone.getCalls()[0].hold, false);
    assert.notEqual(phone.getCalls()[0].startDate.getFullYear(), 1900);
});

test('cross-origin redirects are rejected before credentials are sent', async (t) => {
    const { phone, socket, sockets } = await setup(t);
    const errors = [];
    phone.on('error', (value) => errors.push(value));
    socket.message('reconnect', { url: 'wss://unexpected.example:1887' });
    await tick();
    assert.equal(sockets.length, 1);
    assert.match(errors[0].message, /redirect blocked/);
    assert.equal(phone.isReady(), true);
});

test('destroy releases credentials and prevents instance reuse', async (t) => {
    const { phone } = await setup(t);
    phone.destroy();
    phone.destroy();
    assert.equal(phone.credentials, null);
    assert.throws(() => phone.init({ login: '100', password: 'secret' }), /destroyed/);
});

function mediaMocks(t, getUserMedia) {
    const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const rtc = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
    const peers = [];
    class Peer extends EventTarget {
        iceGatheringState = 'complete';
        localDescription = null;
        tracks = [];
        constructor() { super(); peers.push(this); }
        addTrack(track) { this.tracks.push(track); }
        async createOffer() { return { type: 'offer', sdp: 'local-sdp' }; }
        async setLocalDescription(value) { this.localDescription = value; }
        async setRemoteDescription(value) { this.remoteDescription = value; }
        close() { this.closed = true; }
        async getStats() { return new Map([['test', { id: 'test' }]]); }
    }
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia } } });
    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: Peer });
    t.after(() => {
        if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
        if (rtc) Object.defineProperty(globalThis, 'RTCPeerConnection', rtc); else delete globalThis.RTCPeerConnection;
    });
    return peers;
}

function streamFixture() {
    const tracks = [0, 1].map(() => ({ enabled: true, stopped: false, stop() { this.stopped = true; } }));
    return { tracks, stream: { getTracks: () => tracks, getAudioTracks: () => tracks } };
}

test('modern WebRTC awaits SDP, sends offer, handles answer, mute and cleanup', async (t) => {
    const { stream, tracks } = streamFixture();
    const peers = mediaMocks(t, async () => stream);
    const { phone, socket } = await setup(t);
    await phone._startMedia();
    assert.equal(peers[0].tracks.length, 2);
    assert.deepEqual(socket.sent.at(-1), { type: 'offer', sdp: 'local-sdp' });
    await phone.createMessage('sdp', { type: 'answer', sdp: 'answer-sdp' });
    assert.equal(peers[0].remoteDescription.sdp, 'answer-sdp');
    phone.mute();
    assert.equal(tracks.every((track) => !track.enabled), true);
    assert.deepEqual(await phone.getStats(), [{ id: 'test' }]);
    phone.close();
    assert.equal(tracks.every((track) => track.stopped), true);
    assert.equal(peers[0].closed, true);
});

test('late microphone permission result after close stops every track', async (t) => {
    let resolve;
    const { stream, tracks } = streamFixture();
    const peers = mediaMocks(t, () => new Promise((done) => { resolve = done; }));
    const { phone } = await setup(t);
    const task = phone._startMedia();
    phone.close();
    resolve(stream);
    await task;
    assert.equal(tracks.every((track) => track.stopped), true);
    assert.equal(peers.length, 0);
});

test('setLocalDescription rejection releases media and reaches onError', async (t) => {
    const { stream, tracks } = streamFixture();
    mediaMocks(t, async () => stream);
    globalThis.RTCPeerConnection.prototype.setLocalDescription = async () => { throw new Error('SDP failed'); };
    const { phone, socket } = await setup(t);
    const errors = [];
    phone.on('error', (error) => errors.push(error));
    socket.message('callme');
    await tick();
    await tick();
    assert.match(errors[0].message, /SDP failed/);
    assert.equal(tracks.every((track) => track.stopped), true);
});

test('callout mode avoids microphone acquisition and recordings update calls', async (t) => {
    const { phone, socket } = await setup(t, { callOut: '12345' });
    const line = phone.makeCall('200');
    socket.message('callme');
    socket.message('url_rec', { line, url: 'https://example.test/recording.wav' });
    await tick();
    assert.deepEqual(socket.sent.at(-1), { callout: '12345' });
    assert.equal(phone.getCalls()[0].file, 'https://example.test/recording.wav');
    assert.equal(phone._pc, null);
});

test('ICE gathering waits for candidates and can be cancelled on close', async (t) => {
    const { stream, tracks } = streamFixture();
    const peers = mediaMocks(t, async () => stream);
    const { phone, socket } = await setup(t);
    globalThis.RTCPeerConnection.prototype.setLocalDescription = async function (value) {
        this.localDescription = value;
        this.iceGatheringState = 'gathering';
    };
    const task = phone._startMedia();
    await tick();
    assert.equal(socket.sent.some((message) => message.sdp), false);
    phone.close();
    await task;
    assert.equal(tracks.every((track) => track.stopped), true);
    assert.equal(peers[0].closed, true);
    assert.equal(socket.sent.some((message) => message.sdp), false);
});

test('remote SDP errors reach onError without blocking subsequent pings', async (t) => {
    const { stream } = streamFixture();
    mediaMocks(t, async () => stream);
    globalThis.RTCPeerConnection.prototype.setRemoteDescription = async () => { throw new Error('Answer rejected'); };
    const { phone, socket } = await setup(t);
    await phone._startMedia();
    const errors = [];
    phone.on('error', (error) => errors.push(error));
    socket.message('sdp', { type: 'answer', sdp: 'invalid' });
    socket.message('ping');
    await tick();
    assert.match(errors[0].message, /Answer rejected/);
    assert.deepEqual(socket.sent.at(-1), { pong: 'pong' });
});
