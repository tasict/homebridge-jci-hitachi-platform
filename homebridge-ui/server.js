'use strict';

const fs = require('fs');
const path = require('path');
const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');

// Reuse the compiled HTTP/auth layer of the plugin. Fetching the device list only
// needs Cognito login + GetAllDevice (plain HTTPS) - no MQTT connection.
const { JciHitachiAWSCognitoConnection, GetAllDevice, isBadCredentialsError } = require('../dist/jci-hitachi-connections');
const JciHitachiPlatformLogger = require('../dist/logger').default;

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
}

(() => new JciHitachiUiServer())();
