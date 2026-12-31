// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { isPublicUrl, isPublicIp, isPublicDestination } from './ssrf.js';

describe('isPublicUrl', () => {
  it.each([
    'https://example.com/page',
    'http://8.8.8.8/',
    'https://[2606:4700:4700::1111]/',
    'https://[2001:4860:4860::8888]/',
    'http://[64:ff9b::8.8.8.8]/',
    'http://[2002:808:808::1]/',
    'http://[::ffff:8.8.8.8]/',
  ])('allows %s', (url) => {
    expect(isPublicUrl(url)).toBe(true);
  });

  it.each([
    ['non-http scheme', 'file:///etc/passwd'],
    ['localhost', 'http://localhost:8081/'],
    ['localhost subdomain', 'http://a.localhost/'],
    ['trailing-dot localhost', 'http://localhost./'],
    ['loopback v4', 'http://127.0.0.1/'],
    ['decimal-encoded loopback', 'http://2130706433/'],
    ['hex-encoded loopback', 'http://0x7f.0.0.1/'],
    ['private 10/8', 'http://10.1.2.3/'],
    ['private 172.16/12', 'http://172.20.0.1/'],
    ['private 192.168/16', 'http://192.168.1.1/'],
    ['carrier-grade NAT', 'http://100.64.0.1/'],
    ['cloud metadata IP', 'http://169.254.169.254/computeMetadata/v1/'],
    ['cloud metadata name', 'http://metadata.google.internal/'],
    ['loopback v6', 'http://[::1]/'],
    ['unspecified v6', 'http://[::]/'],
    ['IPv4-mapped loopback', 'http://[::ffff:127.0.0.1]/'],
    ['IPv4-mapped metadata', 'http://[::ffff:169.254.169.254]/'],
    ['unique-local v6', 'http://[fd00::1]/'],
    ['IPv4-compatible loopback', 'http://[::127.0.0.1]/'],
    ['IPv4-compatible metadata, hex form', 'http://[::a9fe:a9fe]/'],
    ['IPv4-translated loopback', 'http://[::ffff:0:127.0.0.1]/'],
    ['IPv4-translated private, hex form', 'http://[::ffff:0:a00:1]/'],
    ['NAT64 private', 'http://[64:ff9b::10.0.0.1]/'],
    ['local-use NAT64', 'http://[64:ff9b:1::a9fe:a9fe]/'],
    ['6to4 loopback', 'http://[2002:7f00:1::1]/'],
    ['6to4 metadata', 'http://[2002:a9fe:a9fe::]/'],
    ['Teredo', 'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/'],
    ['documentation v6', 'http://[2001:db8::1]/'],
    ['site-local v6', 'http://[fec0::1]/'],
    ['multicast v6', 'http://[ff02::1]/'],
    ['fully written loopback v6', 'http://[0:0:0:0:0:0:0:1]/'],
    ['link-local v6', 'http://[fe80::1]/'],
    ['.internal suffix', 'http://db.internal/'],
    ['garbage', 'not a url'],
  ])('blocks %s', (_label, url) => {
    expect(isPublicUrl(url)).toBe(false);
  });
});

describe('isPublicIp', () => {
  it('rejects NAT64-wrapped private addresses and non-IPs', () => {
    expect(isPublicIp('64:ff9b::a00:1')).toBe(false); // 10.0.0.1
    expect(isPublicIp('example.com')).toBe(false);
    expect(isPublicIp('1.1.1.1')).toBe(true);
  });
});

describe('isPublicDestination', () => {
  const resolvesTo = (...addresses) => async () => addresses.map((address) => ({ address }));

  it('allows a name that resolves only to public addresses', async () => {
    expect(await isPublicDestination('https://example.com/', resolvesTo('93.184.216.34'))).toBe(true);
  });

  it('blocks a public-looking name that resolves to a private address', async () => {
    expect(await isPublicDestination('https://evil.example/', resolvesTo('10.0.0.5'))).toBe(false);
    expect(await isPublicDestination('https://evil.example/', resolvesTo('169.254.169.254'))).toBe(false);
  });

  it('blocks when any one of several addresses is private', async () => {
    expect(await isPublicDestination('https://evil.example/', resolvesTo('93.184.216.34', '127.0.0.1'))).toBe(false);
  });

  it('blocks when the name does not resolve', async () => {
    const failing = async () => { throw new Error('ENOTFOUND'); };
    expect(await isPublicDestination('https://nope.example/', failing)).toBe(false);
    expect(await isPublicDestination('https://nope.example/', resolvesTo())).toBe(false);
  });

  it('does not resolve literal addresses or URLs already rejected', async () => {
    const never = async () => { throw new Error('should not be called'); };
    expect(await isPublicDestination('http://8.8.8.8/', never)).toBe(true);
    expect(await isPublicDestination('http://127.0.0.1/', never)).toBe(false);
  });
});
