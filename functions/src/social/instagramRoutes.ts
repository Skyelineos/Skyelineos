// Instagram Graph API routes — extracted from index.ts (P0 round 3, Blocker 4).
//
// Posts to the company Instagram account via Meta Graph API v25.0 using the
// Page Access Token + IG Business Account ID from Secret Manager. Storage
// objects are exposed to IG via short-lived signed URLs (1h).
//
// P0 round 3: these routes used to sit behind authentication ONLY, and
// signed ANY caller-supplied storagePath with the Admin SDK — so any portal
// user (client, sub, designer) could publish to the company account, and
// could make the server mint a public signed URL for any object in the
// bucket (bid pricing, compliance docs, …). Now:
//   - every IG route requires admin/gc (requireGcOnly — the company account
//     is a GC/admin tool, same trust level as the content/** Storage tree);
//   - publish paths must be plain relative object names under the social
//     directory SOCIAL_MEDIA_PREFIX ('content/' — the existing Content Studio
//     media tree, GC/admin-only in storage.rules, also read by
//     /api/content/analyze-media). Traversal, absolute, URL, backslash and
//     percent-encoded paths are rejected;
//   - the object must EXIST and its stored contentType must be an image
//     (photo / carousel) or a video (reel) BEFORE anything is signed or sent
//     to Meta. A carousel with any bad path is rejected as a whole.
// Response shapes are unchanged.

import * as admin from 'firebase-admin';
import { requireGcOnly } from '../middleware/rbac';
import { normalizeStoragePath } from '../middleware/projectScope';

const FB_GRAPH = 'https://graph.facebook.com/v25.0';

/** The dedicated social-media Storage directory (storage.rules: content/**, GC-only). */
export const SOCIAL_MEDIA_PREFIX = 'content/';

export const SOCIAL_IMAGE_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png']);
export const SOCIAL_VIDEO_TYPES = new Set(['video/mp4', 'video/quicktime']);

export type SocialMediaKind = 'image' | 'video';

export type SocialPathDecision =
  | { ok: true; path: string }
  | { ok: false; status: number; error: string };

/** Pure path check: plain relative object name under SOCIAL_MEDIA_PREFIX. */
export function checkSocialMediaPath(raw: unknown): SocialPathDecision {
  if (typeof raw === 'string' && /%[0-9a-f]{2}/i.test(raw)) {
    return { ok: false, status: 400, error: 'Invalid storagePath' };
  }
  const path = normalizeStoragePath(raw);
  if (!path) return { ok: false, status: 400, error: 'Invalid storagePath' };
  const segs = path.split('/');
  if (`${segs[0]}/` !== SOCIAL_MEDIA_PREFIX || segs.length < 2) {
    return { ok: false, status: 403, error: `storagePath must live under ${SOCIAL_MEDIA_PREFIX}` };
  }
  return { ok: true, path };
}

/** Minimal bucket surface the routes use (lets tests inject a fake). */
export interface SocialBucket {
  file(path: string): {
    exists(): Promise<[boolean]>;
    getMetadata(): Promise<[{ contentType?: string; [k: string]: any }]>;
    getSignedUrl(opts: any): Promise<[string]>;
  };
}

/**
 * Path check + object check: the object exists and its stored contentType
 * matches the expected media kind. Nothing is signed here.
 */
export async function verifySocialObject(
  bucket: SocialBucket,
  raw: unknown,
  kind: SocialMediaKind,
): Promise<SocialPathDecision> {
  const p = checkSocialMediaPath(raw);
  if (!p.ok) return p;
  const file = bucket.file(p.path);
  const [exists] = await file.exists();
  if (!exists) return { ok: false, status: 404, error: 'File not found' };
  const [meta] = await file.getMetadata();
  const ct = String(meta?.contentType || '').toLowerCase().split(';')[0].trim();
  const allowed = kind === 'image' ? SOCIAL_IMAGE_TYPES : SOCIAL_VIDEO_TYPES;
  if (!allowed.has(ct)) {
    return { ok: false, status: 400, error: `Unsupported content type for ${kind}: ${ct || 'unknown'}` };
  }
  return { ok: true, path: p.path };
}

async function signedUrlFor(bucket: SocialBucket, storagePath: string): Promise<string> {
  const [url] = await bucket.file(storagePath).getSignedUrl({
    action: 'read',
    expires: Date.now() + 60 * 60 * 1000, // 1h — IG fetches within seconds
    version: 'v4',
  });
  return url;
}

function igCreds() {
  // .trim() — Secret Manager values set via stdin can have trailing newlines that
  // corrupt URLs (Graph API returns "string did not match the expected pattern").
  const igUserId = (process.env.META_IG_BUSINESS_ID || '').trim();
  const accessToken = (process.env.META_PAGE_ACCESS_TOKEN || '').trim();
  if (!igUserId || !accessToken) throw new Error('Meta credentials not configured');
  return { igUserId, accessToken };
}

export interface InstagramRouteDeps {
  bucket?: () => SocialBucket;
  fetchFn?: (url: string, init?: any) => Promise<any>;
}

export function registerInstagramRoutes(app: any, authMiddleware: any, deps: InstagramRouteDeps = {}): void {
  const getBucket = deps.bucket || (() => admin.storage().bucket() as unknown as SocialBucket);
  const doFetch = deps.fetchFn || ((url: string, init?: any) => fetch(url, init));

  // Poll a Reel/video container until status_code === FINISHED (or fail/timeout)
  async function waitForContainer(containerId: string, accessToken: string, timeoutMs = 5 * 60 * 1000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const r = await doFetch(`${FB_GRAPH}/${containerId}?fields=status_code,status&access_token=${accessToken}`);
      const j: any = await r.json();
      if (j.status_code === 'FINISHED') return;
      if (j.status_code === 'ERROR' || j.status_code === 'EXPIRED') {
        throw new Error(`Container ${containerId} failed: ${j.status || j.status_code}`);
      }
      await new Promise((rs) => setTimeout(rs, 3000));
    }
    throw new Error(`Container ${containerId} timed out`);
  }

  const deny = (res: any, d: { status: number; error: string }) => res.status(d.status).json({ error: d.error });

  // GET account info — confirms Meta wiring works, surfaces follower count
  app.get('/api/instagram/account', authMiddleware, requireGcOnly, async (_req: any, res: any) => {
    try {
      const { igUserId, accessToken } = igCreds();
      const r = await doFetch(`${FB_GRAPH}/${igUserId}?fields=username,name,followers_count,media_count,profile_picture_url,biography&access_token=${accessToken}`);
      const data: any = await r.json();
      if (!r.ok) return res.status(500).json({ error: data.error?.message || 'Graph API error' });
      res.json(data);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Publish a single-image post
  app.post('/api/instagram/publish-photo', authMiddleware, requireGcOnly, async (req: any, res: any) => {
    try {
      const { storagePath, caption } = req.body || {};
      if (!storagePath) return res.status(400).json({ error: 'storagePath required' });
      const bucket = getBucket();
      const v = await verifySocialObject(bucket, storagePath, 'image');
      if (!v.ok) return deny(res, v as { status: number; error: string });
      const { igUserId, accessToken } = igCreds();
      const imageUrl = await signedUrlFor(bucket, v.path);

      const createParams = new URLSearchParams({ image_url: imageUrl, access_token: accessToken });
      if (caption) createParams.set('caption', caption);
      const createRes = await doFetch(`${FB_GRAPH}/${igUserId}/media`, { method: 'POST', body: createParams });
      const createJson: any = await createRes.json();
      if (!createRes.ok) return res.status(500).json({ error: createJson.error?.message || 'IG create failed', details: createJson });

      const publishRes = await doFetch(`${FB_GRAPH}/${igUserId}/media_publish`, {
        method: 'POST',
        body: new URLSearchParams({ creation_id: createJson.id, access_token: accessToken }),
      });
      const publishJson: any = await publishRes.json();
      if (!publishRes.ok) return res.status(500).json({ error: publishJson.error?.message || 'IG publish failed', details: publishJson });

      res.json({ mediaId: publishJson.id, permalink: `https://www.instagram.com/p/${publishJson.id}` });
    } catch (e: any) {
      console.error('[ig publish-photo] error:', e);
      res.status(500).json({ error: e.message });
    }
  });

  // Publish a Reel (video). Polls container until FINISHED before publishing.
  app.post('/api/instagram/publish-reel', authMiddleware, requireGcOnly, async (req: any, res: any) => {
    try {
      const { storagePath, caption, shareToFeed } = req.body || {};
      if (!storagePath) return res.status(400).json({ error: 'storagePath required' });
      const bucket = getBucket();
      const v = await verifySocialObject(bucket, storagePath, 'video');
      if (!v.ok) return deny(res, v as { status: number; error: string });
      const { igUserId, accessToken } = igCreds();
      const videoUrl = await signedUrlFor(bucket, v.path);

      const createParams = new URLSearchParams({
        media_type: 'REELS',
        video_url: videoUrl,
        access_token: accessToken,
        share_to_feed: shareToFeed === false ? 'false' : 'true',
      });
      if (caption) createParams.set('caption', caption);

      const createRes = await doFetch(`${FB_GRAPH}/${igUserId}/media`, { method: 'POST', body: createParams });
      const createJson: any = await createRes.json();
      if (!createRes.ok) return res.status(500).json({ error: createJson.error?.message || 'IG reel create failed', details: createJson });

      await waitForContainer(createJson.id, accessToken);

      const publishRes = await doFetch(`${FB_GRAPH}/${igUserId}/media_publish`, {
        method: 'POST',
        body: new URLSearchParams({ creation_id: createJson.id, access_token: accessToken }),
      });
      const publishJson: any = await publishRes.json();
      if (!publishRes.ok) return res.status(500).json({ error: publishJson.error?.message || 'IG reel publish failed', details: publishJson });

      res.json({ mediaId: publishJson.id });
    } catch (e: any) {
      console.error('[ig publish-reel] error:', e);
      res.status(500).json({ error: e.message });
    }
  });

  // Publish a carousel (2-10 images). Every path is verified before any
  // URL is signed or any container is created — one bad path rejects all.
  app.post('/api/instagram/publish-carousel', authMiddleware, requireGcOnly, async (req: any, res: any) => {
    try {
      const { storagePaths, caption } = req.body || {};
      if (!Array.isArray(storagePaths) || storagePaths.length < 2 || storagePaths.length > 10) {
        return res.status(400).json({ error: 'storagePaths must be array of 2-10 images' });
      }
      const bucket = getBucket();
      const verified: string[] = [];
      for (const raw of storagePaths) {
        const v = await verifySocialObject(bucket, raw, 'image');
        if (!v.ok) return deny(res, v as { status: number; error: string });
        verified.push(v.path);
      }
      const { igUserId, accessToken } = igCreds();

      // Step 1: create child containers
      const childIds: string[] = [];
      for (const path of verified) {
        const imageUrl = await signedUrlFor(bucket, path);
        const r = await doFetch(`${FB_GRAPH}/${igUserId}/media`, {
          method: 'POST',
          body: new URLSearchParams({ image_url: imageUrl, is_carousel_item: 'true', access_token: accessToken }),
        });
        const j: any = await r.json();
        if (!r.ok) return res.status(500).json({ error: j.error?.message || 'Carousel child failed', details: j });
        childIds.push(j.id);
      }

      // Step 2: create carousel container
      const carouselParams = new URLSearchParams({
        media_type: 'CAROUSEL',
        children: childIds.join(','),
        access_token: accessToken,
      });
      if (caption) carouselParams.set('caption', caption);
      const carouselRes = await doFetch(`${FB_GRAPH}/${igUserId}/media`, { method: 'POST', body: carouselParams });
      const carouselJson: any = await carouselRes.json();
      if (!carouselRes.ok) return res.status(500).json({ error: carouselJson.error?.message || 'Carousel create failed', details: carouselJson });

      // Step 3: publish
      const publishRes = await doFetch(`${FB_GRAPH}/${igUserId}/media_publish`, {
        method: 'POST',
        body: new URLSearchParams({ creation_id: carouselJson.id, access_token: accessToken }),
      });
      const publishJson: any = await publishRes.json();
      if (!publishRes.ok) return res.status(500).json({ error: publishJson.error?.message || 'Carousel publish failed', details: publishJson });

      res.json({ mediaId: publishJson.id });
    } catch (e: any) {
      console.error('[ig publish-carousel] error:', e);
      res.status(500).json({ error: e.message });
    }
  });

  // List recent IG media (for Reels analyzer + history view)
  app.get('/api/instagram/recent-media', authMiddleware, requireGcOnly, async (req: any, res: any) => {
    try {
      const { igUserId, accessToken } = igCreds();
      const n = Number(req.query?.limit);
      const limit = Number.isInteger(n) && n > 0 && n <= 100 ? n : 25;
      const fields = 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count';
      const r = await doFetch(`${FB_GRAPH}/${igUserId}/media?fields=${fields}&limit=${limit}&access_token=${accessToken}`);
      const data: any = await r.json();
      if (!r.ok) return res.status(500).json({ error: data.error?.message || 'Graph API error' });
      res.json(data);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Per-post insights (impressions, reach, etc.)
  app.get('/api/instagram/insights/:mediaId', authMiddleware, requireGcOnly, async (req: any, res: any) => {
    try {
      const { accessToken } = igCreds();
      const mediaId = String(req.params.mediaId || '');
      if (!/^[0-9A-Za-z_]+$/.test(mediaId)) return res.status(400).json({ error: 'Invalid mediaId' });
      // Different metrics for Reels vs feed posts; request superset, IG drops what doesn't apply
      const metrics = 'reach,likes,comments,shares,saved,plays,total_interactions';
      const r = await doFetch(`${FB_GRAPH}/${mediaId}/insights?metric=${metrics}&access_token=${accessToken}`);
      const data: any = await r.json();
      if (!r.ok) return res.status(500).json({ error: data.error?.message || 'Graph API error' });
      res.json(data);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
}
