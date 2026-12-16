import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  Volume2,
  VolumeX,
  Eye,
  EyeOff,
  Plus,
  Trash2,
  Wand2,
  Flag,
  Loader2,
  Mic,
  ChevronDown,
  ZoomIn,
  ZoomOut,
  Maximize2,
  AlertTriangle,
} from 'lucide-react';
import { QuranSlide, StudioProject } from '../../types';
import { resolveDimensions } from '../data/formats';
import {
  analyzeReciterCoverage,
  buildReciterSelectOptions,
} from '../data/quranLibrary';
import {
  getActiveSlideAtTime,
  getTotalDuration,
  renderStudioFrame,
} from '../services/canvasRenderer';
import { AppLanguage, Translations } from '../data/i18n';
import { ScrollFadeSelect, ScrollFadeSelectOption } from './ScrollFadeSelect';
import { BufferedNumberInput } from './BufferedNumberInput';

interface CanvasStageProps {
  project: StudioProject;
  bgImage: HTMLImageElement | null;
  bgVideo: HTMLVideoElement | null;
  bgPosterImage?: HTMLImageElement | null;
  watermarkImage?: HTMLImageElement | null;
  isBgImageLoading?: boolean;
  isBgVideoLoading?: boolean;
  bgVideoError?: boolean;
  activeSlideIndex: number;
  isSyncingAudio: boolean;
  language: AppLanguage;
  onSelectSlideIndex: (idx: number) => void;
  onAddCustomSlide: () => void;
  onDeleteSlide: (idx: number) => void;
  onUpdateSlideDuration: (idx: number, dur: number) => void;
  onChangeReciter: (reciterId: string) => void;
  onSyncReciterDurations: () => void;
  t: Translations;
}

function formatClock(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

export const CanvasStage: React.FC<CanvasStageProps> = ({
  project,
  bgImage,
  bgVideo,
  bgPosterImage = null,
  watermarkImage = null,
  isBgImageLoading = false,
  isBgVideoLoading = false,
  bgVideoError = false,
  activeSlideIndex,
  isSyncingAudio,
  language,
  onSelectSlideIndex,
  onAddCustomSlide,
  onDeleteSlide,
  onUpdateSlideDuration,
  onChangeReciter,
  onSyncReciterDurations,
  t,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const preloadAudioElRef = useRef<HTMLAudioElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const currentTimeRef = useRef(0);
  currentTimeRef.current = currentTime;
  const [showSafeZone, setShowSafeZone] = useState(false);
  const [audioMuted, setAudioMuted] = useState(false);
  const [fontsReady, setFontsReady] = useState(0);
  const [stageBounds, setStageBounds] = useState({ width: 640, height: 480 });
  const [zoomScale, setZoomScale] = useState(1);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const zoomMenuRef = useRef<HTMLDivElement | null>(null);
  const panOriginRef = useRef<{ x: number; y: number; scrollLeft: number; scrollTop: number } | null>(null);

  const reciterOptions = useMemo<ScrollFadeSelectOption[]>(
    () => buildReciterSelectOptions(),
    []
  );

  const recitationCoverage = useMemo(
    () =>
      analyzeReciterCoverage(
        project.slides,
        project.audio.reciterId,
        project.audio.mode
      ),
    [project.slides, project.audio.reciterId, project.audio.mode]
  );

  const missingSlideIdSet = useMemo(
    () => new Set(recitationCoverage.missingSlides.map((m) => m.slideId)),
    [recitationCoverage.missingSlides]
  );

  useEffect(() => {
    if (typeof document === 'undefined' || !document.fonts) return;
    let cancelled = false;
    const arabicFont = project.typography.arabicFont;
    const transFont = project.typography.translationFont;

    Promise.allSettled([
      document.fonts.load(`400 32px "${arabicFont}"`),
      document.fonts.load(`700 32px "${arabicFont}"`),
      document.fonts.load(`400 20px "${transFont}"`),
      document.fonts.load(`600 20px "${transFont}"`),
      document.fonts.ready,
    ]).then(() => {
      if (!cancelled) {
        setFontsReady((n) => n + 1);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [project.typography.arabicFont, project.typography.translationFont]);

  const totalDuration = getTotalDuration(project.slides);
  const { width: targetW, height: targetH, format } = resolveDimensions(
    project.formatId,
    project.customWidth,
    project.customHeight,
    1
  );

  // Compute cumulative start/end timestamps for every slide
  const slideRanges = useMemo(() => {
    let acc = 0;
    return project.slides.map((s) => {
      const dur = Math.max(0.5, s.durationSec || 5);
      const start = acc;
      const end = acc + dur;
      acc = end;
      return { start, end, dur };
    });
  }, [project.slides]);

  // Measure available stage container so canvas scales up cleanly to maximum available size
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateBounds = () => {
      const isDesktop = window.innerWidth >= 1024;
      const rect = el.getBoundingClientRect();
      const padX = isDesktop ? 16 : 10;
      const padY = isDesktop ? 16 : 10;
      const nextW = Math.round(Math.max(260, rect.width - padX));
      const nextH = isDesktop
        ? Math.round(Math.max(260, rect.height - padY))
        : Math.min(540, Math.max(220, Math.round(window.innerHeight * 0.58)));
      setStageBounds((prev) =>
        prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
      );
    };

    updateBounds();
    const observer = new ResizeObserver(updateBounds);
    observer.observe(el);
    window.addEventListener('resize', updateBounds);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateBounds);
    };
  }, []);

  // Compute CSS display dimensions preserving exact video aspect ratio & zoom scale
  const aspect = targetW / targetH;
  let fitW = stageBounds.width;
  let fitH = fitW / aspect;
  if (fitH > stageBounds.height) {
    fitH = stageBounds.height;
    fitW = fitH * aspect;
  }
  const displayW = fitW * zoomScale;
  const displayH = fitH * zoomScale;

  const updateZoom = useCallback((next: number) => {
    const clamped = Math.round(Math.max(0.5, Math.min(3, next)) * 100) / 100;
    setZoomScale(clamped);
  }, []);

  // Close zoom preset popover on outside click or Escape
  useEffect(() => {
    if (!zoomMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (zoomMenuRef.current && !zoomMenuRef.current.contains(e.target as Node)) {
        setZoomMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [zoomMenuOpen]);

  // Ctrl/Cmd + Wheel zoom inside canvas viewport
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.15 : -0.15;
      setZoomScale((prev) => Math.round(Math.max(0.5, Math.min(3, prev + delta)) * 100) / 100);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Clamp currentTime if slides shorten
  useEffect(() => {
    if (currentTime > totalDuration) {
      currentTimeRef.current = 0;
      setCurrentTime(0);
    }
  }, [totalDuration, currentTime]);

  // Jump time when user clicks a slide in the timeline
  const jumpToSlide = (idx: number) => {
    onSelectSlideIndex(idx);
    const range = slideRanges[idx];
    const targetTime = range ? range.start + Math.min(0.85, range.dur * 0.25) : 0;
    audioEndedSlideIdRef.current = null;
    audioErrorSlideIdRef.current = null;
    currentTimeRef.current = targetTime;
    setCurrentTime(targetTime);
    if (
      (project.background.kind === 'video' || project.background.kind === 'custom-video') &&
      bgVideo &&
      Number.isFinite(bgVideo.duration) &&
      bgVideo.duration > 0.1
    ) {
      try {
        bgVideo.currentTime = targetTime % bgVideo.duration;
      } catch {
        // ignore seek error
      }
    }
    if (
      project.audio.mode === 'custom' &&
      audioElRef.current &&
      Number.isFinite(audioElRef.current.duration)
    ) {
      audioElRef.current.currentTime = targetTime;
    } else if (project.audio.mode === 'reciter') {
      lastAudioSlideIdRef.current = '';
    }
  };

  // Tap-to-Sync: mark current playhead time as the end of the active slide & start of next
  const activeAtPlayhead = getActiveSlideAtTime(project.slides, currentTime);

  const handleMarkBoundary = useCallback(() => {
    const idx = activeAtPlayhead.slideIndex;
    if (idx < 0 || idx >= project.slides.length) return;
    const slideStart = slideRanges[idx]?.start ?? 0;
    const newDur = Math.max(0.5, Math.round((currentTime - slideStart) * 10) / 10);
    onUpdateSlideDuration(idx, newDur);
    if (idx + 1 < project.slides.length) {
      onSelectSlideIndex(idx + 1);
    }
  }, [
    activeAtPlayhead.slideIndex,
    currentTime,
    onSelectSlideIndex,
    onUpdateSlideDuration,
    project.slides.length,
    slideRanges,
  ]);

  // Keyboard shortcuts: 'M' marks ayah boundary while playing, Space toggles play/pause
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable
      ) {
        return;
      }

      if (e.code === 'Space' && tag !== 'BUTTON' && tag !== 'A') {
        e.preventDefault();
        if (!isPlaying && currentTimeRef.current >= totalDuration - 0.05) {
          audioEndedSlideIdRef.current = null;
          audioErrorSlideIdRef.current = null;
          lastAudioSlideIdRef.current = '';
          currentTimeRef.current = 0;
          setCurrentTime(0);
        }
        setIsPlaying((p) => !p);
        return;
      }

      if (e.key.toLowerCase() === 'm' && isPlaying) {
        e.preventDefault();
        handleMarkBoundary();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isPlaying, totalDuration, handleMarkBoundary]);

  // Sync recitation/custom audio playback during live preview (including MP3Quran timed ayah offsets & EveryAyah lock)
  const lastAudioSrcRef = useRef<string>('');
  const lastAudioSlideIdRef = useRef<string>('');
  const audioEndedSlideIdRef = useRef<string | null>(null);
  const audioErrorSlideIdRef = useRef<string | null>(null);
  const audioBlobCacheRef = useRef<Map<string, string>>(new Map());
  const audioPrefetchInFlightRef = useRef<Set<string>>(new Set());

  // Clean up cached audio blob URLs on unmount
  useEffect(() => {
    const cache = audioBlobCacheRef.current;
    return () => {
      for (const blobUrl of cache.values()) {
        if (blobUrl.startsWith('blob:')) {
          URL.revokeObjectURL(blobUrl);
        }
      }
      cache.clear();
    };
  }, []);

  useEffect(() => {
    const audio = audioElRef.current;
    if (!audio) return;

    audio.muted = audioMuted || project.audio.mode === 'none';
    audio.volume = Math.max(0, Math.min(1, project.audio.volume));

    if (!isPlaying || project.audio.mode === 'none') {
      audio.pause();
      return;
    }

    let desiredUrl = '';
    let activeSlideId = 'custom';
    let targetOffset = currentTime;
    let sliceEnd: number | undefined;

    if (project.audio.mode === 'custom' && project.audio.customAudioUrl) {
      desiredUrl = project.audio.customAudioUrl;
    } else if (project.audio.mode === 'reciter') {
      const { slide, slideElapsed } = getActiveSlideAtTime(project.slides, currentTime);
      if (slide?.audioUrl) {
        desiredUrl = `/api/audio-proxy?url=${encodeURIComponent(slide.audioUrl)}`;
        activeSlideId = slide.id;
        if (
          typeof slide.audioStartSec === 'number' &&
          typeof slide.audioEndSec === 'number' &&
          slide.audioEndSec > slide.audioStartSec
        ) {
          targetOffset = slide.audioStartSec + slideElapsed;
          sliceEnd = slide.audioEndSec;
        } else {
          targetOffset = slideElapsed;
        }
      }
    }

    if (!desiredUrl) {
      audio.pause();
      return;
    }

    // Pause cleanly if timed slice already finished before slide duration ends
    if (sliceEnd !== undefined && lastAudioSlideIdRef.current === activeSlideId && audio.currentTime >= sliceEnd - 0.01) {
      audio.pause();
      return;
    }

    // Wait cleanly if current per-ayah file already finished
    if (audioEndedSlideIdRef.current === activeSlideId) {
      return;
    }

    const playableSrc = audioBlobCacheRef.current.get(desiredUrl) || desiredUrl;
    const srcChanged = lastAudioSrcRef.current !== desiredUrl;
    const slideChanged = lastAudioSlideIdRef.current !== activeSlideId;

    if (srcChanged) {
      lastAudioSrcRef.current = desiredUrl;
      lastAudioSlideIdRef.current = activeSlideId;
      audioEndedSlideIdRef.current = null;
      audioErrorSlideIdRef.current = null;
      audio.pause();
      audio.src = playableSrc;
      audio.loop = project.audio.mode === 'custom';
      const seekAndPlay = () => {
        if (lastAudioSrcRef.current !== desiredUrl) return;
        if (targetOffset > 0.03) {
          try {
            const maxSeek = Number.isFinite(audio.duration)
              ? Math.max(0, audio.duration - 0.05)
              : targetOffset;
            audio.currentTime = Math.min(targetOffset, maxSeek);
          } catch {
            // ignore seek error prior to metadata
          }
        }
        audio.play().catch(() => {});
      };
      if (targetOffset > 0.03 && audio.readyState < 1) {
        audio.addEventListener('loadedmetadata', seekAndPlay, { once: true });
      } else {
        seekAndPlay();
      }
    } else if (slideChanged) {
      lastAudioSlideIdRef.current = activeSlideId;
      audioEndedSlideIdRef.current = null;
      audioErrorSlideIdRef.current = null;
      // Jump cleanly past MP3Quran inter-ayah silence gaps (> 80ms) or seek to slice start
      if (sliceEnd === undefined || Math.abs(audio.currentTime - targetOffset) > 0.08) {
        try {
          audio.currentTime = targetOffset;
        } catch {
          // ignore
        }
      }
      if (audio.paused) {
        audio.play().catch(() => {});
      }
    } else if (audio.paused && audioEndedSlideIdRef.current !== activeSlideId) {
      if (
        (project.audio.mode === 'custom' || sliceEnd !== undefined) &&
        Math.abs(audio.currentTime - targetOffset) > 0.15
      ) {
        try {
          audio.currentTime = targetOffset;
        } catch {
          // ignore
        }
      }
      audio.play().catch(() => {});
    }
  }, [isPlaying, currentTime, project.audio, project.slides, audioMuted]);

  // Prefetch next 2 slides' recitation MP3s into fast in-memory blob URLs for gapless ayah transitions
  useEffect(() => {
    if (project.audio.mode !== 'reciter') return;
    const candidates = [
      project.slides[activeAtPlayhead.slideIndex],
      project.slides[activeAtPlayhead.slideIndex + 1],
      project.slides[activeAtPlayhead.slideIndex + 2],
    ].filter((s): s is QuranSlide => Boolean(s?.audioUrl));

    const firstNext = project.slides[activeAtPlayhead.slideIndex + 1];
    const preloadEl = preloadAudioElRef.current;
    if (preloadEl && firstNext?.audioUrl) {
      const proxied = `/api/audio-proxy?url=${encodeURIComponent(firstNext.audioUrl)}`;
      const cached = audioBlobCacheRef.current.get(proxied) || proxied;
      if (preloadEl.src !== cached && lastAudioSrcRef.current !== proxied) {
        preloadEl.src = cached;
        preloadEl.load();
      }
    }

    for (const s of candidates) {
      if (!s.audioUrl) continue;
      const proxied = `/api/audio-proxy?url=${encodeURIComponent(s.audioUrl)}`;
      if (
        audioBlobCacheRef.current.has(proxied) ||
        audioPrefetchInFlightRef.current.has(proxied)
      ) {
        continue;
      }
      audioPrefetchInFlightRef.current.add(proxied);
      fetch(proxied)
        .then((res) => (res.ok ? res.blob() : null))
        .then((blob) => {
          if (blob && blob.size > 0) {
            const cache = audioBlobCacheRef.current;
            while (cache.size >= 18) {
              const oldestKey = cache.keys().next().value;
              if (!oldestKey) break;
              const oldestUrl = cache.get(oldestKey);
              if (oldestUrl?.startsWith('blob:')) {
                URL.revokeObjectURL(oldestUrl);
              }
              cache.delete(oldestKey);
            }
            const objUrl = URL.createObjectURL(blob);
            cache.set(proxied, objUrl);
          }
        })
        .catch(() => {})
        .finally(() => {
          audioPrefetchInFlightRef.current.delete(proxied);
        });
    }
  }, [activeAtPlayhead.slideIndex, project.audio.mode, project.slides]);

  // Stop recitation audio on unmount
  useEffect(() => {
    return () => {
      if (audioElRef.current) {
        audioElRef.current.pause();
      }
    };
  }, []);

  // Sync background video element during playback and keep looping cleanly until finish
  useEffect(() => {
    if (
      (project.background.kind === 'video' || project.background.kind === 'custom-video') &&
      bgVideo
    ) {
      bgVideo.muted = true;
      bgVideo.loop = true;

      const handleVideoEnded = () => {
        if (!isPlaying) return;
        try {
          bgVideo.currentTime = 0;
        } catch {
          // ignore seek error
        }
        bgVideo.play().catch(() => {});
      };

      if (isPlaying) {
        bgVideo.addEventListener('ended', handleVideoEnded);
        bgVideo.play().catch(() => {});
      } else {
        bgVideo.pause();
      }

      return () => {
        bgVideo.removeEventListener('ended', handleVideoEnded);
      };
    }
  }, [isPlaying, project.background.kind, bgVideo]);

  // Animation loop while playing with sample-accurate audio clock drift locking
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = (now - lastTs) / 1000;
      lastTs = now;

      if (
        (project.background.kind === 'video' || project.background.kind === 'custom-video') &&
        bgVideo &&
        (bgVideo.ended || (bgVideo.paused && bgVideo.readyState >= 2))
      ) {
        bgVideo.loop = true;
        if (bgVideo.ended) {
          try {
            bgVideo.currentTime = 0;
          } catch {
            // ignore seek error
          }
        }
        bgVideo.play().catch(() => {});
      }

      const prev = currentTimeRef.current;
      let next = prev + dt;
      const audio = audioElRef.current;

      if (audio && project.audio.mode === 'custom') {
        if (!audio.paused && audio.readyState >= 2) {
          if (Math.abs(audio.currentTime - next) > 0.1) {
            next = audio.currentTime;
          }
        }
      } else if (project.audio.mode === 'reciter') {
        const { slide, slideIndex, slideDuration } = getActiveSlideAtTime(project.slides, prev);
        const rangeStart = slideRanges[slideIndex]?.start ?? 0;
        const rangeEnd = rangeStart + slideDuration;

        if (slide?.audioUrl && audio && audioErrorSlideIdRef.current !== slide.id) {
          const isTimedSlice =
            typeof slide.audioStartSec === 'number' &&
            typeof slide.audioEndSec === 'number' &&
            slide.audioEndSec > slide.audioStartSec;

          if (audioEndedSlideIdRef.current === slide.id) {
            next = rangeEnd;
          } else if (isTimedSlice) {
            if (lastAudioSlideIdRef.current === slide.id && !audio.paused && audio.readyState >= 2) {
              if (audio.currentTime >= slide.audioEndSec! - 0.015) {
                next = rangeEnd;
              } else if (
                audio.currentTime >= slide.audioStartSec! - 0.12 &&
                audio.currentTime <= slide.audioEndSec! + 0.15
              ) {
                next = rangeStart + Math.max(0, audio.currentTime - slide.audioStartSec!);
              } else {
                next = prev;
              }
            } else {
              // Hold visual playhead steady until timed slice finishes buffering/seeking
              next = prev;
            }
          } else {
            // Per-ayah MP3 reciter (e.g., Yasser Al-Dosari / Alafasy)
            if (
              lastAudioSlideIdRef.current === slide.id &&
              !audio.paused &&
              audio.readyState >= 2
            ) {
              const audioOffset = Math.max(0, audio.currentTime);
              const audioDriven = rangeStart + audioOffset;
              const hasLongerUnsyncedAudio =
                project.audio.autoFitDuration &&
                Number.isFinite(audio.duration) &&
                audio.duration - slideDuration > 0.45;
              next = hasLongerUnsyncedAudio
                ? Math.min(rangeEnd - 0.02, audioDriven)
                : audioDriven;
            } else {
              // Hold playhead while MP3 finishes buffering so audio & text transition together
              next = prev;
            }
          }
        }
      }

      if (next >= totalDuration) {
        currentTimeRef.current = 0;
        audioEndedSlideIdRef.current = null;
        audioErrorSlideIdRef.current = null;
        lastAudioSlideIdRef.current = '';
        setCurrentTime(0);
        setIsPlaying(false);
        return;
      }

      currentTimeRef.current = next;
      setCurrentTime(next);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [
    isPlaying,
    totalDuration,
    project.audio.mode,
    project.audio.autoFitDuration,
    project.slides,
    slideRanges,
    project.background.kind,
    bgVideo,
  ]);

  // Render Canvas Preview at responsive preview resolution scaled crisply for active zoom
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const previewScale = Math.min(
      1,
      (1280 * Math.max(1, zoomScale)) / Math.max(targetW, targetH)
    );
    const renderW = Math.round((targetW * previewScale) / 2) * 2;
    const renderH = Math.round((targetH * previewScale) / 2) * 2;

    if (canvas.width !== renderW || canvas.height !== renderH) {
      canvas.width = renderW;
      canvas.height = renderH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const previewTimeSec =
      !isPlaying && currentTime === 0
        ? Math.min(0.9, (project.slides[0]?.durationSec || 5) * 0.25)
        : currentTime;

    renderStudioFrame({
      ctx,
      width: renderW,
      height: renderH,
      project,
      timeSec: previewTimeSec,
      totalDurationSec: totalDuration,
      bgImage,
      bgVideo,
      bgPosterImage,
      watermarkImage,
      showSafeZone,
      safeZoneType: format.safeZone,
    });
  }, [
    project,
    currentTime,
    isPlaying,
    fontsReady,
    totalDuration,
    bgImage,
    bgVideo,
    bgPosterImage,
    watermarkImage,
    showSafeZone,
    format.safeZone,
    targetW,
    targetH,
    zoomScale,
  ]);

  return (
    <section className="w-full lg:flex-1 flex flex-col min-w-0 lg:min-h-0 bg-[#F4F5F7] dark:bg-[#0D0F14]">
      <audio
        ref={audioElRef}
        className="hidden"
        onEnded={() => {
          if (lastAudioSlideIdRef.current) {
            audioEndedSlideIdRef.current = lastAudioSlideIdRef.current;
          }
        }}
        onError={() => {
          if (lastAudioSlideIdRef.current) {
            audioErrorSlideIdRef.current = lastAudioSlideIdRef.current;
          }
        }}
      />
      <audio ref={preloadAudioElRef} className="hidden" preload="auto" />

      {/* Top Spec Readout & Quick Reciter Strip */}
      <div className="min-h-10 shrink-0 px-4 py-1.5 border-b border-slate-200 dark:border-white/10 bg-white dark:bg-[#0D0F14] flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-zinc-400">
        <div className="flex items-center gap-2.5 min-w-0 truncate">
          <span className="font-medium text-slate-900 dark:text-zinc-200 truncate">
            {format.name}
          </span>
          <span aria-hidden="true">·</span>
          <span className="font-mono-tabular text-slate-800 dark:text-zinc-300" dir="ltr">
            {targetW} × {targetH}
          </span>
          <span aria-hidden="true">·</span>
          <span className="font-mono-tabular" dir="ltr">
            {format.aspectRatioLabel}
          </span>
          <span aria-hidden="true" className="hidden xl:inline">
            ·
          </span>
          <span className="hidden xl:inline truncate">{format.platforms}</span>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <ScrollFadeSelect
            value={project.audio.reciterId}
            options={reciterOptions}
            onChange={onChangeReciter}
            ariaLabel={t.chooseReciter}
            prefixIcon={
              <Mic
                className="w-3.5 h-3.5 text-[#8C6114] dark:text-[#D4A853] shrink-0"
                aria-hidden="true"
              />
            }
            prefixLabel={t.chooseReciter}
            searchable
            searchPlaceholder={t.chooseReciter}
            variant="compact"
            align="end"
          />

          {recitationCoverage.isReciterMode && recitationCoverage.missingSlides.length > 0 && (
            <span
              title={`${recitationCoverage.reciterName} hasn't recorded ${recitationCoverage.missingSlides.length} slide(s) here (${recitationCoverage.missingSlides.map((m) => m.referenceLabel).slice(0, 5).join(', ')}${recitationCoverage.missingSlides.length > 5 ? '...' : ''})`}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-amber-500/40 bg-amber-500/10 text-[11px] font-medium text-amber-800 dark:text-amber-200 whitespace-nowrap"
            >
              <AlertTriangle className="w-3 h-3 text-amber-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
              <span>Not recorded: {recitationCoverage.missingSlides.length}</span>
            </span>
          )}

          {/* Stage Result Zoom Controls */}
          <div
            ref={zoomMenuRef}
            dir="ltr"
            className="relative inline-flex items-center rounded-lg border border-slate-200 dark:border-white/15 bg-slate-50 dark:bg-[#161922] p-0.5 shrink-0"
          >
            <button
              type="button"
              onClick={() => updateZoom(zoomScale - 0.25)}
              disabled={zoomScale <= 0.5}
              aria-label={t.zoomOut}
              className="bayan-squash-press w-7 h-7 rounded-md flex items-center justify-center text-slate-600 dark:text-zinc-300 hover:bg-white dark:hover:bg-[#1E2330] hover:text-slate-900 dark:hover:text-white disabled:opacity-35 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9963B]"
            >
              <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => setZoomMenuOpen((o) => !o)}
              aria-haspopup="listbox"
              aria-expanded={zoomMenuOpen}
              aria-label={t.zoomReset}
              className={`px-2 h-7 rounded-md text-xs font-medium min-w-[54px] inline-flex items-center justify-center gap-1 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9963B] ${
                Math.abs(zoomScale - 1) > 0.01
                  ? 'text-[#8C6114] dark:text-[#D4A853] bg-[#C9963B]/10 dark:bg-[#D4A853]/12'
                  : 'text-slate-700 dark:text-zinc-200 hover:bg-white dark:hover:bg-[#1E2330]'
              }`}
            >
              <span className={Math.abs(zoomScale - 1) < 0.01 ? '' : 'font-mono-tabular'}>
                {Math.abs(zoomScale - 1) < 0.01 ? t.zoomFit : `${Math.round(zoomScale * 100)}%`}
              </span>
              <ChevronDown className="w-3 h-3 opacity-70" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => updateZoom(zoomScale + 0.25)}
              disabled={zoomScale >= 3}
              aria-label={t.zoomIn}
              className="bayan-squash-press w-7 h-7 rounded-md flex items-center justify-center text-slate-600 dark:text-zinc-300 hover:bg-white dark:hover:bg-[#1E2330] hover:text-slate-900 dark:hover:text-white disabled:opacity-35 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9963B]"
            >
              <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
            </button>

            {Math.abs(zoomScale - 1) > 0.01 && (
              <button
                type="button"
                onClick={() => updateZoom(1)}
                aria-label={t.zoomReset}
                title={t.zoomFit}
                className="bayan-squash-press w-7 h-7 rounded-md flex items-center justify-center text-[#8C6114] dark:text-[#D4A853] hover:bg-[#C9963B]/15 dark:hover:bg-[#D4A853]/15 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9963B]"
              >
                <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}

            {zoomMenuOpen && (
              <div
                role="listbox"
                aria-label={t.zoomReset}
                className="bayan-dropdown-down absolute right-0 top-full mt-1.5 z-40 w-36 rounded-xl border border-slate-200 dark:border-white/15 bg-white dark:bg-[#14171F] p-1 shadow-xl"
              >
                {[0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3].map((preset) => {
                  const selected = Math.abs(zoomScale - preset) < 0.01;
                  return (
                    <button
                      key={preset}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => {
                        updateZoom(preset);
                        setZoomMenuOpen(false);
                      }}
                      className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between transition-colors ${
                        selected
                          ? 'bg-[#C9963B]/15 text-[#8C6114] dark:text-[#D4A853] font-semibold'
                          : 'text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-white/5'
                      }`}
                    >
                      {preset === 1 ? (
                        <span>
                          {t.zoomFit}{' '}
                          <span className="font-mono-tabular opacity-80">(100%)</span>
                        </span>
                      ) : (
                        <span className="font-mono-tabular">{Math.round(preset * 100)}%</span>
                      )}
                      {selected && (
                        <span className="w-1.5 h-1.5 rounded-full bg-[#C9963B] dark:bg-[#D4A853]" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => setShowSafeZone((v) => !v)}
            className={`bayan-squash-press inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9963B] ${
              showSafeZone
                ? 'bg-[#C9963B]/15 text-[#8C6114] dark:text-[#D4A853]'
                : 'text-slate-600 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-200'
            }`}
          >
            {showSafeZone ? (
              <Eye className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{t.safeZone}</span>
          </button>
        </div>
      </div>

      {/* Centered Aspect-Ratio Canvas Stage (Scrollable & Pannable when zoomed) */}
      <div
        ref={containerRef}
        onPointerDown={(e) => {
          if (zoomScale <= 1 || e.button !== 0 || !containerRef.current) return;
          setIsPanning(true);
          panOriginRef.current = {
            x: e.clientX,
            y: e.clientY,
            scrollLeft: containerRef.current.scrollLeft,
            scrollTop: containerRef.current.scrollTop,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!isPanning || !panOriginRef.current || !containerRef.current) return;
          const dx = e.clientX - panOriginRef.current.x;
          const dy = e.clientY - panOriginRef.current.y;
          containerRef.current.scrollLeft = panOriginRef.current.scrollLeft - dx;
          containerRef.current.scrollTop = panOriginRef.current.scrollTop - dy;
        }}
        onPointerUp={(e) => {
          if (!isPanning) return;
          setIsPanning(false);
          panOriginRef.current = null;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onPointerCancel={() => {
          setIsPanning(false);
          panOriginRef.current = null;
        }}
        className={`w-full lg:flex-1 lg:min-h-0 bg-slate-200/75 dark:bg-[#0A0C10] overflow-auto ${
          zoomScale > 1 ? (isPanning ? 'cursor-grabbing select-none' : 'cursor-grab') : ''
        }`}
      >
        <div className="min-w-full min-h-full flex items-center justify-center px-1.5 py-2 lg:p-2">
          <div
            style={{ width: `${Math.round(displayW)}px`, height: `${Math.round(displayH)}px` }}
            aria-busy={isBgVideoLoading || isBgImageLoading}
            className={`relative shadow-2xl ring-1 ring-black/15 dark:ring-white/15 bg-black overflow-hidden shrink-0 ${
              isPanning ? '' : 'transition-[width,height] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]'
            }`}
          >
            <canvas ref={canvasRef} className="w-full h-full block" />
            {(((project.background.kind === 'video' || project.background.kind === 'custom-video') &&
              (isBgVideoLoading || bgVideoError)) ||
              ((project.background.kind === 'photo' ||
                project.background.kind === 'custom-image') &&
                isBgImageLoading)) && (
              <div
                role="status"
                aria-live="polite"
                className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center overflow-hidden bg-black/30 backdrop-blur-[1px]"
              >
                {!bgVideoError && (
                  <span className="bayan-shimmer-sweep absolute inset-0 bg-gradient-to-r from-transparent via-[#D4A853]/20 to-transparent" />
                )}
                <div
                  className={`relative z-10 inline-flex items-center gap-2.5 rounded-xl border border-white/15 bg-[#0D0F14]/88 text-xs font-medium text-white shadow-xl backdrop-blur-md ${
                    project.background.kind === 'video' || project.background.kind === 'custom-video'
                      ? 'px-4 py-2.5'
                      : 'p-3 rounded-full'
                  }`}
                >
                  {!bgVideoError && (
                    <Loader2
                      className="w-4 h-4 animate-spin text-[#D4A853] shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  {(project.background.kind === 'video' ||
                    project.background.kind === 'custom-video') && (
                    <span>{bgVideoError ? t.videoLoadError : t.loadingVideo}</span>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Transport & Playback Controls */}
      <div className="shrink-0 border-t border-slate-200 dark:border-white/10 bg-white dark:bg-[#12151C] px-3 sm:px-5 py-3 flex flex-col gap-3">
        <div className="flex items-center gap-2 sm:gap-2.5 flex-wrap sm:flex-nowrap">
          <button
            type="button"
            onClick={() => {
              if (!isPlaying && currentTime >= totalDuration - 0.05) {
                audioEndedSlideIdRef.current = null;
                audioErrorSlideIdRef.current = null;
                lastAudioSlideIdRef.current = '';
                currentTimeRef.current = 0;
                setCurrentTime(0);
              }
              setIsPlaying((p) => !p);
            }}
            aria-label={isPlaying ? 'Pause preview' : 'Play preview'}
            className="bayan-cta-anticipation w-10 h-10 rounded-lg bg-[#C9963B] dark:bg-[#D4A853] text-white dark:text-[#0D0F14] hover:bg-[#B5832E] dark:hover:bg-[#E0B96B] flex items-center justify-center shrink-0"
          >
            {isPlaying ? (
              <Pause className="w-4 h-4 fill-current" aria-hidden="true" />
            ) : (
              <Play className="w-4 h-4 fill-current ml-0.5" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setIsPlaying(false);
              audioEndedSlideIdRef.current = null;
              audioErrorSlideIdRef.current = null;
              lastAudioSlideIdRef.current = '';
              lastAudioSrcRef.current = '';
              currentTimeRef.current = 0;
              setCurrentTime(0);
              if (audioElRef.current) {
                try {
                  audioElRef.current.currentTime = 0;
                } catch {
                  // ignore seek error
                }
              }
              if (bgVideo) {
                try {
                  bgVideo.currentTime = 0;
                } catch {
                  // ignore seek error
                }
              }
            }}
            aria-label="Restart timeline"
            className="bayan-squash-press w-10 h-10 rounded-lg border border-slate-200 dark:border-white/10 text-slate-600 dark:text-zinc-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/5 flex items-center justify-center shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9963B]"
          >
            <RotateCcw className="w-4 h-4" aria-hidden="true" />
          </button>

          <div
            dir="ltr"
            className="font-mono-tabular text-[11px] sm:text-xs text-slate-700 dark:text-zinc-300 shrink-0 whitespace-nowrap px-1"
          >
            {formatClock(currentTime)} / {formatClock(totalDuration)}
          </div>

          <input
            type="range"
            min={0}
            max={totalDuration}
            step={0.05}
            value={currentTime}
            aria-label="Timeline playhead"
            onChange={(e) => {
              const targetT = parseFloat(e.target.value);
              setIsPlaying(false);
              audioEndedSlideIdRef.current = null;
              audioErrorSlideIdRef.current = null;
              lastAudioSlideIdRef.current = '';
              currentTimeRef.current = targetT;
              setCurrentTime(targetT);
              if (
                (project.background.kind === 'video' || project.background.kind === 'custom-video') &&
                bgVideo &&
                Number.isFinite(bgVideo.duration) &&
                bgVideo.duration > 0.1
              ) {
                try {
                  bgVideo.currentTime = targetT % bgVideo.duration;
                } catch {
                  // ignore seek error
                }
              }
              if (
                project.audio.mode === 'custom' &&
                audioElRef.current &&
                Number.isFinite(audioElRef.current.duration)
              ) {
                try {
                  audioElRef.current.currentTime = targetT;
                } catch {
                  // ignore seek error
                }
              } else if (
                project.audio.mode === 'reciter' &&
                audioElRef.current &&
                Number.isFinite(audioElRef.current.duration)
              ) {
                const { slide, slideElapsed } = getActiveSlideAtTime(project.slides, targetT);
                const proxied = slide?.audioUrl
                  ? `/api/audio-proxy?url=${encodeURIComponent(slide.audioUrl)}`
                  : '';
                if (proxied && lastAudioSrcRef.current === proxied) {
                  const hasSlice =
                    typeof slide.audioStartSec === 'number' &&
                    typeof slide.audioEndSec === 'number' &&
                    slide.audioEndSec > slide.audioStartSec;
                  try {
                    audioElRef.current.currentTime = hasSlice
                      ? slide.audioStartSec! + slideElapsed
                      : slideElapsed;
                  } catch {
                    // ignore seek error
                  }
                }
              }
            }}
            className="flex-1 min-w-[72px] h-1.5 bg-slate-300 dark:bg-zinc-700 rounded-lg cursor-pointer"
          />

          {(isPlaying || project.audio.mode === 'custom') && (
            <button
              type="button"
              onClick={handleMarkBoundary}
              disabled={!isPlaying}
              className="bayan-cta-anticipation h-10 px-3 rounded-lg border border-[#B8862D]/50 dark:border-[#D4A853]/50 bg-[#C9963B]/10 text-[#B8862D] dark:text-[#D4A853] hover:bg-[#C9963B]/20 disabled:opacity-40 text-xs font-medium inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap"
            >
              <Flag className="w-3.5 h-3.5" aria-hidden="true" />
              <span>
                {activeAtPlayhead.slideIndex < project.slides.length - 1
                  ? t.markNextAyah
                  : t.setAyahEnd}
              </span>
            </button>
          )}

          {project.audio.mode === 'reciter' && (
            <button
              type="button"
              onClick={onSyncReciterDurations}
              disabled={isSyncingAudio}
              className="bayan-squash-press h-10 px-3 rounded-lg border border-slate-200 dark:border-white/15 text-slate-700 dark:text-zinc-200 hover:border-[#B8862D] dark:hover:border-[#D4A853] hover:text-[#B8862D] dark:hover:text-[#D4A853] disabled:opacity-50 text-xs font-medium inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap"
            >
              {isSyncingAudio ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{isSyncingAudio ? t.syncing : t.syncToQari}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setAudioMuted((m) => !m)}
            aria-label={audioMuted ? 'Unmute preview audio' : 'Mute preview audio'}
            className="bayan-squash-press w-10 h-10 rounded-lg border border-slate-200 dark:border-white/10 text-slate-600 dark:text-zinc-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/5 flex items-center justify-center shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9963B]"
          >
            {audioMuted || project.audio.mode === 'none' ? (
              <VolumeX className="w-4 h-4 text-slate-500 dark:text-zinc-400" aria-hidden="true" />
            ) : (
              <Volume2 className="w-4 h-4 text-[#8C6114] dark:text-[#D4A853]" aria-hidden="true" />
            )}
          </button>
        </div>

        {/* Verse / Slide Timeline Strip */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {project.slides.map((slide: QuranSlide, idx: number) => {
            const isSelected = idx === activeSlideIndex;
            const isPlayheadHere = idx === activeAtPlayhead.slideIndex;
            const range = slideRanges[idx];
            return (
              <div
                key={slide.id}
                className={`group flex items-center gap-2 px-3 py-2 rounded-lg border text-start shrink-0 transition-colors duration-150 ${
                  isSelected
                    ? 'bg-[#C9963B]/10 dark:bg-[#1B202C] border-[#B8862D] dark:border-[#D4A853] text-slate-900 dark:text-white'
                    : isPlayheadHere
                    ? 'bg-slate-100 dark:bg-[#171B24] border-slate-300 dark:border-white/25 text-slate-800 dark:text-zinc-200'
                    : 'bg-slate-50 dark:bg-[#151821] border-slate-200 dark:border-white/10 text-slate-600 dark:text-zinc-400 hover:border-slate-300 dark:hover:border-white/20'
                }`}
              >
                <button
                  type="button"
                  onClick={() => jumpToSlide(idx)}
                  className="bayan-squash-press flex flex-col text-start min-w-[126px] max-w-[185px]"
                >
                  <span className="text-xs font-medium truncate flex items-center gap-1.5">
                    <span className="truncate">
                      {slide.referenceLabel || `Slide ${idx + 1}`}
                    </span>
                    {missingSlideIdSet.has(slide.id) && (
                      <span
                        title={
                          slide.audioUnavailableReason === 'surah-not-recorded'
                            ? 'Surah not recorded by this reciter'
                            : 'Verse not recorded / unavailable for this reciter'
                        }
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-[9px] font-semibold text-amber-700 dark:text-amber-300 shrink-0"
                      >
                        <VolumeX className="w-2.5 h-2.5" aria-hidden="true" />
                        <span>Not recorded</span>
                      </span>
                    )}
                  </span>
                  <span
                    dir="ltr"
                    className="text-[11px] text-slate-500 dark:text-zinc-400 font-mono-tabular"
                  >
                    {formatClock(range?.start ?? 0)}–{formatClock(range?.end ?? 0)}
                  </span>
                </button>

                <div className="flex items-center gap-1" dir="ltr">
                  <BufferedNumberInput
                    min={0.5}
                    max={120}
                    step={0.1}
                    decimals={1}
                    value={slide.durationSec}
                    ariaLabel={`Duration in seconds for slide ${idx + 1}`}
                    onCommit={(nextDur) => onUpdateSlideDuration(idx, nextDur)}
                    className="w-14 bg-white dark:bg-[#0D0F14] border border-slate-200 dark:border-white/10 rounded px-1.5 py-0.5 text-[11px] font-mono-tabular text-slate-900 dark:text-zinc-200 text-center"
                  />
                  <span className="text-[10px] text-slate-500 dark:text-zinc-500 font-mono-tabular">
                    s
                  </span>
                  {project.slides.length > 1 && (
                    <button
                      type="button"
                      onClick={() => onDeleteSlide(idx)}
                      aria-label={`Delete slide ${idx + 1}`}
                      className="p-1 text-slate-500 dark:text-zinc-400 hover:text-red-500 dark:hover:text-red-400 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9963B] rounded"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          <button
            type="button"
            onClick={onAddCustomSlide}
            className="h-[52px] px-3 rounded-lg border border-dashed border-slate-300 dark:border-white/15 hover:border-[#8C6114] dark:hover:border-[#D4A853]/70 text-xs font-medium text-slate-600 dark:text-zinc-300 hover:text-[#8C6114] dark:hover:text-[#D4A853] inline-flex items-center gap-1.5 shrink-0 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9963B]"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t.addSlide}</span>
          </button>
        </div>
      </div>
    </section>
  );
};
