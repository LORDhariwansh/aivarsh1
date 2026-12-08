import React, { createContext, useContext, useState, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';

export type TransitionDirection = 'to-offbeat' | 'to-aivarsh';

export interface TransitionOrigin {
  x: number;
  y: number;
}

interface BrandTransitionContextType {
  isTransitioning: boolean;
  transitionDirection: TransitionDirection | null;
  origin: TransitionOrigin | null;
  triggerTransition: (direction: TransitionDirection, origin?: TransitionOrigin) => void;
  performNavigation: () => void;
  finishTransition: () => void;
}

const BrandTransitionContext = createContext<BrandTransitionContextType | null>(null);

export const BrandTransitionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [transitionDirection, setTransitionDirection] = useState<TransitionDirection | null>(null);
  const [origin, setOrigin] = useState<TransitionOrigin | null>(null);

  const navigate = useNavigate();
  const busyRef = useRef(false);
  const directionRef = useRef<TransitionDirection | null>(null);

  const triggerTransition = useCallback((direction: TransitionDirection, customOrigin?: TransitionOrigin) => {
    // Prevent double triggers or duplicate invocations
    if (busyRef.current) return;
    busyRef.current = true;

    // Determine visual origin: use button coordinates or fallback to screen center-top
    const defaultOrigin = {
      x: typeof window !== 'undefined' ? window.innerWidth / 2 : 500,
      y: typeof window !== 'undefined' ? 50 : 50,
    };
    const finalOrigin = customOrigin || defaultOrigin;

    directionRef.current = direction;
    setOrigin(finalOrigin);
    setTransitionDirection(direction);
    setIsTransitioning(true);
  }, []);

  // Stable navigation callback: does not re-create or trigger effect re-runs when route updates
  const performNavigation = useCallback(() => {
    const dir = directionRef.current;
    if (!dir) return;
    const targetRoute = dir === 'to-offbeat' ? '/offbeat' : '/';
    navigate(targetRoute);
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [navigate]);

  const finishTransition = useCallback(() => {
    directionRef.current = null;
    setIsTransitioning(false);
    setTransitionDirection(null);
    setOrigin(null);
    busyRef.current = false;
  }, []);

  return (
    <BrandTransitionContext.Provider
      value={{
        isTransitioning,
        transitionDirection,
        origin,
        triggerTransition,
        performNavigation,
        finishTransition,
      }}
    >
      {children}
    </BrandTransitionContext.Provider>
  );
};

export const useBrandTransition = () => {
  const context = useContext(BrandTransitionContext);
  if (!context) {
    throw new Error('useBrandTransition must be used within a BrandTransitionProvider');
  }
  return context;
};
