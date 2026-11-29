'use strict';

/**
 * Minimal self-signed certificate generator (no dependencies).
 *
 * Browsers treat http://localhost as a secure context, but http://<LAN-IP> is
 * not. Godot's web export refuses to start without a secure context, so the
 * server needs HTTPS when games are opened from a phone or another computer.
 *
 * The generated certificate is valid for localhost, the machine hostname and
 * every current IPv4 address of this computer. It is stored in .certs/ and
 * reused until it no longer covers the current IPs or gets close to expiry.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------- DER helpers

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const set = (...parts) => tlv(0x31, Buffer.concat(parts));
const utf8 = (value) => tlv(0x0c, Buffer.from(String(value), 'utf8'));
const octet = (value) => tlv(0x04, value);
const bitString = (value, unusedBits = 0) =>
  tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), value]));
const boolean = (value) => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const explicit = (tagNumber, content) => tlv(0xa0 | tagNumber, content);

function integer(value) {
  let buf;
  if (Buffer.isBuffer(value)) {
    buf = value;
  } else {
    const hex = value.toString(16);
    buf = Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
  }
  // DER integers are signed: prefix 0x00 when the sign bit is set.
  if (buf.length === 0) buf = Buffer.from([0]);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return tlv(0x02, buf);
}

function oid(value) {
  const parts = value.split('.').map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    if (part < 0x80) {
      bytes.push(part);
      continue;
    }
    const stack = [part & 0x7f];
    let rest = part >>> 7;
    while (rest > 0) {
      stack.unshift((rest & 0x7f) | 0x80);
      rest >>>= 7;
    }
    bytes.push(...stack);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function utcTime(date) {
  const pad = (value) => String(value).padStart(2, '0');
  const stamp =
    pad(date.getUTCFullYear() % 100) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return tlv(0x17, Buffer.from(stamp, 'ascii'));
}

function extension(extensionOid, critical, valueDer) {
  const parts = [oid(extensionOid)];
  if (critical) parts.push(boolean(true));
  parts.push(octet(valueDer));
  return seq(...parts);
}

function ipToBuffer(ip) {
  if (!ip.includes(':')) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      throw new Error(`Invalid IPv4 address: ${ip}`);
    }
    return Buffer.from(parts);
  }

  const [head, tail] = ip.split('::');
  const headGroups = head ? head.split(':').filter(Boolean) : [];
  const tailGroups = tail !== undefined ? (tail ? tail.split(':').filter(Boolean) : []) : null;
  const groups =
    tailGroups === null
      ? headGroups
      : [
          ...headGroups,
          ...Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0'),
          ...tailGroups,
        ];
  if (groups.length !== 8) throw new Error(`Unsupported IPv6 address: ${ip}`);
  const buf = Buffer.alloc(16);
  groups.forEach((group, index) => buf.writeUInt16BE(parseInt(group || '0', 16), index * 2));
  return buf;
}

// ---------------------------------------------------------------- certificate

function createSelfSignedCert({
  commonName = 'localhost',
  dnsNames = ['localhost'],
  ipAddresses = ['127.0.0.1', '::1'],
  days = 825,
} = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const signatureAlgorithm = seq(
    oid('1.2.840.113549.1.1.11'), // sha256WithRSAEncryption
    tlv(0x05, Buffer.alloc(0)) // NULL
  );

  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName.slice(0, 64)))));

  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (serial.every((byte) => byte === 0)) serial[serial.length - 1] = 1;

  const notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  const altNames = [];
  for (const name of dnsNames) altNames.push(tlv(0x82, Buffer.from(name, 'ascii')));
  for (const ip of ipAddresses) altNames.push(tlv(0x87, ipToBuffer(ip)));

  const extensions = [
    extension('2.5.29.19', true, seq()), // basicConstraints: CA=false
    extension('2.5.29.15', true, bitString(Buffer.from([0xa0]), 5)), // keyUsage: digitalSignature, keyEncipherment
    extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))), // extKeyUsage: serverAuth
    extension('2.5.29.17', false, seq(...altNames)), // subjectAltName
  ];

  const tbs = seq(
    explicit(0, integer(2)), // version v3
    integer(serial),
    signatureAlgorithm,
    name, // issuer
    seq(utcTime(notBefore), utcTime(notAfter)),
    name, // subject
    spki,
    explicit(3, seq(...extensions))
  );

  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, signatureAlgorithm, bitString(signature));
  const certPem = toPem(certDer, 'CERTIFICATE');

  // Sanity check before handing the pair to the TLS server.
  const x509 = new crypto.X509Certificate(certPem);
  if (!x509.checkPrivateKey(privateKey)) throw new Error('Generated certificate does not match its key');

  return { key: keyPem, cert: certPem, validTo: notAfter, subjectAltName: x509.subjectAltName };
}

function toPem(der, label) {
  const base64 = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----\n`;
}

// ---------------------------------------------------------------- cache

function localIPv4Addresses() {
  const addresses = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const iface of interfaces || []) {
      if (iface.family === 'IPv4' && !iface.internal) addresses.push(iface.address);
    }
  }
  return addresses;
}

function covers(certPem, ips, hostnames) {
  try {
    const x509 = new crypto.X509Certificate(certPem);
    if (new Date(x509.validTo).getTime() < Date.now() + 24 * 60 * 60 * 1000) return false;
    // checkIP/checkHost understand the certificate's SAN encoding, including
    // the expanded form Node prints for IPv6 addresses.
    for (const ip of ips) {
      if (!x509.checkIP(ip)) return false;
    }
    for (const name of hostnames) {
      if (!x509.checkHost(name)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns a reusable self-signed key/cert pair from `certDir`, generating a new
 * one when it is missing, close to expiry, or does not cover the current IPs.
 */
function ensureDevCert(certDir, { hostname = os.hostname(), ips = localIPv4Addresses() } = {}) {
  const keyFile = path.join(certDir, 'dev-key.pem');
  const certFile = path.join(certDir, 'dev-cert.pem');

  const dnsNames = ['localhost'];
  const shortHostname = String(hostname || '').trim();
  if (shortHostname) {
    dnsNames.push(shortHostname, `${shortHostname}.local`);
  }
  const ipAddresses = ['127.0.0.1', '::1', ...ips.filter((ip) => ip !== '127.0.0.1')];
  const uniqueDns = [...new Set(dnsNames)];

  try {
    const key = fs.readFileSync(keyFile, 'utf8');
    const cert = fs.readFileSync(certFile, 'utf8');
    if (covers(cert, ipAddresses, uniqueDns)) {
      return { key, cert, generated: false, certDir };
    }
  } catch {
    /* generate below */
  }

  const { key, cert } = createSelfSignedCert({
    commonName: 'localhost',
    dnsNames: uniqueDns,
    ipAddresses,
  });

  fs.mkdirSync(certDir, { recursive: true });
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  fs.writeFileSync(certFile, cert);
  fs.writeFileSync(
    path.join(certDir, 'README.txt'),
    [
      'Self-signed development certificate generated by server.js.',
      'It is used only for local HTTPS so Godot Web games get a secure context.',
      'Safe to delete: it will be recreated on the next HTTPS start.',
      '',
      'Valid for:',
      ...uniqueDns.map((name) => `  DNS: ${name}`),
      ...ipAddresses.map((ip) => `  IP:  ${ip}`),
      '',
    ].join('\n'),
    'utf8'
  );

  return { key, cert, generated: true, certDir };
}

module.exports = { createSelfSignedCert, ensureDevCert, localIPv4Addresses };
