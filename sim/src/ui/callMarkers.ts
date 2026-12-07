const ARROW_RADIUS = 15;
const EDGE_INSET = 22;

export function callArrowPosition(
  point: { x: number; y: number; ahead: boolean },
  width: number,
  height: number,
): { x: number; y: number; rotation: number } | null {
  if (width < ARROW_RADIUS * 2 || height < ARROW_RADIUS * 2) return null;

  let dx = point.x - width / 2;
  let dy = point.y - height / 2;
  if (!point.ahead) [dx, dy] = [-dx, -dy];

  const inset = Math.min(EDGE_INSET, (Math.min(width, height) - ARROW_RADIUS * 2) / 2);
  const maxX = width / 2 - inset - ARROW_RADIUS;
  const maxY = height / 2 - inset - ARROW_RADIUS;
  const scale = Math.min(
    Math.abs(dx) > 0 ? maxX / Math.abs(dx) : Infinity,
    Math.abs(dy) > 0 ? maxY / Math.abs(dy) : Infinity,
  );
  const distance = Number.isFinite(scale) ? scale : 0;

  return {
    x: width / 2 + dx * distance,
    y: height / 2 + dy * distance,
    rotation: Math.atan2(dy, dx),
  };
}
