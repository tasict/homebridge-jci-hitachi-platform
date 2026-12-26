import JciHitachiPlatformLogger from './logger';
import axios from 'axios';
import { mqtt5, auth, iot } from 'aws-crt';
import { once } from 'events';
import { AWS_MQTT_ENDPOINT, AWS_REGION, QOS } from './jci-hitachi-constants';
import {
    JciHitachiAWSCognitoConnection,
    GetUser,
    GetCredentials,
    GetAllDevice,
    isBadCredentialsError,
} from './jci-hitachi-connections';
import {
    AWSCredentials,
    AWSIdentity,
    AWSThingDictionary,
    AWSThings,
    AWSTokens,
    NotifyCallback,
} from './jci-hitachi-models';

// How long Login() waits for the MQTT connection to be established before
// giving up and letting the platform's backoff retry with fresh credentials.
const MQTT_CONNECT_TIMEOUT = 30 * 1000;

// Upper bound for MQTT teardown steps (unsubscribe/stop) during Logout().
const MQTT_TEARDOWN_TIMEOUT = 5 * 1000;

// Upper bound for the broker to acknowledge the subscription during Login().
const MQTT_SUBSCRIBE_TIMEOUT = 15 * 1000;

// Upper bound for a control command. HAP gives up on a write after 9 s, so report the
// failure before that instead of letting the accessory time out.
const COMMAND_TIMEOUT = 8 * 1000;

// Fields left out of the debug log: users attach these logs to public issues.
const PRIVATE_FIELDS = ['GeoLoc', 'WiFiSSID'];

function toLogString(payload: unknown): string {
    return JSON.stringify(payload, (key, value) => PRIVATE_FIELDS.includes(key) ? undefined : value);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

function generateRandomHex(length: number): string {
    const characters = 'abcdef0123456789';
    let result = '';
    for (let i = 0; i < length; i++) {
        const randomIndex = Math.floor(Math.random() * characters.length);
        result += characters[randomIndex];
    }
    return result;
}

export default class JciHitachiAWSAPI {

    email: string;
    password: string;
    log: JciHitachiPlatformLogger;

    mqttclient: mqtt5.Mqtt5Client|undefined;

    aws_tokens: AWSTokens|undefined;
    aws_credentials: AWSCredentials|undefined;
    aws_identity: AWSIdentity|undefined;
    aws_thing_dict: AWSThingDictionary|undefined;
    task_id = 0;
    is_host = false;
    last_received_time = 0;

    callback: NotifyCallback|undefined;

    isConnected = false;
    isLoginFailed = false;
    isLoggingIn = false;

    constructor(email: string, password: string, log: JciHitachiPlatformLogger) {
        this.email = email;
        this.password = password;
        this.log = log;
    }

    setCallback(callback: NotifyCallback) {
        this.callback = callback;
    }

    public async Login(): Promise<boolean> {

        // Many callers (the platform retry timer, every accessory's refresh interval and
        // the MQTT stale-connection check) can ask to log in at the same time. Coalesce
        // them into a single attempt, otherwise concurrent logins fight each other and
        // the plugin ends up in a connect/disconnect storm.
        if (this.isLoggingIn) {
            this.log.debug('Login already in progress; skipping duplicate request.');
            return this.isConnected;
        }

        this.isLoggingIn = true;

        try {

            await this.Logout();

            // Reset before a fresh attempt so a previous transient failure (e.g. a TLS
            // negotiation error or a cloud-maintenance outage) does not stick forever.
            this.isLoginFailed = false;

            // Prefer the refresh token from a previous session: reconnects happen every
            // 30 s - 10 min during an outage, and hammering Cognito with password logins
            // risks throttling/lockout. Fall back to a password login when the refresh
            // token is missing, expired or revoked.
            if (this.aws_tokens?.refresh_token) {
                try {
                    this.aws_tokens = await (new JciHitachiAWSCognitoConnection(this.email, this.password, this.aws_tokens, this.log)).login(true);
                } catch (e) {
                    this.log.debug(`Refresh-token login failed, falling back to a password login: ${e}`);
                    this.aws_tokens = undefined;
                }
            }

            if (!this.aws_tokens) {
                try {
                    this.aws_tokens = await (new JciHitachiAWSCognitoConnection(this.email, this.password, undefined, this.log)).login(false);
                } catch (e) {
                    if (isBadCredentialsError(e)) {
                        this.log.error('AirCloud Home rejected the email or password. Check them in the plugin settings, '
                            + 'and make sure you can sign in to the AirCloud Home app and have accepted its latest terms.');
                    }
                    throw e;
                }
            }

            if (!this.aws_tokens) {
                this.log.info('Login failed');
                return false;
            }

            this.aws_identity = await (new GetUser(this.email, this.password, this.aws_tokens, this.log)).get_data();
            this.aws_thing_dict = await (new GetAllDevice(this.aws_tokens, this.log)).get_data();

            if (this.aws_identity) {

                this.aws_credentials = await (new GetCredentials(this.email, this.password, this.aws_tokens, this.log)).get_data(this.aws_identity);

                this.is_host = this.aws_identity.identity_id === this.aws_identity.host_identity_id;

                // Never dump aws_identity: its attributes include the account's email.
                this.log.debug(`identity_id: ${this.aws_identity.identity_id} host_identity_id: `
                    + `${this.aws_identity.host_identity_id} is_host: ${this.is_host}`);

                if (this.aws_credentials && this.aws_identity.host_identity_id.length > 0) {
                    // Never dump `this` here: it contains the account password, the
                    // Cognito tokens and the AWS credentials, and debug logs routinely
                    // end up attached to GitHub issues.
                    this.mqttclient = this.createMQTTClient();
                }

                if (this.mqttclient) {

                    const connectionSuccess = once(this.mqttclient, 'connectionSuccess');
                    const connectionFailure = once(this.mqttclient, 'connectionFailure');

                    this.mqttclient.start();

                    // The mqtt5 client retries internally with the same static SigV4
                    // credentials, so a failed websocket upgrade (e.g.
                    // AWS_ERROR_HTTP_WEBSOCKET_UPGRADE_FAILURE with stale credentials)
                    // may never succeed. Awaiting connectionSuccess unconditionally used
                    // to hang Login() forever with the isLoggingIn mutex held, blocking
                    // every reconnect attempt until Homebridge was restarted. Race the
                    // outcome instead and fail the login, so the platform backoff
                    // retries with freshly fetched credentials.
                    const connected = await new Promise<boolean>((resolve) => {
                        const finish = (result: boolean) => {
                            clearTimeout(timer);
                            resolve(result);
                        };
                        const timer = setTimeout(() => {
                            this.log.error(`MQTT connection timed out after ${MQTT_CONNECT_TIMEOUT} ms.`);
                            finish(false);
                        }, MQTT_CONNECT_TIMEOUT);
                        connectionSuccess.then(() => finish(true), () => finish(false));
                        connectionFailure.then(() => finish(false), () => finish(false));
                    });

                    if (!connected) {
                        this.log.error('MQTT connection could not be established; aborting login.');
                        await this.Logout();
                        this.isLoginFailed = true;
                        return false;
                    }

                    const suback = await withTimeout(this.mqttclient.subscribe({
                        subscriptions: [
                            { qos: QOS, topicFilter: `${this.aws_identity.host_identity_id}/+/+/response` },
                        ],
                    }), MQTT_SUBSCRIBE_TIMEOUT, 'MQTT subscribe');

                    this.log.debug('Suback result: ' + JSON.stringify(suback));

                    await this.RefeshAWSThingDictionary('registration');
                    await this.RefeshAWSThingDictionary('status');

                    return true;
                }
            }

        } catch (e) {
            this.log.error(`Login Error: ${e}`);
            // Surface the real server response so login failures are diagnosable
            // (e.g. Cognito 400 NotAuthorized / unsupported account, see issue #10).
            if (axios.isAxiosError(e) && e.response) {
                this.log.error(`Login response (HTTP ${e.response.status}): ${JSON.stringify(e.response.data)}`);
            }
            this.isLoginFailed = true;
            // The failure may have come after the connection was made (e.g. while
            // subscribing); a client that never gets responses must not look connected.
            await this.Logout();
        } finally {
            this.isLoggingIn = false;
        }

        return false;
    }

    public async Logout(): Promise<boolean> {

        const client = this.mqttclient;
        const wasConnected = this.isConnected;

        this.isConnected = false;
        this.mqttclient = undefined;

        // 0 disables the stale-connection check until the next connection gets its first
        // response. Keeping the old timestamp would make the next RefeshDevice poll log
        // out again: in the middle of the following Login(), or right after it.
        this.last_received_time = 0;

        if (!client) {
            return true;
        }

        // Never await MQTT teardown unbounded: 'disconnection' only fires when the
        // client was actually connected, and the offline operation queue can park
        // unsubscribe/stop forever - a hung Logout() also hangs the Login() that
        // calls it, with the isLoggingIn mutex held (no reconnect ever runs again).
        if (wasConnected) {
            try {
                const unsuback = await withTimeout(client.unsubscribe({
                    topicFilters: [
                        `${this.aws_identity?.host_identity_id}/#`,
                    ],
                }), MQTT_TEARDOWN_TIMEOUT, 'MQTT unsubscribe');
                this.log.debug('Unsuback result: ' + JSON.stringify(unsuback));
            } catch (e) {
                this.log.debug(`Logout unsubscribe error: ${e}`);
            }
        }

        try {
            const stopped = once(client, 'stopped');
            client.stop();
            await withTimeout(stopped, MQTT_TEARDOWN_TIMEOUT, 'MQTT stop');
        } catch (e) {
            this.log.debug(`Logout stop error: ${e}`);
        }

        try {
            // Release the native client, otherwise an abandoned instance keeps
            // retrying its connection (and spamming failures) in the background.
            client.close();
        } catch (e) {
            this.log.debug(`Logout close error: ${e}`);
        }

        return true;
    }

    public get isHost(): boolean {
        return this.is_host;
    }

    public getDevices(): AWSThingDictionary|undefined {
        return this.aws_thing_dict;
    }

    public getDevice(thingName: string): AWSThings|undefined {
        return this.aws_thing_dict?.getDevice(thingName);
    }

    public async RefeshAWSThingDictionary(actionName = 'status') {

        if (!this.aws_thing_dict) {
            return;
        }

        for (const thingName in this.aws_thing_dict.getAllThings()) {
            this.publish(thingName, actionName);
        }
    }

    public async RefeshDevice(thingName: string): Promise<boolean> {

        if (this.last_received_time !== 0 && Math.ceil(Date.now() / 1000) - this.last_received_time > 600) {

            this.log.error('MQTT Connection Timeout');

            // Funnel through the platform's single backoff reconnect (via the callback)
            // instead of logging in here, so the stale path doesn't become a second,
            // competing reconnect (see issue #11).
            await this.Logout();

            if (this.callback) {
                this.callback(undefined);
            }

            return false;
        }

        if (this.aws_thing_dict?.hasThingName(thingName)) {
            return await this.publish(thingName, 'status');
        }

        return false;
    }

    public async GetDeviceStatus(thingName: string, status_name: string, need_refresh = false): Promise<Object|undefined> {

        if (need_refresh) {
            await this.RefeshDevice(thingName);
        }

        const device = this.aws_thing_dict?.getDevice(thingName);

        if (!device || device.statusPayload === undefined) {
            return undefined;
        }

        return device.statusPayload[status_name];
    }

    public async SetDeviceStatus(thingName: string, status_name: string, status_value: number): Promise<boolean> {

        const payload = {
            'Condition': {
                'ThingName': thingName,
                'Index': 0,
                'Geofencing': {
                    'Arrive': null,
                    'Leave': null,
                },
            },
            'TaskID': this.task_id++,
            'Timestamp': Math.ceil(Date.now() / 1000),
        };

        payload[status_name] = status_value;

        try {
            return await withTimeout(this.publish(thingName, 'control', payload), COMMAND_TIMEOUT, `${status_name} command`);
        } catch (e) {
            this.log.error(`${e}`);
            return false;
        }
    }

    protected handleMQTTMessage(topic: string, payload: any): void {

        try {

            const topic_parts = topic.split('/');
            const thingName = topic_parts[1];
            const actionName = topic_parts[2];
            const actionType = topic_parts[3];
            const payloadContent = payload ? JSON.parse(new TextDecoder().decode(payload)) : {};

            this.log.debug(`Received: ${topic} ${toLogString(payloadContent)}`);

            if (actionType !== 'response') {
                return;
            }

            if (this.aws_thing_dict === undefined) {
                return;
            }

            this.last_received_time = Math.ceil(Date.now() / 1000);

            if (this.getDevice(thingName)) {

                if (actionName === 'status') {

                    this.aws_thing_dict.updateDeviceStatusPayload(thingName, payloadContent);

                    if (this.callback) {
                        this.callback(this.getDevice(thingName));
                    }

                } else if (actionName === 'registration') {
                    this.aws_thing_dict.updateDeviceRegistrationPayload(thingName, payloadContent);
                } else if (actionName === 'control') {
                    this.RefeshDevice(thingName);
                }
            }

        } catch (e) {
            this.log.error(`MQTT Message Error: ${e}`);
        }
    }

    protected createMQTTClient(): mqtt5.Mqtt5Client {

        if (this.aws_credentials === undefined || this.aws_identity === undefined) {
            throw new Error('aws_credentials is undefined');
        }

        const wsConfig: iot.WebsocketSigv4Config = {
            credentialsProvider: auth.AwsCredentialsProvider.newStatic(this.aws_credentials.access_key_id, this.aws_credentials.secret_access_key, this.aws_credentials.session_token),
            region: AWS_REGION,
        };

        const builder: iot.AwsIotMqtt5ClientConfigBuilder = iot.AwsIotMqtt5ClientConfigBuilder.newWebsocketMqttBuilderWithSigv4Auth(
            AWS_MQTT_ENDPOINT,
            wsConfig,
        );

        const clientId = `${this.aws_identity.identity_id}_${generateRandomHex(16)}`;
        this.log.debug(`clientId: ${clientId}`);

        builder.withConnectProperties({ keepAliveIntervalSeconds: 120, clientId: `${clientId}` });

        const client: mqtt5.Mqtt5Client = new mqtt5.Mqtt5Client(builder.build());

        // Logout() lets go of the client before stopping it, so events from a client that
        // is no longer current are our own teardown. Acting on them would report an outage
        // and arm a reconnect on every restart and every login.
        const isCurrent = () => this.mqttclient === client;

        client.on('error', (error) => {
            if (!isCurrent()) {
                return;
            }
            this.log.error('Error event: ' + error.toString());
            this.isConnected = false;
            this.isLoginFailed = true;

            if (this.callback) {
                this.callback(undefined);
            }
        });

        client.on('messageReceived', (eventData: mqtt5.MessageReceivedEvent): void => {
            if (isCurrent()) {
                this.handleMQTTMessage(eventData.message.topicName, eventData.message.payload);
            }
        });

        client.on('attemptingConnect', () => {
            this.log.debug('Attempting Connect event');
        });

        client.on('connectionSuccess', (eventData: mqtt5.ConnectionSuccessEvent) => {
            if (!isCurrent()) {
                return;
            }
            this.log.debug('Connection Success event');
            this.log.debug('Connack: ' + JSON.stringify(eventData.connack));
            this.log.debug('Settings: ' + JSON.stringify(eventData.settings));
            this.isConnected = true;
        });

        client.on('connectionFailure', (eventData: mqtt5.ConnectionFailureEvent) => {
            if (!isCurrent()) {
                return;
            }

            this.log.error('Connection failure event: ' + eventData.error.toString());
            this.isConnected = false;
            this.isLoginFailed = true;

            if (this.callback) {
                this.callback(undefined);
            }
        });

        client.on('disconnection', (eventData: mqtt5.DisconnectionEvent) => {

            this.log.debug('Disconnection event: ' + eventData.error.toString());
            if (eventData.disconnect !== undefined) {
                this.log.debug('Disconnect packet: ' + JSON.stringify(eventData.disconnect));
            }

            if (!isCurrent()) {
                return;
            }

            this.isConnected = false;

            if (this.callback) {
                this.callback(undefined);
            }
        });

        client.on('stopped', () => {
            this.log.debug('Stopped event');
        });

        return client;
    }

    protected async publish(thingName: string, request: string, payload: Object|undefined = undefined): Promise<boolean> {

        const client = this.mqttclient;

        try {

            const defaultPayload = JSON.stringify({ 'Timestamp': Math.ceil(Date.now() / 1000) });

            if (client && this.isConnected) {

                const topic = `${this.aws_identity?.host_identity_id}/${thingName}`;

                await client.publish({
                    qos: QOS,
                    topicName: `${topic}/${request}/request`,
                    payload: payload ? JSON.stringify(payload) : defaultPayload,
                });

                this.log.debug(`${topic}/${request}/request ${payload ? JSON.stringify(payload) : defaultPayload}`);

                return true;
            }

        } catch (e) {
            // Stopping a client rejects its pending publishes. Those are not a reason to
            // tear down the client that replaced it.
            if (this.mqttclient !== client) {
                this.log.debug(`Publish on a closed connection: ${e}`);
                return false;
            }

            this.log.error(`Publish Error: ${e}`);
            this.Logout();

            if (this.callback) {
                this.callback(undefined);
            }
        }

        return false;
    }
}
