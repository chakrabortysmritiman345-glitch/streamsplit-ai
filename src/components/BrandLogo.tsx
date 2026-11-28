import React from 'react';

export const ORIGINAL_LOGO_SRC =
  '/assets/aistudio/Gemini_Generated_Image_x4xhrax4xhrax4xh_d9b81240.png';

interface BrandLogoProps {
  /** 'full' renders the complete StreamSplit AI horizontal lockup; 'compact' frames the original S-mark for collapsed icon rail. */
  variant?: 'full' | 'compact';
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

/**
 * Displays the exact original StreamSplit AI brand logo without altering its
 * symbol, typography, colors, or proportions.
 */
export const BrandLogo: React.FC<BrandLogoProps> = ({
  variant = 'full',
  size = 'md',
  className = '',
}) => {
  if (variant === 'compact') {
    return (
      <span
        className={`inline-block relative overflow-hidden rounded-md w-9 h-9 shrink-0 bg-[#081C35] ${className}`}
        aria-label="StreamSplit AI"
      >
        <img
          src={ORIGINAL_LOGO_SRC}
          alt="StreamSplit AI"
          referrerPolicy="no-referrer"
          draggable={false}
          className="w-full h-full object-cover object-[12%_50%] scale-[2.65] origin-[16%_50%] select-none pointer-events-none"
        />
      </span>
    );
  }

  const sizeClasses =
    size === 'lg'
      ? 'w-[248px] h-[56px]'
      : size === 'sm'
        ? 'w-[154px] h-[36px]'
        : 'w-[186px] h-[42px]';

  return (
    <span
      className={`inline-block relative overflow-hidden rounded-md shrink-0 bg-[#081C35] ${sizeClasses} ${className}`}
    >
      <img
        src={ORIGINAL_LOGO_SRC}
        alt="StreamSplit AI"
        referrerPolicy="no-referrer"
        draggable={false}
        className="w-full h-full object-cover object-center scale-[1.14] select-none pointer-events-none"
      />
    </span>
  );
};
