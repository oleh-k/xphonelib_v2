(() => {
'use strict';
const redact = (value) => {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [
            key,
            /password|token|secret|authorization|sdp/i.test(key) ? '[redacted]' : redact(item)
        ]));
    }
    return value;
};

class XPhone {
    static VERSION = '2.0.2';
    INCOMING = 0;
    OUTGOING = 1;
    REMOTE = 1;
    EXPECTED_CLOSE = true;
    REGISTER_DELAY = 5000;
    onOpen() {}
    onClose() {}
    onError() {}
    onCreate() {}
    onChange() {}
    onConnect() {}
    onDestroy() {}

    constructor(options = {}) {
        this.options = {
            heartbeatTimeout: 25000,
            reconnectMaxDelay: 60000,
            connectionTimeout: 15000,
            iceGatheringTimeout: 10000,
            rtcConfiguration: { iceServers: [] },
            audioConstraints: true,
            allowServerRedirect: false,
            ...options
        };
        this.wsURL = options.wsURL ?? 'wss://lira.voip.com.ua:1887';
        this.mainWsURL = this.wsURL;
        this.callOut = options.callOut ?? '';
        this.reConnect = options.reConnect ?? true;
        this.socket = null;
        this.credentials = null;
        this.player = options.audioElement ?? null;
        this.state = 'idle';
        this.registerTimeout = this.REGISTER_DELAY;
        this._calls = new Map();
        this._listeners = new Map();
        this._line = 0;
        this._generation = 0;
        this._mediaGeneration = 0;
        this._running = false;
        this._destroyed = false;
        this._ownsPlayer = false;
        this._muted = false;
        this._retry = 0;
        this._pendingTimers = new Set();
        this._messageQueue = Promise.resolve();
    }

    on(name, listener) {
        if (typeof listener !== 'function') throw new TypeError('Listener must be a function');
        if (!this._listeners.has(name)) this._listeners.set(name, new Set());
        this._listeners.get(name).add(listener);
        return () => this.off(name, listener);
    }

    off(name, listener) {
        this._listeners.get(name)?.delete(listener);
    }

    _emit(name, value) {
        const callback = this[`on${name[0].toUpperCase()}${name.slice(1)}`];
        const handlers = [...(this._listeners.get(name) ?? [])];
        if (typeof callback === 'function') handlers.unshift(callback);
        for (const handler of handlers) {
            try {
                handler.call(this, value);
            } catch (error) {
                if (name === 'log') console.error('[XPhone] Log listener failed');
                else this._log('error', 'listener.failed', { event: name, message: error.message });
            }
        }
    }

    _log(level, step, data = {}) {
        const entry = { time: new Date().toISOString(), level, step, data: redact(data) };
        if (this.options.debug) console[level === 'error' ? 'error' : 'debug']('[XPhone]', entry);
        this._emit('log', entry);
    }

    _error(error, context) {
        const result = { message: error?.message ?? String(error), context, name: error?.name ?? 'Error' };
        this._log('error', context, result);
        this._emit('error', result);
        return result;
    }

    _setState(state) {
        if (this.state === state) return;
        this.state = state;
        this._log('info', 'state.changed', { state });
        this._emit('state', state);
    }

    _validateURL(value) {
        const url = new URL(value);
        if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) {
            throw new TypeError('Use a ws:// or wss:// URL without embedded credentials');
        }
        if (globalThis.location?.protocol === 'https:' && url.protocol !== 'wss:') {
            throw new TypeError('HTTPS pages require wss://');
        }
        return url.href;
    }

    init(params) {
        if (this._destroyed) throw new Error('This XPhone instance has been destroyed');
        if (!params || typeof params.login !== 'string' || !params.login.trim() ||
            typeof params.password !== 'string') throw new TypeError('Provide login and password strings');
        this._validateURL(this.wsURL);
        if (!this.options.webSocketFactory && typeof globalThis.WebSocket !== 'function') throw new Error('WebSocket is unavailable');
        this._stopConnection();
        this._clearCalls('reinitialized');
        this._stopMedia();
        this.mainWsURL = this.wsURL;
        this.credentials = { ...params, phone_number: params.phone_number ?? params.login };
        this._running = true;
        this._retry = 0;
        this.registerTimeout = this.REGISTER_DELAY;
        this._connect();
        return this;
    }

    _connect() {
        if (!this._running || this._destroyed) return;
        const generation = ++this._generation;
        this._messageQueue = Promise.resolve();
        this._setState('connecting');
        this._log('info', 'socket.connecting', { url: this.wsURL, attempt: this._retry });
        let socket;
        try {
            const url = this._validateURL(this.wsURL);
            socket = this.options.webSocketFactory ? this.options.webSocketFactory(url) : new WebSocket(url);
        } catch (error) {
            this._error(error, 'socket.create');
            this._scheduleReconnect();
            return;
        }
        this.socket = socket;
        const current = () => this.socket === socket && generation === this._generation && this._running;
        this._connectionTimer = setTimeout(() => {
            if (!current()) return;
            this._error(new Error('Connection or registration timed out'), 'socket.timeout');
            socket.close();
        }, this.options.connectionTimeout);
        socket.onopen = () => {
            if (!current()) return;
            this._setState('registering');
            this.send({ connect: this.credentials });
        };
        socket.onmessage = (event) => {
            if (!current()) return;
            this._messageQueue = this._messageQueue.then(async () => {
                if (current()) await this._handleMessage(event, current);
            }).catch((error) => this._error(error, 'message.handle'));
        };
        socket.onerror = () => {
            if (current()) this._error(new Error('WebSocket transport error'), 'socket.error');
        };
        socket.onclose = (event) => {
            if (!current()) return;
            clearTimeout(this._connectionTimer);
            clearTimeout(this._heartbeatTimer);
            this.socket = null;
            this._stopMedia();
            this._clearCalls('disconnected');
            this._setState('disconnected');
            this._log('info', 'socket.closed', { code: event.code });
            this._emit('close', { code: event.code, wasClean: event.wasClean, expected: false });
            if (this._running) this._scheduleReconnect();
        };
    }

    _scheduleReconnect() {
        if (!this._running || !this.reConnect || this._reconnectTimer) return;
        const base = Math.min(this.REGISTER_DELAY * 2 ** Math.min(this._retry, 16), this.options.reconnectMaxDelay);
        const delay = Math.round(base * (0.8 + Math.random() * 0.2));
        this.registerTimeout = delay;
        this._retry += 1;
        this._setState('reconnecting');
        this._log('info', 'socket.retry.scheduled', { delay });
        this._reconnectTimer = setTimeout(() => {
            this._reconnectTimer = null;
            this._connect();
        }, delay);
    }

    _stopConnection() {
        this._generation += 1;
        clearTimeout(this._connectionTimer);
        clearTimeout(this._heartbeatTimer);
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
        for (const timer of this._pendingTimers) clearTimeout(timer);
        this._pendingTimers.clear();
        if (this.socket) {
            this.socket.onopen = this.socket.onclose = this.socket.onerror = this.socket.onmessage = null;
            this.socket.close();
            this.socket = null;
        }
    }

    close(isExpectedClose = true, registerTimeout = 1000) {
        this._running = false;
        this._stopConnection();
        this._stopMedia();
        this._clearCalls('closed');
        this._setState('closed');
        this._emit('close', { expected: isExpectedClose, code: 1000, wasClean: true });
        if (!isExpectedClose && !this._destroyed) {
            this._running = true;
            this._retry = 0;
            this._scheduleReconnect();
        }
        return this;
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this.close();
        this.credentials = null;
        if (this._ownsPlayer) this.player?.remove();
        this.player = null;
        this._listeners.clear();
    }

    isOpen() {
        return this.socket?.readyState === 1;
    }

    isReady() {
        return this.isOpen() && this.state === 'ready';
    }

    send(message) {
        if (!this.isOpen()) throw new Error('WebSocket is not open');
        this.socket.send(JSON.stringify(message));
        this._log('debug', 'signal.sent', message);
        return 0;
    }

    sendInfo(message, line) {
        return this.send({ info: message, msg_values: { line } });
    }

    _requireReady() {
        if (!this.isReady()) throw new Error('Phone is not registered');
    }

    _call(line) {
        const call = this._calls.get(Number(line));
        if (!call) throw new Error(`Line ${line} not found`);
        return call;
    }

    _addCall(phoneNumber, type, id = null) {
        const call = {
            line: ++this._line, phoneNumber, type, id, startDate: new Date(),
            connectDate: null, hold: false, conference: false, forward: false, file: '#'
        };
        this.send(type === this.OUTGOING
            ? { invite: `sip:${phoneNumber}@${call.line}` }
            : { ringing: { id, line: String(call.line) } });
        this._calls.set(call.line, call);
        this._emit('create', { ...call });
        return call.line;
    }

    makeCall(phoneNumber, type = this.OUTGOING, lvpId = null) {
        this._requireReady();
        const number = String(phoneNumber ?? '').trim();
        if (!number || /[\s@\r\n]/.test(number)) throw new TypeError('Invalid phone number');
        if (![this.INCOMING, this.OUTGOING].includes(type)) throw new TypeError('Invalid call type');
        const forward = [...this._calls.values()].some((call) => call.forward);
        const line = this._addCall(number, type, lvpId);
        if (type === this.OUTGOING && forward) this.forwardCall(line);
        return line;
    }

    _removeCall(line, reason) {
        const call = this._call(line);
        this._calls.delete(call.line);
        this._emit('destroy', { ...call, reason });
        return { ...call };
    }

    _clearCalls(reason) {
        for (const line of [...this._calls.keys()]) this._removeCall(line, reason);
    }

    finishCall(line, remote = false) {
        const call = this._call(line);
        if (!remote) this.sendInfo('bye', call.line);
        return this._removeCall(line, remote ? 'remote' : 'local');
    }

    _accepted(line) {
        const call = this._call(line);
        if (call.connectDate) return false;
        call.connectDate = new Date();
        this._emit('connect', { ...call });
        this._emit('change', { ...call });
        return true;
    }

    acceptCall(line) {
        const call = this._call(line);
        if (call.connectDate) return true;
        this.send({ accept: { line: call.line } });
        this._accepted(line);
        return true;
    }

    sendDTMF(line, symbol) {
        const call = this._call(line);
        if (!/^[0-9*#A-D]$/i.test(String(symbol))) throw new TypeError('Invalid DTMF symbol');
        this.send({ info: 'sendDTMF', msg_values: { line: `${symbol}${call.line}` } });
        return true;
    }

    _toggle(line, property, on, off) {
        const call = this._call(line);
        const value = !call[property];
        this.sendInfo(value ? on : off, call.line);
        call[property] = value;
        this._emit('change', { ...call });
        return value;
    }

    holdCall(line) {
        return this._toggle(line, 'hold', 'on_hold', 'off_hold');
    }

    conferenceCall(line) {
        return this._toggle(line, 'conference', 'on_conference', 'off_conference');
    }

    forwardCall(line) {
        const call = this._call(line);
        const other = [...this._calls.values()].find((item) => item.forward && item.line !== call.line);
        const value = !call.forward;
        if (value && other) {
            this.send({ info: 'forward', msg_values: { line: `${other.line}_${call.line}` } });
            this._removeCall(other.line, 'transferred');
            this._removeCall(call.line, 'transferred');
        } else {
            call.forward = value;
            this._emit('change', { ...call });
        }
        return value;
    }

    getCalls() {
        return [...this._calls.values()].map((call) => ({
            ...call, startDate: new Date(call.startDate),
            connectDate: call.connectDate ? new Date(call.connectDate) : null
        }));
    }

    _heartbeat() {
        clearTimeout(this._heartbeatTimer);
        this._heartbeatTimer = setTimeout(() => {
            if (!this._running) return;
            this._error(new Error('Server heartbeat timed out'), 'heartbeat.timeout');
            this.socket?.close();
        }, this.options.heartbeatTimeout);
    }

    async _handleMessage(event, current = () => true) {
        let msg;
        try {
            msg = JSON.parse(event.data);
            if (!msg || typeof msg !== 'object' || typeof msg.msg_type !== 'string') throw new Error('Invalid message envelope');
            if (msg.msg_values !== undefined && (!msg.msg_values || typeof msg.msg_values !== 'object' || Array.isArray(msg.msg_values))) {
                throw new Error('Invalid msg_values');
            }
        } catch (error) {
            this._error(error, 'message.invalid');
            return;
        }
        const values = msg.msg_values ?? {};
        this._log('debug', 'signal.received', msg);
        this._heartbeat();
        this._emit('message', redact(msg));
        if (!current()) return;
        if (Object.hasOwn(values, 'line') && !this._calls.has(Number(values.line))) {
            this._log('info', 'signal.stale-line', { line: values.line, type: msg.msg_type });
            return;
        }
        switch (msg.msg_type) {
            case 'route':
                clearTimeout(this._connectionTimer);
                this._retry = 0;
                this.registerTimeout = this.REGISTER_DELAY;
                if (this.state !== 'ready') {
                    this._setState('ready');
                    this._emit('open');
                }
                break;
            case 'ping':
                this.send({ pong: 'pong' });
                break;
            case 'invited': {
                const line = this.makeCall(values.ani_num, this.INCOMING, values.id);
                if (this.callOut) {
                    const timer = setTimeout(() => {
                        this._pendingTimers.delete(timer);
                        if (current() && this._calls.has(line)) this._accepted(line);
                    }, 4000);
                    this._pendingTimers.add(timer);
                }
                break;
            }
            case 'callme':
                this._log('info', 'media.requested', { browserMicrophone: !this.callOut });
                if (this.callOut) this.send({ callout: this.callOut });
                else this._startMedia().catch((error) => this._error(error, 'media.start'));
                break;
            case 'byed':
                this.finishCall(values.line, true);
                break;
            case 'accepted':
                if (!this.callOut && !this._pc && !this._mediaTask) {
                    this._log('warn', 'media.not-started', { line: values.line, note: 'Signaling accepted the call, but no microphone or WebRTC media has started' });
                }
                this._accepted(values.line);
                break;
            case 'volume_on':
                if (Number(values.voice) === 0) {
                    this._stopMedia();
                    this.send({ webrtc: 'close' });
                }
                break;
            case 'sdp':
                await this._setRemoteSdp(values);
                break;
            case 'webrtc_restart':
                this._stopMedia();
                this._startMedia().catch((error) => this._error(error, 'media.restart'));
                break;
            case 'url_rec': {
                const call = this._call(values.line);
                if (typeof values.url !== 'string') throw new TypeError('Invalid recording URL');
                call.file = values.url;
                this._emit('change', { ...call });
                break;
            }
            case 'reconnect': {
                const url = this._validateURL(values.url);
                if (new URL(url).origin !== new URL(this.wsURL).origin && !this.options.allowServerRedirect) {
                    throw new Error('Cross-origin server redirect blocked; configure allowServerRedirect explicitly for trusted PBX routing');
                }
                this.wsURL = url;
                this._stopConnection();
                this._stopMedia();
                this._clearCalls('redirected');
                this._connect();
                break;
            }
            default:
                this._emit('unhandled', redact(msg));
        }
    }

    createMessage(msgType, msgValues = {}) {
        return this._handleMessage({ data: JSON.stringify({ msg_type: msgType, msg_values: msgValues }) });
    }

    async _startMedia() {
        if (this._mediaTask) return this._mediaTask;
        if (!globalThis.navigator?.mediaDevices?.getUserMedia || !globalThis.RTCPeerConnection) {
            throw new Error('WebRTC requires a supported browser and HTTPS or localhost');
        }
        const generation = ++this._mediaGeneration;
        const connectionGeneration = this._generation;
        const active = () => generation === this._mediaGeneration && connectionGeneration === this._generation && this._running;
        const task = (async () => {
            this._log('info', 'media.microphone.request');
            const stream = await navigator.mediaDevices.getUserMedia({ audio: this.options.audioConstraints, video: false });
            if (!active()) {
                stream.getTracks().forEach((track) => track.stop());
                return;
            }
            this._stream = stream;
            this._log('info', 'media.microphone.ready');
            const pc = new RTCPeerConnection(this.options.rtcConfiguration);
            this._pc = pc;
            for (const track of stream.getTracks()) {
                track.enabled = !this._muted;
                pc.addTrack(track, stream);
            }
            pc.ontrack = (event) => {
                if (!active()) return;
                this._ensurePlayer();
                this.player.srcObject = event.streams[0] ?? new MediaStream([event.track]);
                this._log('info', 'media.remote-track', { kind: event.track.kind });
                this.resumeAudio().catch((error) => this._error(error, 'audio.playback'));
                this._emit('track', event);
            };
            pc.onconnectionstatechange = () => {
                if (!active()) return;
                this._log('info', 'media.connection-state', { state: pc.connectionState });
                this._emit('mediaState', pc.connectionState);
                if (pc.connectionState === 'failed') this._error(new Error('WebRTC connection failed'), 'media.connection');
            };
            pc.oniceconnectionstatechange = () => {
                if (active()) this._log('info', 'media.ice-state', { state: pc.iceConnectionState });
            };
            const offer = await pc.createOffer();
            if (!active()) return;
            await pc.setLocalDescription(offer);
            if (!active()) return;
            await this._waitForIce(pc);
            if (!active()) return;
            this.send({ type: pc.localDescription.type, sdp: pc.localDescription.sdp });
            this._log('info', 'media.offer.sent');
        })();
        this._mediaTask = task;
        try {
            await task;
        } catch (error) {
            if (active()) {
                this._stopMedia();
                throw error;
            }
        } finally {
            if (this._mediaTask === task) this._mediaTask = null;
        }
    }

    _waitForIce(pc) {
        if (pc.iceGatheringState === 'complete') return Promise.resolve();
        return new Promise((resolve, reject) => {
            const finish = (error) => {
                clearTimeout(timer);
                pc.removeEventListener('icegatheringstatechange', change);
                if (this._cancelIce === cancel) this._cancelIce = null;
                error ? reject(error) : resolve();
            };
            const change = () => {
                if (pc.iceGatheringState === 'complete') finish();
            };
            const cancel = () => finish();
            const timer = setTimeout(() => finish(new Error('ICE gathering timed out')), this.options.iceGatheringTimeout);
            this._cancelIce = cancel;
            pc.addEventListener('icegatheringstatechange', change);
            change();
        });
    }

    async _setRemoteSdp(description) {
        if (!this._pc) throw new Error('Received SDP without an active peer connection');
        if (description.type !== 'answer' || typeof description.sdp !== 'string') throw new TypeError('Expected an SDP answer');
        await this._pc.setRemoteDescription({ type: description.type, sdp: description.sdp });
        this._log('info', 'media.answer.applied');
    }

    _ensurePlayer() {
        if (this.player) return;
        this.player = document.createElement('audio');
        this.player.autoplay = true;
        this.player.setAttribute('playsinline', '');
        this._ownsPlayer = true;
        document.body.append(this.player);
    }

    async resumeAudio() {
        if (this.player?.srcObject) await this.player.play();
    }

    mute(value = true) {
        this._muted = Boolean(value);
        this._stream?.getAudioTracks().forEach((track) => { track.enabled = !this._muted; });
        this._log('info', 'media.mute', { muted: this._muted });
        return this._muted;
    }

    async getStats() {
        if (!this._pc) return [];
        const report = await this._pc.getStats();
        return Array.from(report.values());
    }

    _stopMedia() {
        this._mediaGeneration += 1;
        this._mediaTask = null;
        this._cancelIce?.();
        this._pc?.close();
        this._pc = null;
        this._stream?.getTracks().forEach((track) => track.stop());
        this._stream = null;
        if (this.player) {
            this.player.pause();
            this.player.srcObject = null;
        }
        this._log('info', 'media.stopped');
    }
}

globalThis.XPhone = XPhone;
})();
