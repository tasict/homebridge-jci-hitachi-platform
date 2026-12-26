import { Service, PlatformAccessory, CharacteristicValue } from 'homebridge';
import JciHitachiPlatform from '../platform';
import { AUTO_CLEAN_DELAY, DEVICE_STATUS_REFRESH_INTERVAL } from '../settings';
import { JciHitachiAccessoryContext, JciHitachiAccessory, ShowOption } from '../types';

enum ClimateCommandType {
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

enum ClimateFanSpeedMode {
  Auto = 0,
  Silent = 1,
  Low = 2,
  Medium = 3,
  High = 4,
  Rapid = 5,
  Express = 6,

}

enum ClimateMode {
  Cool = 0,
  Dry = 1,
  FanOnly = 2,
  Auto = 3,
  Heat = 4,
}

// Subtype of the 自動凍結洗淨 switch. Not a ClimateCommandType: the switch is local to
// the plugin and never sent to the device.
const AUTO_CLEAN_SUBTYPE = 'AutoClean';


/**
 * An instance of this class is created for each accessory the platform registers.
 * Each accessory may expose multiple services of different service types.
 */
export default class ClimateAccessory extends JciHitachiAccessory{
  
  private services: Record<string, Service> = {};
  private _refreshInterval: NodeJS.Timeout | undefined;

  // Last device-reported power state, used to detect the on -> off transition for
  // the auto frost wash. Undefined until the first status arrives, so a device
  // that is already off at startup never triggers a wash.
  private lastSwitchOn: number | undefined;

  // Pending automatic 凍結洗淨, started when the device reports it turned off.
  private _autoCleanTimeout: NodeJS.Timeout | undefined;

  // Temperature range currently applied to the threshold characteristics. The real
  // range arrives asynchronously with the registration payload, after the
  // constructor already applied the 16-32 defaults.
  private appliedTemperatureMin: number | undefined;
  private appliedTemperatureMax: number | undefined;

  constructor(
    protected readonly platform: JciHitachiPlatform,
    protected readonly accessory: PlatformAccessory<JciHitachiAccessoryContext>,
  ) {

    super(platform, accessory);

    // Accessory Information
    // https://developers.homebridge.io/#/service/AccessoryInformation
    this.accessory.getService(this.platform.Service.AccessoryInformation)
      ?.setCharacteristic(
        this.platform.Characteristic.Manufacturer,
        'JciHitachi TW',
      )
      .setCharacteristic(
        this.platform.Characteristic.Model,
        accessory.context.device.Model || 'Unknown',
      )
      .setCharacteristic(
        this.platform.Characteristic.SerialNumber, this.accessory.UUID,
    );

    this.accessory.getService(this.platform.Service.AccessoryInformation)
    ?.setCharacteristic(
      this.platform.Characteristic.FirmwareRevision,
      this.accessory.context.device.FirmwareVersion || '0',
    );

    this.services['Climate'] = this.accessory.getService(this.platform.Service.HeaterCooler)
      || this.accessory.addService(this.platform.Service.HeaterCooler);

    
    // This is what is displayed as the default name on the Home app
    this.services['Climate'].setCharacteristic(
      this.platform.Characteristic.Name,
      accessory.context.device.CustomDeviceName || '空調',
    );


    this.services['Climate']
      .getCharacteristic(this.platform.Characteristic.Active)
      .onSet(this.setActive.bind(this))
      .onGet(this.getActive.bind(this));

    this.services['Climate']
      .getCharacteristic(this.platform.Characteristic.CurrentTemperature)
      .setProps({
        minValue: -100,
        maxValue: 100,
        minStep: 0.01,
      });  

    this.services['Climate']
      .getCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState)
      .onGet(this.getCurrentHeaterCoolerState.bind(this));

    this.services['Climate']
    .getCharacteristic(this.platform.Characteristic.TargetHeaterCoolerState)
    .onSet(this.setTargetHeaterCoolerState.bind(this))
    .onGet(this.getTargetHeaterCoolerState.bind(this));


    // Cooling Threshold Temperature (optional)
    this.services['Climate']
      .getCharacteristic(this.platform.Characteristic.CoolingThresholdTemperature)
      .setProps({
        minValue: this.accessory.context.device.TemperatureSettingMin,
        maxValue: this.accessory.context.device.TemperatureSettingMax,
        minStep: 1,
      })
      .onSet(this.setTargetTemperature.bind(this))
      .onGet(this.getTargetTemperature.bind(this));

    // Heating Threshold Temperature (optional)
    this.services['Climate']
      .getCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature)
      .setProps({
        minValue: this.accessory.context.device.TemperatureSettingMin,
        maxValue: this.accessory.context.device.TemperatureSettingMax,
        minStep: 1,
      })
      .onSet(this.setTargetTemperature.bind(this))
      .onGet(this.getTargetTemperature.bind(this));

    this.services['Climate']
      .getCharacteristic(this.platform.Characteristic.RotationSpeed)
      .setProps({
        minValue: 0,
        maxValue: 6,
        minStep: 1,
      })
      .onGet(this.getRotationSpeed.bind(this))
      .onSet(this.setRotationSpeed.bind(this));

    // Optional services (issue #12). Turning one off removes it from the cached
    // accessory, so it disappears from the Home app on the next restart.
    const showFrostWash = this.isShown('showFrostWash');

    /////
    if (this.isShown('showHumiditySensor')) {
      this.services['HumiditySensor'] = this.accessory.getService(this.platform.Service.HumiditySensor)
      || this.accessory.addService(this.platform.Service.HumiditySensor);

      this.services['HumiditySensor'].getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
        .onGet(this.getCurrentRelativeHumidity.bind(this));
    } else {
      this.removeService(this.accessory.getService(this.platform.Service.HumiditySensor));
    }


    /////
    if (this.isShown('showAirQualitySensor')) {
      this.services['AirQualitySensor'] = this.accessory.getService(this.platform.Service.AirQualitySensor)
      || this.accessory.addService(this.platform.Service.AirQualitySensor);

      this.services['AirQualitySensor'].getCharacteristic(this.platform.Characteristic.AirQuality)
        .onGet(this.getCurrentAirQuality.bind(this));

      this.services['AirQualitySensor'].getCharacteristic(this.platform.Characteristic.PM2_5Density)
        .onGet(this.getCurrentPM2_5Density.bind(this));

      this.services['AirQualitySensor'].getCharacteristic(this.platform.Characteristic.StatusActive)
        .onGet(this.getActive.bind(this));
    } else {
      this.removeService(this.accessory.getService(this.platform.Service.AirQualitySensor));
    }


    //////////

    if(this.platform.jciHitachiAWSAPI.isHost){

      this.services['QuickMode'] = this.addSwitch('快速運轉', ClimateCommandType.QuickMode);
      this.services['QuickMode'].getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setQuickMode.bind(this))
        .onGet(this.getQuickMode.bind(this));

    } else {
      // Left over from signing in with the host account before: without it the cloud
      // ignores the command, so the switch would do nothing.
      this.removeService(this.accessory.getServiceById(this.platform.Service.Switch, ClimateCommandType.QuickMode));
    }

    if(this.platform.jciHitachiAWSAPI.isHost && showFrostWash){

      this.services['CleanSwitch'] = this.addSwitch('凍結洗淨', ClimateCommandType.CleanSwitch);
      this.services['CleanSwitch'].getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setCleanSwitch.bind(this))
        .onGet(this.getCleanSwitch.bind(this));

      this.services['AutoClean'] = this.addSwitch('自動凍結洗淨', AUTO_CLEAN_SUBTYPE);
      this.services['AutoClean'].getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setAutoClean.bind(this))
        .onGet(this.getAutoClean.bind(this));

    } else {
      this.removeService(this.accessory.getServiceById(this.platform.Service.Switch, ClimateCommandType.CleanSwitch));
      this.removeService(this.accessory.getServiceById(this.platform.Service.Switch, AUTO_CLEAN_SUBTYPE));
    }


    ///////////


    if (showFrostWash) {
      this.services['LeakSensor'] = this.accessory.getService(this.platform.Service.LeakSensor) || this.accessory.addService(this.platform.Service.LeakSensor, '凍結洗淨通知');

      this.services['LeakSensor'].setCharacteristic(this.platform.Characteristic.Name, '凍結洗淨通知');
      this.services['LeakSensor'].getCharacteristic(this.platform.Characteristic.LeakDetected)
        .onGet(this.getCleanNotification.bind(this));

      this.setDefaultConfiguredName(this.services['LeakSensor'], '凍結洗淨通知');
    } else {
      this.removeService(this.accessory.getService(this.platform.Service.LeakSensor));
    }


    if (showFrostWash && this.platform.platformConfig.autoCleanWhenPowerOff && !this.platform.jciHitachiAWSAPI.isHost) {
      this.platform.log.warn(`'${this.accessory.displayName}': autoCleanWhenPowerOff is enabled, but the `
        + 'configured account is not the host (owner) account. 凍結洗淨 is a host-only command, '
        + 'so the automatic frost wash will not be triggered.');
    }


    this.refreshDeviceStatus();

  }

  /**
   * Retrieves the device status from JciHitachi and updates its characteristics.
   */
  async refreshDeviceStatus() {

    // Schedule continuous device updates on the first run
    if (!this._refreshInterval) {
      this._refreshInterval = setInterval(
        this.refreshDeviceStatus.bind(this),
        DEVICE_STATUS_REFRESH_INTERVAL,
      );
    }

    this.platform.log.debug(`Accessory: Refresh status for device '${this.accessory.displayName}'`);

    try {
      await this.platform.jciHitachiAWSAPI.RefeshDevice(this.accessory.context.device.ThingName);
    } catch (error) {
      this.platform.log.error(`Could not refresh the status of '${this.accessory.displayName}': ${error}`);
    }
  }

  public dispose(): void {
    if (this._refreshInterval) {
      clearInterval(this._refreshInterval);
      this._refreshInterval = undefined;
    }
    this.cancelAutoClean();
  }

  /**
   * Sends a command to the device. When it can't be delivered (e.g. during a reconnect)
   * the write is failed, so the Home app shows it instead of a state the unit never got.
   */
  private async sendCommand(command: ClimateCommandType, value: number): Promise<void> {

    const { displayName, context } = this.accessory;

    this.platform.log.debug(`Accessory: '${displayName}' ${command} = ${value}`);

    if (!await this.platform.jciHitachiAWSAPI.SetDeviceStatus(context.device.ThingName, command, value)) {
      this.platform.log.warn(`'${displayName}' did not get the command ${command} = ${value}: `
        + 'no connection to AirCloud Home right now.');

      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    context.device.applyCommand(command, value);
  }

  async setActive(value: CharacteristicValue) {
    await this.sendCommand(ClimateCommandType.Power, value === this.platform.Characteristic.Active.ACTIVE ? 1 : 0);
  }

  async getActive():Promise<CharacteristicValue> {       
      return this.accessory.context.device.SwitchOn ? this.platform.Characteristic.Active.ACTIVE : this.platform.Characteristic.Active.INACTIVE;
  }

  async getRotationSpeed():Promise<CharacteristicValue> {
    return Math.min(this.accessory.context.device.FanSpeed ?? 0, 6);
  }

  async setRotationSpeed(value: CharacteristicValue) {
    // The slider always has every speed (0-6), so existing scenes keep working; a unit
    // without the top ones runs at its highest instead of ignoring the command.
    await this.sendCommand(ClimateCommandType.FanSpeed, Math.min(value as number, this.accessory.context.device.FanSpeedMax));
  }

  async setQuickMode(value: CharacteristicValue) {
    await this.sendCommand(ClimateCommandType.QuickMode, value ? 1 : 0);
  }

  async getQuickMode():Promise<CharacteristicValue> {
    return this.accessory.context.device.QuickMode;
  }

  async setCleanSwitch(value: CharacteristicValue) {
    await this.sendCommand(ClimateCommandType.CleanSwitch, value ? 1 : 0);
  }

  async getCleanSwitch():Promise<CharacteristicValue> {
    return this.accessory.context.device.CleanSwitch;
  }

  async getCleanNotification():Promise<CharacteristicValue> {
    return this.accessory.context.device.CleanNotification ? 1 : 0;
  }

  private get autoCleanEnabled(): boolean {
    // With the frost wash services hidden there is no switch to turn it off.
    if (!this.isShown('showFrostWash')) {
      return false;
    }
    return this.accessory.context.autoClean ?? !!this.platform.platformConfig.autoCleanWhenPowerOff;
  }

  // This device's entry in `devices` wins over the top-level default; unset means shown.
  private isShown(option: ShowOption): boolean {
    const config = this.platform.platformConfig;
    const device = config.devices?.find(d => d.thingName === this.accessory.context.device.ThingName);
    return (device?.[option] ?? config[option]) !== false;
  }

  private addSwitch(name: string, subtype: string): Service {
    const service = this.accessory.getServiceById(this.platform.Service.Switch, subtype)
      || this.accessory.addService(this.platform.Service.Switch, name, subtype);

    service.setCharacteristic(this.platform.Characteristic.Name, name);
    this.setDefaultConfiguredName(service, name);

    return service;
  }

  // ConfiguredName is what the Home app shows and where it stores a rename. Only fill it
  // in once, otherwise every restart would undo the name the user chose.
  private setDefaultConfiguredName(service: Service, name: string) {
    const { ConfiguredName } = this.platform.Characteristic;

    if (!service.testCharacteristic(ConfiguredName)) {
      service.addOptionalCharacteristic(ConfiguredName);
    }
    if (!service.getCharacteristic(ConfiguredName).value) {
      service.setCharacteristic(ConfiguredName, name);
    }
  }

  // Drops a service restored from the accessory cache once its option is turned off.
  private removeService(service: Service | undefined) {
    if (service) {
      this.accessory.removeService(service);
    }
  }

  async setAutoClean(value: CharacteristicValue) {

    this.platform.log.debug(`Accessory: setAutoClean() for device '${this.accessory.displayName}' to ${value}`);

    this.accessory.context.autoClean = !!value;
    this.platform.saveAccessory(this.accessory);

    if (!value) {
      this.cancelAutoClean();
    }
  }

  async getAutoClean():Promise<CharacteristicValue> {
    return this.autoCleanEnabled;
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

    const switchOn = this.accessory.context.device.SwitchOn;
    const turnedOff = this.lastSwitchOn === 1 && switchOn === 0;
    this.lastSwitchOn = switchOn;

    if (switchOn) {
      this.cancelAutoClean();
      return;
    }

    if (!turnedOff || !this.autoCleanEnabled) {
      return;
    }

    if (!this.platform.jciHitachiAWSAPI.isHost) {
      // CleanSwitch is host-only (same gate as the QuickMode/CleanSwitch switches);
      // a shared secondary account cannot trigger it. A warning is logged once at
      // startup, so keep this at debug level to avoid spamming on every power-off.
      this.platform.log.debug(`Accessory: '${this.accessory.displayName}' skipped auto 凍結洗淨 (not the host account).`);
      return;
    }

    this.cancelAutoClean();
    this._autoCleanTimeout = setTimeout(() => {
      this._autoCleanTimeout = undefined;
      // sendCommand() already logged why the wash could not be started.
      this.runAutoClean().catch(() => {});
    }, AUTO_CLEAN_DELAY);

    this.platform.log.debug(`Accessory: '${this.accessory.displayName}' turned off; checking for a pending `
      + `凍結洗淨 in ${AUTO_CLEAN_DELAY / 60000} minutes.`);
  }

  private async runAutoClean() {

    const device = this.accessory.context.device;

    if (!this.autoCleanEnabled || device.SwitchOn) {
      return;
    }

    if (!device.CleanNotification) {
      this.platform.log.debug(`Accessory: '${this.accessory.displayName}' has no pending clean notification; `
        + 'auto 凍結洗淨 not needed.');
      return;
    }

    if (device.CleanSwitch) {
      // A frost wash is already running; don't send the command again.
      return;
    }

    this.platform.log.info(`Accessory: '${this.accessory.displayName}' has been off for `
      + `${AUTO_CLEAN_DELAY / 60000} minutes with a pending clean notification; triggering 凍結洗淨 automatically.`);

    await this.sendCommand(ClimateCommandType.CleanSwitch, 1);
    this.services['CleanSwitch']?.updateCharacteristic(this.platform.Characteristic.On, true);
  }

  private cancelAutoClean() {
    if (this._autoCleanTimeout) {
      clearTimeout(this._autoCleanTimeout);
      this._autoCleanTimeout = undefined;
      this.platform.log.debug(`Accessory: '${this.accessory.displayName}' auto 凍結洗淨 cancelled.`);
    }
  }



  async getCurrentHeaterCoolerState():Promise<CharacteristicValue> {

    const { CurrentHeaterCoolerState } = this.platform.Characteristic;
    const { SwitchOn, Mode, IndoorTemperature, TemperatureSetting } = this.accessory.context.device;

    if (!SwitchOn) {
      return CurrentHeaterCoolerState.INACTIVE;
    }

    if (IndoorTemperature !== undefined && TemperatureSetting !== undefined) {
      if (IndoorTemperature < TemperatureSetting && (Mode === ClimateMode.Heat || Mode === ClimateMode.Auto)) {
        return CurrentHeaterCoolerState.HEATING;
      }
      if (IndoorTemperature > TemperatureSetting && (Mode === ClimateMode.Cool || Mode === ClimateMode.Auto)) {
        return CurrentHeaterCoolerState.COOLING;
      }
    }

    return CurrentHeaterCoolerState.IDLE;
  }

  // Every characteristic that can be set also needs an onGet: without one, a failed write
  // makes HAP answer all later reads with an error until the next status update.
  async getTargetHeaterCoolerState():Promise<CharacteristicValue> {

    const { TargetHeaterCoolerState } = this.platform.Characteristic;

    switch (this.accessory.context.device.Mode) {
      case undefined:
        // Not reported yet: keep what HomeKit has.
        return this.services['Climate'].getCharacteristic(TargetHeaterCoolerState).value ?? TargetHeaterCoolerState.AUTO;
      case ClimateMode.Cool:
        return TargetHeaterCoolerState.COOL;
      case ClimateMode.Heat:
        return TargetHeaterCoolerState.HEAT;
      default:
        // HomeKit has no Dry or Fan-only mode; Auto is the closest.
        return TargetHeaterCoolerState.AUTO;
    }
  }

  // A unit has a single target temperature, which HomeKit sets through either threshold.
  async setTargetTemperature(value: CharacteristicValue) {
    await this.sendCommand(ClimateCommandType.TargetTemperature, +value);
  }

  async getTargetTemperature():Promise<CharacteristicValue> {

    const { TemperatureSetting, IndoorTemperature, TemperatureSettingMin, TemperatureSettingMax } = this.accessory.context.device;

    if (TemperatureSetting !== undefined && TemperatureSetting >= TemperatureSettingMin && TemperatureSetting <= TemperatureSettingMax) {
      return TemperatureSetting;
    }

    // Without a usable set temperature show the indoor one, kept inside the settable range
    // because HomeKit rejects anything else.
    return Math.min(Math.max(IndoorTemperature ?? TemperatureSettingMin, TemperatureSettingMin), TemperatureSettingMax);
  }

  async setTargetHeaterCoolerState(value: CharacteristicValue) {

    const { TargetHeaterCoolerState } = this.platform.Characteristic;

    const mode = value === TargetHeaterCoolerState.COOL ? ClimateMode.Cool
      : value === TargetHeaterCoolerState.HEAT ? ClimateMode.Heat
        : ClimateMode.Auto;

    await this.sendCommand(ClimateCommandType.Mode, mode);
  }


  async getCurrentRelativeHumidity(){
    return this.accessory.context.device.IndoorHumidity || 0;
  }

  async getCurrentAirQuality():Promise<CharacteristicValue> {
    const pm25 = this.accessory.context.device.PM25 || 0;
    const pm25Quality = pm25 <= 35 ? 1 : (pm25 <= 53 ? 2 : (pm25 <= 70 ? 3 : (pm25 <= 150 ? 4 : 5)));

    return pm25Quality;
  }

  async getCurrentPM2_5Density():Promise<CharacteristicValue>{
    return this.accessory.context.device.PM25 || 0;
  }

  public async updateStatus() {

    if(this.platform.jciHitachiAWSAPI.isConnected == false){
      // Reconnection is owned by the platform (single backoff timer). Don't kick off a
      // login from each accessory - that is what caused the connect storm in issue #11.
      this.platform.log.debug('AWS IoT is not connected; waiting for the platform to reconnect.');
      this.platform.scheduleReconnect();
      return;
    }

    this.checkAutoClean();

    const temperatureMin = this.accessory.context.device.TemperatureSettingMin;
    const temperatureMax = this.accessory.context.device.TemperatureSettingMax;

    if (temperatureMax > temperatureMin
      && (temperatureMin !== this.appliedTemperatureMin || temperatureMax !== this.appliedTemperatureMax)) {

      this.services['Climate'].getCharacteristic(this.platform.Characteristic.CoolingThresholdTemperature)
        .setProps({ minValue: temperatureMin, maxValue: temperatureMax, minStep: 1 });
      this.services['Climate'].getCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature)
        .setProps({ minValue: temperatureMin, maxValue: temperatureMax, minStep: 1 });

      this.appliedTemperatureMin = temperatureMin;
      this.appliedTemperatureMax = temperatureMax;
    }

    const targetTemperature = await this.getTargetTemperature();
    const accessoryInformation = this.accessory.getService(this.platform.Service.AccessoryInformation);

    accessoryInformation?.updateCharacteristic(
      this.platform.Characteristic.Model,
      this.accessory.context.device.Model || 'Unknown',
    );

    accessoryInformation?.updateCharacteristic(
      this.platform.Characteristic.FirmwareRevision,
      this.accessory.context.device.FirmwareVersion || '0',
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.Name,
      this.accessory.context.device.CustomDeviceName || '空調',
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.Active,
      this.accessory.context.device.SwitchOn || 0,
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.CurrentTemperature,
      this.accessory.context.device.IndoorTemperature || 0,
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.CoolingThresholdTemperature,
      targetTemperature
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.HeatingThresholdTemperature,
      targetTemperature
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.CurrentHeaterCoolerState,
      await this.getCurrentHeaterCoolerState()
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.TargetHeaterCoolerState,
      await this.getTargetHeaterCoolerState()
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.RotationSpeed,
      await this.getRotationSpeed()
    );

    // Pushed, not only answered on request: this is what makes the Home app notify.
    this.services['LeakSensor']?.updateCharacteristic(
      this.platform.Characteristic.LeakDetected,
      await this.getCleanNotification()
    );

    this.services['HumiditySensor']?.updateCharacteristic(
      this.platform.Characteristic.CurrentRelativeHumidity,
      this.accessory.context.device.IndoorHumidity || 0,
    );

    this.services['AirQualitySensor']?.updateCharacteristic(
      this.platform.Characteristic.AirQuality,
      await this.getCurrentAirQuality()
    );

    this.services['AirQualitySensor']?.updateCharacteristic(
      this.platform.Characteristic.PM2_5Density,
      this.accessory.context.device.PM25 || 0,
    );

    this.services['AirQualitySensor']?.updateCharacteristic(
      this.platform.Characteristic.StatusActive,
      this.accessory.context.device.SwitchOn || 0,
    );


    this.services['QuickMode']?.updateCharacteristic(this.platform.Characteristic.On, !!this.accessory.context.device.QuickMode);
    this.services['CleanSwitch']?.updateCharacteristic(this.platform.Characteristic.On, !!this.accessory.context.device.CleanSwitch);

  }

}
