import {
  API,
  APIEvent,
  Characteristic,
  DynamicPlatformPlugin,
  Logger,
  MatterAccessory,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import JciHitachiAWSAPI from './jci-hitachi-aws-api';
import { AWSThings, AWSThingDictionary } from './jci-hitachi-models';
import ClimateUnit from './climate-unit';
import ClimateAccessory from './accessories/climate';
import ClimateMatterAccessory from './accessories/climate-matter';
import JciHitachiPlatformLogger from './logger';
import { JciHitachiAccessoryContext, JciHitachiMatterContext, JciHitachiPlatformConfig, Protocol } from './types';
import {
  LOGIN_RETRY_DELAY,
  MATTER_MIN_HOMEBRIDGE_VERSION,
  MATTER_REGISTER_ATTEMPTS,
  MATTER_REGISTER_RETRY_DELAY,
  MATTER_REGISTRATION_PAYLOAD_TIMEOUT,
  MAX_LOGIN_RETRY_DELAY,
  PLATFORM_NAME,
  PLUGIN_NAME,
} from './settings';

const SUPPORT_DEVICE_TYPE = {
  CLIMATE: 1,
  DEHUMIDIFIER: 2,
  AIR_PURIFIER: 3
}

const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * JciHitachi JciHitachiAWSAPI Platform Plugin for Homebridge
 * Based on https://github.com/homebridge/homebridge-plugin-template
 */
export default class JciHitachiPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic: typeof Characteristic = this.api.hap.Characteristic;

  // Used to track restored cached accessories
  private readonly accessories: PlatformAccessory<JciHitachiAccessoryContext>[] = [];

  // The same for Matter, by UUID: restored from the cache or registered by this run.
  private readonly matterAccessories = new Map<string, MatterAccessory>();

  // Matter is switched on for this bridge and the running Homebridge is recent enough.
  private matterEnabled = false;

  // Matter registrations and removals run one after another.
  private matterQueue: Promise<void> = Promise.resolve();

  // Units that have been handed to publishOverMatter().
  private readonly matterUnits = new Set<ClimateUnit>();

  private _loginRetryTimeout: NodeJS.Timeout | undefined;
  private reconnectAttempts = 0;
  private isShuttingDown = false;

  public jciHitachiAWSAPI: JciHitachiAWSAPI;
  public readonly log: JciHitachiPlatformLogger;

  public platformConfig: JciHitachiPlatformConfig;

  protected units:{[thingName:string]:ClimateUnit} = {};

  /**
   * This constructor is where you should parse the user config
   * and discover/register accessories with Homebridge.
   *
   * @param logger Homebridge logger
   * @param config Homebridge platform config
   * @param api Homebridge API
   */
  constructor(
    homebridgeLogger: Logger,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.platformConfig = config as JciHitachiPlatformConfig;

    // Initialise logging utility
    this.log = new JciHitachiPlatformLogger(homebridgeLogger, this.platformConfig.debugMode);

    this.jciHitachiAWSAPI = new JciHitachiAWSAPI(
      this.platformConfig.email,
      this.platformConfig.password,
      this.log
    );
    
    this.jciHitachiAWSAPI.setCallback(this.notifyCallback.bind(this));

    /**
     * When this event is fired it means Homebridge has restored all cached accessories from disk.
     * Dynamic Platform plugins should only register new accessories after this event was fired,
     * in order to ensure they weren't added to homebridge already. This event can also be used
     * to start discovery of new accessories.
     */
    this.api.on(APIEvent.DID_FINISH_LAUNCHING, () => {
      this.log.debug('Finished launching and restored cached accessories.');
      this.configurePlugin();
    });

    // Disconnect from AWS IoT cleanly when Homebridge shuts down or restarts,
    // instead of leaving the MQTT session to die by keep-alive timeout.
    this.api.on(APIEvent.SHUTDOWN, () => {
      this.isShuttingDown = true;
      this.clearReconnect();
      Object.values(this.units).forEach(unit => unit.dispose());
      this.jciHitachiAWSAPI.Logout().catch(() => {});
    });
  }

  protected notifyCallback (thing: AWSThings|undefined){

    if(this.jciHitachiAWSAPI.isConnected == false){
      this.scheduleReconnect();
      return;
    }

    if(thing === undefined) return;

    // Don't dump the thing itself: it holds the coordinates of the user's home.
    this.log.debug(`NotifyCallback: '${thing.CustomDeviceName}' (${thing.ThingName})`);

    const unit = this.units[thing.ThingName];

    if(unit !== undefined){
      unit.updateStatus().catch((error) => {
        this.log.error(`Could not update '${thing.CustomDeviceName}': ${error}`);
      });
      this.publishOverMatter(unit);
    }
    else if(this.isSupportedDevice(thing.DeviceType) && !this.isIgnoredDevice(thing.ThingName)){
      // Only a supported-but-unregistered device (e.g. an AC added mid-session)
      // warrants a re-discovery. Unsupported things (dehumidifiers, purifiers)
      // and user-ignored devices are never registered, so re-discovering on
      // their pushes would loop forever.
      this.log.debug(`NotifyCallback: ${thing.ThingName} is not registered.`);
      this.discoverDevices();
    }

  }

  async configurePlugin() {
    this.checkMatter();
    await this.loginAndDiscoverDevices();
  }

  /**
   * Matter needs a recent Homebridge and has to be switched on for the bridge the plugin
   * runs on. Without it every unit is published over HomeKit, whatever its setting.
   */
  private checkMatter() {

    const { protocol, devices } = this.platformConfig;
    const isWanted = [protocol, ...(devices ?? []).map(device => device.protocol)]
      .some(value => value === 'both' || value === 'matter');
    const isRecent = this.api.versionGreaterOrEqual?.(MATTER_MIN_HOMEBRIDGE_VERSION) ?? false;
    // With externalsOnly the bridge itself, which all the accessories are behind, isn't on Matter.
    const isOn = (this.api.isMatterAvailable?.() ?? false) && (this.api.isMatterEnabled?.() ?? false)
      && !(this.api.isMatterExternalsOnly?.() ?? false);

    this.matterEnabled = isRecent && isOn && this.api.matter !== undefined;

    if (isWanted && !this.matterEnabled) {
      this.log.warn('Some air conditioners are set to Matter, but '
        + (isRecent ? 'Matter is switched off for the bridge this plugin runs on. '
          : `this needs Homebridge ${MATTER_MIN_HOMEBRIDGE_VERSION} or newer (this is ${this.api.serverVersion}). `)
        + 'Publishing them over HomeKit instead.');
    }
  }

  /** How a unit is published: its own setting, else the default for all units. */
  private resolveProtocol(thingName: string): Protocol {
    if (!this.matterEnabled) {
      return 'hap';
    }
    const device = this.platformConfig.devices?.find(d => d.thingName === thingName);
    const protocol = device?.protocol ?? this.platformConfig.protocol;
    return protocol === 'both' || protocol === 'matter' ? protocol : 'hap';
  }

  async loginAndDiscoverDevices() {
    if (!this.platformConfig.email) {
      this.log.error('Email is not configured - aborting plugin start. '
        + 'Please set the field `email` in your config and restart Homebridge.');
      return;
    }

    if (!this.platformConfig.password) {
      this.log.error('Password is not configured - aborting plugin start. '
        + 'Please set the field `password` in your config and restart Homebridge.');
      return;
    }

    if(this.jciHitachiAWSAPI === undefined || this.jciHitachiAWSAPI.isLoginFailed == true){

        // Tear down the failed instance before abandoning it. Its mqtt5 client keeps
        // retrying internally (e.g. AWS_ERROR_HTTP_WEBSOCKET_UPGRADE_FAILURE with stale
        // credentials never succeeds), so an orphaned instance would spam connect
        // failures and leak the native client.
        const previousTokens = this.jciHitachiAWSAPI?.aws_tokens;
        this.jciHitachiAWSAPI?.Logout().catch(() => {});

        // Create JciHitachiAWSAPI communication module
        this.jciHitachiAWSAPI = new JciHitachiAWSAPI(
          this.platformConfig.email,
          this.platformConfig.password,
          this.log
        );

        // Hand the tokens over so Login() can keep using the refresh token instead
        // of falling back to a password login on every reconnect attempt.
        this.jciHitachiAWSAPI.aws_tokens = previousTokens;

        this.jciHitachiAWSAPI.setCallback(this.notifyCallback.bind(this));
    }


    this.log.info('Signing in to AirCloud Home.');
    this.jciHitachiAWSAPI.Login()
      .then((loggedIn) => {
        if(loggedIn && this.jciHitachiAWSAPI.isConnected){
          this.log.info('Signed in to AirCloud Home.');
          // Cancel any retry that got armed by the disconnection event Logout() fires
          // mid-login, otherwise it would later kick off a spurious reconnect cycle.
          this.clearReconnect();
          this.discoverDevices();
        }
        else{
          this.scheduleReconnect();
        }

      })
      .catch((error) => {
        this.log.error(`Sign-in failed: ${error}`);
        this.scheduleReconnect();
      });
  }

  /**
   * Schedules a single reconnect attempt with exponential backoff.
   *
   * We never stop retrying: when the cloud is down for maintenance the plugin keeps
   * trying (with a capped delay) and recovers on its own once the service is back.
   * The pending-timer guard prevents the connect/disconnect storm (issue #11) that
   * happened when every accessory and every dropped-connection event scheduled its
   * own retry.
   */
  scheduleReconnect() {
    if (this._loginRetryTimeout || this.isShuttingDown) {
      // A retry is already pending - don't stack timers.
      return;
    }

    const delay = Math.min(
      LOGIN_RETRY_DELAY * Math.pow(2, this.reconnectAttempts),
      MAX_LOGIN_RETRY_DELAY,
    );
    this.reconnectAttempts++;

    const seconds = Math.round(delay / 1000);

    if (this.reconnectAttempts < 3) {
      // AWS closes the connection about once a day, so a first drop is routine.
      this.log.info(`Not connected to AirCloud Home. Reconnecting in ${seconds} seconds.`);
    } else {
      this.log.warn(`Still not connected to AirCloud Home after ${this.reconnectAttempts - 1} attempts. `
        + `Trying again in ${seconds} seconds. The cloud may be down for maintenance; if this keeps happening, `
        + 'check the email and password in the plugin settings.');
    }

    this._loginRetryTimeout = setTimeout(() => {
      this._loginRetryTimeout = undefined;
      this.loginAndDiscoverDevices();
    }, delay);
  }

  /** Cancels a pending reconnect timer and resets the backoff counter. */
  clearReconnect() {
    if (this._loginRetryTimeout) {
      clearTimeout(this._loginRetryTimeout);
      this._loginRetryTimeout = undefined;
    }
    this.reconnectAttempts = 0;
  }

  /**
   * This function is invoked when Homebridge restores cached accessories from disk at startup.
   * It should be used to set up event handlers for characteristics and update respective values.
   */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.info(`Loading accessory '${accessory.displayName}' from cache.`);

    /**
     * We don't have to set up the handlers here,
     * because our device discovery function takes care of that.
     *
     * But we need to add the restored accessory to the
     * accessories cache so we can access it during that process.
     */
    this.accessories.push(accessory as PlatformAccessory<JciHitachiAccessoryContext>);
  }

  /** The same for Matter accessories (Homebridge 2.x). */
  configureMatterAccessory(accessory: MatterAccessory) {
    this.log.info(`Loading Matter accessory '${accessory.displayName}' from cache.`);
    this.matterAccessories.set(accessory.UUID, accessory);
  }

  isSupportedDevice(deviceType:number): boolean {

    if(deviceType == SUPPORT_DEVICE_TYPE.CLIMATE){
      return true;
    }

    this.log.debug(`isUnsupportedDevice: ${deviceType}`);

    return false;

  }

  /** True when the user excluded this device from HomeKit via the settings UI. */
  isIgnoredDevice(thingName: string): boolean {
    return (this.platformConfig.ignoredDevices ?? []).includes(thingName);
  }

  /**
   * Fetches all of the user's devices from JciHitachiAWSAPI and sets up handlers.
   *
   * Accessories must only be registered once. Previously created accessories
   * must not be registered again to prevent "duplicate UUID" errors.
   */
  async discoverDevices() {
    
    this.log.debug('Discovering devices on AirCloud Home.');

    try {
      const aws_thing_dict:AWSThingDictionary | undefined = this.jciHitachiAWSAPI.getDevices();

      if (aws_thing_dict === undefined) {
        return;
      }

      // Loop over the discovered (indoor) devices and register each
      // one if it has not been registered before.
      for (const thingName in aws_thing_dict.getAllThings()) {

        const device:AWSThings|undefined = aws_thing_dict.getDevice(thingName);

        if(device === undefined) {
          continue;
        }

        // Check if the device is supported
        if (!this.isSupportedDevice(device.DeviceType)) {
          this.log.info(`Skipping unsupported device '${device.CustomDeviceName}' (type ${device.DeviceType}).`);
          continue;
        }

        // Check if the user excluded the device via the settings UI
        if (this.isIgnoredDevice(device.ThingName)) {
          this.log.info(`Skipping ignored device '${device.CustomDeviceName}' (${device.ThingName}).`);
          continue;
        }

        // Generate a unique id for the accessory.
        // This should be generated from something globally unique,
        // but constant, for example, the device serial number or MAC address
        const uuid = this.api.hap.uuid.generate(device.ThingName);

        // Check if an accessory with the same uuid has already been registered and restored from
        // the cached devices we stored in the `configureAccessory` method above.
        const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);
        const matterContext = this.getMatterContext(device.ThingName);

        // Re-discovery (after a reconnect) must reuse the existing unit, otherwise every run
        // spawns another one whose refresh setInterval is never cleared, multiplying the
        // polling over time.
        let unit = this.units[device.ThingName];

        // Keep showing the last known state until the first status response.
        device.inheritPayloads(unit?.device ?? existingAccessory?.context.device);
        device.inheritPayloads({ registrationPayload: matterContext?.registration });

        if (existingAccessory !== undefined) {
          existingAccessory.context.device = device;
          this.api.updatePlatformAccessories([existingAccessory]);
        }

        if (unit !== undefined) {
          unit.device = device;
        } else {
          unit = new ClimateUnit(this, device, existingAccessory?.context.autoClean ?? matterContext?.autoClean);
          this.units[device.ThingName] = unit;

          if (this.resolveProtocol(device.ThingName) !== 'matter') {
            this.publishOverHomeKit(unit, uuid, existingAccessory);
          }
        }

        unit.start();
        this.publishOverMatter(unit);
      }

      // At this point, we set up all devices from JciHitachiAWSAPI, but we did not unregister
      // cached devices that do not exist on the JciHitachiAWSAPI account anymore.
      // An empty device list is far more likely a cloud problem than an account that lost every
      // unit, and removing accessories also deletes their rooms, scenes and automations.
      const isListEmpty = Object.keys(aws_thing_dict.getAllThings()).length === 0;
      if (isListEmpty && this.accessories.length + this.matterAccessories.size > 0) {
        this.log.warn('AirCloud Home returned no devices. Keeping the existing accessories.');
      }

      const getRemovalReason = (thingName: string): string | undefined => {
        if (!isListEmpty && !aws_thing_dict.hasThingName(thingName)) {
          return 'it is no longer on the AirCloud Home account.';
        }
        return this.isIgnoredDevice(thingName) ? 'it is switched off in the plugin settings.' : undefined;
      };

      // Dispose the unit (stops its polling interval) and forget it. Without this, a device
      // re-added to the account mid-session would be treated as already registered and never
      // appear in HomeKit until a restart.
      for (const thingName of Object.keys(this.units)) {
        if (getRemovalReason(thingName) !== undefined) {
          this.units[thingName].dispose();
          delete this.units[thingName];
        }
      }

      // Iterate over a copy because removals splice the array.
      for (const cachedAccessory of [...this.accessories]) {

        if (cachedAccessory.context.device) {
          // Restored from the cache, the context is plain JSON without the ThingName getter.
          const thingName = cachedAccessory.context.device.ThingName
            ?? cachedAccessory.context.device.thingObject?.ThingName;

          const reason = getRemovalReason(thingName);
          if (reason !== undefined) {
            this.removeHomeKitAccessory(cachedAccessory, reason);
          }
        }
      }

      this.queueMatterWork(() => this.removeMatterAccessories(({ context }) => getRemovalReason(context.thingName)
        ?? (this.resolveProtocol(context.thingName) === 'hap' ? 'it is no longer published over Matter.' : undefined)));
    } catch (error) {
      this.log.error('An error occurred during device discovery. '
        + 'Turn on debug mode for more information.');
      this.log.debug(error);
    }
  }

  /** Creates the HomeKit accessory of a unit, or takes over the one restored from the cache. */
  private publishOverHomeKit(unit: ClimateUnit, uuid: string, existingAccessory?: PlatformAccessory<JciHitachiAccessoryContext>) {

    const { device } = unit;

    if (existingAccessory !== undefined) {
      this.log.debug(`Restoring accessory '${existingAccessory.displayName}' (${device.ThingName}) from cache.`);
      unit.attach(new ClimateAccessory(this, existingAccessory, unit));
      return;
    }

    this.log.info(`Adding accessory '${device.CustomDeviceName}' (${device.ThingName}).`);

    const accessory = new this.api.platformAccessory<JciHitachiAccessoryContext>(device.CustomDeviceName, uuid);

    // The context is stored with the accessory and restored at the next start.
    accessory.context.device = device;
    accessory.context.autoClean = unit.autoCleanSetting;

    unit.attach(new ClimateAccessory(this, accessory, unit));

    // Link the accessory to your platform
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);

    // Track it so the next discovery run treats it as existing instead of
    // registering the same UUID again.
    this.accessories.push(accessory);
  }

  private removeHomeKitAccessory(accessory: PlatformAccessory<JciHitachiAccessoryContext>, reason: string) {

    this.log.info(`Removing accessory '${accessory.displayName}' from HomeKit: ${reason}`);
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);

    // Without this, the next discovery run would unregister it again.
    const index = this.accessories.indexOf(accessory);
    if (index >= 0) {
      this.accessories.splice(index, 1);
    }
  }

  /** What was stored with a unit's own Matter accessory. */
  private getMatterContext(thingName: string): JciHitachiMatterContext | undefined {
    for (const { context } of this.matterAccessories.values()) {
      if (context.thingName === thingName && context.role === undefined) {
        return context as JciHitachiMatterContext;
      }
    }
    return undefined;
  }

  private queueMatterWork(work: () => Promise<void>) {
    this.matterQueue = this.matterQueue.then(work).catch((error) => {
      this.log.error(`Matter: ${error}`);
    });
  }

  /**
   * Publishes a unit over Matter if its setting asks for it, once per run. Called again on
   * every status, because a unit that hasn't reported its state yet has to wait: a controller
   * would be shown, and act on, made-up values. Until then an accessory from the last run
   * stays in the controllers with the state it had.
   */
  private publishOverMatter(unit: ClimateUnit) {

    if (this.matterUnits.has(unit) || unit.device.statusPayload === undefined
      || this.resolveProtocol(unit.device.ThingName) === 'hap') {
      return;
    }

    this.matterUnits.add(unit);
    this.queueMatterWork(() => this.registerMatterAccessories(unit));
  }

  private async registerMatterAccessories(unit: ClimateUnit) {

    const { matter } = this.api;
    const { ThingName } = unit.device;

    const deadline = Date.now() + MATTER_REGISTRATION_PAYLOAD_TIMEOUT;
    while (unit.device.registrationPayload === undefined && Date.now() < deadline) {
      await wait(250);
    }

    if (matter === undefined || this.isShuttingDown || this.units[ThingName] !== unit) {
      return;
    }

    const climate = new ClimateMatterAccessory(this, unit);
    const { accessories } = climate;
    const homeKitAccessory = this.accessories.find(({ UUID }) => UUID === this.api.hap.uuid.generate(ThingName));
    const isMatterOnly = this.resolveProtocol(ThingName) === 'matter';

    this.log.info(`${this.matterAccessories.has(climate.UUID) ? 'Restoring' : 'Adding'} Matter accessory `
      + `'${unit.name}' (${ThingName}).`);

    if (!await this.registerWithMatter(climate)) {
      if (isMatterOnly && homeKitAccessory !== undefined) {
        this.log.warn(`'${unit.name}' stays in HomeKit for now. Restart Homebridge to try Matter again.`);
        this.publishOverHomeKit(unit, homeKitAccessory.UUID, homeKitAccessory);
      }
      return;
    }

    accessories.forEach(accessory => this.matterAccessories.set(accessory.UUID, accessory));

    if (this.units[ThingName] !== unit) {
      // Taken off the account meanwhile; the clean-up queued by that discovery removes them.
      return;
    }

    unit.attach(climate);
    await climate.updateStatus();

    // Functions switched off in the settings since the last run.
    await this.removeMatterAccessories(({ UUID, context }) =>
      (context.thingName === ThingName && !accessories.some(accessory => accessory.UUID === UUID)
        ? 'this function is switched off in the plugin settings.' : undefined));

    // Only now that its successor is there.
    if (isMatterOnly && homeKitAccessory !== undefined) {
      this.removeHomeKitAccessory(homeKitAccessory, 'it is now published over Matter.');
    }
  }

  /** Registers a unit's accessories with the bridge and returns whether the unit itself was accepted. */
  private async registerWithMatter(climate: ClimateMatterAccessory): Promise<boolean> {

    const { matter } = this.api;

    for (let attempt = 1; matter !== undefined && !this.isShuttingDown; attempt++) {
      try {
        await matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, climate.accessories);

        // Homebridge doesn't fail the call for a refused accessory, it only logs why.
        return await matter.getAccessoryState(climate.UUID, 'thermostat') !== undefined;
      } catch (error) {
        if (attempt >= MATTER_REGISTER_ATTEMPTS) {
          this.log.error(`Could not publish '${climate.accessories[0].displayName}' over Matter: ${error}`);
          return false;
        }
        this.log.debug(`Matter registration attempt ${attempt} failed, retrying: ${error}`);
        await wait(MATTER_REGISTER_RETRY_DELAY);
      }
    }

    return false;
  }

  /** Removes the Matter accessories for which `getReason` has one. */
  private async removeMatterAccessories(getReason: (accessory: MatterAccessory) => string | undefined) {

    const { matter } = this.api;

    if (!this.matterEnabled || matter === undefined) {
      return;
    }

    // Iterate over a copy because removals change the map.
    for (const accessory of [...this.matterAccessories.values()]) {
      const reason = getReason(accessory);

      if (reason === undefined) {
        continue;
      }

      this.log.info(`Removing Matter accessory '${accessory.displayName}': ${reason}`);

      try {
        await matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.matterAccessories.delete(accessory.UUID);
      } catch (error) {
        this.log.error(`Could not remove Matter accessory '${accessory.displayName}': ${error}`);
      }
    }
  }

  /** Writes a changed accessory context (e.g. the 自動凍結洗淨 switch) to the Homebridge cache. */
  public saveAccessory(accessory: PlatformAccessory<JciHitachiAccessoryContext>) {
    this.api.updatePlatformAccessories([accessory]);
  }

}
