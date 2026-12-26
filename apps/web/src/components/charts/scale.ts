/** Rounds an axis maximum up to 1, 2, 2.5 or 5 times a power of ten. */
export function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  const fraction = value / power;
  const step = [1, 2, 2.5, 5, 10].find((candidate) => fraction <= candidate + 1e-9)!;
  return step * power;
}

/** Splits a series at gaps so missing buckets are never drawn as zero. */
export function linePaths(points: Array<{ x: number; y: number | null }>): string[] {
  const paths: string[] = [];
  let current = "";
  for (const { x, y } of points) {
    if (y === null) {
      if (current) paths.push(current);
      current = "";
    } else {
      current += `${current ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
    }
  }
  if (current) paths.push(current);
  return paths;
}

/** Bar with a rounded data end and a square baseline. */
export function columnPath(x: number, y: number, width: number, height: number, radius = 3): string {
  const r = Math.min(radius, width / 2, height);
  return `M${x} ${y + height}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + width - r}Q${x + width} ${y} ${x + width} ${y + r}V${y + height}Z`;
}
