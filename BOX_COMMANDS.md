# Changing a box from digitalpool.com

A venue's **Devices** tab can change the overlay on a DUOCAST camera. This is the contract
between the box (`boxCommands.js`, `boxSignal.js`, `boxHeartbeat.js`) and DigitalPool
(digitalpool-antd `functions/lib/duocastBoxCommands.js`, callable `duocastBoxSettings`).

## How a change reaches the box

Nothing can dial in to a box, so the box collects its changes.

1. Someone picks an overlay. `duocastBoxSettings` checks they are a DigitalPool admin, the
   venue's owner, or an active manager who is not a tournament director. It signs the change
   and leaves it at `duocastBoxes/commands/<mac>/c<camera>` in the Realtime Database (no client
   can read it). A newer change for the same camera replaces an older one.
2. It writes a time to `duocastBoxSignal/<mac>`. The box holds that one value open as an event
   stream (`boxSignal.js`) and sends a heartbeat when it changes. This only makes it quick: with
   no stream, the change goes with the next ordinary heartbeat (2 minutes).
3. The heartbeat's answer carries `commands: ["<jws>", …]`.
4. The box checks each one, carries it out, and a second later sends another heartbeat with
   `results: [{ id, ok, error? }]` and the overlay each camera has now.

A change waits 24 hours for a box that is off.

## The command

A compact JWS, EdDSA over Ed25519, signed with the Bluetooth grant key
(`DEVICE_GRANT_KEY`; public half in `ble/grant-keys.json`, see BLUETOOTH_ONBOARDING.md §7.2).

```json
{ "alg": "EdDSA", "typ": "dp-device-command", "kid": "2026-12" }
{ "v": 1, "jti": "<uuid>", "seq": 1798833600000, "iat": 1798833600, "exp": 1798920000,
  "mac": "e0:51:d8:21:b1:b5", "venueId": 40611, "by": "user 12",
  "cmd": "overlay.set", "args": { "camera": 1, "id": "306" } }
```

The box refuses it unless all of these hold: the signature verifies and `typ` is
`dp-device-command` (a Bluetooth grant is not a command); `mac` is this box; `venueId` is the
venue it is registered to now; `exp` has not passed (skipped while the clock is not
NTP-synced); `seq` is later than the last one carried out for that camera
(`box-commands.json`); and `cmd` is in the `handlers` list in `server.js`.

The signature is what makes this safe. A heartbeat is authorised by MAC alone, which is not a
secret: someone who knows a MAC could read a waiting command or report a false result for it,
but cannot make one the box accepts.

## `overlay.set`

`args.id` is an overlay id from `listOverlays`, `none`, or `builtin:digitalpool`, the same as
BLE §6.15, and runs the same code. An account with no plan still streams the default overlay;
the box reports `forced: true` and the site says so.

## Adding a setting

Add a handler in `server.js`, and an action in `duocastBoxCommands.js` that checks the box
lists the command. Boxes report what they understand as `heartbeat.commands`, so the site can
tell a box that is too old. A handler's arguments arrive signed but still need validating.
`args.camera` (1 or 2) is required by the box.
