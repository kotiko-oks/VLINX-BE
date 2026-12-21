function isIPHost(host) {
  if (host.includes(':')) {
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    return /^[0-9a-f:.]+$/i.test(host) && host.indexOf(':') !== host.lastIndexOf(':');
  }
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) && host.split('.').every(part => Number(part) <= 255);
}
