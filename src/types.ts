import { PlatformConfig } from 'homebridge';
import {AWSThings, AWSThingRegistration} from './jci-hitachi-models';


/** How an air conditioner is published: over HomeKit (HAP), over Matter, or both while moving. */
export type Protocol = 'hap' | 'both' | 'matter';

export interface JciHitachiPlatformConfig extends PlatformConfig {
  email: string;
  password: string;
  debugMode: boolean;
  // Initial state of each device's 自動凍結洗淨 switch (host account only): start a
  // frost wash once a device has been off for AUTO_CLEAN_DELAY while its clean
  // notification is active. The switch state in HomeKit wins once it has been set.
  autoCleanWhenPowerOff?: boolean;
  // Which optional services each air conditioner exposes (issue #12), for devices
  // without their own entry in `devices`. All default to true; false removes the
  // service from HomeKit. showFrostWash covers the 凍結洗淨通知 sensor and the
  // 凍結洗淨 / 自動凍結洗淨 switches, and also disables the automatic frost wash.
  showFrostWash?: boolean;
  showHumiditySensor?: boolean;
  showAirQualitySensor?: boolean;
  // How each air conditioner is published, for devices without their own entry in
  // `devices`. Defaults to 'hap'; the others need Matter enabled on this bridge.
  protocol?: Protocol;
  // Per-device overrides of the show* options and the protocol, keyed by ThingName.
  // Managed via the device list in the plugin settings UI.
  devices?: JciHitachiDeviceConfig[];
  // ThingNames that must not be exposed to HomeKit. Managed via the device list
  // in the plugin settings UI.
  ignoredDevices?: string[];
}

export type ShowOption = 'showFrostWash' | 'showHumiditySensor' | 'showAirQualitySensor';

export interface JciHitachiDeviceConfig extends Partial<Record<ShowOption, boolean>> {
  thingName: string;
  protocol?: Protocol;
}

export interface JciHitachiAccessoryContext {
  device: AWSThings;
  // State of the 自動凍結洗淨 switch. Undefined until it is first toggled, in which
  // case autoCleanWhenPowerOff from the config applies.
  autoClean?: boolean;
}

/** Stored with each Matter accessory. Only the unit's own accessory (no role) holds more than the first two. */
export type JciHitachiMatterContext = {
  thingName: string;
  // Which of the unit's companion accessories this is, e.g. 'fan'.
  role?: string;
  // As in JciHitachiAccessoryContext.
  autoClean?: boolean;
  // The unit's static data, for a start at which it is slow to answer.
  registration?: AWSThingRegistration;
}

/** One way a unit is published, driven by its ClimateUnit. */
export abstract class JciHitachiAccessory {

  /** Shows the unit's current state. */
  public async updateStatus(): Promise<void>{}

  /** Keeps the state of the 自動凍結洗淨 switch across restarts. */
  public abstract saveAutoClean(value: boolean): void;

  /** Releases resources held by the handler (e.g. timers) when the accessory is unregistered. */
  public dispose(): void {}

}

