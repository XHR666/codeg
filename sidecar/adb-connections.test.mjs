import test from "node:test";
import assert from "node:assert/strict";

import {
  buildAdbQrPayload,
  parseAdbDevicesOutput,
  parseAdbMdnsServicesOutput,
  parseSshConfigText,
  validateAdbHost,
  validateAdbPort,
  validatePairingCode,
} from "./adb-connections.mjs";

test("ADB input validators accept valid IP/port/code and reject shell injection", () => {
  assert.equal(validateAdbHost("127.0.0.1"), "127.0.0.1");
  assert.equal(validateAdbHost("192.168.1.42"), "192.168.1.42");
  assert.equal(validateAdbHost("android-tablet.local"), "android-tablet.local");
  assert.equal(validateAdbHost("127.0.0.1; rm -rf /"), null);
  assert.equal(validateAdbHost("-oProxyCommand=evil"), null);
  assert.equal(validateAdbHost(""), null);

  assert.equal(validateAdbPort("37215"), 37215);
  assert.equal(validateAdbPort(5555), 5555);
  assert.equal(validateAdbPort(0), null);
  assert.equal(validateAdbPort(70000), null);
  assert.equal(validateAdbPort("5555;id"), null);

  assert.equal(validatePairingCode("123456"), "123456");
  assert.equal(validatePairingCode(" 482910 "), "482910");
  assert.equal(validatePairingCode("12ab56"), null);
  assert.equal(validatePairingCode("12"), null);
});

test("buildAdbQrPayload formats AOSP WIFI:T:ADB standard payload", () => {
  const payload = buildAdbQrPayload("studio-codeg-1234", "AbCdEf1234");
  assert.equal(payload, "WIFI:T:ADB;S:studio-codeg-1234;P:AbCdEf1234;;");
});

test("parseAdbMdnsServicesOutput extracts pairing and connect endpoints accurately", () => {
  const raw = [
    "List of discovered mdns services",
    "studio-codeg-ab12\t_adb-tls-pairing._tcp\t192.168.1.88:37421",
    "adb-R5CT123456-xyz\t_adb-tls-connect._tcp\t192.168.1.88:41293",
    "adb-127\t_adb-tls-connect._tcp.\t127.0.0.1:44102",
  ].join("\n");

  const parsed = parseAdbMdnsServicesOutput(raw);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    name: "studio-codeg-ab12",
    serviceType: "_adb-tls-pairing._tcp",
    host: "192.168.1.88",
    port: 37421,
    address: "192.168.1.88:37421",
  });
  assert.deepEqual(parsed[1], {
    name: "adb-R5CT123456-xyz",
    serviceType: "_adb-tls-connect._tcp",
    host: "192.168.1.88",
    port: 41293,
    address: "192.168.1.88:41293",
  });
  assert.equal(parsed[2].serviceType, "_adb-tls-connect._tcp");
  assert.equal(parsed[2].port, 44102);
});

test("parseAdbDevicesOutput parses connected wireless and USB devices", () => {
  const raw = [
    "List of devices attached",
    "192.168.1.88:41293     device product:q6qzcx model:SM_F9560 device:q6q transport_id:3",
    "127.0.0.1:39121        offline transport_id:4",
    "",
  ].join("\n");
  const devs = parseAdbDevicesOutput(raw);
  assert.equal(devs.length, 2);
  assert.equal(devs[0].serial, "192.168.1.88:41293");
  assert.equal(devs[0].state, "device");
  assert.equal(devs[0].model, "SM_F9560");
  assert.equal(devs[0].wireless, true);
  assert.equal(devs[1].state, "offline");
});

test("parseSshConfigText extracts non-wildcard host aliases safely without secrets", () => {
  const cfg = `
# comment
Host *
  ServerAliveInterval 30

Host homelab
  HostName 192.168.1.10
  User admin
  Port 2222
  IdentityFile ~/.ssh/secret_key

Host build-arm
  HostName 10.0.0.5
`;
  const hosts = parseSshConfigText(cfg);
  assert.equal(hosts.length, 2);
  assert.deepEqual(hosts[0], {
    alias: "homelab",
    hostName: "192.168.1.10",
    user: "admin",
    port: 2222,
  });
  assert.deepEqual(hosts[1], {
    alias: "build-arm",
    hostName: "10.0.0.5",
    user: "",
    port: 22,
  });
});
