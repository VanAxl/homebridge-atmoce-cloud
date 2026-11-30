const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { AtmoceModbus } = require('./modbus');

let Service;
let Characteristic;

module.exports = (homebridge) => {
  Service = homebridge.hap.Service;
  Characteristic = homebridge.hap.Characteristic;

  homebridge.registerPlatform(
    'homebridge-atmoce-cloud',
    'AtmoceCloud',
    AtmoceCloudPlatform
  );
};

class AtmoceAccessory {
  constructor(name, services) {
    this.name = name;
    this.services = Array.isArray(services) ? services : [services];

    this.informationService = new Service.AccessoryInformation()
      .setCharacteristic(Characteristic.Manufacturer, 'Atmoce')
      .setCharacteristic(Characteristic.Model, 'Atmoce Cloud')
      .setCharacteristic(Characteristic.Name, name);
  }

  getServices() {
    return [this.informationService, ...this.services];
  }
}

class AtmoceCloudPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.config = config || {};

    this.debugEnabled = this.config.debug === true;

    this.token = null;
    this.stationId = this.config.stationId || null;
    this.stationName = this.config.stationName || null;

    this.lowBatteryThresholdPercent = Number(
      this.config.lowBatteryThresholdPercent || 20
    );

    this.batteryChargedThresholdPercent = Number(
      this.config.batteryChargedThresholdPercent || 90
    );

    this.showBattery = this.config.showBattery !== false;

    // Forced grid charge (Modbus TCP, local). Disabled unless explicitly enabled.
    this.enableForcedCharge = this.config.enableForcedCharge === true;
    // Upper bound of the power setpoint (HomeKit thermostat range), to protect
    // the subscribed power of the electricity contract.
    this.forcedChargeMaxPowerKw = Math.min(
      Math.max(Number(this.config.forcedChargeMaxPowerKw || 5), 0.5),
      7
    );
    // The power is set from the HomeKit thermostat and remembered across
    // restarts. Before the first change it starts at 3 kW (or at the legacy
    // forcedChargePowerKw value of older configs, no longer documented).
    this.forcedChargePowerKw = this.clampPower(
      Number(this.config.forcedChargePowerKw || 3)
    );
    this.powerStateFile = null;
    try {
      if (api && api.user && api.user.persistPath) {
        this.powerStateFile = path.join(
          api.user.persistPath(),
          'homebridge-atmoce-cloud-forced-charge.json'
        );
        const saved = JSON.parse(fs.readFileSync(this.powerStateFile, 'utf8'));
        if (Number.isFinite(Number(saved.powerKw))) {
          this.forcedChargePowerKw = this.clampPower(Number(saved.powerKw));
        }
      }
    } catch (e) {
      // No saved value yet: keep the configured one.
    }
    this.currentChargeKw = 0;
    // Extra Modbus re-reads after a command, so the thermostat shows the real
    // power within seconds instead of waiting for the next 60 s cycle.
    this.quickSyncDelaysMs = [8000, 25000];
    this.quickSyncTimers = [];
    this.forcedChargeTargetSoc = Math.min(
      Math.max(Number(this.config.forcedChargeTargetSocPercent || 80), 1),
      100
    );
    this.forcedChargeMaxDurationMinutes = Math.min(
      Math.max(Number(this.config.forcedChargeMaxDurationMinutes || 360), 1),
      1440
    );
    this.modbus = null;
    if (this.enableForcedCharge) {
      if (this.config.gatewayHost) {
        this.modbus = new AtmoceModbus({
          host: String(this.config.gatewayHost),
          port: Number(this.config.gatewayPort || 502),
        });
      } else {
        this.log.error(
          'enableForcedCharge is true but gatewayHost is missing: forced charge disabled'
        );
        this.enableForcedCharge = false;
      }
    }

    this.pollIntervalSeconds = Math.max(
      Number(this.config.pollIntervalSeconds || 60),
      30
    );

    this.services = {};

    this.debug('Plugin initialized');
    this.debug(`Config name=${this.config.name}`);
    this.debug(`stationId=${this.stationId}`);
    this.debug(`stationName=${this.stationName}`);
    this.debug(`pollIntervalSeconds=${this.pollIntervalSeconds}`);
    this.debug(`showBattery=${this.showBattery}`);
    this.debug(
      `enableForcedCharge=${this.enableForcedCharge} power=${this.forcedChargePowerKw}kW targetSoc=${this.forcedChargeTargetSoc}% maxDuration=${this.forcedChargeMaxDurationMinutes}min`
    );
    this.debug(`lowBatteryThresholdPercent=${this.lowBatteryThresholdPercent}`);
    this.debug(
      `batteryChargedThresholdPercent=${this.batteryChargedThresholdPercent}`
    );
  }

  clampPower(kw) {
    const stepped = Math.round(kw * 2) / 2;
    return Math.min(Math.max(stepped, 0.5), this.forcedChargeMaxPowerKw);
  }

  debug(message) {
    if (this.debugEnabled) {
      this.log(`[DEBUG] ${message}`);
    }
  }

  accessories(callback) {
    this.debug('Creating HomeKit services...');

    const solarService = new Service.LightSensor('Atmoce Solar Production');
    const houseService = new Service.LightSensor('Atmoce House Consumption');
    const gridImportService = new Service.LightSensor('Atmoce Grid Import');
    const gridExportService = new Service.LightSensor('Atmoce Grid Export');

    this.prepareLightSensor(solarService);
    this.prepareLightSensor(houseService);
    this.prepareLightSensor(gridImportService);
    this.prepareLightSensor(gridExportService);

    this.services.solar = solarService;
    this.services.house = houseService;
    this.services.gridImport = gridImportService;
    this.services.gridExport = gridExportService;

    const accessories = [
      new AtmoceAccessory('Atmoce Solar Production', solarService),
      new AtmoceAccessory('Atmoce House Consumption', houseService),
      new AtmoceAccessory('Atmoce Grid Import', gridImportService),
      new AtmoceAccessory('Atmoce Grid Export', gridExportService),
    ];

    if (this.showBattery) {
      const batteryOutletService = new Service.Outlet('Atmoce Battery');
      const batteryService = new Service.Battery('Battery Status');
      const batteryLevelService = new Service.HumiditySensor(
        'Atmoce Battery Level'
      );
      const batteryChargeService = new Service.LightSensor(
        'Atmoce Battery Charge'
      );
      const batteryDischargeService = new Service.LightSensor(
        'Atmoce Battery Discharge'
      );

      this.prepareOutlet(batteryOutletService);
      this.prepareHumiditySensor(batteryLevelService);
      this.prepareLightSensor(batteryChargeService);
      this.prepareLightSensor(batteryDischargeService);

      this.services.batteryOutlet = batteryOutletService;
      this.services.battery = batteryService;
      this.services.batteryLevel = batteryLevelService;
      this.services.batteryCharge = batteryChargeService;
      this.services.batteryDischarge = batteryDischargeService;

      accessories.unshift(
        new AtmoceAccessory('Atmoce Battery', [
          batteryOutletService,
          batteryService,
        ]),
        new AtmoceAccessory('Atmoce Battery Level', batteryLevelService)
      );
      accessories.push(
        new AtmoceAccessory('Atmoce Battery Charge', batteryChargeService),
        new AtmoceAccessory('Atmoce Battery Discharge', batteryDischargeService)
      );
    } else {
      this.debug('Battery accessories disabled (showBattery=false)');
    }

    if (this.enableForcedCharge) {
      const gridChargeService = new Service.Switch('Atmoce Grid Charge');
      gridChargeService
        .getCharacteristic(Characteristic.On)
        .onGet(() => this.forcedChargeActive === true)
        .onSet((value) => this.setForcedCharge(value));
      this.services.gridCharge = gridChargeService;
      this.forcedChargeActive = false;
      accessories.push(
        new AtmoceAccessory('Atmoce Grid Charge', gridChargeService)
      );

      // Thermostat used as a power setpoint: the target "temperature" is the
      // charge power in kW, the current "temperature" is the measured battery
      // charge power in kW, and Off/Heat mirrors the switch.
      const powerService = new Service.Thermostat('Atmoce Charge Power');
      powerService
        .getCharacteristic(Characteristic.TargetTemperature)
        .setProps({
          minValue: 0.5,
          maxValue: this.forcedChargeMaxPowerKw,
          minStep: 0.5,
        })
        .onGet(() => this.forcedChargePowerKw)
        .onSet((value) => this.setForcedChargePower(Number(value)));
      powerService
        .getCharacteristic(Characteristic.CurrentTemperature)
        .setProps({ minValue: 0, maxValue: 100, minStep: 0.1 })
        .onGet(() => this.currentChargeKw);
      powerService
        .getCharacteristic(Characteristic.TargetHeatingCoolingState)
        .setProps({ validValues: [0, 1] })
        .onGet(() => (this.forcedChargeActive ? 1 : 0))
        .onSet((value) => this.setForcedCharge(Number(value) === 1));
      powerService
        .getCharacteristic(Characteristic.CurrentHeatingCoolingState)
        .setProps({ validValues: [0, 1] })
        .onGet(() => (this.forcedChargeActive ? 1 : 0));
      powerService.updateCharacteristic(
        Characteristic.TargetTemperature,
        this.forcedChargePowerKw
      );
      this.services.gridChargePower = powerService;
      this.log(
        `Forced grid charge enabled: power range 0.5-${this.forcedChargeMaxPowerKw} kW (forcedChargeMaxPowerKw=${this.config.forcedChargeMaxPowerKw === undefined ? 'not set, default 5' : this.config.forcedChargeMaxPowerKw}), current ${this.forcedChargePowerKw} kW, target ${this.forcedChargeTargetSoc}%, max duration ${this.forcedChargeMaxDurationMinutes} min, gateway ${this.config.gatewayHost}`
      );
      accessories.push(
        new AtmoceAccessory('Atmoce Charge Power', powerService)
      );
    }

    this.debug(`Publishing ${accessories.length} accessories to Homebridge`);
    accessories.forEach((a) => this.debug(`Accessory created: ${a.name}`));

    callback(accessories);

    this.debug('Scheduling first refresh in 3 seconds');
    setTimeout(() => this.refresh(), 3000);

    this.debug(`Scheduling refresh every ${this.pollIntervalSeconds} seconds`);
    setInterval(() => this.refresh(), this.pollIntervalSeconds * 1000);
  }

  async setForcedCharge(value) {
    try {
      if (value) {
        this.log(
          `Starting forced grid charge: ${this.forcedChargePowerKw} kW, target ${this.forcedChargeTargetSoc}%, max ${this.forcedChargeMaxDurationMinutes} min`
        );
        await this.modbus.startForcedCharge({
          powerKw: this.forcedChargePowerKw,
          targetSoc: this.forcedChargeTargetSoc,
          durationMinutes: this.forcedChargeMaxDurationMinutes,
        });
        this.forcedChargeActive = true;
      } else {
        this.log('Stopping forced grid charge (battery back in normal mode)');
        await this.modbus.stopForcedCharge();
        this.forcedChargeActive = false;
      }
      this.publishForcedChargeState();
      this.scheduleQuickSync();
    } catch (e) {
      this.log.error('Forced grid charge command failed: ' + e.message);
      throw e;
    }
  }

  async setForcedChargePower(kw) {
    const power = this.clampPower(kw);
    this.forcedChargePowerKw = power;
    this.log(`Forced charge power set to ${power} kW`);

    try {
      if (this.powerStateFile) {
        fs.writeFileSync(
          this.powerStateFile,
          JSON.stringify({ powerKw: power })
        );
      }
    } catch (e) {
      this.log.error('Unable to save forced charge power: ' + e.message);
    }

    this.services.gridChargePower.updateCharacteristic(
      Characteristic.TargetTemperature,
      power
    );

    // A charge in progress picks the new power up by re-issuing the command.
    if (this.forcedChargeActive) {
      await this.setForcedCharge(true);
    }
  }

  scheduleQuickSync() {
    this.quickSyncTimers.forEach((t) => clearTimeout(t));
    this.quickSyncTimers = this.quickSyncDelaysMs.map((delay) => {
      const timer = setTimeout(() => this.syncForcedCharge(), delay);
      if (timer.unref) timer.unref();
      return timer;
    });
  }

  publishForcedChargeState() {
    const on = this.forcedChargeActive === true;
    this.services.gridCharge.updateCharacteristic(Characteristic.On, on);
    this.services.gridChargePower.updateCharacteristic(
      Characteristic.TargetHeatingCoolingState,
      on ? 1 : 0
    );
    this.services.gridChargePower.updateCharacteristic(
      Characteristic.CurrentHeatingCoolingState,
      on ? 1 : 0
    );
  }

  // Keeps the HomeKit switch in sync with the gateway, and releases the battery
  // once the target SOC is reached (the gateway can stay in remote mode).
  async syncForcedCharge() {
    if (!this.modbus) return;

    try {
      const state = await this.modbus.readForcedChargeState();
      this.debug(`Modbus state: ${JSON.stringify(state)}`);

      if (state.forcedCharging && state.soc >= this.forcedChargeTargetSoc) {
        this.log(
          `Target SOC reached (${state.soc}%), stopping forced grid charge`
        );
        await this.modbus.stopForcedCharge();
        state.forcedCharging = false;
      }

      this.forcedChargeActive = state.forcedCharging;
      this.publishForcedChargeState();

      // Measured charge power, read locally from the gateway (negative = charging).
      this.currentChargeKw =
        Math.round((Math.max(0, -state.batteryPowerW) / 1000) * 10) / 10;
      this.services.gridChargePower.updateCharacteristic(
        Characteristic.CurrentTemperature,
        this.currentChargeKw
      );
    } catch (e) {
      this.log.error('Modbus sync failed: ' + e.message);
    }
  }

  prepareOutlet(service) {
    this.debug(`Preparing outlet service: ${service.displayName}`);

    service
      .getCharacteristic(Characteristic.On)
      .onSet((value) => {
        this.debug(
          `Manual change ignored on ${service.displayName}: requested On=${value}`
        );
      });

    service.setCharacteristic(Characteristic.On, false);
    service.setCharacteristic(Characteristic.OutletInUse, false);
  }

  prepareLightSensor(service) {
    this.debug(`Preparing light sensor: ${service.displayName}`);

    service.setCharacteristic(
      Characteristic.CurrentAmbientLightLevel,
      0.0001
    );
  }

  prepareHumiditySensor(service) {
    this.debug(`Preparing humidity sensor: ${service.displayName}`);

    service.setCharacteristic(Characteristic.CurrentRelativeHumidity, 0);
  }

  prepareOccupancySensor(service) {
    this.debug(`Preparing occupancy sensor: ${service.displayName}`);

    service.setCharacteristic(
      Characteristic.OccupancyDetected,
      Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED
    );
  }

  async login() {
    this.debug('Starting Atmoce login...');

    const response = await axios.post(
      'https://www.atmocecloud.com/permission-auth/api/login',
      {
        username: this.config.username,
        encrypted: true,
        password: this.config.encryptedPassword,
        appType: 'web',
      },
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Origin: 'https://www.atmocecloud.com',
          Referer: 'https://www.atmocecloud.com/energy/login',
        },
      }
    );

    this.debug(`Login response code=${response.data?.code}`);

    if (!response.data || response.data.code !== 200 || !response.data.data) {
      throw new Error('Login failed: ' + JSON.stringify(response.data));
    }

    this.token = response.data.data.prefix + response.data.data.token;

    this.debug('Atmoce login OK');
    this.debug('Bearer token received');
  }

  async discoverStation() {
    if (this.stationId) {
      this.debug(`Using configured stationId=${this.stationId}`);
      return this.stationId;
    }

    this.debug('Starting station auto-discovery...');

    const response = await axios.post(
      'https://www.atmocecloud.com/energy-manage/multipleStation/getDropDownStationList',
      {},
      {
        headers: {
          Authorization: this.token,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      }
    );

    this.debug(
      'Station discovery raw response: ' + JSON.stringify(response.data)
    );

    const rawData = response.data?.data?.data;
    const stations = Array.isArray(rawData) ? rawData : [];

    this.debug(`Station count=${stations.length}`);

    if (!stations.length) {
      throw new Error(
        'No Atmoce station found. Raw response: ' + JSON.stringify(response.data)
      );
    }

    stations.forEach((s) => {
      this.debug(
        `Discovered station: name=${s.stationName}, stationId=${s.stationId}`
      );
    });

    let selectedStation = null;

    if (this.stationName) {
      selectedStation = stations.find((s) => {
        const name = s.stationName || '';
        return name.toLowerCase() === this.stationName.toLowerCase();
      });

      if (!selectedStation) {
        throw new Error('No station matching stationName: ' + this.stationName);
      }
    } else if (stations.length === 1) {
      selectedStation = stations[0];
    } else {
      this.debug('Multiple stations found:');
      stations.forEach((s) => {
        this.debug(`- ${s.stationName} / stationId=${s.stationId}`);
      });

      throw new Error(
        'Multiple Atmoce stations found. Please set stationName or stationId in config.'
      );
    }

    this.stationId = selectedStation.stationId;

    this.debug('Using Atmoce station: ' + selectedStation.stationName);
    this.debug(`Selected stationId=${this.stationId}`);

    return this.stationId;
  }

  async fetchData() {
    await this.discoverStation();

    this.debug(`Fetching live data for stationId=${this.stationId}`);

    const response = await axios.post(
      'https://www.atmocecloud.com/energy-manage/stationStatisticalData/getSingleStationsDetailData',
      {
        stationId: this.stationId,
      },
      {
        headers: {
          Authorization: this.token,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      }
    );

    this.debug(`Live data response code=${response.data?.code}`);

    if (!response.data || response.data.code !== 200 || !response.data.data) {
      throw new Error(
        'Invalid Atmoce response: ' + JSON.stringify(response.data)
      );
    }

    this.debug('Live data received: ' + JSON.stringify(response.data.data));

    return response.data.data;
  }

  async refresh() {
    const start = Date.now();
    this.debug('Refresh cycle started');

    try {
      if (!this.token) {
        this.debug('No token available, login required');
        await this.login();
      }

      let data;

      try {
        data = await this.fetchData();
      } catch (e) {
        this.debug('Token expired or data request failed, re-login...');
        this.debug(`First fetch failed: ${e.message}`);

        await this.login();
        data = await this.fetchData();
      }

      this.update(data);
      this.debug(
        `Refresh cycle completed in ${Date.now() - start} ms`
      );
    } catch (e) {
      this.log.error('Atmoce refresh failed: ' + e.message);
    }

    if (this.enableForcedCharge) {
      await this.syncForcedCharge();
    }
  }

  update(data) {
    const batterySoc = Number(data.storageSoe || 0);
    const solarPower = Number(data.generationPower || 0);
    const housePower = Number(data.consumptionPower || 0);
    const gridPower = Number(data.gridPower || 0);
    const batteryPower = Math.abs(Number(data.storagePower || 0));
    const storageStatusName = String(data.storageStatusName || '');

    const gridImport = gridPower > 0 ? gridPower : 0;
    const gridExport = gridPower < 0 ? Math.abs(gridPower) : 0;

    const batteryCharge =
      storageStatusName === 'Charging' ? batteryPower : 0;

    const batteryDischarge =
      storageStatusName === 'Discharging' ? batteryPower : 0;

    const batteryOutletActive =
      batterySoc >= this.batteryChargedThresholdPercent;

    this.debug(`Parsed values:`);
    this.debug(`batterySoc=${batterySoc}`);
    this.debug(`solarPower=${solarPower}`);
    this.debug(`housePower=${housePower}`);
    this.debug(`gridPower=${gridPower}`);
    this.debug(`gridImport=${gridImport}`);
    this.debug(`gridExport=${gridExport}`);
    this.debug(`batteryPower=${batteryPower}`);
    this.debug(`storageStatusName=${storageStatusName}`);
    this.debug(`batteryCharge=${batteryCharge}`);
    this.debug(`batteryDischarge=${batteryDischarge}`);
    this.debug(`batteryOutletActive=${batteryOutletActive}`);

    if (this.showBattery) {
      this.services.batteryOutlet
        .setCharacteristic(Characteristic.On, batteryOutletActive)
        .setCharacteristic(Characteristic.OutletInUse, batteryOutletActive);

      this.services.battery
        .setCharacteristic(Characteristic.BatteryLevel, batterySoc)
        .setCharacteristic(
          Characteristic.ChargingState,
          storageStatusName === 'Charging'
            ? Characteristic.ChargingState.CHARGING
            : Characteristic.ChargingState.NOT_CHARGING
        )
        .setCharacteristic(
          Characteristic.StatusLowBattery,
          batterySoc <= this.lowBatteryThresholdPercent
            ? Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
            : Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL
        );

      this.services.batteryLevel.setCharacteristic(
        Characteristic.CurrentRelativeHumidity,
        Math.max(0, Math.min(100, batterySoc))
      );
    }

    this.setLux(this.services.solar, solarPower, 'Solar Production');
    this.setLux(this.services.house, housePower, 'House Consumption');
    this.setLux(this.services.gridImport, gridImport, 'Grid Import');
    this.setLux(this.services.gridExport, gridExport, 'Grid Export');
    if (this.showBattery) {
      this.setLux(this.services.batteryCharge, batteryCharge, 'Battery Charge');
      this.setLux(
        this.services.batteryDischarge,
        batteryDischarge,
        'Battery Discharge'
      );
    }

    this.debug(
      `Battery=${batterySoc}% BatteryOutlet=${batteryOutletActive} Solar=${solarPower}W House=${housePower}W GridImport=${gridImport}W GridExport=${gridExport}W BatteryCharge=${batteryCharge}W BatteryDischarge=${batteryDischarge}W`
    );
  }

  setLux(service, watts, label) {
    const value = Math.max(0.0001, Number(watts || 0));

    this.debug(`${label}: setting LightSensor value=${value}`);

    service.setCharacteristic(
      Characteristic.CurrentAmbientLightLevel,
      value
    );
  }
}