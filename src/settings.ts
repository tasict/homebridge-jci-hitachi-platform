// Name of the plugin (must match the `name` of the package.json).
export const PLUGIN_NAME = 'homebridge-jci-hitachi-platform';

// The platform the plugin creates (see config.json).
export const PLATFORM_NAME = 'JciHitachi Platform';

// Base delay before the first reconnect attempt. 30 sec.
export const LOGIN_RETRY_DELAY = 30 * 1000;

// Upper bound for the exponential reconnect backoff. We never stop retrying so the
// plugin can recover on its own once the cloud comes back from maintenance. 10 min.
export const MAX_LOGIN_RETRY_DELAY = 600 * 1000;

// 60 sec = 1 min
export const DEVICE_STATUS_REFRESH_INTERVAL = 60 * 1000;

// How long a device must stay off before the automatic 凍結洗淨 starts, so a unit
// switched straight back on never begins washing. 5 min.
export const AUTO_CLEAN_DELAY = 5 * 60 * 1000;

// First Homebridge release whose Matter bridge has everything the plugin publishes (every
// air quality level, PM2.5) and reports when a registration has finished.
export const MATTER_MIN_HOMEBRIDGE_VERSION = '2.5.1';

// The bridge's Matter server can still be starting right after launch, which refuses a
// registration, so it is repeated for a while. 10 x 3 sec.
export const MATTER_REGISTER_ATTEMPTS = 10;
export const MATTER_REGISTER_RETRY_DELAY = 3 * 1000;

// How long to wait for a unit's temperature range and fan speeds before publishing it over
// Matter, where they can't be changed until the next restart. 5 sec.
export const MATTER_REGISTRATION_PAYLOAD_TIMEOUT = 5 * 1000;

