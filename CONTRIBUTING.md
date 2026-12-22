# Contributing

- `commands.js` is the engine, run by ncSender itself. `config.html` is the window. `tests/` runs the engine
  with fake plugs and a fake clock.
- **A new brand** is one entry in `DRIVERS` in `commands.js` (`find`, `read`, `set`), its name in `KIND` in
  `config.html`, its place in `whoIs`, and a fake plug in the tests. A hub (many devices
  behind one address) also has `hub`, `connect` and `list`.
- Before a pull request: `npm test`, then `npm run build` and install the ZIP in ncSender.
- To release: set the version in `manifest.json` and `package.json`, write `latest_release.md`, then push a tag
  `v<version>`.
- In a bug report, say which plug and firmware, and your ncSender version. Never paste a key or a password.
