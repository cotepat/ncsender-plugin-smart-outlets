# Smart Outlets v1.1.0

First public release. Needs ncSender 2.0.225 or newer.

- Switches smart plugs with the spindle, flood, mist, or your own G-code; off waits for the end of the cut
- Works with Shelly, Tasmota, Meross, Philips Hue, Belkin WeMo, HomeWizard, Refoss, and anything with a web address, over your own network
- **Home Assistant:** also switches what it can switch, including Kasa, Tapo, Tuya, Zigbee and Z-Wave plugs. It needs an access token, and nothing to install in Home Assistant
- Mix brands freely, and compare all your outlets on one timeline of a job
- Choose what happens when a job pauses, resumes or ends, and how long an outlet keeps running
- Live state, and what last switched each outlet

**What it contacts:** the plugs, Home Assistant or Hue bridge you add, on your own network. "Find my plugs" asks every address of that network once, when you click it. If you have Meross plugs, you sign in to Meross once to get the key they ask for; the password isn't kept.

**Tried on:** Meross on a CNC, and a real Home Assistant with virtual devices. The other brands have been tried on simulated devices only. Please report what works and what doesn't.
