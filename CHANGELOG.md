# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.9.0] - 2026-12-31

### Added

- Matter support (beta): air conditioners can be published over Matter, for the Home app and other apps that support Matter, instead of or next to HomeKit. It includes fan speed, humidity, air quality, the frost wash notification and the 快速運轉, 凍結洗淨 and 自動凍結洗淨 switches, each as an accessory of its own. Requires Homebridge 2.5.1 or later; without it everything stays on HomeKit.
- A Matter switch in the settings page. It keeps the HomeKit accessories until you finish the move, shows the next step and the pairing code, and turns Matter on for the plugin's child bridge. Each air conditioner can also be set to HomeKit, both or Matter on its own.
- The settings page warns when there are appliances on the account that can't be published over Matter, and names them.
- `protocol` option, for all air conditioners or per device in `devices`.

## [1.8.0] - 2026-12-26

### Added

- Node.js 26 support. Homebridge no longer warns that the plugin doesn't support the installed Node.js version.
- The settings page explains what went wrong when the device list can't be loaded (wrong email or password, no internet connection, missing password) and keeps the message on the page. After you edit the email or password, reloading the list signs in with them, so a typo shows up before you save.

### Changed

- Node.js 22.12 or later, 24 or 26 is now required. Node.js 18 and 20 are end-of-life, and the current `@homebridge/plugin-ui-utils` no longer supports them.
- Updated all dependencies. `aws-iot-device-sdk-v2` is replaced by `aws-crt`, the part of it the plugin uses, which removes the vulnerable `uuid` version it depends on ([GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq)); `npm audit` reports no known vulnerabilities.
- When the plugin isn't connected to the cloud, changing something in the Home app now fails visibly instead of being silently lost.
- Settings page: a reminder above the Save button shows when there are unsaved changes, Enter in the account fields reloads the device list, the page stays usable while the list loads, device IDs are shortened, and the text fields follow the dark theme.
- `debugMode` now works without starting Homebridge itself in debug mode, and its output no longer contains the account's email, the home's coordinates or the Wi-Fi name.
- Clearer log messages: a routine reconnect is no longer reported as a server problem, and a rejected email or password is named as such.

### Fixed

- 凍結洗淨通知 is now pushed to HomeKit as soon as the unit asks for a frost wash. Until now it only changed when the Home app was opened, so notifications could be late or missing.
- Fan speed changes made with the remote or the vendor app are pushed to HomeKit as well.
- Fan speeds a unit doesn't have select its highest speed instead of being sent to the unit as they are.
- A unit that is off no longer reports that it is heating or cooling.
- Names given to the switches and the 凍結洗淨通知 sensor in the Home app are no longer reset on every restart.
- After a restart or reconnect, accessories keep their last known state instead of briefly showing off and 0°.
- The plugin could stop reconnecting until Homebridge was restarted when a request to the cloud never got an answer, and a status poll could interrupt a login that was in progress.
- An empty device list from the cloud no longer removes every air conditioner, with its rooms and automations, from HomeKit.
- The 快速運轉, 凍結洗淨 and 自動凍結洗淨 switches are removed when the plugin no longer signs in with the host account; they stayed behind without doing anything.
- Accessories are registered under the plugin's real name, so Homebridge no longer warns about an unknown plugin when a unit is added.

## [1.7.1] - 2026-10-23

### Fixed

- The settings page treated every air conditioner as unsupported, so 1.7.0 showed no HomeKit switch or frost wash / humidity / air quality tags for any unit (and older versions labeled air conditioners 外掛尚未支援). The cloud's device list reports the device type as text, which the page compared against a number; the type is now read as a number everywhere.

## [1.7.0] - 2026-10-23

### Added

- The frost wash, humidity and air quality options can now be set per device: each air conditioner in the settings page's device list has its own tags, plus an *All air conditioners* row that changes every unit at once. They are stored in a new `devices` list; the top-level `show*` options remain the default for devices without their own setting, so 1.6.0 configurations keep working.
- The settings page is available in English, Traditional Chinese and Japanese and follows the language of the Homebridge UI.

### Changed

- The device list and the 在「家庭」App 顯示 card are merged into one Devices card: a switch per device replaces the 略過 (skip) checkbox, with that device's tags below it.

## [1.6.0] - 2026-10-23

### Added

- Choose what each air conditioner shows in the Home app ([#12](https://github.com/tasict/homebridge-jci-hitachi-platform/issues/12)): the frost wash sensor and switches (`showFrostWash`), the humidity sensor (`showHumiditySensor`) and the air quality sensor (`showAirQualitySensor`) can each be turned off from the new 在「家庭」App 顯示 section of the settings page. All stay on by default; hiding frost wash also stops the automatic frost wash.

### Changed

- Updated dependencies: `aws-iot-device-sdk-v2` 1.28, `axios` 1.20 and `@homebridge/plugin-ui-utils` 2.2.6; the plugin is now built against Homebridge 2.4 types with TypeScript 6.0, and linted with ESLint 10 (flat config).

### Removed

- Unused or replaceable dependencies `uuid`, `util`, `tslog` and `@aws-sdk/util-utf8-browser` (no longer maintained); the plugin now relies on Node's built-ins for these.

## [1.5.0] - 2026-09-25

### Added

- 自動凍結洗淨 (Auto Frost Wash) switch on every air conditioner (host account only). While it is on, a frost wash starts automatically once the unit has been off for 5 minutes and reports that cleaning is recommended; switching the unit back on within those 5 minutes cancels it. Each unit has its own switch, and its state survives restarts.
- Project website in English, Traditional Chinese and Japanese: [tasict.github.io/homebridge-jci-hitachi-platform](https://tasict.github.io/homebridge-jci-hitachi-platform/). It is now the plugin's homepage in the Homebridge UI.
- You can now support the plugin by buying me a boba (paid by card, no PayPal account needed) as well as with PayPal: from the bottom of the plugin settings, the donate link in the Homebridge UI, the README or GitHub's Sponsor button.

### Changed

- `autoCleanWhenPowerOff` now sets the initial state of the new 自動凍結洗淨 switches, and the automatic wash waits 5 minutes after power-off instead of starting right away.
- The settings page now shows every option itself, in task order: account, device list, then the rarely used options under 進階 (Advanced).
- Upgraded TypeScript to 5.9 and migrated to typescript-eslint v8.
- Rewrote the README: feature overview, supported devices, HomeKit service mapping (including the fan speed steps and host-only switches), full configuration reference and expanded troubleshooting; fixed repository links that pointed to the wrong repo name.

### Removed

- The npm package no longer contains the development test script (`dist/test.*`); it now ships only what the plugin needs to run, plus the changelog.
- `docs/dual-account-setup.md`, which described a different vendor's app.

## [1.4.0] - 2026-07-07

### Added

- Settings UI (`homebridge-ui`) with a device list, so devices can be reviewed and managed from the Homebridge config UI.
- `ignoredDevices` option to exclude specific devices from being exposed to HomeKit.
- The settings UI remembers the login token, so reopening the device list doesn't need a fresh password login every time.
- `autoCleanWhenPowerOff` option to automatically trigger frost wash (凍結洗淨) when the air conditioner is powered off.

### Changed

- Reconnects now reuse the Cognito refresh token instead of performing a full password login each time.

### Fixed

- Login deadlock when the MQTT websocket upgrade keeps failing, which could leave the plugin stuck and unable to retry.
- Credentials no longer leak into log output.
- Accessory handlers (refresh timers, event listeners) are now disposed when devices are removed or ignored.
- The device's supported temperature range from the registration payload is now applied to the HomeKit thermostat characteristics.
- Build error: added `warn()` to `JciHitachiPlatformLogger`.

## [1.3.1] - 2026-07-03

### Fixed

- Repeated device discovery loop triggered by unsupported devices ([#11](https://github.com/tasict/homebridge-jci-hitachi-platform/issues/11)).
- Build error: fall back to `INACTIVE` when `CurrentHeaterCoolerState` is null.

## [1.3.0] - 2026-06-30

### Changed

- Reworked AWS reconnection handling: reconnection is now owned by the platform with a single capped exponential backoff timer that never permanently gives up, so the plugin self-heals after cloud maintenance outages.
- Split the cloud client into modules (`jci-hitachi-connections`, `jci-hitachi-models`, `jci-hitachi-constants`) for maintainability.
- Updated README.

## [1.2.7] - 2025-01-03

### Fixed

- `engines.node` in `package.json` was not compatible with Node 22.

## [1.2.6] - 2025-01-03

- Maintenance release, no functional changes.

## [1.2.5] - 2024-12-30

- Maintenance release, no functional changes.

## [1.2.4] - 2024-09-04

### Added

- Homebridge v2 support: `engines` now accepts `homebridge ^1.6.0 || ^2.0.0-beta.0` and `node ^18.20.4 || ^20.15.1`.

### Changed

- Dependency updates.

## [1.2.3] - 2024-02-27

### Fixed

- MQTT client state was not fully reset after a disconnect, which could prevent reconnection.

Note: version 1.2.2 was skipped.

## [1.2.1] - 2024-02-16

### Fixed

- AWS IoT reconnecting issue.

## [1.2.0] - 2024-02-13

### Changed

- Device status updates now detect a disconnected AWS IoT client and trigger a re-login instead of failing silently.
- Login failures are now logged with the server response.
- Dependency updates (`aws-iot-device-sdk-v2` 1.19.1, `axios` 1.6.7).

## [1.0.14] - 2024-01-25

Note: the version number was reset below the earlier 1.1.x releases; 1.0.14 is newer than 1.1.3.

### Fixed

- Login issue.
- Timeout issue: the session is now logged out and the MQTT client reset after a timeout.

## [1.1.3] - 2024-01-07

### Changed

- Minor code cleanup in the climate accessory.

## [1.1.2] - 2024-01-07

- Maintenance release, no functional changes.

## [1.1.1] - 2024-01-03

### Fixed

- Connection failed issue: the disconnect callback is now fired so reconnection gets triggered.

## [1.1.0] - 2023-12-31

### Fixed

- MQTT client ID and subscribed topics.

## [1.0.10] - 2023-12-28

### Changed

- Dependency updates.

## [1.0.9] - 2023-11-27

### Changed

- Increased connection stability: disconnects now notify the platform callback instead of throwing.

## [1.0.8] - 2023-11-27

First tagged release.

### Added

- Initial release of the plugin: HomeKit support for Jci Hitachi air conditioners via the AWS cloud backend (Cognito auth + IoT Core MQTT), with heater/cooler, humidity and air quality services.

### Fixed

- Connection issue from the initial version.

[Unreleased]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.9.0...HEAD
[1.9.0]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.3.1...v1.4.0
[1.3.1]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.2.7...v1.3.0
[1.2.7]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.2.6...v1.2.7
[1.2.6]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.2.5...v1.2.6
[1.2.5]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.2.4...v1.2.5
[1.2.4]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.2.3...v1.2.4
[1.2.3]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.2.1...v1.2.3
[1.2.1]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.0.14...v1.2.0
[1.0.14]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.1.3...v1.0.14
[1.1.3]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.1.2...v1.1.3
[1.1.2]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.0.10...v1.1.0
[1.0.10]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.0.9...v1.0.10
[1.0.9]: https://github.com/tasict/homebridge-jci-hitachi-platform/compare/v1.0.8...v1.0.9
[1.0.8]: https://github.com/tasict/homebridge-jci-hitachi-platform/releases/tag/v1.0.8
