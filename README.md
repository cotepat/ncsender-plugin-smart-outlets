# Smart Outlets for ncSender

Switches smart plugs from ncSender: dust collection with the spindle, a shop vac with the coolant codes,
a compressor, a light, a vacuum table. No IoT relay needed.

<img src="docs/screenshots/outlets.png" alt="The Smart Outlets window" width="760" />

## What it does

- **Follows your G-code.** Spindle (M3/M4, M5), flood (M8, M9), mist (M7, M9), or codes of your own
  such as `M64 P0`.
- **Goes off when the cut is done.** ncSender sends a program ahead of the machine, so the plugin waits
  until the machine really gets there before switching off.
- **Keeps running afterwards**, up to 10 minutes, to clear the last of the dust.
- **Reacts to a job**: choose what each outlet does when a job pauses, resumes or ends. A stopped job
  counts as ended.
- **Compares your outlets** on one timeline of a job, so you see at a glance when each one runs.
- **Shows what each outlet is really doing**, and what last switched it.
- **Stays at home.** Plugs are switched over your own network, without a cloud.

## Which plugs

| Plug | Account needed | Checked on |
|---|---|---|
| **Shelly**, all generations | None | Simulated plugs only |
| **Tasmota** | None | Simulated plugs only |
| **Meross** | Once, to get the key its plugs ask for | A real mss120b, outside ncSender; simulated plugs in ncSender |
| **Anything with a web address** for on and off (ESPHome, a relay board, a home server) | None | Simulated |

If yours works, or doesn't, please [say so](https://github.com/cotepat/ncsender-plugin-smart-outlets/issues).

Not supported: plugs protected by a password (Shelly, Tasmota), and Kasa, Tapo and Tuya / Smart Life,
which don't use plain web requests.

## Install

1. Download the ZIP from [Releases](https://github.com/cotepat/ncsender-plugin-smart-outlets/releases).
2. In ncSender: **Settings → Plugin Manager → Install from a ZIP file**.
3. Open it from the **Plugins** tab, under **Smart Outlets**.

Needs ncSender 2.0.225 or newer. The switch on the main screen needs 2.0.246 or newer.

## Set up

<img src="docs/screenshots/setup.png" alt="The setup steps" width="760" />

1. **Find your plugs**, or add one by its address.
2. **Sign in to Meross**, only if you have Meross plugs.
3. **Pick the outlets** for your machine. The others stay out of ncSender.

Then click an outlet and choose what it follows. Reserve each plug's address in your router, so it
doesn't change.

### Another kind of plug

Give it an address that switches it on and one that switches it off. With an address that says its state,
ncSender also shows what it is doing. For ESPHome with `web_server`:

| Field | Value |
|---|---|
| Switches it on | `http://192.168.1.50/switch/relay/turn_on` |
| Switches it off | `http://192.168.1.50/switch/relay/turn_off` |
| Says its state | `http://192.168.1.50/switch/relay` |
| On when the answer contains | `"state":"ON"` |
| Switch it with | POST |

Only addresses on a home network are called (`10.…`, `172.16.…` to `172.31.…`, `192.168.…`).

## If something doesn't work

- **No plug found:** the plug and the computer must be on the same network. Check the first three numbers
  of the address.
- **Another plug answers at this address:** its address changed. Find your plugs again.
- **The plug refused the key** (Meross): sign in again. The key changes with your Meross password.
- **An outlet stays on after M5:** it waits for the machine to finish its moves, then for the time set in
  "Keep running afterwards".

## Your Meross account

The password is used once, sent only to Meross, and never saved. The key is saved on the computer that
runs ncSender, outside the settings that other devices on your network can read.

## Safety

A smart plug is a convenience, not a safety device. Don't use it as an emergency stop, or for anything
that must be off for you to be safe. Check that the plug is rated for the motor you connect to it.

---

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/kilroy/mark-on-dark.svg">
  <img src="docs/kilroy/mark-on-light.svg" alt="Kilroy looking over a wall" width="110">
</picture>

Smart Outlets, by Kilroy. Not affiliated with Shelly, Tasmota or Meross.
