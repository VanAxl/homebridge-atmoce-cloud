const net = require('net');

// Minimal Modbus TCP client (no external dependency).
// Register map taken from the Atmoce Modbus documentation, as also used by
// https://github.com/pacorola/Atmoce_battery_HA (MIT).
const REG = {
  BATTERY_STATUS: 60067, // 1=charging 2=discharging 99=idle
  BATTERY_MODE: 60068, // 1=self use 2=TOU 10=remote
  BATTERY_POWER: 60071, // int32, W, negative = charging
  BATTERY_SOC: 60095, // %
  COMM_CONTROL_MODE: 60301, // 0=local 1=remote
  FORCED_CMD: 60310, // 0=force charge 1=force discharge 2=exit
  FORCED_MODE: 60311, // 0=target SOC 1=duration 2=both
  FORCED_TARGET_SOC: 60312, // %
  FORCED_DURATION: 60313, // minutes, 0..1440
  FORCED_POWER: 60314, // uint32, W
};

const FORCED_CMD_CHARGE = 0;
const FORCED_CMD_EXIT = 2;
const FORCED_MODE_BOTH = 2;

class AtmoceModbus {
  constructor({ host, port = 502, unitId = 1, timeoutMs = 10000 }) {
    this.host = host;
    this.port = port;
    this.unitId = unitId;
    this.timeoutMs = timeoutMs;
    this.queue = Promise.resolve();
  }

  // Operations are serialized and use one short-lived connection each, so the
  // gateway never sees parallel sessions.
  run(fn) {
    const next = this.queue.then(() => this.session(fn));
    this.queue = next.catch(() => {});
    return next;
  }

  session(fn) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      let tid = 0;
      let buffer = Buffer.alloc(0);
      let pending = null;
      let done = false;

      const finish = (err, value) => {
        if (done) return;
        done = true;
        socket.destroy();
        if (err) reject(err);
        else resolve(value);
      };

      socket.setTimeout(this.timeoutMs, () =>
        finish(new Error(`Modbus timeout (${this.host}:${this.port})`))
      );
      socket.on('error', (e) => finish(e));
      socket.on('close', () =>
        finish(new Error('Modbus connection closed unexpectedly'))
      );

      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 7) return;
        const length = buffer.readUInt16BE(4);
        if (buffer.length < 6 + length) return;
        const pdu = buffer.subarray(7, 6 + length);
        buffer = buffer.subarray(6 + length);
        if (!pending) return;
        const { resolveReq, rejectReq } = pending;
        pending = null;
        if (pdu[0] & 0x80) {
          rejectReq(new Error(`Modbus exception ${pdu[1]} (function ${pdu[0] & 0x7f})`));
        } else {
          resolveReq(pdu);
        }
      });

      const request = (pdu) =>
        new Promise((resolveReq, rejectReq) => {
          pending = { resolveReq, rejectReq };
          tid = (tid + 1) & 0xffff;
          const header = Buffer.alloc(7);
          header.writeUInt16BE(tid, 0);
          header.writeUInt16BE(0, 2);
          header.writeUInt16BE(pdu.length + 1, 4);
          header.writeUInt8(this.unitId, 6);
          socket.write(Buffer.concat([header, pdu]));
        });

      const api = {
        async readRegisters(address, count) {
          const pdu = Buffer.alloc(5);
          pdu.writeUInt8(3, 0);
          pdu.writeUInt16BE(address, 1);
          pdu.writeUInt16BE(count, 3);
          const res = await request(pdu);
          const values = [];
          for (let i = 0; i < res[1] / 2; i++) values.push(res.readUInt16BE(2 + i * 2));
          return values;
        },
        async writeRegister(address, value) {
          const pdu = Buffer.alloc(5);
          pdu.writeUInt8(6, 0);
          pdu.writeUInt16BE(address, 1);
          pdu.writeUInt16BE(value, 3);
          await request(pdu);
        },
        async writeUint32(address, value) {
          const pdu = Buffer.alloc(10);
          pdu.writeUInt8(16, 0);
          pdu.writeUInt16BE(address, 1);
          pdu.writeUInt16BE(2, 3);
          pdu.writeUInt8(4, 5);
          pdu.writeUInt32BE(value >>> 0, 6);
          await request(pdu);
        },
      };

      socket.once('connect', () => {
        Promise.resolve()
          .then(() => fn(api))
          .then((v) => finish(null, v), (e) => finish(e));
      });
    });
  }

  // Read-only snapshot used to keep the HomeKit switch in sync.
  async readForcedChargeState() {
    return this.run(async (m) => {
      const [soc] = await m.readRegisters(REG.BATTERY_SOC, 1);
      const [mode] = await m.readRegisters(REG.BATTERY_MODE, 1);
      const [remote] = await m.readRegisters(REG.COMM_CONTROL_MODE, 1);
      const [cmd] = await m.readRegisters(REG.FORCED_CMD, 1);
      const [hi, lo] = await m.readRegisters(REG.BATTERY_POWER, 2);
      const raw = ((hi << 16) | lo) >>> 0;
      const batteryPowerW = raw >= 0x80000000 ? raw - 0x100000000 : raw;
      return {
        soc,
        batteryPowerW,
        mode,
        remote,
        // Forced charge is active when the gateway is under remote control
        // (mode 10) and the last forced command is "charge".
        forcedCharging: remote === 1 && mode === 10 && cmd === FORCED_CMD_CHARGE,
      };
    });
  }

  // Same sequence as validated on a real MC100: take remote control, push the
  // parameters, then give the force-charge order.
  async startForcedCharge({ powerKw, targetSoc, durationMinutes }) {
    return this.run(async (m) => {
      await m.writeRegister(REG.COMM_CONTROL_MODE, 1);
      await m.writeRegister(REG.FORCED_MODE, FORCED_MODE_BOTH);
      await m.writeRegister(REG.FORCED_TARGET_SOC, Math.round(targetSoc));
      await m.writeRegister(REG.FORCED_DURATION, Math.round(durationMinutes));
      await m.writeUint32(REG.FORCED_POWER, Math.round(powerKw * 1000));
      await m.writeRegister(REG.FORCED_CMD, FORCED_CMD_CHARGE);
    });
  }

  // Give control back to the battery (self use / AI / TOU as configured).
  async stopForcedCharge() {
    return this.run(async (m) => {
      await m.writeRegister(REG.FORCED_CMD, FORCED_CMD_EXIT);
      await m.writeRegister(REG.COMM_CONTROL_MODE, 0);
    });
  }
}

module.exports = { AtmoceModbus, REG };
