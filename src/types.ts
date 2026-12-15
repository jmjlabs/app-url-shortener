export interface ShortUrlRecord {
  key: string;
  longUrl: string;
  createdAt: number;
  expiresAt: number | null;
  clicks: number;
  lastAccessedAt: number | null;
  isCustom: boolean;
}

export interface ShortenRequest {
  url: string;
  customKey?: string;
  ttlSeconds?: number;
  reuseExisting?: boolean;
}

export interface ShortenResult {
  record: ShortUrlRecord;
  created: boolean;
}

export interface ClickEventRecord {
  id: number;
  key: string;
  clickedAt: number;
  referrer: string | null;
  userAgent: string | null;
}

export interface ServiceConfig {
  dbPath: string;
  baseUrl: string;
  keyLength: number;
  maxUrlLength: number;
  cacheCapacity: number;
  redirectStatus: 301 | 302;
}
