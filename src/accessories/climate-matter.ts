import type { MatterAccessory } from 'homebridge';
import JciHitachiPlatform from '../platform';
import ClimateUnit, { ClimateCommandType, ClimateMode } from '../climate-unit';
import { JciHitachiAccessory, JciHitachiMatterContext } from '../types';

// Matter Thermostat SystemModeEnum.
const SYSTEM_MODE_OFF = 0;
const SYSTEM_MODE_AUTO = 1;
const SYSTEM_MODE_COOL = 3;
const SYSTEM_MODE_HEAT = 4;
const SYSTEM_MODE_FAN_ONLY = 7;
const SYSTEM_MODE_DRY = 8;

const MODE_BY_SYSTEM_MODE: Record<number, ClimateMode | undefined> = {
  [SYSTEM_MODE_AUTO]: ClimateMode.Auto,
  [SYSTEM_MODE_COOL]: ClimateMode.Cool,
  [SYSTEM_MODE_HEAT]: ClimateMode.Heat,
  [SYSTEM_MODE_FAN_ONLY]: ClimateMode.FanOnly,
  [SYSTEM_MODE_DRY]: ClimateMode.Dry,
};

// Matter Thermostat ControlSequenceOfOperationEnum.
const SEQUENCE_COOLING_AND_HEATING = 4;

// Matter FanControl FanModeEnum and FanModeSequenceEnum.
const FAN_MODE_OFF = 0;
const FAN_MODE_LOW = 1;
const FAN_MODE_MEDIUM = 2;
const FAN_MODE_HIGH = 3;
const FAN_MODE_SEQUENCE_OFF_LOW_MED_HIGH = 0;

// Matter ConcentrationMeasurement MeasurementUnitEnum.
const UNIT_MICROGRAMS_PER_CUBIC_METER = 4;

// FanSpeed 0 leaves the speed to the unit.
const FAN_SPEED_AUTO = 0;

// Matter caps a bridged accessory's name, model and serial number at 32 bytes.
const LABEL_MAX_BYTES = 32;

// How long after a command the accessories are set to what the unit really took.
const PUSH_DELAY = 1000;

type ClusterStates = Record<string, Record<string, unknown>>;

interface PublishedAccessory {
  accessory: MatterAccessory;
  // The attributes that follow the unit, by cluster.
  state: () => ClusterStates;
}

interface CompanionOptions {
  state: () => ClusterStates;
  // Attributes that never change, by cluster.
  fixed?: ClusterStates;
  handlers?: MatterAccessory['handlers'];
}

/** Cuts a text to a number of bytes, at a character boundary. */
const fitLabel = (text: string, maxBytes = LABEL_MAX_BYTES): string => {
  let fitted = '';
  for (const char of text) {
    if (Buffer.byteLength(fitted + char) > maxBytes) {
      break;
    }
    fitted += char;
  }
  return fitted.trim();
};

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

// Matter counts temperatures and humidity in hundredths.
const toHundredths = (value: number | undefined): number | null => (value === undefined ? null : Math.round(value * 100));

/**
 * The Matter accessories of an air conditioner: a Thermostat, and one accessory for each of
 * the other functions its HomeKit accessory has.
 *
 * They are separate accessories rather than child endpoints of the thermostat because the
 * Home app ignores the names of those and turns a unit with outlets into a power strip.
 *
 * Both setpoints are always declared, from which Homebridge gives the thermostat heating,
 * cooling and auto. The unit has a single target temperature, so both always show it, as
 * the HomeKit accessory's thresholds do. That needs a dead band of 0; with the default one
 * the setpoints stay 2 degrees apart and the ends of the range are out of reach.
 */
export default class ClimateMatterAccessory extends JciHitachiAccessory {

  private readonly published: PublishedAccessory[] = [];
  private readonly thermostat: MatterAccessory;

  // Commands run one after another: a controller can send several at once (e.g. power and
  // fan speed), and each has to see the state the one before left.
  private queue: Promise<unknown> = Promise.resolve();
  private pendingCommands = 0;
  private _pushTimeout: NodeJS.Timeout | undefined;

  // Setpoints written but not sent to the unit yet.
  private requestedSetpoints: { heat?: number; cool?: number } = {};

  // Last speed other than automatic, which switching the fan back on returns to.
  private lastFanSpeed = 1;

  constructor(
    private readonly platform: JciHitachiPlatform,
    private readonly unit: ClimateUnit,
  ) {

    super();

    const { deviceTypes, uuid } = this.platform.api.matter!;
    const { device } = this.unit;
    const { ThingName, TemperatureSettingMin, TemperatureSettingMax } = device;

    const displayName = fitLabel(this.unit.name);
    // The first half of a ThingName is the same for every unit of an account.
    const serialNumber = ThingName.split('_').pop() || ThingName;

    const minSetpoint = TemperatureSettingMin * 100;
    const maxSetpoint = TemperatureSettingMax * 100;

    const information = {
      manufacturer: 'JciHitachi TW',
      model: fitLabel(device.Model || 'Unknown') || 'Unknown',
      firmwareRevision: String(device.FirmwareVersion || '0'),
    };

    const registration = device.registrationPayload;
    const context: JciHitachiMatterContext = {
      thingName: ThingName,
      autoClean: this.unit.autoCleanSetting,
      // Only what is needed: this is stored on disk.
      registration: registration && {
        FanSpeed: registration.FanSpeed,
        TemperatureSetting: registration.TemperatureSetting,
        FirmwareVersion: registration.FirmwareVersion,
        Model: registration.Model,
      },
    };

    this.thermostat = {
      ...information,
      UUID: uuid.generate(`${ThingName}:thermostat`),
      displayName,
      serialNumber: serialNumber.slice(-LABEL_MAX_BYTES),
      deviceType: deviceTypes.Thermostat,
      context,
      clusters: {
        thermostat: {
          ...this.thermostatState(),
          controlSequenceOfOperation: SEQUENCE_COOLING_AND_HEATING,
          minSetpointDeadBand: 0,
          // Without the user limits Matter's own ones apply, which can lie outside the unit's.
          absMinHeatSetpointLimit: minSetpoint,
          minHeatSetpointLimit: minSetpoint,
          absMaxHeatSetpointLimit: maxSetpoint,
          maxHeatSetpointLimit: maxSetpoint,
          absMinCoolSetpointLimit: minSetpoint,
          minCoolSetpointLimit: minSetpoint,
          absMaxCoolSetpointLimit: maxSetpoint,
          maxCoolSetpointLimit: maxSetpoint,
        },
      },
      handlers: {
        thermostat: {
          systemModeChange: ({ systemMode }: { systemMode: number }) =>
            this.run(() => this.setSystemMode(systemMode)),
          occupiedHeatingSetpointChange: ({ occupiedHeatingSetpoint }: { occupiedHeatingSetpoint: number }) =>
            this.requestSetpoint({ heat: occupiedHeatingSetpoint }),
          occupiedCoolingSetpointChange: ({ occupiedCoolingSetpoint }: { occupiedCoolingSetpoint: number }) =>
            this.requestSetpoint({ cool: occupiedCoolingSetpoint }),
        },
      },
    };
    this.published.push({ accessory: this.thermostat, state: () => ({ thermostat: this.thermostatState() }) });

    const addCompanion = (role: string, name: string, deviceType: MatterAccessory['deviceType'], options: CompanionOptions) => {
      const { state, fixed = {}, handlers } = options;
      const companionContext: JciHitachiMatterContext = { thingName: ThingName, role };

      const clusters: ClusterStates = {};
      for (const [cluster, attributes] of Object.entries(state())) {
        clusters[cluster] = { ...attributes, ...fixed[cluster] };
      }

      this.published.push({
        accessory: {
          ...information,
          UUID: uuid.generate(`${ThingName}:${role}`),
          // The function's name is what tells the tiles apart, so the unit's gives way.
          displayName: `${fitLabel(displayName, LABEL_MAX_BYTES - Buffer.byteLength(` ${name}`))} ${name}`,
          serialNumber: `${serialNumber.slice(-(LABEL_MAX_BYTES - role.length - 1))}-${role}`,
          deviceType,
          context: companionContext,
          clusters: clusters as MatterAccessory['clusters'],
          ...(handlers ? { handlers } : {}),
        },
        state,
      });
    };

    const addSwitch = (role: string, name: string, isOn: () => boolean, set: (on: boolean) => Promise<void>) => {
      addCompanion(role, name, deviceTypes.OnOffOutlet, {
        state: () => ({ onOff: { onOff: isOn() } }),
        handlers: {
          onOff: {
            on: () => this.run(async () => isOn() || set(true)),
            off: () => this.run(async () => !isOn() || set(false)),
          },
        },
      });
    };

    addCompanion('fan', '風速', deviceTypes.Fan, {
      state: () => ({ fanControl: this.fanState() }),
      fixed: { fanControl: { fanModeSequence: FAN_MODE_SEQUENCE_OFF_LOW_MED_HIGH } },
      handlers: {
        fanControl: {
          fanModeChange: ({ fanMode }: { fanMode: number }) =>
            this.run(() => this.setFanMode(fanMode)),
          percentSettingChange: ({ percentSetting }: { percentSetting: number | null }) =>
            this.run(() => this.setFanPercent(percentSetting)),
        },
      },
    });

    if (this.unit.isShown('showHumiditySensor')) {
      addCompanion('humidity', '濕度', deviceTypes.HumiditySensor, {
        state: () => ({ relativeHumidityMeasurement: { measuredValue: toHundredths(this.unit.device.IndoorHumidity) } }),
      });
    }

    if (this.unit.isShown('showAirQualitySensor')) {
      addCompanion('air-quality', '空氣品質', deviceTypes.AirQualitySensor, {
        state: () => ({
          // 0 = unknown.
          airQuality: { airQuality: this.unit.device.PM25 === undefined ? 0 : this.unit.airQuality },
          pm25ConcentrationMeasurement: { measuredValue: this.unit.device.PM25 ?? null },
        }),
        fixed: { pm25ConcentrationMeasurement: { measurementUnit: UNIT_MICROGRAMS_PER_CUBIC_METER } },
      });
    }

    if (this.unit.isShown('showFrostWash')) {
      // A contact sensor and not a leak sensor as in HomeKit: Apple doesn't list Matter leak
      // sensors as supported in the Home app. Open (false) means a wash is recommended.
      addCompanion('frost-wash-notice', '凍結洗淨通知', deviceTypes.ContactSensor, {
        state: () => ({ booleanState: { stateValue: !this.unit.device.CleanNotification } }),
      });
    }

    if (this.unit.isHost) {
      addSwitch('quick-mode', '快速運轉', () => !!this.unit.device.QuickMode,
        (on) => this.send(ClimateCommandType.QuickMode, on ? 1 : 0));
    }

    if (this.unit.isHost && this.unit.isShown('showFrostWash')) {
      addSwitch('frost-wash', '凍結洗淨', () => !!this.unit.device.CleanSwitch,
        (on) => this.send(ClimateCommandType.CleanSwitch, on ? 1 : 0));
      addSwitch('auto-frost-wash', '自動凍結洗淨', () => this.unit.autoCleanEnabled,
        (on) => this.unit.setAutoClean(on));
    }
  }

  /** The unit's own accessory first, then its companions. */
  public get accessories(): MatterAccessory[] {
    return this.published.map(({ accessory }) => accessory);
  }

  /** The unit's own accessory. */
  public get UUID(): string {
    return this.thermostat.UUID;
  }

  public async updateStatus() {

    if (this.unit.device.FanSpeed) {
      this.lastFanSpeed = this.unit.device.FanSpeed;
    }

    if (this.pendingCommands > 0) {
      // The unit doesn't have the new values yet, so this would put the old ones back.
      // run() pushes once the commands are through.
      return;
    }

    // Values that didn't change are ignored, and repeating them undoes changes the unit
    // didn't take.
    const updates: Promise<void>[] = [];
    for (const { accessory, state } of this.published) {
      for (const [cluster, attributes] of Object.entries(state())) {
        updates.push(this.push(accessory, cluster, attributes));
      }
    }
    await Promise.all(updates);
  }

  private async push(accessory: MatterAccessory, cluster: string, attributes: Record<string, unknown>) {
    try {
      await this.platform.api.matter?.updateAccessoryState(accessory.UUID, cluster, attributes);
    } catch (error) {
      this.platform.log.debug(`Matter: could not update ${cluster} of '${accessory.displayName}': ${error}`);
    }
  }

  public saveAutoClean(value: boolean) {
    this.thermostat.context.autoClean = value;
    this.platform.api.matter?.updatePlatformAccessories([this.thermostat]).catch((error) => {
      this.platform.log.debug(`Matter: could not store the settings of '${this.thermostat.displayName}': ${error}`);
    });
  }

  public dispose() {
    if (this._pushTimeout) {
      clearTimeout(this._pushTimeout);
      this._pushTimeout = undefined;
    }
  }

  /** Runs a controller's command after those before it. Rejects when the unit didn't get it. */
  private async run(command: () => Promise<unknown>): Promise<void> {
    this.pendingCommands++;
    const result = this.queue.then(command);
    this.queue = result.catch(() => undefined);

    try {
      await result;
    } finally {
      this.pendingCommands--;
      this.pushSoon();
    }
  }

  // The unit doesn't always take exactly what was asked: temperatures are whole degrees and
  // the fan has a few speeds.
  private pushSoon() {
    if (this._pushTimeout) {
      clearTimeout(this._pushTimeout);
    }
    this._pushTimeout = setTimeout(() => {
      this._pushTimeout = undefined;
      this.updateStatus().catch((error) => this.platform.log.debug(`Matter: update failed: ${error}`));
    }, PUSH_DELAY);
  }

  private async send(command: ClimateCommandType, value: number) {
    if (!await this.unit.sendCommand(command, value)) {
      throw new Error(`'${this.unit.name}' did not get the command: no connection to AirCloud Home right now.`);
    }
  }

  private async powerOn() {
    if (!this.unit.device.SwitchOn) {
      await this.send(ClimateCommandType.Power, 1);
    }
  }

  private thermostatState() {

    const setpoint = this.unit.targetTemperature * 100;
    const { activity } = this.unit;

    return {
      localTemperature: toHundredths(this.unit.device.IndoorTemperature),
      systemMode: this.systemMode,
      occupiedHeatingSetpoint: setpoint,
      occupiedCoolingSetpoint: setpoint,
      thermostatRunningState: { heat: activity === 'heating', cool: activity === 'cooling', fan: activity !== 'inactive' },
    };
  }

  private get systemMode(): number {

    const { SwitchOn, Mode } = this.unit.device;

    if (!SwitchOn) {
      return SYSTEM_MODE_OFF;
    }

    switch (Mode) {
      case ClimateMode.Cool:
        return SYSTEM_MODE_COOL;
      case ClimateMode.Heat:
        return SYSTEM_MODE_HEAT;
      default:
        // The Home app's thermostat has no Dry or Fan-only mode; Auto is the closest, as in
        // HomeKit. Controllers that know those modes can still choose them.
        return SYSTEM_MODE_AUTO;
    }
  }

  private async setSystemMode(systemMode: number) {

    if (systemMode === this.systemMode) {
      return;
    }

    if (systemMode === SYSTEM_MODE_OFF) {
      await this.send(ClimateCommandType.Power, 0);
      return;
    }

    const mode = MODE_BY_SYSTEM_MODE[systemMode];
    if (mode === undefined) {
      throw new Error(`'${this.unit.name}' has no system mode ${systemMode}.`);
    }

    await this.powerOn();
    if (this.unit.device.Mode !== mode) {
      await this.send(ClimateCommandType.Mode, mode);
    }
  }

  private requestSetpoint(setpoint: { heat?: number; cool?: number }): Promise<void> {
    Object.assign(this.requestedSetpoints, setpoint);
    return this.run(() => this.applySetpoints());
  }

  /**
   * Sets the unit's one target temperature from whichever setpoint was written. When both
   * arrived together, the running mode's counts, and in the other modes their middle.
   */
  private async applySetpoints() {

    const { heat, cool } = this.requestedSetpoints;
    const { Mode, TemperatureSetting, TemperatureSettingMin, TemperatureSettingMax } = this.unit.device;
    this.requestedSetpoints = {};

    let requested = heat ?? cool;
    if (heat !== undefined && cool !== undefined) {
      requested = Mode === ClimateMode.Heat ? heat : Mode === ClimateMode.Cool ? cool : (heat + cool) / 2;
    }
    if (requested === undefined) {
      return;
    }

    const temperature = clamp(Math.round(requested / 100), TemperatureSettingMin, TemperatureSettingMax);
    if (temperature !== TemperatureSetting) {
      await this.send(ClimateCommandType.TargetTemperature, temperature);
    }
  }

  /** The speed shown: off while the unit is off, and while it chooses the speed itself. */
  private get fanSpeed(): number {
    const { SwitchOn, FanSpeed, FanSpeedMax } = this.unit.device;
    return SwitchOn ? Math.min(FanSpeed ?? FAN_SPEED_AUTO, FanSpeedMax) : FAN_SPEED_AUTO;
  }

  private fanState() {
    const speed = this.fanSpeed;
    const percent = Math.round(speed * 100 / this.unit.device.FanSpeedMax);
    const fanMode = speed === FAN_SPEED_AUTO ? FAN_MODE_OFF
      : percent <= 33 ? FAN_MODE_LOW
        : percent <= 67 ? FAN_MODE_MEDIUM : FAN_MODE_HIGH;

    return { fanMode, percentSetting: percent, percentCurrent: percent };
  }

  private async setFanSpeed(speed: number) {
    if (this.unit.device.FanSpeed !== speed) {
      await this.send(ClimateCommandType.FanSpeed, speed);
    }
  }

  // Switching the fan off hands the speed back to the unit, which keeps running. Switching it
  // on, or choosing a speed, also starts a unit that is off.
  private async setFanMode(fanMode: number) {

    if (fanMode === this.fanState().fanMode) {
      return;
    }

    if (fanMode === FAN_MODE_OFF) {
      await this.setFanSpeed(FAN_SPEED_AUTO);
      return;
    }

    await this.powerOn();

    if (fanMode === FAN_MODE_LOW || fanMode === FAN_MODE_MEDIUM || fanMode === FAN_MODE_HIGH) {
      if (this.fanState().fanMode !== fanMode) {
        await this.setFanSpeed(Math.max(Math.floor(this.unit.device.FanSpeedMax * fanMode / FAN_MODE_HIGH), 1));
      }
    } else if (this.fanSpeed === FAN_SPEED_AUTO) {
      await this.setFanSpeed(Math.min(this.lastFanSpeed, this.unit.device.FanSpeedMax));
    }
  }

  private async setFanPercent(percent: number | null) {

    if (percent === null || percent === this.fanState().percentSetting) {
      return;
    }

    if (percent === 0) {
      await this.setFanSpeed(FAN_SPEED_AUTO);
      return;
    }

    const { FanSpeedMax } = this.unit.device;

    await this.powerOn();
    await this.setFanSpeed(clamp(Math.round(percent * FanSpeedMax / 100), 1, FanSpeedMax));
  }

}
