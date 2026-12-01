// Narrow server cookies to this host, even if the server uses a parent Domain.
// The native cookie stores retain Path, Secure, HttpOnly and expiration rules.
export function scopedCookie(value: string, target: URL): string[] {
  const parts = value.split(";");
  const attributes = parts.slice(1);
  for (const attribute of attributes) {
    const match = /^\s*domain\s*=\s*(.*?)\s*$/i.exec(attribute);
    if (!match) continue;
    const domain = match[1].replace(/^\./, "").toLowerCase();
    if (target.hostname !== domain && !target.hostname.endsWith("." + domain))
      return [];
  }
  return [
    [
      parts[0],
      ...attributes.filter((attribute) => !/^\s*domain\s*=/i.test(attribute)),
    ].join(";"),
  ];
}
