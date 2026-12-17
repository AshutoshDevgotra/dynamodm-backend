import { signedAcademyMediaUrl, verifyAcademyMediaSignature, signCourseLessonMedia } from './academyMedia';

describe('academy media signed URLs (audit H1)', () => {
  const assetId = '64b0000000000000000000aa';
  const url = `/api/academy/media/${assetId}`;

  beforeAll(() => {
    process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long';
  });

  it('signs media URLs and verifies them before expiry', () => {
    const now = Date.now();
    const signed = signedAcademyMediaUrl(url, now);
    const params = new URLSearchParams(signed.split('?')[1]);
    expect(verifyAcademyMediaSignature(assetId, params.get('exp'), params.get('sig'), now)).toBe(true);
  });

  it('rejects expired, tampered and cross-asset signatures', () => {
    const now = Date.now();
    const signed = signedAcademyMediaUrl(url, now);
    const params = new URLSearchParams(signed.split('?')[1]);
    const exp = params.get('exp');
    const sig = params.get('sig');
    expect(verifyAcademyMediaSignature(assetId, exp, sig, now + 7 * 60 * 60 * 1000)).toBe(false);
    expect(verifyAcademyMediaSignature(assetId, exp, 'deadbeef', now)).toBe(false);
    expect(verifyAcademyMediaSignature('64b0000000000000000000bb', exp, sig, now)).toBe(false);
    expect(verifyAcademyMediaSignature(assetId, undefined, undefined, now)).toBe(false);
  });

  it('leaves external video URLs untouched and signs lesson media in place', () => {
    expect(signedAcademyMediaUrl('https://cdn.example.com/video.mp4')).toBe('https://cdn.example.com/video.mp4');
    const course = { lessons: [{ videoUrl: url }, { videoUrl: 'https://cdn.example.com/v.mp4' }, {}] };
    signCourseLessonMedia(course as any);
    expect(course.lessons[0].videoUrl).toContain('sig=');
    expect(course.lessons[1].videoUrl).toBe('https://cdn.example.com/v.mp4');
  });
});
