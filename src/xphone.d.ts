export interface Credentials {
    login: string;
    password: string;
    phone_number?: string;
    [key: string]: unknown;
}
export interface Call {
    line: number;
    phoneNumber: string;
    type: 0 | 1;
    id: string | null;
    startDate: Date;
    connectDate: Date | null;
    hold: boolean;
    conference: boolean;
    forward: boolean;
    file: string;
    reason?: string;
}
export interface PhoneError { message: string; context: string; name: string; }
export interface LogEntry { time: string; level: string; step: string; data: unknown; }
export interface CloseEvent { expected: boolean; code: number; wasClean: boolean; }
export interface Events {
    open: undefined;
    close: CloseEvent;
    error: PhoneError;
    create: Call;
    change: Call;
    connect: Call;
    destroy: Call;
    state: string;
    mediaState: RTCPeerConnectionState;
    message: unknown;
    unhandled: unknown;
    track: RTCTrackEvent;
    log: LogEntry;
}
export interface Options {
    wsURL?: string;
    callOut?: string;
    reConnect?: boolean;
    debug?: boolean;
    heartbeatTimeout?: number;
    reconnectMaxDelay?: number;
    connectionTimeout?: number;
    iceGatheringTimeout?: number;
    rtcConfiguration?: RTCConfiguration;
    audioConstraints?: boolean | MediaTrackConstraints;
    audioElement?: HTMLAudioElement;
    allowServerRedirect?: boolean;
    webSocketFactory?: (url: string) => WebSocket;
}
export default class XPhone {
    static VERSION: string;
    readonly INCOMING: 0;
    readonly OUTGOING: 1;
    readonly REMOTE: 1;
    readonly EXPECTED_CLOSE: true;
    REGISTER_DELAY: number;
    registerTimeout: number;
    wsURL: string;
    mainWsURL: string;
    callOut: string;
    reConnect: boolean;
    readonly state: string;
    readonly socket: WebSocket | null;
    readonly player: HTMLAudioElement | null;
    readonly credentials: Credentials | null;
    constructor(options?: Options);
    init(params: Credentials): this;
    close(isExpectedClose?: boolean, registerTimeout?: number): this;
    destroy(): void;
    isOpen(): boolean;
    isReady(): boolean;
    makeCall(phoneNumber: string, type?: 0 | 1, lvpId?: string | null): number;
    finishCall(line: number, remote?: boolean): Call;
    acceptCall(line: number): boolean;
    holdCall(line: number): boolean;
    conferenceCall(line: number): boolean;
    forwardCall(line: number): boolean;
    sendDTMF(line: number, symbol: string): boolean;
    getCalls(): Call[];
    send(message: object): number;
    sendInfo(message: string, line: number): number;
    createMessage(type: string, values?: object): Promise<void>;
    mute(value?: boolean): boolean;
    resumeAudio(): Promise<void>;
    getStats(): Promise<RTCStats[]>;
    on<K extends keyof Events>(name: K, listener: (value: Events[K]) => void): () => void;
    off<K extends keyof Events>(name: K, listener: (value: Events[K]) => void): void;
    onOpen(): void;
    onClose(event: CloseEvent): void;
    onError(error: PhoneError): void;
    onCreate(call: Call): void;
    onChange(call: Call): void;
    onConnect(call: Call): void;
    onDestroy(call: Call): void;
}
