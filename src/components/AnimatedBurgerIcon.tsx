import React from 'react';

interface AnimatedBurgerIconProps {
  open: boolean;
  className?: string;
}

export const AnimatedBurgerIcon: React.FC<AnimatedBurgerIconProps> = ({
  open,
  className = '',
}) => (
  <span
    aria-hidden="true"
    className={`relative inline-flex w-4 h-4 items-center justify-center ${className}`}
  >
    <span
      className={`absolute h-[1.75px] w-3.5 rounded-full bg-current transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] origin-center ${
        open ? 'translate-y-0 rotate-45' : '-translate-y-[4.5px] rotate-0'
      }`}
    />
    <span
      className={`absolute h-[1.75px] w-3.5 rounded-full bg-current transition-all duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] origin-center ${
        open ? 'opacity-0 scale-x-0' : 'opacity-100 scale-x-100'
      }`}
    />
    <span
      className={`absolute h-[1.75px] w-3.5 rounded-full bg-current transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] origin-center ${
        open ? 'translate-y-0 -rotate-45' : 'translate-y-[4.5px] rotate-0'
      }`}
    />
  </span>
);
