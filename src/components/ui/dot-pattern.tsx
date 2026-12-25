'use client';

/**
 * Adapted from Magic UI `dot-pattern` (https://magicui.design/r/dot-pattern.json)
 * Uses a static SVG <pattern> for zero-layout-shift radial dot grounds in Light and Dark mode.
 */

import type { SVGProps } from 'react';
import { useId } from 'react';
import { cn } from '../../lib/cn';

export interface DotPatternProps extends SVGProps<SVGSVGElement> {
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  cx?: number;
  cy?: number;
  cr?: number;
  className?: string;
}

export function DotPattern({
  width = 20,
  height = 20,
  x = 0,
  y = 0,
  cx,
  cy,
  cr = 1.15,
  className,
  ...props
}: DotPatternProps) {
  const id = useId();
  const safeCx = cx ?? Math.max(width / 2, cr);
  const safeCy = cy ?? Math.max(height / 2, cr);

  return (
    <svg
      aria-hidden="true"
      className={cn('pointer-events-none absolute inset-0 h-full w-full', className)}
      {...props}
    >
      <defs>
        <pattern
          id={id}
          width={width}
          height={height}
          patternUnits="userSpaceOnUse"
          patternContentUnits="userSpaceOnUse"
          x={x}
          y={y}
        >
          <circle cx={safeCx} cy={safeCy} r={cr} fill="currentColor" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" strokeWidth={0} fill={`url(#${id})`} />
    </svg>
  );
}
