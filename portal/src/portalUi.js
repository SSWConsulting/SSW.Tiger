import { createElement as h } from 'react';
import { Button } from '../dist/ui/button.js';
import { Badge } from '../dist/ui/badge.js';
import { Card } from '../dist/ui/card.js';
import { Empty, EmptyMedia } from '../dist/ui/empty.js';
import { Input } from '../dist/ui/input.js';
import { Label } from '../dist/ui/label.js';
import { cn } from './ui/utils.js';

const buttonStyles = {
  default: 'hover:bg-primary-hover active:bg-destructive',
  outline: 'border-primary bg-card text-primary shadow-none hover:bg-accent hover:text-accent-foreground',
  ghost: 'hover:bg-muted hover:text-foreground',
};
const buttonSizes = {
  default: 'h-11 px-4 py-2.5',
  sm: 'h-9 px-3',
  lg: 'h-[54px] px-4 text-base',
  icon: 'size-9 p-0',
};

export function PortalButton({ variant = 'default', size = 'default', className, ...props }) {
  return h(Button, { variant, size, className: cn('font-semibold no-underline transition-colors focus-visible:ring-2',
    buttonStyles[variant], buttonSizes[size], className), ...props });
}

export function PortalInput({ className, ...props }) {
  return h(Input, { className: cn('h-11 rounded-sm bg-card px-3.5 py-3 text-base md:text-base shadow-none transition-[color,box-shadow] focus-visible:ring-2 focus-visible:ring-ring/30', className), ...props });
}

export function PortalLabel({ className, ...props }) {
  return h(Label, { className: cn('block text-[13px] leading-normal font-semibold', className), ...props });
}

export function PortalCard({ className, ...props }) {
  return h(Card, { className: cn('block flex-row gap-0 border-border py-0 shadow-none', className), ...props });
}

export function PortalBadge({ className, variant = 'secondary', ...props }) {
  return h(Badge, { variant, className: cn('border-0 font-semibold', className), ...props });
}

export function PortalEmpty({ className, ...props }) {
  return h(Empty, { className: cn('gap-0 rounded-xl border border-dashed border-border', className), ...props });
}

export function PortalEmptyMedia({ className, ...props }) {
  return h(EmptyMedia, { variant: 'icon', className: cn('mb-4 size-12 rounded-xl bg-accent text-primary', className), ...props });
}
