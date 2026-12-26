import JciHitachiPlatformLogger from './logger';

export interface NotifyCallback {
    (thingName: AWSThings|undefined): void;
}

// Static device descriptor returned by GetAllDevice.
export interface AWSThingInfo {
    ThingName: string;
    CustomDeviceName: string;
    // GetAllDevice sends this as a string ("1"), unlike the MQTT payloads.
    DeviceType: number | string;
}

// Live device state pushed over MQTT on the `status` topic. All fields are optional
// because they only appear once the first status response has been received.
export interface AWSThingStatus {
    Switch?: number;
    Mode?: number;
    TemperatureSetting?: number;
    IndoorTemperature?: number;
    IndoorHumidity?: number;
    PM25?: number;
    FanSpeed?: number;
    QuickMode?: number;
    CleanNotification?: number;
    CleanSwitch?: number;
}

// Static device metadata pushed over MQTT on the `registration` topic.
export interface AWSThingRegistration {
    // Bitmask of the fan speeds the unit has: bit n set means FanSpeed n is valid.
    FanSpeed?: number;
    // Packed min/max: min = (value >> 8) & 255, max = value & 255.
    TemperatureSetting?: number;
    FirmwareVersion?: string;
    Model?: string;
}

// Range used until the registration payload arrives, or when it has no usable one.
const DEFAULT_TEMPERATURE_MIN = 16;
const DEFAULT_TEMPERATURE_MAX = 32;

// Highest FanSpeed value of the protocol (Express).
const MAX_FAN_SPEED = 6;

export class AWSTokens {
    access_token: string;
    id_token: string;
    refresh_token: string;
    expiration: number;

    constructor(access_token = '', id_token = '', refresh_token = '', expiration = 0) {
        this.access_token = access_token;
        this.id_token = id_token;
        this.refresh_token = refresh_token;
        this.expiration = expiration;
    }
}

export class AWSIdentity {
    identity_id: string;
    host_identity_id: string;
    user_name: string;
    user_attributes: {[key: string]: string};

    constructor(identity_id: string, user_name: string, user_attributes: {[key: string]: string}) {
        this.identity_id = identity_id;
        this.host_identity_id = user_attributes['custom:host_identity_id'];
        this.user_name = user_name;
        this.user_attributes = user_attributes;
    }
}

export class AWSCredentials {

    access_key_id = '';
    secret_access_key = '';
    session_token = '';
    expiration = 0;

    constructor(awscredentialsContent: string) {

        const awscredentialsJson = JSON.parse(awscredentialsContent);

        this.access_key_id = awscredentialsJson['AccessKeyId'];
        this.secret_access_key = awscredentialsJson['SecretKey'];
        this.session_token = awscredentialsJson['SessionToken'];
        this.expiration = awscredentialsJson['Expiration'];
    }
}

export class AWSThingDictionary {

    things: {[thingName: string]: AWSThings} = {};
    log: JciHitachiPlatformLogger|undefined;

    constructor(awsallthingsContent: string, log: JciHitachiPlatformLogger|undefined = undefined) {

        this.log = log;

        const awsallthingsJson = JSON.parse(awsallthingsContent);
        const things = awsallthingsJson['results']['Things'];

        for (let i = 0; i < things.length; i++) {
            const thing = new AWSThings(JSON.stringify(things[i]));
            this.things[thing.ThingName] = thing;
        }

        this.log?.info(`You have ${Object.keys(this.things).length} devices.`);
    }

    public getAllThings(): {[thingName: string]: AWSThings} {
        return this.things;
    }

    public hasThingName(thingName: string): boolean {
        return this.things[thingName] !== undefined;
    }

    public getDevice(thingName: string): AWSThings|undefined {
        return this.things[thingName];
    }

    public updateDeviceStatusPayload(thingName: string, payload: AWSThingStatus): void {
        if (this.hasThingName(thingName) === false) {
            return;
        }
        this.things[thingName].updateStatusPayload(payload);
    }

    public updateDeviceRegistrationPayload(thingName: string, payload: AWSThingRegistration): void {
        if (this.hasThingName(thingName) === false) {
            return;
        }
        this.things[thingName].updateRegistrationPayload(payload);
    }
}

export class AWSThings {

    thingObject: AWSThingInfo;
    statusPayload: AWSThingStatus|undefined = undefined;
    registrationPayload: AWSThingRegistration|undefined = undefined;

    constructor(awsthingsContent: string) {
        this.thingObject = JSON.parse(awsthingsContent);
    }

    public get ThingName(): string {
        return this.thingObject.ThingName;
    }

    public get CustomDeviceName(): string {
        return this.thingObject.CustomDeviceName;
    }

    public get DeviceType(): number {
        return Number(this.thingObject.DeviceType);
    }

    public get SwitchOn(): number {
        return this.statusPayload?.Switch ?? 0;
    }

    public get TemperatureSetting(): number|undefined {
        return this.statusPayload?.TemperatureSetting;
    }

    public get Mode(): number|undefined {
        return this.statusPayload?.Mode;
    }

    public get TemperatureSettingMin(): number {
        return this.temperatureRange[0];
    }

    public get TemperatureSettingMax(): number {
        return this.temperatureRange[1];
    }

    private get temperatureRange(): [number, number] {
        const packed = this.registrationPayload?.TemperatureSetting ?? 0;
        const min = packed >> 8 & 255;
        const max = packed & 255;
        return max > min ? [min, max] : [DEFAULT_TEMPERATURE_MIN, DEFAULT_TEMPERATURE_MAX];
    }

    /** Highest fan speed the unit has; every speed when it doesn't report them. */
    public get FanSpeedMax(): number {
        const mask = this.registrationPayload?.FanSpeed ?? 0;
        return mask > 1 ? Math.min(31 - Math.clz32(mask), MAX_FAN_SPEED) : MAX_FAN_SPEED;
    }

    public get IndoorTemperature(): number|undefined {
        return this.statusPayload?.IndoorTemperature;
    }

    public get IndoorHumidity(): number|undefined {
        return this.statusPayload?.IndoorHumidity;
    }

    public get PM25(): number|undefined {
        return this.statusPayload?.PM25;
    }

    public get FanSpeed(): number|undefined {
        return this.statusPayload?.FanSpeed;
    }

    public get QuickMode(): number {
        return this.statusPayload?.QuickMode ?? 0;
    }

    public get CleanNotification(): number {
        return this.statusPayload?.CleanNotification ?? 0;
    }

    public get CleanSwitch(): number {
        return this.statusPayload?.CleanSwitch ?? 0;
    }

    public get FirmwareVersion(): string|undefined {
        return this.registrationPayload?.FirmwareVersion;
    }

    public get Model(): string|undefined {
        return this.registrationPayload?.Model;
    }

    public updateStatusPayload(payload: AWSThingStatus): void {
        this.statusPayload = payload;
    }

    /** Applies a command the device was sent, so reads don't return the old value until its next status. */
    public applyCommand(name: string, value: number): void {
        if (this.statusPayload) {
            this.statusPayload = { ...this.statusPayload, [name]: value };
        }
    }

    public updateRegistrationPayload(payload: AWSThingRegistration): void {
        this.registrationPayload = payload;
    }

    /**
     * Takes over the last known payloads of the object this one replaces, which is either
     * the one from before a reconnect or the plain object restored from the accessory
     * cache. Without them the unit reads as off and 0 degrees until its first response.
     */
    public inheritPayloads(previous: Partial<Pick<AWSThings, 'statusPayload' | 'registrationPayload'>>|undefined): void {
        this.statusPayload ??= previous?.statusPayload;
        this.registrationPayload ??= previous?.registrationPayload;
    }
}
