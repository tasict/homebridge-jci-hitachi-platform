import JciHitachiPlatform from './platform';
import { AWSThings } from './jci-hitachi-models';
import { AUTO_CLEAN_DELAY, DEVICE_STATUS_REFRESH_INTERVAL } from './settings';
import { JciHitachiAccessory, ShowOption } from './types';

// The literal payload field names of the backend.
export enum ClimateCommandType {
  Power = 'Switch',
  Mode = 'Mode',
  CurrentTemperature = 'IndoorTemperature',
  TargetTemperature = 'TemperatureSetting',
  FanSpeed = 'FanSpeed',
  VerticalWindDirectionSwitch = 'VerticalWindDirectionSwitch',
  HorizontalWindDirectionSetting = 'HorizontalWindDirectionSetting',
  QuickMode = 'QuickMode',
  CleanSwitch = 'CleanSwitch'
}

export enum ClimateMode {
  Cool = 0,
  Dry = 1,
  FanOnly = 2,
  Auto = 3,
  Heat = 4,
}

export type ClimateActivity = 'inactive' | 'idle' | 'heating' | 'cooling';

/**
 * One air conditioner, whichever way it is published. Its HomeKit accessory, its Matter
 * accessories or (while moving from one to the other) both are attached to it, so there is
 * a single polling timer and a single automatic frost wash per unit.
 */
export default class ClimateUnit {

  private readonly accessories: JciHitachiAccessory[] = [];
  private _refreshInterval: NodeJS.Timeout | undefined;

  // Last device-reported power state, used to detect the on -> off transition for
  // the auto frost wash. Undefined until the first status arrives, so a device
  // that is already off at startup never triggers a wash.
  private lastSwitchOn: number | undefined;

  // Pending automatic 凍結洗淨, started when the device reports it turned off.
  private _autoCleanTimeout: NodeJS.Timeout | undefined;

  /**
   * @param device Replaced by the platform after each login, which builds new objects.
   * @param autoClean State of the 自動凍結洗淨 switch, undefined until it is first toggled.
   */
  constructor(
    private readonly platform: JciHitachiPlatform,
    public device: AWSThings,
    private autoClean: boolean | undefined,
  ) {
    if (this.isShown('showFrostWash') && this.platform.platformConfig.autoCleanWhenPowerOff && !this.isHost) {
      this.platform.log.warn(`'${this.name}': autoCleanWhenPowerOff is enabled, but the `
        + 'configured account is not the host (owner) account. 凍結洗淨 is a host-only command, '
        + 'so the automatic frost wash will not be triggered.');
    }
  }

  public get name(): string {
    return this.device.CustomDeviceName || '空調';
  }

  /** Host-only commands (QuickMode, CleanSwitch) are ignored by the cloud for other accounts. */
  public get isHost(): boolean {
    return this.platform.jciHitachiAWSAPI.isHost;
  }

  public attach(accessory: JciHitachiAccessory) {
    this.accessories.push(accessory);
  }

  /** Requests the current status and keeps polling it. Safe to call again. */
  public start() {
    if (!this._refreshInterval) {
      this._refreshInterval = setInterval(this.refreshDeviceStatus.bind(this), DEVICE_STATUS_REFRESH_INTERVAL);
      this.refreshDeviceStatus();
    }
  }

  public dispose() {
    if (this._refreshInterval) {
      clearInterval(this._refreshInterval);
      this._refreshInterval = undefined;
    }
    this.cancelAutoClean();
    this.accessories.forEach(accessory => accessory.dispose());
    this.accessories.length = 0;
  }

  private async refreshDeviceStatus() {

    this.platform.log.debug(`Accessory: Refresh status for device '${this.name}'`);

    try {
      await this.platform.jciHitachiAWSAPI.RefeshDevice(this.device.ThingName);
    } catch (error) {
      this.platform.log.error(`Could not refresh the status of '${this.name}': ${error}`);
    }
  }

  /** Called on every status the device reports. */
  public async updateStatus() {

    if (this.platform.jciHitachiAWSAPI.isConnected == false) {
      // Reconnection is owned by the platform (single backoff timer). Don't kick off a
      // login from each accessory - that is what caused the connect storm in issue #11.
      this.platform.log.debug('AWS IoT is not connected; waiting for the platform to reconnect.');
      this.platform.scheduleReconnect();
      return;
    }

    this.checkAutoClean();
    await this.updateAccessories();
  }

  private async updateAccessories() {
    await Promise.all(this.accessories.map(accessory => accessory.updateStatus()));
  }

  /**
   * Sends a command to the device and returns whether it was delivered. When it wasn't
   * (e.g. during a reconnect) the accessory has to fail the write, so the Home app shows
   * that instead of a state the unit never got.
   */
  public async sendCommand(command: ClimateCommandType, value: number): Promise<boolean> {

    this.platform.log.debug(`Accessory: '${this.name}' ${command} = ${value}`);

    if (!await this.platform.jciHitachiAWSAPI.SetDeviceStatus(this.device.ThingName, command, value)) {
      this.platform.log.warn(`'${this.name}' did not get the command ${command} = ${value}: `
        + 'no connection to AirCloud Home right now.');
      return false;
    }

    this.device.applyCommand(command, value);
    return true;
  }

  // This device's entry in `devices` wins over the top-level default; unset means shown.
  public isShown(option: ShowOption): boolean {
    const config = this.platform.platformConfig;
    const device = config.devices?.find(d => d.thingName === this.device.ThingName);
    return (device?.[option] ?? config[option]) !== false;
  }

  /** What the unit is doing, derived from the indoor and the set temperature. */
  public get activity(): ClimateActivity {

    const { SwitchOn, Mode, IndoorTemperature, TemperatureSetting } = this.device;

    if (!SwitchOn) {
      return 'inactive';
    }

    if (IndoorTemperature !== undefined && TemperatureSetting !== undefined) {
      if (IndoorTemperature < TemperatureSetting && (Mode === ClimateMode.Heat || Mode === ClimateMode.Auto)) {
        return 'heating';
      }
      if (IndoorTemperature > TemperatureSetting && (Mode === ClimateMode.Cool || Mode === ClimateMode.Auto)) {
        return 'cooling';
      }
    }

    return 'idle';
  }

  /** The set temperature, always inside the settable range. */
  public get targetTemperature(): number {

    const { TemperatureSetting, IndoorTemperature, TemperatureSettingMin, TemperatureSettingMax } = this.device;

    if (TemperatureSetting !== undefined && TemperatureSetting >= TemperatureSettingMin && TemperatureSetting <= TemperatureSettingMax) {
      return TemperatureSetting;
    }

    // Without a usable set temperature show the indoor one, kept inside the settable range
    // because HomeKit rejects anything else.
    return Math.min(Math.max(IndoorTemperature ?? TemperatureSettingMin, TemperatureSettingMin), TemperatureSettingMax);
  }

  /** PM2.5 as one of five levels, 1 being the best. HomeKit and Matter use the same scale. */
  public get airQuality(): number {
    const pm25 = this.device.PM25 || 0;
    return pm25 <= 35 ? 1 : (pm25 <= 53 ? 2 : (pm25 <= 70 ? 3 : (pm25 <= 150 ? 4 : 5)));
  }

  public get autoCleanEnabled(): boolean {
    // With the frost wash services hidden there is no switch to turn it off.
    if (!this.isShown('showFrostWash')) {
      return false;
    }
    return this.autoClean ?? !!this.platform.platformConfig.autoCleanWhenPowerOff;
  }

  /** The choice made with the 自動凍結洗淨 switch, undefined until it is first toggled. */
  public get autoCleanSetting(): boolean | undefined {
    return this.autoClean;
  }

  public async setAutoClean(value: boolean) {

    this.platform.log.debug(`Accessory: setAutoClean() for device '${this.name}' to ${value}`);

    this.autoClean = value;
    this.accessories.forEach(accessory => accessory.saveAutoClean(value));

    if (!value) {
      this.cancelAutoClean();
    }

    await this.updateAccessories();
  }

  /**
   * Auto frost wash (凍結洗淨): when the device reports an on -> off transition while
   * the 自動凍結洗淨 switch is on, wait AUTO_CLEAN_DELAY and then trigger CleanSwitch if
   * the device is still off and its clean notification is active.
   *
   * This runs on device-reported state (MQTT status pushes), so it covers a
   * power-off from HomeKit, the IR remote and the vendor app alike. Turning the
   * device back on during the delay cancels the wash.
   */
  private checkAutoClean() {

    const switchOn = this.device.SwitchOn;
    const turnedOff = this.lastSwitchOn === 1 && switchOn === 0;
    this.lastSwitchOn = switchOn;

    if (switchOn) {
      this.cancelAutoClean();
      return;
    }

    if (!turnedOff || !this.autoCleanEnabled) {
      return;
    }

    if (!this.isHost) {
      // CleanSwitch is host-only (same gate as the QuickMode/CleanSwitch switches);
      // a shared secondary account cannot trigger it. A warning is logged once at
      // startup, so keep this at debug level to avoid spamming on every power-off.
      this.platform.log.debug(`Accessory: '${this.name}' skipped auto 凍結洗淨 (not the host account).`);
      return;
    }

    this.cancelAutoClean();
    this._autoCleanTimeout = setTimeout(() => {
      this._autoCleanTimeout = undefined;
      this.runAutoClean().catch((error) => {
        this.platform.log.debug(`Accessory: '${this.name}' auto 凍結洗淨 failed: ${error}`);
      });
    }, AUTO_CLEAN_DELAY);

    this.platform.log.debug(`Accessory: '${this.name}' turned off; checking for a pending `
      + `凍結洗淨 in ${AUTO_CLEAN_DELAY / 60000} minutes.`);
  }

  private async runAutoClean() {

    if (!this.autoCleanEnabled || this.device.SwitchOn) {
      return;
    }

    if (!this.device.CleanNotification) {
      this.platform.log.debug(`Accessory: '${this.name}' has no pending clean notification; `
        + 'auto 凍結洗淨 not needed.');
      return;
    }

    if (this.device.CleanSwitch) {
      // A frost wash is already running; don't send the command again.
      return;
    }

    this.platform.log.info(`Accessory: '${this.name}' has been off for `
      + `${AUTO_CLEAN_DELAY / 60000} minutes with a pending clean notification; triggering 凍結洗淨 automatically.`);

    // sendCommand() logs why the wash could not be started.
    if (await this.sendCommand(ClimateCommandType.CleanSwitch, 1)) {
      await this.updateAccessories();
    }
  }

  private cancelAutoClean() {
    if (this._autoCleanTimeout) {
      clearTimeout(this._autoCleanTimeout);
      this._autoCleanTimeout = undefined;
      this.platform.log.debug(`Accessory: '${this.name}' auto 凍結洗淨 cancelled.`);
    }
  }

}
