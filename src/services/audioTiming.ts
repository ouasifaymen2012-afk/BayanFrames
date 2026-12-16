import { QuranSlide } from '../../types';

export interface ActiveAudioWindow {
  startSec: number;
  endSec: number;
  durationSec: number;
}

type CachedMeasurement = ActiveAudioWindow | 'unavailable';

const measuredWindowCache = new Map<string, CachedMeasurement>();
let sharedDecodeCtx: AudioContext | null = null;

function getDecodeAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedDecodeCtx || sharedDecodeCtx.state === 'closed') {
    sharedDecodeCtx = new AudioCtx();
  }
  return sharedDecodeCtx;
}

export function toProxiedAudioUrl(url: string): string {
  return url.startsWith('blob:') || url.startsWith('data:') || url.startsWith('/')
    ? url
    : `/api/audio-proxy?url=${encodeURIComponent(url)}`;
}

/**
 * Finds the exact start and end of recitation voice in a decoded AudioBuffer by scanning
 * forward past leading silence and backward past trailing dead air, keeping natural breath pads.
 */
export function measureAudioBufferActiveWindow(
  buf: AudioBuffer,
  leadPadSec = 0.025,
  trailPadSec = 0.08
): ActiveAudioWindow {
  const sampleRate = buf.sampleRate || 44100;
  const totalSamples = buf.length;
  if (!totalSamples || !Number.isFinite(buf.duration)) {
    return { startSec: 0, endSec: 0.5, durationSec: 0.5 };
  }

  const threshold = 0.0045; // ~ -47 dB voice onset/offset threshold
  const stride = Math.max(1, Math.floor(sampleRate / 400)); // 2.5ms scan step
  const numChannels = buf.numberOfChannels;

  let firstActiveSample = 0;
  let foundStart = false;
  forward: for (let i = 0; i < totalSamples; i += stride) {
    for (let ch = 0; ch < numChannels; ch++) {
      if (Math.abs(buf.getChannelData(ch)[i]) > threshold) {
        firstActiveSample = Math.max(0, i - stride);
        foundStart = true;
        break forward;
      }
    }
  }

  if (foundStart) {
    const refineEnd = Math.min(totalSamples - 1, firstActiveSample + stride * 2);
    for (let i = firstActiveSample; i <= refineEnd; i++) {
      let loud = false;
      for (let ch = 0; ch < numChannels; ch++) {
        if (Math.abs(buf.getChannelData(ch)[i]) > threshold) {
          loud = true;
          break;
        }
      }
      if (loud) {
        firstActiveSample = i;
        break;
      }
    }
  }

  let lastActiveSample = totalSamples - 1;
  let foundEnd = false;
  backward: for (let i = totalSamples - 1; i >= 0; i -= stride) {
    for (let ch = 0; ch < numChannels; ch++) {
      if (Math.abs(buf.getChannelData(ch)[i]) > threshold) {
        lastActiveSample = Math.min(totalSamples - 1, i + stride);
        foundEnd = true;
        break backward;
      }
    }
  }

  if (foundEnd) {
    const refineStart = Math.max(0, lastActiveSample - stride * 2);
    for (let i = lastActiveSample; i >= refineStart; i--) {
      let loud = false;
      for (let ch = 0; ch < numChannels; ch++) {
        if (Math.abs(buf.getChannelData(ch)[i]) > threshold) {
          loud = true;
          break;
        }
      }
      if (loud) {
        lastActiveSample = i;
        break;
      }
    }
  }

  const rawStartSec = foundStart ? firstActiveSample / sampleRate : 0;
  const rawEndSec = foundEnd ? lastActiveSample / sampleRate : buf.duration;

  const startSec = Math.max(0, Math.round(Math.max(0, rawStartSec - leadPadSec) * 1000) / 1000);
  const endSec = Math.min(
    buf.duration,
    Math.round(Math.max(startSec + 0.5, rawEndSec + trailPadSec) * 1000) / 1000
  );
  const durationSec = Math.max(0.5, Math.round((endSec - startSec) * 1000) / 1000);

  return { startSec, endSec, durationSec };
}

export function measureAudioBufferActiveDuration(
  buf: AudioBuffer,
  paddingSec = 0.08
): number {
  return measureAudioBufferActiveWindow(buf, 0.025, paddingSec).durationSec;
}

function measureMetadataDurationFallback(
  proxied: string
): Promise<{ status: 'ok'; duration: number } | { status: 'error' } | null> {
  return new Promise((resolve) => {
    const audio = new Audio();
    audio.preload = 'metadata';

    let settled = false;
    const finish = (val: { status: 'ok'; duration: number } | { status: 'error' } | null) => {
      if (settled) return;
      settled = true;
      audio.src = '';
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), 6000);

    audio.onloadedmetadata = () => {
      clearTimeout(timer);
      if (Number.isFinite(audio.duration) && audio.duration > 0.3) {
        finish({ status: 'ok', duration: audio.duration });
      } else {
        finish(null);
      }
    };

    audio.onerror = () => {
      clearTimeout(timer);
      finish({ status: 'error' });
    };

    audio.src = proxied;
  });
}

async function measureSingleAudioWindow(
  url: string,
  paddingSec = 0.08
): Promise<CachedMeasurement | null> {
  const cacheKey = `${url}|${paddingSec}`;
  const cached = measuredWindowCache.get(cacheKey);
  if (cached) return cached;

  const proxied = toProxiedAudioUrl(url);
  const ctx = getDecodeAudioContext();

  if (ctx) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);
      const res = await fetch(proxied, { signal: controller.signal });
      clearTimeout(timer);
      if (res.status === 404 || res.status === 410 || res.status === 415) {
        measuredWindowCache.set(cacheKey, 'unavailable');
        return 'unavailable';
      }
      if (res.ok) {
        const arr = await res.arrayBuffer();
        const buf = await ctx.decodeAudioData(arr);
        const exactWindow = measureAudioBufferActiveWindow(buf, 0.025, paddingSec);
        measuredWindowCache.set(cacheKey, exactWindow);
        return exactWindow;
      }
    } catch {
      // Fall back to HTMLAudioElement metadata below
    }
  }

  const meta = await measureMetadataDurationFallback(proxied);
  if (meta?.status === 'ok') {
    const endSec = Math.max(0.5, Math.round((meta.duration + paddingSec) * 1000) / 1000);
    const win: ActiveAudioWindow = {
      startSec: 0,
      endSec,
      durationSec: endSec,
    };
    measuredWindowCache.set(cacheKey, win);
    return win;
  }
  if (meta?.status === 'error') {
    measuredWindowCache.set(cacheKey, 'unavailable');
    return 'unavailable';
  }
  return null;
}

export async function measureSlidesRecitationDurations(
  slides: QuranSlide[],
  paddingSec = 0.08
): Promise<QuranSlide[]> {
  type SlideOutcome =
    | { kind: 'ok'; dur: number; startSec: number; endSec: number }
    | { kind: 'unavailable' }
    | null;

  const results: SlideOutcome[] = new Array(slides.length).fill(null);

  const CONCURRENCY = 4;
  for (let start = 0; start < slides.length; start += CONCURRENCY) {
    const batch = slides.slice(start, start + CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (slide): Promise<SlideOutcome> => {
        if (!slide.audioUrl) return null;

        // MP3Quran timed full-surah slices carry explicit millisecond bounds
        const isFullSurahMp3Quran = slide.audioUrl.includes('cdn.mp3quran.net');
        if (
          isFullSurahMp3Quran &&
          typeof slide.audioStartSec === 'number' &&
          typeof slide.audioEndSec === 'number' &&
          slide.audioEndSec > slide.audioStartSec
        ) {
          return {
            kind: 'ok',
            startSec: slide.audioStartSec,
            endSec: slide.audioEndSec,
            dur: Math.max(
              0.5,
              Math.round((slide.audioEndSec - slide.audioStartSec) * 1000) / 1000
            ),
          };
        }

        const measured = await measureSingleAudioWindow(slide.audioUrl, paddingSec);
        if (measured === 'unavailable') {
          return { kind: 'unavailable' };
        }
        if (!measured) return null;
        return {
          kind: 'ok',
          startSec: measured.startSec,
          endSec: measured.endSec,
          dur: measured.durationSec,
        };
      })
    );
    batchResults.forEach((res, offset) => {
      results[start + offset] = res;
    });
  }

  return slides.map((slide, idx) => {
    const res = results[idx];
    if (!res) return slide;
    if (res.kind === 'unavailable') {
      const { audioStartSec: _a, audioEndSec: _b, audioUrl: _u, ...rest } = slide;
      return {
        ...rest,
        audioUnavailableReason: 'verse-not-recorded',
      };
    }
    const { audioUnavailableReason: _r, ...rest } = slide;
    return {
      ...rest,
      audioStartSec: res.startSec,
      audioEndSec: res.endSec,
      durationSec: res.dur,
    };
  });
}

/**
 * Lightweight check on whether slide audio URLs resolve cleanly, flagging 404/missing
 * ayahs as unrecorded without altering custom durations.
 */
export async function verifySlidesAudioAvailability(
  slides: QuranSlide[]
): Promise<QuranSlide[]> {
  const checkedUrls = new Map<string, boolean>();
  const uniqueUrls = Array.from(
    new Set(slides.map((s) => s.audioUrl).filter((u): u is string => Boolean(u)))
  );

  const CONCURRENCY = 6;
  for (let i = 0; i < uniqueUrls.length; i += CONCURRENCY) {
    const batch = uniqueUrls.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (url) => {
        const cachedWindow = measuredWindowCache.get(`${url}|0.08`) ?? measuredWindowCache.get(`${url}|0.12`);
        if (cachedWindow === 'unavailable') {
          checkedUrls.set(url, false);
          return;
        }
        if (cachedWindow) {
          checkedUrls.set(url, true);
          return;
        }
        try {
          const proxied = toProxiedAudioUrl(url);
          const res = await fetch(proxied, {
            headers: { Range: 'bytes=0-1023' },
            signal: AbortSignal.timeout(5000),
          });
          checkedUrls.set(url, res.ok || res.status === 206);
        } catch {
          // Network hiccup — do not falsely flag as not recorded
          checkedUrls.set(url, true);
        }
      })
    );
  }

  return slides.map((s) => {
    if (!s.audioUrl) return s;
    const isOk = checkedUrls.get(s.audioUrl);
    if (isOk === false) {
      const { audioStartSec: _a, audioEndSec: _b, audioUrl: _u, ...rest } = s;
      return {
        ...rest,
        audioUnavailableReason: 'verse-not-recorded',
      };
    }
    return s;
  });
}
