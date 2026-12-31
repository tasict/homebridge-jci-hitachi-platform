import { Service, PlatformAccessory, CharacteristicValue } from 'homebridge';
import JciHitachiPlatform from '../platform';
import ClimateUnit, { ClimateCommandType, ClimateMode } from '../climate-unit';
import { JciHitachiAccessoryContext, JciHitachiAccessory } from '../types';

enum ClimateFanSpeedMode {
  Auto = 0,
  Silent = 1,
  Low = 2,
  Medium = 3,
  High = 4,
  Rapid = 5,
  Express = 6,

}

// Subtype of the 自動凍結洗淨 switch. Not a ClimateCommandType: the switch is local to
// the plugin and never sent to the device.
const AUTO_CLEAN_SUBTYPE = 'AutoClean';


/**
 * The HomeKit accessory of an air conditioner. State, commands, polling and the automatic
 * frost wash belong to the ClimateUnit, which may also drive its Matter accessories.
 */
export default class ClimateAccessory extends JciHitachiAccessory{
  
  private services: Record<string, Service> = {};

  // Temperature range currently applied to the threshold characteristics. The real
  // range arrives asynchronously with the registration payload, after the
  // constructor already applied the 16-32 defaults.
  private appliedTemperatureMin: number | undefined;
  private appliedTemperatureMax: number | undefined;

  constructor(
    private readonly platform: JciHitachiPlatform,
    private readonly accessory: PlatformAccessory<JciHitachiAccessoryContext>,
    private readonly unit: ClimateUnit,
  ) {

    super();

    // Accessory Information
    // https://developers.homebridge.io/#/service/AccessoryInformation
    this.accessory.getService(this.platform.Service.AccessoryInformation)
      ?.setCharacteristic(
        this.platform.Characteristic.Manufacturer,
        'JciHitachi TW',
      )
      .setCharacteristic(
        this.platform.Characteristic.Model,
        this.unit.device.Model || 'Unknown',
      )
      .setCharacteristic(
        this.platform.Characteristic.SerialNumber, this.accessory.UUID,
    );

    this.accessory.getService(this.platform.Service.AccessoryInformation)
    ?.setCharacteristic(
      this.platform.Characteristic.FirmwareRevision,
      this.unit.device.FirmwareVersion || '0',
    );

    this.services['Climate'] = this.accessory.getService(this.platform.Service.HeaterCooler)
      || this.accessory.addService(this.platform.Service.HeaterCooler);

    
    // This is what is displayed as the default name on the Home app
    this.services['Climate'].setCharacteristic(
      this.platform.Characteristic.Name,
      this.unit.name,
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
        minValue: this.unit.device.TemperatureSettingMin,
        maxValue: this.unit.device.TemperatureSettingMax,
        minStep: 1,
      })
      .onSet(this.setTargetTemperature.bind(this))
      .onGet(this.getTargetTemperature.bind(this));

    // Heating Threshold Temperature (optional)
    this.services['Climate']
      .getCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature)
      .setProps({
        minValue: this.unit.device.TemperatureSettingMin,
        maxValue: this.unit.device.TemperatureSettingMax,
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
    const showFrostWash = this.unit.isShown('showFrostWash');

    /////
    if (this.unit.isShown('showHumiditySensor')) {
      this.services['HumiditySensor'] = this.accessory.getService(this.platform.Service.HumiditySensor)
      || this.accessory.addService(this.platform.Service.HumiditySensor);

      this.services['HumiditySensor'].getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
        .onGet(this.getCurrentRelativeHumidity.bind(this));
    } else {
      this.removeService(this.accessory.getService(this.platform.Service.HumiditySensor));
    }


    /////
    if (this.unit.isShown('showAirQualitySensor')) {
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

    if(this.unit.isHost){

      this.services['QuickMode'] = this.addSwitch('快速運轉', ClimateCommandType.QuickMode);
      this.services['QuickMode'].getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setQuickMode.bind(this))
        .onGet(this.getQuickMode.bind(this));

    } else {
      // Left over from signing in with the host account before: without it the cloud
      // ignores the command, so the switch would do nothing.
      this.removeService(this.accessory.getServiceById(this.platform.Service.Switch, ClimateCommandType.QuickMode));
    }

    if(this.unit.isHost && showFrostWash){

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

  }

  /**
   * Sends a command to the device and fails the write when it can't be delivered, so the
   * Home app shows that instead of a state the unit never got.
   */
  private async sendCommand(command: ClimateCommandType, value: number): Promise<void> {
    if (!await this.unit.sendCommand(command, value)) {
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  async setActive(value: CharacteristicValue) {
    await this.sendCommand(ClimateCommandType.Power, value === this.platform.Characteristic.Active.ACTIVE ? 1 : 0);
  }

  async getActive():Promise<CharacteristicValue> {       
      return this.unit.device.SwitchOn ? this.platform.Characteristic.Active.ACTIVE : this.platform.Characteristic.Active.INACTIVE;
  }

  async getRotationSpeed():Promise<CharacteristicValue> {
    return Math.min(this.unit.device.FanSpeed ?? 0, 6);
  }

  async setRotationSpeed(value: CharacteristicValue) {
    // The slider always has every speed (0-6), so existing scenes keep working; a unit
    // without the top ones runs at its highest instead of ignoring the command.
    await this.sendCommand(ClimateCommandType.FanSpeed, Math.min(value as number, this.unit.device.FanSpeedMax));
  }

  async setQuickMode(value: CharacteristicValue) {
    await this.sendCommand(ClimateCommandType.QuickMode, value ? 1 : 0);
  }

  async getQuickMode():Promise<CharacteristicValue> {
    return this.unit.device.QuickMode;
  }

  async setCleanSwitch(value: CharacteristicValue) {
    await this.sendCommand(ClimateCommandType.CleanSwitch, value ? 1 : 0);
  }

  async getCleanSwitch():Promise<CharacteristicValue> {
    return this.unit.device.CleanSwitch;
  }

  async getCleanNotification():Promise<CharacteristicValue> {
    return this.unit.device.CleanNotification ? 1 : 0;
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
    await this.unit.setAutoClean(!!value);
  }

  async getAutoClean():Promise<CharacteristicValue> {
    return this.unit.autoCleanEnabled;
  }

  public saveAutoClean(value: boolean) {
    this.accessory.context.autoClean = value;
    this.platform.saveAccessory(this.accessory);
  }

  async getCurrentHeaterCoolerState():Promise<CharacteristicValue> {

    const { CurrentHeaterCoolerState } = this.platform.Characteristic;

    switch (this.unit.activity) {
      case 'heating':
        return CurrentHeaterCoolerState.HEATING;
      case 'cooling':
        return CurrentHeaterCoolerState.COOLING;
      case 'idle':
        return CurrentHeaterCoolerState.IDLE;
      default:
        return CurrentHeaterCoolerState.INACTIVE;
    }
  }

  // Every characteristic that can be set also needs an onGet: without one, a failed write
  // makes HAP answer all later reads with an error until the next status update.
  async getTargetHeaterCoolerState():Promise<CharacteristicValue> {

    const { TargetHeaterCoolerState } = this.platform.Characteristic;

    switch (this.unit.device.Mode) {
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
    return this.unit.targetTemperature;
  }

  async setTargetHeaterCoolerState(value: CharacteristicValue) {

    const { TargetHeaterCoolerState } = this.platform.Characteristic;

    const mode = value === TargetHeaterCoolerState.COOL ? ClimateMode.Cool
      : value === TargetHeaterCoolerState.HEAT ? ClimateMode.Heat
        : ClimateMode.Auto;

    await this.sendCommand(ClimateCommandType.Mode, mode);
  }


  async getCurrentRelativeHumidity(){
    return this.unit.device.IndoorHumidity || 0;
  }

  async getCurrentAirQuality():Promise<CharacteristicValue> {
    return this.unit.airQuality;
  }

  async getCurrentPM2_5Density():Promise<CharacteristicValue>{
    return this.unit.device.PM25 || 0;
  }

  public async updateStatus() {

    const temperatureMin = this.unit.device.TemperatureSettingMin;
    const temperatureMax = this.unit.device.TemperatureSettingMax;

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
      this.unit.device.Model || 'Unknown',
    );

    accessoryInformation?.updateCharacteristic(
      this.platform.Characteristic.FirmwareRevision,
      this.unit.device.FirmwareVersion || '0',
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.Name,
      this.unit.name,
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.Active,
      this.unit.device.SwitchOn || 0,
    );

    this.services['Climate'].updateCharacteristic(
      this.platform.Characteristic.CurrentTemperature,
      this.unit.device.IndoorTemperature || 0,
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
      this.unit.device.IndoorHumidity || 0,
    );

    this.services['AirQualitySensor']?.updateCharacteristic(
      this.platform.Characteristic.AirQuality,
      await this.getCurrentAirQuality()
    );

    this.services['AirQualitySensor']?.updateCharacteristic(
      this.platform.Characteristic.PM2_5Density,
      this.unit.device.PM25 || 0,
    );

    this.services['AirQualitySensor']?.updateCharacteristic(
      this.platform.Characteristic.StatusActive,
      this.unit.device.SwitchOn || 0,
    );


    this.services['QuickMode']?.updateCharacteristic(this.platform.Characteristic.On, !!this.unit.device.QuickMode);
    this.services['CleanSwitch']?.updateCharacteristic(this.platform.Characteristic.On, !!this.unit.device.CleanSwitch);
    this.services['AutoClean']?.updateCharacteristic(this.platform.Characteristic.On, this.unit.autoCleanEnabled);

  }

}
