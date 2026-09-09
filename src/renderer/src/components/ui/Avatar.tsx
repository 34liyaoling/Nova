import { useState } from 'react'
import { cn } from '@/utils/cn'

const sizeClasses = {
  sm: 'h-6 w-6 text-xs',
  md: 'h-8 w-8 text-sm',
  lg: 'h-10 w-10 text-base'
}

export interface AvatarProps {
  src?: string
  alt?: string
  fallback: string
  size?: keyof typeof sizeClasses
  className?: string
}

function isEmoji(str: string): boolean {
  if (str.length === 0) return false
  const code = str.charCodeAt(0)
  // High surrogate (0xD800-0xDBFF) means a supplementary-plane character (most emoji)
  if (code >= 0xd800 && code <= 0xdbff) return true
  // Misc symbols & dingbats, arrows, etc. in the BMP
  if (code >= 0x2600 && code <= 0x27bf) return true
  if (code >= 0x2190 && code <= 0x21ff) return true
  return false
}

export function Avatar({ src, alt, fallback, size = 'md', className }: AvatarProps) {
  const [imgError, setImgError] = useState(false)
  const showImage = src && !imgError
  const useEmoji = isEmoji(fallback)

  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted',
        sizeClasses[size],
        className
      )}
    >
      {showImage ? (
        <img
          src={src}
          alt={alt || fallback}
          className="h-full w-full object-cover"
          onError={() => setImgError(true)}
        />
      ) : useEmoji ? (
        <span className="leading-none">{fallback}</span>
      ) : (
        <span className="font-medium leading-none text-muted-foreground">
          {fallback.slice(0, 2).toUpperCase()}
        </span>
      )}
    </div>
  )
}
