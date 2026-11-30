# XPhone v2

A dependency-free JavaScript client for LiraX PBX WebSocket signaling and browser WebRTC audio. Supports ES modules, a classic browser script, and TypeScript declarations.

This library requires a compatible LiraX PBX. A WebSocket connection or accepted call does not by itself establish audio: microphone capture, SDP negotiation, and a working media connection are also required.

## Use in a browser

Use the checked-in classic bundle:

```html
<script src="./dist/xphone.js"></script>
```

Or import the ES module:

```js
import XPhone from './src/xphone.js';
```

A minimal browser integration:

```html
<input id="sip-login" autocomplete="username" placeholder="SIP login">
<input id="sip-password" type="password" autocomplete="current-password" placeholder="SIP password">
<button id="register">Connect</button>
<button id="dial" disabled>Call 200</button>
<button id="resume">Resume audio</button>
<audio id="remote-audio" autoplay controls></audio>

<script type="module">
  import XPhone from './src/xphone.js';

  const phone = new XPhone({
    wsURL: 'wss://your-pbx.example:1887',
    audioElement: document.getElementById('remote-audio'),
    // Enable only if your trusted PBX routes SIP credentials across hosts.
    allowServerRedirect: false
  });

  const dial = document.getElementById('dial');
  phone.on('open', () => { dial.disabled = false; });
  phone.on('close', () => { dial.disabled = true; });
  phone.on('error', error => console.error(error.context, error.message));

  document.getElementById('register').onclick = async () => {
    try {
      // Check permission from a user action, then release the temporary stream.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(track => track.stop());
      phone.init({
        login: document.getElementById('sip-login').value.trim(),
        password: document.getElementById('sip-password').value
      });
    } catch (error) {
      console.error('Cannot start the phone:', error.message);
    }
  };
  dial.onclick = () => phone.makeCall('200'); // Places a real PBX call.
  document.getElementById('resume').onclick = () => {
    phone.resumeAudio().catch(error => console.error('Playback blocked:', error.message));
  };
  addEventListener('pagehide', () => phone.destroy());
</script>
```

Serve the integration from HTTPS or localhost and allow microphone access. Browser autoplay restrictions may require a user action to resume remote audio. Configure your own STUN/TURN servers if the network requires them; no third-party ICE servers are used by default.

For React, Vue or Angular, create the instance in the browser component lifecycle, subscribe to events, and call `destroy()` when the component unmounts. Importing the module does not access browser media APIs. A destroyed instance cannot be reused.

## PBX routing and preferences

Configure the current WebSocket endpoint explicitly. Cross-origin redirects are blocked by default because following them sends SIP credentials to the destination. Set `allowServerRedirect: true` only for routing controlled by your trusted PBX provider.

Some PBX deployments use additional browser-audio preferences. After microphone permission has actually been granted, send them on each `open` event if required by your deployment:

```js
phone.on('open', () => {
  phone.send({ info: 'microphone', msg_values: { mic_permit: 'granted' } });
  phone.send({ info: 'just_callout', msg_values: { status: 0 } });
});
```

Do not report `granted` if microphone permission was denied. Leave `callOut` empty for browser microphone audio; a non-empty value selects external-number mode.

## Calling API

| Method | Behavior |
| --- | --- |
| `init({ login, password, phone_number? })` | Start registration; returns this instance. `phone_number` defaults to the login. |
| `isOpen()` | WebSocket transport is open. |
| `isReady()` | PBX registration completed through `route`. |
| `makeCall(number)` | Place an outgoing call and return its numeric line. Requires ready state. |
| `acceptCall(line)` | Accept an incoming call once. |
| `finishCall(line)` | Hang up and remove the local call. |
| `holdCall(line)` | Toggle hold and return the resulting flag. |
| `conferenceCall(line)` | Toggle conference and return the resulting flag. |
| `forwardCall(line)` | Mark/unmark a transfer leg. A second marked leg or dialing after marking requests transfer. |
| `sendDTMF(line, symbol)` | Send one symbol: `0–9`, `*`, `#`, `A–D`. |
| `getCalls()` | Return snapshots of call properties. |
| `mute(true/false)` | Enable or disable local microphone tracks. |
| `resumeAudio()` | Retry playback after a user gesture. |
| `getStats()` | Resolve WebRTC statistics, or an empty array if no peer exists. |
| `close()` | Stop connection, retries, calls, and media. Reuse with `init()`. |
| `destroy()` | Close, forget credentials, release owned media elements and listeners permanently. |

Low-level helpers `send`, `sendInfo`, and asynchronous `createMessage` remain available. `createMessage` is a diagnostic helper, not a server acknowledgement. See `src/xphone.d.ts` for signatures and payloads.

## Events

```js
const unsubscribe = phone.on('connect', call => {
  console.log('PBX accepted line', call.line);
});
unsubscribe();
```

Events: `open`, `close`, `error`, `create`, `change`, `connect`, `destroy`, `state`, `log`, `message`, `unhandled`, `track`, and `mediaState`.

`connect` reports PBX call acceptance. Use `track`, `mediaState`, audio playback, and RTP statistics to assess media; call acceptance alone does not prove audible two-way audio.

States: `idle`, `connecting`, `registering`, `ready`, `disconnected`, `reconnecting`, `closed`.

Legacy callbacks are supported: `onOpen`, `onClose`, `onError`, `onCreate`, `onChange`, `onConnect`, `onDestroy`. `on(name, listener)` returns an unsubscribe function; `off(name, listener)` removes a listener explicitly. Call snapshots include line, number, direction, dates and hold/conference/forward flags.

## Options

| Option | Default | Purpose |
| --- | --- | --- |
| `wsURL` | `wss://lira.voip.com.ua:1887` | Historical endpoint; supply your deployment's endpoint. |
| `reConnect` | `true` | Reconnect after unexpected transport loss. |
| `callOut` | `''` | External-number mode instead of browser microphone. |
| `audioElement` | Created when needed | Existing remote-audio element. |
| `audioConstraints` | `true` | Microphone constraints. |
| `rtcConfiguration` | `{ iceServers: [] }` | Your ICE/STUN/TURN configuration. |
| `heartbeatTimeout` | `25000` | Maximum silence between signaling messages, in milliseconds. |
| `connectionTimeout` | `15000` | Transport/registration timeout, in milliseconds. |
| `iceGatheringTimeout` | `10000` | Maximum wait for ICE gathering, in milliseconds. |
| `reconnectMaxDelay` | `60000` | Maximum retry delay with exponential backoff and jitter. |
| `allowServerRedirect` | `false` | Allow trusted cross-origin PBX redirects. |
| `debug` | `false` | Mirror structured logs to the console. Log events remain available regardless. |
| `webSocketFactory` | Native WebSocket | Transport injection for tests or custom hosts. |

## Logs and credentials

Credentials remain in the live instance until `destroy()`; the library does not persist them to browser storage. Logs redact password, token, secret, authorization and SDP fields. They can still contain phone numbers, recording URLs and other application data. Raw WebRTC statistics may contain network addresses. Review diagnostics before sharing them.

## Compatibility

The implementation follows the original XPhone v1 JSON signaling protocol, including registration, invites, ringing, acceptance, hold, conference, transfer, DTMF, SDP and reconnects. One shared media connection is used; conference mixing is server-side.

Modern `addTrack`/`ontrack` and awaited SDP operations replace legacy media APIs. ICE gathering completes before the offer is sent because this signaling protocol has no separate candidate messages.

Intentional differences from v1:

- `close()` remains closed; `close(false)` explicitly requests reconnection.
- `accepted` and `byed` do not echo redundant acceptance/hang-up commands.
- Malformed messages and stale lines do not prevent subsequent message handling.
- Reconnection clears local calls and media; interrupted calls are not automatically restored.
- Returned calls are snapshots, not mutable internal call instances.

## Development

Node.js 20 or newer is required for development commands. There are no dependencies to install.

```sh
npm test
npm run build
# Or run both:
npm run check
```

`src/xphone.js` is the implementation; `src/xphone.d.ts` contains declarations. The build generates only `dist/xphone.js`. Commit the source, declarations, generated browser bundle, build script, automated library tests, README, package metadata, and license.

Automated tests use fake WebSocket and WebRTC implementations to verify signaling and media lifecycle behavior. They do not establish live PBX interoperability, NAT traversal, browser compatibility, or audible two-way audio. Live acceptance testing remains required.

## License and attribution

MIT. See `LICENSE`. Protocol reference: [romangit/xphone](https://github.com/romangit/xphone), version 1.0.5, commit `fa2ebf6816e43b6dd0c2941fef766e2205a2f406`. Original project author: Roman Ovsyannikov. The upstream package declares the MIT license.
