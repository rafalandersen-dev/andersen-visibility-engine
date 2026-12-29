// No network resolution or fetching. Public-looking DNS names only, never IPs or credentials.
export function evidenceUrl(value: string): string | null {
  try {
    const u = new URL(value);
    const h = u.hostname.toLowerCase();
    if (
      !["https:", "http:"].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.port ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(h) ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid|onion|home|lan)$/.test(h)
    )
      return null;
    return u.href;
  } catch {
    return null;
  }
}

/** A declared domain as compared everywhere in this module: lowercase hostname without one leading `www.`. */
export function declaredHost(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
}
