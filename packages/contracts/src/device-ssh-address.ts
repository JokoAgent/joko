// Only for device-published SSH endpoints. An ordinary project host is user supplied.
function addressRank(host: string): number | undefined {
  if (!/^[a-z0-9:][a-z0-9:.-]{0,252}$/iu.test(host)) return;
  if (host.includes(":")) {
    // Normalize compressed, expanded and dotted-tail forms without looking up any host.
    let address: string;
    try { address = new URL("http://[" + host + "]/").hostname.slice(1, -1); }
    catch { return; }
    if (!address || address === "::" || address === "::1" || address.startsWith("::ffff:")
      || /^(?:fe[89ab]|ff|2001:2:(?:0:|:))/u.test(address)) return;
    return 4;
  }
  if (!/^[\d.]+$/u.test(host)) return 3;
  const octets = host.split(".");
  if (octets.length !== 4 || octets.some(value => !/^(?:0|[1-9]\d{0,2})$/u.test(value) || Number(value) > 255)) return;
  const a = Number(octets[0]), b = Number(octets[1]);
  if (a === 0 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 198 && (b === 18 || b === 19)) return;
  if (a === 100 && b >= 64 && b <= 127) return 2;
  if (a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168) return 1;
  return 0;
}

export function deviceSshAddressAllowed(host: string): boolean {
  return addressRank(host) !== undefined;
}

export function deviceSshAddresses(candidates: readonly string[]): string[] {
  const ranks = new Map<string, number>();
  for (const host of candidates) {
    const rank = addressRank(host);
    if (rank !== undefined) ranks.set(host, rank);
  }
  return [...ranks.keys()].sort((a, b) => ranks.get(a)! - ranks.get(b)!);
}
