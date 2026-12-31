'use strict';

const fs = require('fs');
const path = require('path');
const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');

// Reuse the compiled HTTP/auth layer of the plugin. Fetching the device list only
// needs Cognito login + GetAllDevice (plain HTTPS) - no MQTT connection.
const { JciHitachiAWSCognitoConnection, GetAllDevice, isBadCredentialsError } = require('../dist/jci-hitachi-connections');
const JciHitachiPlatformLogger = require('../dist/logger').default;
const { MATTER_MIN_HOMEBRIDGE_VERSION, PLATFORM_NAME, PLUGIN_NAME } = require('../dist/settings');

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// Whether a bridge publishes accessories over Matter, by Homebridge's own rules.
const isMatterOn = (matter) => Boolean(matter) && matter.enabled !== false && !matter.externalsOnly;

const isAtLeast = (version, minimum) => {
    const [a, b] = [version, minimum].map((text) => text.split('-')[0].split('.').map(Number));
    const index = b.findIndex((part, i) => part !== a[i]);
    return index < 0 || a[index] > b[index];
};

// Errors carry a `code` that the settings page translates into the Homebridge UI
// language; the English message is only a fallback.
function toRequestError(e, code, message) {
    // No response at all: DNS, connection refused, timeout...
    if (e && e.isAxiosError && !e.response) {
        return new RequestError(`Could not reach AirCloud Home: ${e.message}`, { status: 502, code: 'network', detail: e.message });
    }
    const detail = (e && e.response && e.response.data && e.response.data.message) || (e && e.message) || String(e);
    return new RequestError(`${message}: ${detail}`, { status: 502, code: code, detail: detail });
}

class JciHitachiUiServer extends HomebridgePluginUiServer {

    constructor() {
        super();

        this.log = new JciHitachiPlatformLogger(undefined, false);

        // Cached Cognito tokens so reopening the settings page does not need a fresh
        // password login every time. Same sensitivity level as the plaintext password
        // that already lives in config.json.
        this.tokenCachePath = path.join(this.homebridgeStoragePath, '.jci-hitachi-ui-token.json');

        this.onRequest('/devices', this.handleGetDevices.bind(this));
        this.onRequest('/matter', this.handleGetMatter.bind(this));

        this.ready();
    }

    loadCachedTokens(email) {
        try {
            const cache = JSON.parse(fs.readFileSync(this.tokenCachePath, 'utf8'));
            if (cache && cache.email === email && cache.tokens && cache.tokens.refresh_token) {
                return cache.tokens;
            }
        } catch (e) {
            // Missing or unreadable cache simply means a fresh login.
        }
        return undefined;
    }

    saveCachedTokens(email, tokens) {
        try {
            fs.writeFileSync(
                this.tokenCachePath,
                JSON.stringify({ email: email, tokens: tokens, savedAt: new Date().toISOString() }),
                { mode: 0o600 },
            );
        } catch (e) {
            // Not fatal: the device list still works, only the token won't be remembered.
        }
    }

    async handleGetDevices(payload) {

        const email = ((payload && payload.email) || '').trim();
        const password = (payload && payload.password) || '';

        if (!email) {
            throw new RequestError('Enter your email first.', { status: 400, code: 'emailRequired' });
        }

        let tokens;
        let usedCachedToken = false;

        // 1. Try the remembered refresh token first (REFRESH_TOKEN_AUTH), unless the
        // email or password was just edited: the token would load the list even with a
        // wrong password, and the plugin itself would then fail to sign in.
        const cachedTokens = payload && payload.checkPassword ? undefined : this.loadCachedTokens(email);
        if (cachedTokens) {
            try {
                tokens = await (new JciHitachiAWSCognitoConnection(email, '', cachedTokens, this.log)).login(true);
                usedCachedToken = !!tokens;
            } catch (e) {
                tokens = undefined;
            }
        }

        // 2. Fall back to a password login.
        if (!tokens) {
            if (!password) {
                throw cachedTokens
                    ? new RequestError('The saved login has expired. Enter your password and reload the list.', { status: 401, code: 'tokenExpired' })
                    : new RequestError('Enter your password first.', { status: 400, code: 'passwordRequired' });
            }
            try {
                tokens = await (new JciHitachiAWSCognitoConnection(email, password, undefined, this.log)).login(false);
            } catch (e) {
                if (isBadCredentialsError(e)) {
                    throw new RequestError('Sign-in failed. Check your email and password.', { status: 401, code: 'loginRejected' });
                }
                throw toRequestError(e, 'loginFailed', 'Sign-in failed');
            }
        }

        if (!tokens) {
            throw new RequestError('Sign-in failed. Check your email and password.', { status: 401, code: 'loginRejected' });
        }

        this.saveCachedTokens(email, tokens);

        let thingDict;
        try {
            thingDict = await (new GetAllDevice(tokens, this.log)).get_data();
        } catch (e) {
            throw toRequestError(e, 'deviceListFailed', 'Could not load the device list');
        }

        const things = thingDict.getAllThings();
        const devices = Object.keys(things).map((thingName) => ({
            thingName: thingName,
            name: things[thingName].CustomDeviceName,
            deviceType: things[thingName].DeviceType,
        }));

        return { devices: devices, usedCachedToken: usedCachedToken };
    }

    /**
     * How things stand with Matter since the last start of Homebridge: whether it can run
     * here, which units are published over HomeKit and over Matter, and the pairing code of
     * the bridge the plugin runs on. Every accessory is behind that bridge, so there is one
     * code for all of them. Anything that isn't there yet counts as none; `homeKitUnits` is
     * null when it couldn't be read, so the page doesn't take the units for new ones.
     */
    async handleGetMatter() {

        const version = this.findHomebridgeVersion();
        const status = {
            homebridgeVersion: version,
            minimumVersion: MATTER_MIN_HOMEBRIDGE_VERSION,
            isTooOld: version !== undefined && !isAtLeast(version, MATTER_MIN_HOMEBRIDGE_VERSION),
            isMainBridgeOn: false,
            homeKitUnits: null,
            matterUnits: [],
            matterAccessories: 0,
            pairing: null,
        };

        let config;
        try {
            config = readJson(this.homebridgeConfigPath);
        } catch (e) {
            return status;
        }

        status.isMainBridgeOn = isMatterOn(config.bridge && config.bridge.matter);

        const platform = (config.platforms || []).find((entry) => entry && entry.platform === PLATFORM_NAME);
        const childBridge = platform && platform._bridge;
        const username = String(((childBridge || config.bridge) || {}).username || '').replace(/:/g, '').toUpperCase();

        const readOwnAccessories = (...file) => {
            try {
                return readJson(path.join(this.homebridgeStoragePath, ...file))
                    .filter((accessory) => accessory && accessory.plugin === PLUGIN_NAME && accessory.context);
            } catch (e) {
                return e.code === 'ENOENT' ? [] : null;
            }
        };

        const homeKitAccessories = readOwnAccessories('accessories', childBridge ? `cachedAccessories.${username}` : 'cachedAccessories');
        status.homeKitUnits = homeKitAccessories && homeKitAccessories
            .map(({ context }) => context.device && context.device.thingObject && context.device.thingObject.ThingName)
            .filter(Boolean);

        const matterAccessories = readOwnAccessories('matter', username, 'accessories.json') || [];
        status.matterAccessories = matterAccessories.length;
        status.matterUnits = matterAccessories.filter(({ context }) => !context.role).map(({ context }) => context.thingName);

        try {
            const { qrCode, manualPairingCode, commissioned } = readJson(
                path.join(this.homebridgeStoragePath, 'matter', username, 'commissioning.json'));
            status.pairing = {
                code: manualPairingCode,
                isPaired: Boolean(commissioned),
                qrSvg: await this.renderQrCode(qrCode),
            };
        } catch (e) {
            // Created at the first start with Matter on.
        }

        return status;
    }

    // Undefined when it can't be found, e.g. in an unusual installation.
    findHomebridgeVersion() {
        const candidates = [
            path.join(this.homebridgeStoragePath, 'node_modules', 'homebridge'),
            // Installed next to the plugin.
            path.join(__dirname, '..', '..', 'homebridge'),
        ];
        for (const candidate of candidates) {
            try {
                const { version } = readJson(path.join(candidate, 'package.json'));
                if (/^\d+\.\d+\.\d+/.test(version)) {
                    return version;
                }
            } catch (e) {
                // Not installed there.
            }
        }
        return undefined;
    }

    // Loaded only here: without the package the page still has the devices and the numeric code.
    async renderQrCode(text) {
        try {
            return await require('qrcode').toString(text, { type: 'svg', margin: 1 });
        } catch (e) {
            return null;
        }
    }
}

(() => new JciHitachiUiServer())();
