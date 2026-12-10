export function compileBranchPattern(pattern: string): RegExp {
  if (!pattern || pattern.startsWith('!') || /[?+\[\]\\]/.test(pattern)) {
    throw new Error('Use an exact base branch name or a pattern with * and **.');
  }
  const expression = pattern.split(/(\*\*|\*)/).map((part) => {
    if (part === '**') return '.*';
    if (part === '*') return '[^/]*';
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return new RegExp(`^${expression}$`);
}
