import { useEffect } from 'react';
import LogoTitan from './LogoTitan';

function Wing() {
  return (
    <g className="sign-in-reveal__wing">
      <path fill="#134ba3" d="M172 70 126 38 12 18 44 58 133 77 172 101Z" />
      <path fill="#338cff" d="M172 70 126 38 12 18 53 47 130 64 172 88Z" />
      <path fill="#67dbff" d="M172 70 126 38 12 18 127 48 172 78Z" />
      <path fill="#2475de" d="M172 107 132 83 54 65 81 93 139 101 172 118Z" />
      <path fill="#3fa6f5" d="M172 124 138 108 86 100 112 119 144 119 172 132Z" />
    </g>
  );
}

export default function SignInReveal({ onDismiss }: { onDismiss: () => void }) {
  useEffect(() => {
    // Bound the lifetime even if CSS is disabled or animationend is skipped.
    const timeout = window.setTimeout(onDismiss, 1000);
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const dismissIfSuppressed = () => { if (document.hidden || motion.matches) onDismiss(); };
    motion.addEventListener('change', dismissIfSuppressed);
    document.addEventListener('visibilitychange', dismissIfSuppressed);
    dismissIfSuppressed();
    return () => {
      window.clearTimeout(timeout);
      motion.removeEventListener('change', dismissIfSuppressed);
      document.removeEventListener('visibilitychange', dismissIfSuppressed);
    };
  }, [onDismiss]);

  return (
    <div className="sign-in-reveal" data-testid="sign-in-reveal" aria-hidden="true"
      onAnimationEnd={event => { if (event.target === event.currentTarget) onDismiss(); }}>
      <div className="sign-in-reveal__mark">
        <svg viewBox="0 0 400 152" focusable="false">
          <Wing />
          <g transform="translate(400 0) scale(-1 1)">
            <Wing />
          </g>
        </svg>
        <div className="sign-in-reveal__badge"><LogoTitan size={88} /></div>
      </div>
    </div>
  );
}