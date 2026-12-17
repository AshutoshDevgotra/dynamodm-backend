import crypto from 'crypto';
import { getJwtSecret } from '../config/secrets';

/**
 * Short-lived signed URLs for paid Academy lesson media (audit H1).
 *
 * Lesson videos are served from /api/academy/media/:id. Browsers cannot send
 * a Bearer header from a <video> tag, so entitled responses (enrolled
 * student, course creator, admin) rewrite lesson video URLs with an
 * exp+sig pair; the media route verifies it before serving LESSON_VIDEO
 * assets. Cover/thumbnail/gallery assets and preview lessons stay public.
 */

const MEDIA_PATH = /^\/api\/academy\/media\/([a-f0-9]{24})$/i;
export const ACADEMY_MEDIA_URL_TTL_MS = 6 * 60 * 60 * 1000;

function sign(assetId: string, expiresAt: number): string {
  return crypto
    .createHmac('sha256', getJwtSecret())
    .update(`academy-media:${assetId}:${expiresAt}`)
    .digest('hex');
}

export function signedAcademyMediaUrl(url: string, now = Date.now()): string {
  const match = MEDIA_PATH.exec(url);
  if (!match) return url;
  const expiresAt = now + ACADEMY_MEDIA_URL_TTL_MS;
  return `${url}?exp=${expiresAt}&sig=${sign(match[1], expiresAt)}`;
}

export function verifyAcademyMediaSignature(
  assetId: string,
  exp: unknown,
  sig: unknown,
  now = Date.now(),
): boolean {
  const expiresAt = Number(exp);
  if (!Number.isFinite(expiresAt) || expiresAt <= now || typeof sig !== 'string' || !sig) {
    return false;
  }
  const expected = sign(assetId, expiresAt);
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Rewrite lesson videoUrls in a plain course object with signed URLs. */
export function signCourseLessonMedia<T extends { lessons?: Array<{ videoUrl?: string }> }>(course: T): T {
  if (Array.isArray(course?.lessons)) {
    for (const lesson of course.lessons) {
      if (lesson?.videoUrl) lesson.videoUrl = signedAcademyMediaUrl(lesson.videoUrl);
    }
  }
  return course;
}
