export function tiktokTarget(url: URL) {
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  if (/^(vm|vt)\.tiktok\.com$/.test(url.hostname) && /^\/[\w-]+\/?$/.test(url.pathname))
    return { kind: "short" as const };
  if (!/^(?:(?:www|m)\.)?tiktok\.com$/.test(url.hostname)) return null;
  if (/^\/t\/[\w-]+\/?$/.test(url.pathname)) return { kind: "short" as const };
  const match = /^\/@[\w.]+\/(video|photo)\/(\d+)\/?$/.exec(url.pathname);
  return match ? { kind: match[1] === "photo" ? "photo" as const : "video" as const, id: match[2]! } : null;
}

export function xPostId(input: unknown): string | undefined {
  if (typeof input !== "string") return;
  return input.match(/^https:\/\/(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com\/(?:\w{1,15}|i\/web)\/status\/(\d{1,20})(?:\/(?:(?:photo|video)\/\d+|analytics|likes|retweets|quotes))?\/?(?:[?#].*)?$/i)?.[1];
}

export function isPublicPost(url: string) {
  return !!xPostId(url) || !!tiktokTarget(new URL(url));
}
