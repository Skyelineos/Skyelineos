import { ReactNode } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';

/**
 * EmptyState — canonical "no data yet" panel.
 *
 * Renders inside a brand-beige card with a centered icon, headline,
 * supporting copy, and one or two CTAs. Pass the primary CTA as `action`
 * (it should already be styled with the brand-gold Button variant) and the
 * secondary CTA (e.g. "Clear filters") as `secondaryAction`.
 *
 * Use in place of ad-hoc empty cards so every "nothing here yet" moment
 * across the app reads with the same rhythm.
 */
interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  secondaryAction?: ReactNode;
  className?: string;
  /**
   * 'page' (default) is the full empty-page panel. 'compact' is the
   * in-card version — dashboard cards, tab panels, filtered lists —
   * same cream/gold language at half the height.
   */
  size?: 'page' | 'compact';
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  secondaryAction,
  className,
  size = 'page',
}: EmptyStateProps) {
  const compact = size === 'compact';
  return (
    <Card className={cn('bg-brand-beige border-brand-light-gray-blue', className)}>
      <CardContent
        className={cn('text-center px-6', compact ? 'py-6' : 'py-14')}
      >
        {icon ? (
          <div
            className={cn(
              'mx-auto flex items-center justify-center rounded-full bg-white text-brand-gold',
              compact ? 'mb-3 h-10 w-10' : 'mb-5 h-14 w-14',
            )}
          >
            {icon}
          </div>
        ) : null}
        <h3
          className={cn(
            'font-heading font-semibold text-brand-black',
            compact ? 'text-base' : 'text-xl',
          )}
        >
          {title}
        </h3>
        {description ? (
          <p className="mt-2 text-sm font-sans text-muted-foreground max-w-md mx-auto">
            {description}
          </p>
        ) : null}
        {(action || secondaryAction) ? (
          <div
            className={cn(
              'flex flex-wrap items-center justify-center gap-3',
              compact ? 'mt-4' : 'mt-6',
            )}
          >
            {action}
            {secondaryAction}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export default EmptyState;
