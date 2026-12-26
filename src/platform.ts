import {
  API,
  APIEvent,
  Characteristic,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import JciHitachiAWSAPI from './jci-hitachi-aws-api';
import { AWSThings, AWSThingDictionary } from './jci-hitachi-models';
import ClimateAccessory from './accessories/climate';
import JciHitachiPlatformLogger from './logger';
import { JciHitachiAccessoryContext, JciHitachiPlatformConfig, JciHitachiAccessory } from './types';
import {
  LOGIN_RETRY_DELAY,
  MAX_LOGIN_RETRY_DELAY,
  PLATFORM_NAME,
  PLUGIN_NAME,
} from './settings';

const SUPPORT_DEVICE_TYPE = {
  CLIMATE: 1,
  DEHUMIDIFIER: 2,
  AIR_PURIFIER: 3
}

/**
 * JciHitachi JciHitachiAWSAPI Platform Plugin for Homebridge
 * Based on https://github.com/homebridge/homebridge-plugin-template
 */
export default class JciHitachiPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic: typeof Characteristic = this.api.hap.Characteristic;

  // Used to track restored cached accessories
  private readonly accessories: PlatformAccessory<JciHitachiAccessoryContext>[] = [];

  private _loginRetryTimeout: NodeJS.Timeout | undefined;
  private reconnectAttempts = 0;
  private isShuttingDown = false;

  public jciHitachiAWSAPI: JciHitachiAWSAPI;
  public readonly log: JciHitachiPlatformLogger;

  public platformConfig: JciHitachiPlatformConfig;

  protected jciHitachiAccessoryDict:{[thingName:string]:JciHitachiAccessory} = {};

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
      Object.values(this.jciHitachiAccessoryDict).forEach(accessory => accessory.dispose());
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

    const jciHitachiAccessory = this.jciHitachiAccessoryDict[thing.ThingName];

    if(jciHitachiAccessory !== undefined){
      jciHitachiAccessory.updateStatus().catch((error) => {
        this.log.error(`Could not update '${thing.CustomDeviceName}' in HomeKit: ${error}`);
      });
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
    await this.loginAndDiscoverDevices();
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

        if (existingAccessory !== undefined) {
          // The accessory already exists
          this.log.debug(`Restoring accessory '${existingAccessory.displayName}' `
            + `(${device.ThingName}) from cache.`);

          // Keep showing the last known state until the first status response.
          device.inheritPayloads(existingAccessory.context.device);

          // If you need to update the accessory.context then you should run
          // `api.updatePlatformAccessories`. eg.:
          existingAccessory.context.device = device;
          this.api.updatePlatformAccessories([existingAccessory]);

          // Create the accessory handler only once. Re-discovery (after a
          // reconnect) must reuse the existing handler, otherwise every run
          // spawns another ClimateAccessory whose refresh setInterval is
          // never cleared, multiplying the polling over time.
          if (this.jciHitachiAccessoryDict[device.ThingName] === undefined) {
            const jciHitachiAccessory = this.createJciHitachiAccessory(device.DeviceType, this, existingAccessory);

            if(jciHitachiAccessory !== undefined){
              this.jciHitachiAccessoryDict[device.ThingName] = jciHitachiAccessory;
            }
          }

        } else {
          this.log.info(`Adding accessory '${device.CustomDeviceName}' (${device.ThingName}).`);
          // The accessory does not yet exist, so we need to create it
          const accessory = new this.api.platformAccessory<JciHitachiAccessoryContext>(
            device.CustomDeviceName, uuid);

          // Store a copy of the device object in the `accessory.context` property,
          // which can be used to store any data about the accessory you may need.
          accessory.context.device = device;

          // Create the accessory handler for the newly create accessory
          // this is imported from `platformAccessory.ts`
          let jciHitachiAccessory = this.createJciHitachiAccessory(device.DeviceType, this, accessory);

          if(jciHitachiAccessory !== undefined){
            this.jciHitachiAccessoryDict[device.ThingName] = jciHitachiAccessory;
          }


          // Link the accessory to your platform
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);

          // Track it so the next discovery run treats it as existing instead of
          // registering the same UUID again.
          this.accessories.push(accessory);
        }
      }

      // At this point, we set up all devices from JciHitachiAWSAPI, but we did not unregister
      // cached devices that do not exist on the JciHitachiAWSAPI account anymore.
      // An empty device list is far more likely a cloud problem than an account that lost every
      // unit, and removing accessories also deletes their rooms, scenes and automations.
      const isListEmpty = Object.keys(aws_thing_dict.getAllThings()).length === 0;
      if (isListEmpty && this.accessories.length > 0) {
        this.log.warn('AirCloud Home returned no devices. Keeping the existing accessories in HomeKit.');
      }

      // Iterate over a copy because removals splice the array.
      for (const cachedAccessory of [...this.accessories]) {

        if (cachedAccessory.context.device) {
          // Restored from the cache, the context is plain JSON without the ThingName getter.
          const thingName = cachedAccessory.context.device.ThingName
            ?? cachedAccessory.context.device.thingObject?.ThingName;

          const isGone = !isListEmpty && !aws_thing_dict.hasThingName(thingName);

          if (isGone || this.isIgnoredDevice(thingName)) {
            // This cached device does not exist on the AirCloud Home account
            // (anymore), or the user excluded it via the settings UI.
            this.log.info(`Removing accessory '${cachedAccessory.displayName}' (${thingName}): `
              + (isGone ? 'it is no longer on the AirCloud Home account.' : 'it is switched off in the plugin settings.'));

            this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [cachedAccessory]);

            // Dispose the handler (stops its polling interval) and forget the accessory.
            // Without this, the next discovery run would unregister it again, and a
            // device re-added to the account mid-session would be treated as already
            // registered and never appear in HomeKit until a restart.
            if (this.jciHitachiAccessoryDict[thingName] !== undefined) {
              this.jciHitachiAccessoryDict[thingName].dispose();
              delete this.jciHitachiAccessoryDict[thingName];
            }

            const index = this.accessories.indexOf(cachedAccessory);
            if (index >= 0) {
              this.accessories.splice(index, 1);
            }
          }
        }
      }
    } catch (error) {
      this.log.error('An error occurred during device discovery. '
        + 'Turn on debug mode for more information.');
      this.log.debug(error);
    }
  }

  /** Writes a changed accessory context (e.g. the 自動凍結洗淨 switch) to the Homebridge cache. */
  public saveAccessory(accessory: PlatformAccessory<JciHitachiAccessoryContext>) {
    this.api.updatePlatformAccessories([accessory]);
  }

  protected createJciHitachiAccessory(
    deviceType: number,
    platform: JciHitachiPlatform,
    accessory: PlatformAccessory<JciHitachiAccessoryContext>):JciHitachiAccessory|undefined {

      

    if(deviceType == SUPPORT_DEVICE_TYPE.CLIMATE){
      return new ClimateAccessory(platform, accessory);
        
    }

    this.log.info(`Skipping unsupported deviceType: '${deviceType}' `);
    
    return undefined;
  }

}
