import React, { useEffect, useRef } from 'react';
import { useReducedMotion } from 'framer-motion';
import { useBrandTransition } from '../../context/BrandTransitionContext';

// Custom viscous easing: starts with surface tension hesitation, then surges fluidly
function easeViscous(p: number): number {
  if (p < 0.22) {
    return 0.5 * Math.pow(p / 0.22, 2.4) * 0.22;
  }
  const normalized = (p - 0.22) / 0.78;
  return 0.11 + 0.89 * (1 - Math.pow(1 - normalized, 3.4));
}

function easeOutCubic(p: number): number {
  return 1 - Math.pow(1 - p, 3);
}

function easeInCubic(p: number): number {
  return Math.pow(p, 3);
}

interface Droplet {
  angle: number;
  speed: number;
  size: number;
  wobbleSpeed: number;
}

const SATELLITE_DROPLETS: Droplet[] = [
  { angle: -0.4, speed: 1.18, size: 28, wobbleSpeed: 0.007 },
  { angle: 0.35, speed: 1.25, size: 22, wobbleSpeed: 0.009 },
  { angle: 1.2, speed: 1.12, size: 34, wobbleSpeed: 0.006 },
  { angle: 2.1, speed: 1.22, size: 20, wobbleSpeed: 0.008 },
  { angle: 2.9, speed: 1.15, size: 30, wobbleSpeed: 0.007 },
  { angle: 3.8, speed: 1.28, size: 24, wobbleSpeed: 0.01 },
  { angle: 4.6, speed: 1.16, size: 32, wobbleSpeed: 0.006 },
  { angle: 5.4, speed: 1.24, size: 26, wobbleSpeed: 0.008 },
];

export const BrandTransitionOverlay: React.FC = () => {
  const {
    isTransitioning,
    transitionDirection,
    origin,
    performNavigation,
    finishTransition,
  } = useBrandTransition();

  const reduceMotion = useReducedMotion();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const brandRef = useRef<HTMLDivElement | null>(null);
  const animFrameId = useRef<number | null>(null);
  const isRunningRef = useRef<boolean>(false);
  const navigatedRef = useRef<boolean>(false);

  // Store mutable refs so callback identity changes never restart or duplicate the animation
  const performNavigationRef = useRef(performNavigation);
  performNavigationRef.current = performNavigation;

  const finishTransitionRef = useRef(finishTransition);
  finishTransitionRef.current = finishTransition;

  const directionRef = useRef(transitionDirection);
  directionRef.current = transitionDirection;

  const originRef = useRef(origin);
  originRef.current = origin;

  // Accessible reduced-motion fallback
  useEffect(() => {
    if (!isTransitioning || !reduceMotion) return;

    const navTimer = setTimeout(() => {
      performNavigationRef.current();
    }, 140);

    const finishTimer = setTimeout(() => {
      finishTransitionRef.current();
    }, 280);

    return () => {
      clearTimeout(navTimer);
      clearTimeout(finishTimer);
    };
  }, [isTransitioning, reduceMotion]);

  // Main Liquid Morph Canvas loop: strictly runs ONCE per transition trigger
  useEffect(() => {
    if (!isTransitioning || reduceMotion) {
      isRunningRef.current = false;
      return;
    }

    // Guard: If an animation loop is already running, DO NOT start another or restart
    if (isRunningRef.current) return;
    isRunningRef.current = true;
    navigatedRef.current = false;

    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let width = window.innerWidth;
    let height = window.innerHeight;

    const handleResize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    handleResize();
    window.addEventListener('resize', handleResize);

    const currentOrigin = originRef.current;
    const originX = currentOrigin ? currentOrigin.x : width / 2;
    const originY = currentOrigin ? currentOrigin.y : 60;

    const distTL = Math.hypot(originX, originY);
    const distTR = Math.hypot(width - originX, originY);
    const distBL = Math.hypot(originX, height - originY);
    const distBR = Math.hypot(width - originX, height - originY);
    const maxRadius = Math.max(distTL, distTR, distBL, distBR) * 1.35;

    const isToOffbeat = directionRef.current === 'to-offbeat';
    const DURATION = 1950;
    const startTime = performance.now();
    const NUM_VERTICES = 64;

    const render = (now: number) => {
      const elapsed = now - startTime;
      const t = Math.min(Math.max(elapsed / DURATION, 0), 1);

      ctx.clearRect(0, 0, width, height);

      // ==========================================
      // PHASE 1: SURGE & EXPANSION (t = 0.0 -> 0.50)
      // ==========================================
      if (t < 0.50) {
        const s = t / 0.50;
        const easedS = easeViscous(s);
        const curBaseRadius = maxRadius * easedS;

        // 1. Initial Contact Shockwave Ring (first 300ms)
        if (s < 0.3) {
          const ringProgress = s / 0.3;
          const ringRadius = 160 * easeOutCubic(ringProgress);
          const ringAlpha = (1 - ringProgress) * 0.85;

          ctx.beginPath();
          ctx.arc(originX, originY, ringRadius, 0, Math.PI * 2);
          ctx.strokeStyle = isToOffbeat
            ? `rgba(255, 72, 176, ${ringAlpha})`
            : `rgba(139, 92, 246, ${ringAlpha})`;
          ctx.lineWidth = 4 * (1 - ringProgress);
          ctx.stroke();
        }

        // 2. Compute Organic Liquid Boundary Points
        const pts: { x: number; y: number }[] = [];
        for (let i = 0; i < NUM_VERTICES; i++) {
          const theta = (i / NUM_VERTICES) * Math.PI * 2;
          const wave =
            Math.sin(theta * 3 + elapsed * 0.005) * 0.12 +
            Math.cos(theta * 5 - elapsed * 0.004) * 0.07 +
            Math.sin(theta * 2 + elapsed * 0.007) * 0.05;

          const r = Math.max(curBaseRadius * (1 + wave), 4);
          pts.push({
            x: originX + Math.cos(theta) * r,
            y: originY + Math.sin(theta) * r,
          });
        }

        // 3. Draw Organic Liquid Body
        ctx.beginPath();
        const firstMidX = (pts[0].x + pts[NUM_VERTICES - 1].x) / 2;
        const firstMidY = (pts[0].y + pts[NUM_VERTICES - 1].y) / 2;
        ctx.moveTo(firstMidX, firstMidY);

        for (let i = 0; i < NUM_VERTICES; i++) {
          const next = pts[(i + 1) % NUM_VERTICES];
          const midX = (pts[i].x + next.x) / 2;
          const midY = (pts[i].y + next.y) / 2;
          ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
        }
        ctx.closePath();

        // 4. Color Metamorphosis Gradient
        const gradRadius = Math.max(curBaseRadius, 120);
        const grad = ctx.createRadialGradient(originX, originY, 0, originX, originY, gradRadius);

        if (isToOffbeat) {
          if (s < 0.35) {
            grad.addColorStop(0.0, '#160B28');
            grad.addColorStop(0.4, '#6D28D9');
            grad.addColorStop(0.75, '#3A4BFF');
            grad.addColorStop(1.0, '#FF48B0');
          } else if (s < 0.72) {
            grad.addColorStop(0.0, '#FF48B0');
            grad.addColorStop(0.25, '#FFE600');
            grad.addColorStop(0.65, '#F0F4F8');
            grad.addColorStop(0.9, '#FF48B0');
            grad.addColorStop(1.0, '#FFE600');
          } else {
            grad.addColorStop(0.0, '#F0F4F8');
            grad.addColorStop(0.85, '#F0F4F8');
            grad.addColorStop(0.96, '#FF48B0');
            grad.addColorStop(1.0, '#FFE600');
          }
        } else {
          if (s < 0.35) {
            grad.addColorStop(0.0, '#F0F4F8');
            grad.addColorStop(0.4, '#FF48B0');
            grad.addColorStop(0.8, '#6D28D9');
            grad.addColorStop(1.0, '#08080C');
          } else if (s < 0.72) {
            grad.addColorStop(0.0, '#08080C');
            grad.addColorStop(0.4, '#1E1238');
            grad.addColorStop(0.8, '#6D28D9');
            grad.addColorStop(1.0, '#8B5CF6');
          } else {
            grad.addColorStop(0.0, '#08080C');
            grad.addColorStop(0.85, '#08080C');
            grad.addColorStop(0.96, '#6D28D9');
            grad.addColorStop(1.0, '#A78BFA');
          }
        }

        ctx.fillStyle = grad;
        ctx.fill();

        // 5. Specular Liquid Meniscus Rim
        if (s < 0.94) {
          ctx.lineWidth = Math.max(3, 8 * (1 - s));
          ctx.strokeStyle = isToOffbeat ? '#FF48B0' : '#8B5CF6';
          ctx.stroke();

          ctx.lineWidth = Math.max(1.5, 3 * (1 - s));
          ctx.strokeStyle = isToOffbeat ? '#FFE600' : '#E0E7FF';
          ctx.stroke();
        }

        // 6. Flying Satellite Fluid Droplets
        if (s > 0.12 && s < 0.75) {
          const dropLife = (s - 0.12) / 0.63;
          SATELLITE_DROPLETS.forEach((d) => {
            const dropDist = curBaseRadius * d.speed;
            const dropWobble = Math.sin(elapsed * d.wobbleSpeed) * 8;
            const dx = originX + Math.cos(d.angle) * (dropDist + dropWobble);
            const dy = originY + Math.sin(d.angle) * (dropDist + dropWobble);
            const curSize = d.size * Math.sin(dropLife * Math.PI);

            if (curSize > 2) {
              ctx.beginPath();
              ctx.arc(dx, dy, curSize, 0, Math.PI * 2);
              ctx.fillStyle = isToOffbeat ? '#FF48B0' : '#A78BFA';
              ctx.fill();

              ctx.beginPath();
              ctx.arc(dx - curSize * 0.3, dy - curSize * 0.3, curSize * 0.25, 0, Math.PI * 2);
              ctx.fillStyle = '#FFFFFF';
              ctx.fill();
            }
          });
        }
      }

      // ====================================================
      // PHASE 2: 100% OPAQUE COVERAGE & ROUTE SWAP (t = 0.50 -> 0.53)
      // ====================================================
      else if (t >= 0.50 && t < 0.53) {
        ctx.fillStyle = isToOffbeat ? '#F0F4F8' : '#08080C';
        ctx.fillRect(0, 0, width, height);

        if (!navigatedRef.current && t >= 0.51) {
          navigatedRef.current = true;
          performNavigationRef.current();
        }
      }

      // ====================================================
      // PHASE 3: VISCOUS LIQUID RECEDE & DESTINATION REVEAL (t = 0.53 -> 1.0)
      // ====================================================
      else {
        if (!navigatedRef.current) {
          navigatedRef.current = true;
          performNavigationRef.current();
        }

        const r = (t - 0.53) / 0.47;
        const easedR = easeOutCubic(r);
        const waveY = -40 + (height + 120) * easedR;

        ctx.beginPath();
        ctx.moveTo(0, height);
        ctx.lineTo(0, waveY);

        const steps = 48;
        const wavePoints: { x: number; y: number }[] = [];

        for (let i = 0; i <= steps; i++) {
          const x = (width * i) / steps;
          const waveOffset =
            Math.sin((x / width) * Math.PI * 4 + elapsed * 0.005) * 28 * (1 - easedR) +
            Math.cos((x / width) * Math.PI * 2 - elapsed * 0.003) * 16 * (1 - easedR);
          const y = waveY + waveOffset;
          wavePoints.push({ x, y });
          ctx.lineTo(x, y);
        }

        ctx.lineTo(width, height);
        ctx.closePath();

        ctx.fillStyle = isToOffbeat ? '#F0F4F8' : '#08080C';
        ctx.fill();

        if (easedR < 0.96) {
          ctx.beginPath();
          wavePoints.forEach((pt, i) => {
            if (i === 0) ctx.moveTo(pt.x, pt.y);
            else ctx.lineTo(pt.x, pt.y);
          });
          ctx.lineWidth = Math.max(2.5, 7 * (1 - easedR));
          ctx.strokeStyle = isToOffbeat ? '#FF48B0' : '#8B5CF6';
          ctx.stroke();

          ctx.lineWidth = Math.max(1, 3 * (1 - easedR));
          ctx.strokeStyle = isToOffbeat ? '#FFE600' : '#E0E7FF';
          ctx.stroke();
        }
      }

      // ====================================================
      // SYNCHRONIZED BRAND METAMORPHOSIS OVERLAY
      // Direct DOM style updates (zero React re-renders)
      // ====================================================
      if (brandRef.current) {
        if (t < 0.25 || t > 0.72) {
          brandRef.current.style.opacity = '0';
          brandRef.current.style.display = 'none';
        } else {
          brandRef.current.style.display = 'flex';

          let bOpacity = 1;
          let bScale = 1;
          let bTranslateY = 0;

          if (t >= 0.25 && t < 0.46) {
            const p = (t - 0.25) / 0.21;
            const ease = easeOutCubic(p);
            bOpacity = ease;
            bScale = 0.88 + 0.12 * ease;
            bTranslateY = (1 - ease) * 20;
          } else if (t >= 0.46 && t <= 0.56) {
            bOpacity = 1;
            bScale = 1.0;
            bTranslateY = 0;
          } else if (t > 0.56 && t <= 0.72) {
            const p = (t - 0.56) / 0.16;
            const ease = easeInCubic(p);
            bOpacity = 1 - ease;
            bScale = 1.0 + 0.08 * ease;
            bTranslateY = -ease * 16;
          }

          brandRef.current.style.opacity = `${bOpacity}`;
          brandRef.current.style.transform = `translate3d(0, ${bTranslateY}px, 0) scale(${bScale})`;
        }
      }

      // ====================================================
      // TRANSITION COMPLETION: Exactly Once
      // ====================================================
      if (t < 1) {
        animFrameId.current = requestAnimationFrame(render);
      } else {
        isRunningRef.current = false;
        finishTransitionRef.current();
      }
    };

    animFrameId.current = requestAnimationFrame(render);

    return () => {
      window.removeEventListener('resize', handleResize);
      if (animFrameId.current !== null) {
        cancelAnimationFrame(animFrameId.current);
        animFrameId.current = null;
      }
    };
  }, [isTransitioning, reduceMotion]);

  if (!isTransitioning || !transitionDirection) return null;

  const isToOffbeat = transitionDirection === 'to-offbeat';

  if (reduceMotion) {
    return (
      <div
        className="fixed inset-0 z-[9999] pointer-events-auto flex items-center justify-center transition-opacity duration-300"
        style={{ backgroundColor: isToOffbeat ? '#F0F4F8' : '#08080C' }}
      >
        <h2 className={`text-2xl font-bold ${isToOffbeat ? 'text-black font-heading uppercase' : 'text-white'}`}>
          {isToOffbeat ? 'Entering OFFBEAT' : 'Returning to AI VARSH'}
        </h2>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-[9999] pointer-events-auto overflow-hidden select-none">
      {/* 60-120fps Hardware-Accelerated Liquid Canvas */}
      <canvas ref={canvasRef} className="absolute inset-0 w-full h-full pointer-events-none block" />

      {/* Brand Metamorphosis Centerpiece */}
      <div
        ref={brandRef}
        style={{
          opacity: 0,
          display: 'none',
          willChange: 'transform, opacity',
        }}
        className="absolute inset-0 pointer-events-none z-30 flex items-center justify-center px-6"
      >
        {isToOffbeat ? (
          /* AI VARSH -> OFFBEAT Morph */
          <div className="flex flex-col items-center text-center max-w-lg select-none">
            {/* Animated Neo-Brutalist Sticker */}
            <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-[#FFE600] border-3 border-black shadow-[4px_4px_0px_#000000] mb-5 transform -rotate-2">
              <span className="w-2.5 h-2.5 rounded-full bg-[#FF48B0] animate-pulse" />
              <span
                className="font-black text-xs uppercase tracking-widest text-black"
                style={{ fontFamily: "'Archivo', sans-serif" }}
              >
                NO BEIGE HERE
              </span>
            </div>

            {/* Bold OFFBEAT Neo-Brutalist Wordmark with Animated Waveform */}
            <div className="flex items-center justify-center gap-3.5 my-2">
              <span
                className="text-6xl sm:text-8xl font-black lowercase tracking-tighter text-[#FF48B0] drop-shadow-[5px_5px_0px_#000000]"
                style={{
                  fontFamily: "'Archivo', 'Impact', sans-serif",
                  WebkitTextStroke: '3px #000000',
                }}
              >
                offbeats
              </span>

              {/* Pulsing Audio Waveform Badge */}
              <div className="w-12 h-12 rounded-full bg-white border-3 border-black shadow-[3px_3px_0px_#000000] flex items-center justify-center">
                <svg
                  width="26"
                  height="26"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#FF48B0"
                  strokeWidth="3.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="animate-pulse"
                >
                  <path d="M4 12h4l2-6 4 12 2-6h4" />
                </svg>
              </div>
            </div>

            {/* Sub-tagline */}
            <p
              className="mt-4 text-base sm:text-lg font-bold text-black bg-white px-4 py-1.5 border-3 border-black shadow-[3px_3px_0px_#000000] transform rotate-1"
              style={{ fontFamily: "'Libre Franklin', sans-serif" }}
            >
              Entering another side of creativity.
            </p>

            <span
              className="mt-3 text-2xl text-black font-normal"
              style={{ fontFamily: "'Caveat Brush', cursive" }}
            >
              Marketing for brands that don't do beige.
            </span>
          </div>
        ) : (
          /* OFFBEAT -> AI VARSH Return Morph */
          <div className="flex flex-col items-center text-center max-w-md select-none">
            {/* Glowing Futuristic V Crest */}
            <div className="w-16 h-16 rounded-2xl bg-gradient-to-tr from-violet-600 to-indigo-600 border border-white/20 flex items-center justify-center mb-5 shadow-[0_0_40px_rgba(139,92,246,0.6)]">
              <span className="text-2xl font-black text-white">V</span>
            </div>

            <h2 className="text-4xl sm:text-5xl font-extrabold tracking-tight text-white font-sans">
              AI VARSH
            </h2>

            <p className="mt-3 text-xs sm:text-sm font-mono tracking-widest uppercase text-violet-300">
              Returning to Main Platform
            </p>

            <p className="mt-2 text-sm text-white/70 font-light">
              Intelligence, Made Extraordinary.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
