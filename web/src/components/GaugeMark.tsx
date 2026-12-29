import React from 'react';

interface Props {
  size?: number;
  needleColor?: string;
  className?: string;
}

/** Minimal geometric gauge mark matching the editorial ink aesthetic. */
export const GaugeMark: React.FC<Props> = ({
  size = 18,
  needleColor = 'currentColor',
  className
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M19.5 14.5A8 8 0 1 1 14 4.3" />
    <line x1="12" y1="12.5" x2="17" y2="7.5" stroke={needleColor} strokeWidth="1.8" />
    <circle cx="12" cy="12.5" r="1.2" fill={needleColor} stroke="none" />
  </svg>
);
