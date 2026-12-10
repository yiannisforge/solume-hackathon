/**
 * The network a client address belongs to, for counting requests per client.
 *
 * An IPv4 address is its own network. An IPv6 client is given a whole /64 and can use any address in it, so counting
 * per address lets one connection start a fresh count at will: IPv6 addresses are counted by their /64 prefix (the
 * first four groups, written out in full so that every spelling of the same prefix gives the same key).
 */
export function clientNetwork(ip: string | null | undefined): string {
  const raw = (ip ?? '').trim().toLowerCase();
  if (raw === '') return 'unknown';
  if (!raw.includes(':')) return raw;
  // An IPv4 address carried in IPv6 notation (::ffff:192.0.2.1) is that IPv4 address.
  const mapped = /^(?:0*:)*:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw);
  if (mapped) return mapped[1]!;
  const [head = '', tail] = raw.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  // "::" stands for as many zero groups as are missing from the eight.
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}
