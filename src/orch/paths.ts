const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export function canonicalPath(value: string, caller = "/root"): string {
  if (!value || value !== value.trim())
    throw new Error("Agent path must not be empty or contain surrounding whitespace");
  const path = value.startsWith("/") ? value : `${caller}/${value}`;
  const parts = path.slice(1).split("/");
  if (!parts.every((part) => SEGMENT.test(part)) || parts.length > 32) {
    throw new Error(
      "Agent paths require slash-separated names (letters, digits, - or _); no dot segments, escapes, empty segments or trailing slash",
    );
  }
  return path;
}
export function parentPath(path: string): string | null {
  canonicalPath(path);
  const last = path.lastIndexOf("/");
  return last === 0 ? null : path.slice(0, last);
}
export function isDescendant(path: string, ancestor: string): boolean {
  return path.startsWith(`${ancestor}/`);
}
