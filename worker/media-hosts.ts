export type MediaSource = "youtube" | "instagram" | "x" | "tiktok";

export function allowedMediaHost(host: string, source?: MediaSource): boolean {
  const youtube = host === "yt3.ggpht.com" || host === "i.ytimg.com";
  const instagram = host === "scontent.cdninstagram.com" || /(^|\.)fna\.fbcdn\.net$/.test(host);
  const x = host === "pbs.twimg.com";
  const tiktok = /\.(?:tiktokcdn(?:-us)?\.com|ibyteimg\.com)$/.test(host);
  return source === "youtube" ? youtube : source === "instagram" ? instagram : source === "x" ? x : source === "tiktok" ? tiktok : youtube || instagram || x || tiktok;
}
