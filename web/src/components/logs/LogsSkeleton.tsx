// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Gray lines where logs will be, while what they need loads; label says what loads. */
export function LogsSkeleton({ label }: { label: string }) {
  return (
    <div className="animate-pulse space-y-2 p-4" role="status" aria-label={label}>
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="flex items-center gap-2">
          <div className="kg-skeleton h-3 w-16 rounded" style={{ animationDelay: `${i * 50}ms` }} />
          <div className="kg-skeleton h-3 rounded" style={{ width: `${40 + (i * 17) % 45}%`, animationDelay: `${i * 50}ms` }} />
        </div>
      ))}
    </div>
  );
}
